import { createDisclosureReplyClassifier } from "../src/lib/voice/disclosure";
import { createRegistrationHeartbeat } from "./registration-heartbeat";
import { VoicePreparations } from "../src/lib/voice/preparation";
import { createVoiceActionClient } from "../src/lib/voice/actionClient";
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import Telnyx from "telnyx";
import { WebSocketServer } from "ws";
import { consumeStreamToken, createVoiceStore } from "../src/lib/voice/store";
import { createVoiceAnswerer } from "../src/lib/voice/answer";
import { LiveCall } from "../src/lib/voice/liveSession";
import { VOICE_MODEL, usesPublicOpening } from "../src/lib/voice/types";
import type { AudioProfileName } from "../src/lib/voice/audio";

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
const openaiKey = required("OPENAI_API_KEY");
const internalToken = required("VOICE_INTERNAL_TOKEN");
const appUrl = new URL(required("NEXT_PUBLIC_APP_URL"));
if (appUrl.protocol !== "https:")
  throw new Error("Voice maintenance requires an HTTPS application URL");
if (internalToken.length < 32)
  throw new Error("VOICE_INTERNAL_TOKEN must have at least 32 characters");
const profile = (process.env.VOICE_AUDIO_PROFILE ||
  "pcm16") as AudioProfileName;
if (!["pcm16", "pcmu8"].includes(profile))
  throw new Error("Invalid VOICE_AUDIO_PROFILE");
const db = createClient(
  required("NEXT_PUBLIC_SUPABASE_URL"),
  required("SUPABASE_SERVICE_ROLE_KEY"),
  {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (input, init) =>
        fetch(input, { ...init, signal: AbortSignal.timeout(5000) }),
    },
  },
);
const telnyx = new Telnyx({
  apiKey: required("TELNYX_API_KEY"),
  maxRetries: 0,
  timeout: 5000,
});
const actionClient =
  process.env.VOICE_ACTIONS_ROLLOUT === "true"
    ? createVoiceActionClient(appUrl.toString(), internalToken)
    : undefined;
const answer = createVoiceAnswerer(
  db,
  required("ANTHROPIC_API_KEY"),
  actionClient,
);
const classifyDisclosureReply = createDisclosureReplyClassifier(db, required("ANTHROPIC_API_KEY"));
const calls = new Set<LiveCall>();
const preparations = new VoicePreparations(
  db,
  openaiKey,
  profile,
  Boolean(actionClient),
);
let draining = false;
let readyAt = 0;
let probing = false;
// Phone streams that are connecting: every one of them, and separately the
// ones whose session is already known (the stream's credential has been
// checked). Until that check finishes a stream is anonymous.
let pendingUpgrades = 0;
const connectingSessions = new Set<string>();
/**
 * Every line that is spoken for, each counted once: calls in progress, calls
 * being prepared and calls still connecting. Admission refuses a new call on
 * this number, so /ready reports this number too. Reporting only calls in
 * progress made a full worker look like it had room.
 *
 * A prepared call that has started connecting is ONE line, not two. It is
 * both "being prepared" and "connecting" until the stream takes the prepared
 * connection over, and adding the two lists together counted it twice, which
 * made three busy lines look like four.
 *
 * - A connecting stream whose session is known is matched to its own
 *   preparation by id.
 * - A connecting stream that is still anonymous is taken to belong to a
 *   prepared call that has no stream yet, if there is one, because that is
 *   what a prepared call's stream looks like for the few milliseconds its
 *   credential check takes. If it turns out to be an unrelated call, the
 *   count is one short until that check finishes, and then corrects itself.
 */
function occupiedLines() {
  let connectingOnly = 0;
  let preparedAndConnecting = 0;
  for (const id of Array.from(connectingSessions)) {
    if (preparations.has(id)) preparedAndConnecting++;
    else connectingOnly++;
  }
  const anonymous = Math.max(0, pendingUpgrades - connectingSessions.size);
  const preparedWithoutStream = Math.max(
    0,
    preparations.size - preparedAndConnecting,
  );
  return (
    calls.size +
    preparations.size +
    connectingOnly +
    Math.max(0, anonymous - preparedWithoutStream)
  );
}
let maintenanceBusy = false;
let maintenanceHealthyAt = 0;

async function maintenance() {
  if (maintenanceBusy || draining) return;
  maintenanceBusy = true;
  try {
    const result = await fetch(
      new URL("/api/internal/voice/maintenance", appUrl),
      {
        method: "POST",
        headers: { Authorization: `Bearer ${internalToken}` },
        signal: AbortSignal.timeout(30000),
      },
    );
    if (result.ok) maintenanceHealthyAt = Date.now();
    else
      console.warn("[voice] maintenance requires retry", {
        status: result.status,
      });
  } catch {
    console.warn("[voice] maintenance connection failed");
  } finally {
    maintenanceBusy = false;
  }
}

function authorized(value: string | undefined) {
  const expected = Buffer.from(`Bearer ${internalToken}`);
  const provided = Buffer.from(value ?? "");
  return (
    provided.length === expected.length && timingSafeEqual(provided, expected)
  );
}

async function probe() {
  if (probing || draining) return;
  probing = true;
  try {
    const [{ error }, provider] = await Promise.all([
      db.from("voice_sessions").select("id").limit(1),
      fetch(`https://api.openai.com/v1/models/${VOICE_MODEL}`, {
        headers: { Authorization: `Bearer ${openaiKey}` },
        signal: AbortSignal.timeout(5000),
      }),
    ]);
    const schema = actionClient
      ? await db.from("voice_actions").select("id").limit(1)
      : { error: null };
    if (error || schema.error || !provider.ok) {
      readyAt = 0;
      return;
    }
    readyAt = Date.now();
  } catch {
    readyAt = 0;
  } finally {
    probing = false;
  }
}

const server = createServer((req, res) => {
  const path = req.url?.split("?", 1)[0];
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json");
  if (path === "/prepare" && req.method === "POST") {
    if (
      !authorized(req.headers.authorization) ||
      draining ||
      Date.now() - readyAt > 45000
    ) {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1000) req.destroy();
    });
    req.on("end", () => {
      try {
        const input = JSON.parse(body);
        if (
          typeof input.sessionId !== "string" ||
          !/^[0-9a-f-]{36}$/i.test(input.sessionId)
        )
          throw new Error("invalid_id");
        if (
          !preparations.has(input.sessionId) &&
          occupiedLines() >= 4
        ) {
          res.writeHead(503).end();
          return;
        }
        void preparations.prepare(input.sessionId).catch(() => {});
        res.writeHead(202).end(JSON.stringify({ accepted: true }));
      } catch {
        res.writeHead(400).end();
      }
    });
    return;
  }
  if (path !== "/health" && path !== "/ready") {
    res.writeHead(404).end();
    return;
  }
  if (path === "/ready" && !authorized(req.headers.authorization)) {
    res.writeHead(404).end();
    return;
  }
  const ready =
    !draining &&
    Date.now() - readyAt < 45000 &&
    Date.now() - maintenanceHealthyAt < 90000;
  res.writeHead(ready ? 200 : 503).end(
    JSON.stringify({
      ready,
      profile,
      model: VOICE_MODEL,
      activeCalls: occupiedLines(),
      actionProtocol: actionClient ? 1 : 0,
      bookingProtocol: actionClient ? 1 : 0,
      commercialProtocol: 2,
      naturalOpeningProtocol: 1,
    }),
  );
});
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 256_000,
  perMessageDeflate: false,
});
server.on("upgrade", (req, socket, head) => {
  socket.on("error", () => {});
  if (
    draining ||
    Date.now() - readyAt > 45000 ||
    Date.now() - maintenanceHealthyAt > 90000 ||
    calls.size + pendingUpgrades >= 4
  ) {
    socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
    return;
  }
  let token: string | null;
  let openingRingback = false;
  try {
    const url = new URL(req.url ?? "/", "http://voice.local");
    if (url.pathname !== "/media") throw new Error("invalid_path");
    token = url.searchParams.get("token");
    openingRingback = url.searchParams.get("opening_ringback") === "v1";
    if (!token) throw new Error("missing_token");
  } catch {
    socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return;
  }
  pendingUpgrades++;
  let identifiedAs: string | null = null;
  void consumeStreamToken(db, token)
    .then(async (session) => {
      if (!session || draining || socket.destroyed) {
        socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
        return;
      }
      // From here the stream is known to be this session's, so it can be
      // matched to that session's preparation instead of counted beside it.
      if (!connectingSessions.has(session.id)) {
        connectingSessions.add(session.id);
        identifiedAs = session.id;
      }
      const { data: business, error: businessError } = await db
        .from("businesses")
        .select("name")
        .eq("id", session.action_business_id || session.business_id)
        .single();
      if (
        businessError ||
        !business?.name?.trim() ||
        draining ||
        socket.destroyed
      )
        throw new Error("voice_business_identity_unavailable");
      let prepared = preparations.take(session.id);
      if (session.preparation_started_at && !prepared) {
        for (let i = 0; i < 40 && !prepared && !socket.destroyed; i++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          prepared = preparations.take(session.id);
        }
        if (!prepared) throw new Error("prepared_session_unavailable");
      }
      wss.handleUpgrade(req, socket, head, (phone) => {
        const call = new LiveCall({
          session,
          prepared: prepared || undefined,
          businessName: business.name.trim(),
          phone,
          openaiKey,
          profile,
          store: createVoiceStore(db, session),
          answer,
          actionsEnabled: Boolean(actionClient),
          acknowledgeActionPlayback: actionClient
            ? (actionId, eventId, callerEndMs) =>
                actionClient
                  .playback(session.id, actionId, eventId, callerEndMs)
                  .then(() => undefined)
            : undefined,
          stopConnectingRingback:
            openingRingback && (session.prior_disclosure_acknowledged_at || usesPublicOpening(session))
              ? async () => {
                  await telnyx.calls.actions.stopPlayback(
                    session.call_control_id,
                    {
                      stop: "all",
                      command_id: `voice-greeting-ring-stop-${session.id}`,
                    },
                    { timeout: 1800, maxRetries: 0 },
                  );
                }
              : undefined,
          onStartupTiming: (phase, elapsedMs) =>
            console.info("[voice] startup", {
              sessionId: session.id,
              phase,
              elapsedMs,
            }),
          classifyDisclosureReply: (requestId, reply, signal) => classifyDisclosureReply(session, requestId, reply, signal),
          startRecording: async () => {
            await telnyx.calls.actions.startRecording(session.call_control_id, {
              channels: "dual", format: "mp3", recording_track: "both", max_length: session.reserved_seconds + 30,
              play_beep: false, command_id: `voice-record-${session.id}`,
            }, { timeout: 5000, maxRetries: 0 });
          },
          stopRecording: async () => {
            await telnyx.calls.actions.stopRecording(session.call_control_id, {
              command_id: `voice-record-stop-${session.id}`,
            }, { timeout: 5000, maxRetries: 0 });
          },
          hangup: async () => {
            await telnyx.calls.actions.hangup(session.call_control_id, {
              command_id: `voice-end-${session.id}`,
            });
          },
          onClosed: () => calls.delete(call),
        });
        calls.add(call);
      });
    })
    .catch(() => socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n"))
    .finally(() => {
      pendingUpgrades--;
      if (identifiedAs) connectingSessions.delete(identifiedAs);
    });
});

const probeTimer = setInterval(() => void probe(), 15000);
const maintenanceTimer = setInterval(() => void maintenance(), 15000);
const registrationHeartbeat = createRegistrationHeartbeat(appUrl, internalToken);
const registrationTimer = setInterval(() => void registrationHeartbeat.run(), 60_000);
void registrationHeartbeat.run();
void maintenance();
void probe();
server.listen(Number(process.env.PORT || 3002), "0.0.0.0", () =>
  console.log("[voice] service listening"),
);

async function shutdown() {
  if (draining) return;
  draining = true;
  clearInterval(probeTimer);
  clearInterval(maintenanceTimer);
  clearInterval(registrationTimer);
  registrationHeartbeat.stop();
  server.close();
  preparations.closeAll();
  const deadline = setTimeout(() => process.exit(1), 25000);
  await Promise.allSettled(
    Array.from(calls).map((call) => call.close("worker_shutdown", true)),
  );
  wss.close();
  if (preparations.size)
    await new Promise((resolve) => setTimeout(resolve, 15000));
  clearTimeout(deadline);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
