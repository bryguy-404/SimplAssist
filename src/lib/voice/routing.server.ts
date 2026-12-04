import "server-only";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { telnyx } from "@/lib/messaging/client";
import { sendMissedCallSMS } from "@/lib/messaging/missed-call";
import { notifyVoiceLinesFull } from "./capacityAlert.server";
import {
  checkVoiceWorkerReady,
  type PilotRoutingDependencies,
} from "./routing";

export function pilotRoutingDependencies(
  options: {
    /**
     * Set only where a live incoming call is being routed. There each worker
     * probe is made for a call that is not on the worker yet, so a full
     * worker means that caller is about to be turned away. Admin pages and
     * maintenance jobs probe too and must not raise the alert.
     */
    alertWhenLinesFull?: boolean;
  } = {},
): PilotRoutingDependencies {
  const workerUrl = process.env.VOICE_SERVICE_URL || "";
  const token = process.env.VOICE_INTERNAL_TOKEN || "";
  const onLinesFull = options.alertWhenLinesFull ? notifyVoiceLinesFull : undefined;
  return {
    db: supabaseAdmin,
    telnyx,
    appUrl: process.env.NEXT_PUBLIC_APP_URL || "",
    workerUrl,
    streamSecret: process.env.VOICE_STREAM_SECRET || "",
    profile: process.env.VOICE_AUDIO_PROFILE === "pcmu8" ? "pcmu8" : "pcm16",
    workerReady: () => checkVoiceWorkerReady(workerUrl, token, false, false, onLinesFull),
    commercialWorkerReady: (naturalOpening = false) => checkVoiceWorkerReady(workerUrl, token, true, naturalOpening, onLinesFull),
    prepareWorker:
      process.env.VOICE_ACTIONS_ROLLOUT === "true"
        ? async (sessionId) => {
            const url = new URL("/prepare", workerUrl);
            if (url.protocol !== "https:" || token.length < 32)
              throw new Error("voice_preparation_configuration");
            await fetch(url, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ sessionId }),
              signal: AbortSignal.timeout(1500),
            });
          }
        : undefined,
    sendFallback: async (session, claim) => {
      await sendMissedCallSMS(
        session.caller_phone,
        session.business_id,
        session.call_session_id,
        { claim, sourceCallControlId: session.call_control_id, inboxOrigin: session.outcome === "caller_abandoned" ? "missed" : "unknown" },
      );
    },
  };
}
