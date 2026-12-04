import { reconcileTenantSmsSends } from "@/lib/messaging/tenantSmsSend.server";
import { reconcileBookingSummarySends } from "@/lib/booking/summarySend.server";
import { reconcileBookingNotifications } from "@/lib/booking/notifications.server";
import { isBookingConfirmationEnabled } from "@/lib/booking/draft";
import { reconcileBookingDrafts } from "@/lib/booking/recovery.server";
import { recoverVoiceActions } from "@/lib/voice/actionRecovery.server";
import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { pilotRoutingDependencies } from "@/lib/voice/routing.server";
import { drainFallback } from "@/lib/voice/routing";
import { maintainVoicePilot } from "@/lib/voice/maintenance";
import { reconcileCallScreening } from "@/lib/call-screening/settings.server";
import { purgeExpiredVoicemailRecordsHourly } from "@/lib/voice/voicemail.server";

export const dynamic = "force-dynamic";
export async function POST(request: NextRequest) {
  const token = process.env.VOICE_INTERNAL_TOKEN || "";
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(request.headers.get("authorization") || "");
  if (
    token.length < 32 ||
    expected.length !== actual.length ||
    !timingSafeEqual(expected, actual)
  )
    return new NextResponse("Not found", { status: 404 });
  const deps = pilotRoutingDependencies();
  // Independent of voice admission health: a carrier outage must not take
  // otherwise healthy AI answering offline. Requests remain durable for retry.
  const screening = reconcileCallScreening().catch(() => {
    console.warn("[screening] Maintenance needs retry");
  });
  // Text-delivery polling makes one carrier lookup per pending message. It is
  // given a short head start so the usual order is kept, but a slow or failing
  // messaging API can no longer hold up or fail voice maintenance.
  await runSideJob("sms-receipts", SMS_RECEIPT_WAIT_MS, reconcileTenantSmsSends);
  // Removes caller details of voicemails past their 30-day retention. It
  // throttles itself to once an hour.
  await runSideJob(
    "voicemail-retention",
    VOICEMAIL_RETENTION_WAIT_MS,
    purgeExpiredVoicemailRecordsHourly,
  );
  try {
    // Only this block decides the worker's voice readiness.
    await maintainVoicePilot(deps.db, deps.telnyx, (id) =>
      drainFallback(deps, id),
    );
    if (process.env.VOICE_ACTIONS_ROLLOUT === "true")
      await recoverVoiceActions();
  } catch {
    return NextResponse.json(
      { error: "Voice maintenance needs retry" },
      { status: 503 },
    );
  }
  if (isBookingConfirmationEnabled()) {
    await runSideJob("booking", BOOKING_WAIT_MS, async () => {
      await reconcileBookingDrafts();
      await reconcileBookingNotifications();
      await reconcileBookingSummarySends();
    });
  }
  await screening;
  return NextResponse.json(
    { ok: true },
    { headers: { "Cache-Control": "no-store" } },
  );
}

// The worker allows this request 30 seconds and refuses calls after 90 seconds
// without a success. These waits keep the whole request well inside that.
const SMS_RECEIPT_WAIT_MS = 4_000;
const VOICEMAIL_RETENTION_WAIT_MS = 2_000;
const BOOKING_WAIT_MS = 10_000;

const sideJobsInFlight = new Map<string, Promise<void>>();

/**
 * Runs housekeeping that shares this heartbeat but must not affect voice
 * readiness. A failure is logged and retried on the next tick. A run that
 * outlasts its wait keeps going in the background, and no second copy starts
 * until it finishes, so a slow dependency cannot pile up overlapping runs.
 */
async function runSideJob(
  name: string,
  waitMs: number,
  job: () => Promise<void>,
): Promise<void> {
  let running = sideJobsInFlight.get(name);
  if (!running) {
    running = (async () => {
      try {
        await job();
      } catch {
        console.warn(`[maintenance] ${name} needs retry`);
      }
    })().finally(() => {
      sideJobsInFlight.delete(name);
    });
    sideJobsInFlight.set(name, running);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    running,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
}
