import { withErrorReporting } from "@/lib/monitoring/withErrorReporting";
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
import { healUnrecordedVoiceRenewalPayments } from "@/lib/voice/renewalPaymentHeal.server";
import { retryGoogleCalendarReconnectNotices } from "@/lib/google/reconnectNotice.server";
import { sweepAiReplyJobs } from "@/lib/messaging/aiReplyJobsRunner.server";
import { sweepUnpaidChatOnlyAttempts } from "@/lib/stripe/chatOnlyAttemptRetirement.server";

export const dynamic = "force-dynamic";
async function handlePost(request: NextRequest) {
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
  // Finishes AI text replies that a restart or crash interrupted. Runs before
  // the voice block so a voice problem can never stop replies being recovered.
  // Only replies between two and fifteen minutes late are picked up, so a
  // run that outlasts its wait simply finishes in the background.
  await runSideJob("ai-reply-jobs", AI_REPLY_SWEEP_WAIT_MS, async () => {
    await sweepAiReplyJobs();
  });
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
  // All three throttle themselves to one real run every ten minutes and are only
  // given a moment here; a run that needs longer finishes in the background.
  // Placed last so they can never delay the voice work above.
  //
  // Re-syncs a Pro account when Stripe says its month is paid but the
  // "payment succeeded" message never reached us, so answering is not paused.
  await runSideJob(
    "voice-renewal-heal",
    SELF_THROTTLED_WAIT_MS,
    healUnrecordedVoiceRenewalPayments,
  );
  // Re-sends an owner's "reconnect Google Calendar" email that failed.
  await runSideJob(
    "calendar-reconnect-notices",
    SELF_THROTTLED_WAIT_MS,
    retryGoogleCalendarReconnectNotices,
  );
  // Closes a Chat Only signup whose first payment never went through, so the
  // customer can start over without contacting support.
  await runSideJob(
    "chat-only-unpaid-attempts",
    SELF_THROTTLED_WAIT_MS,
    sweepUnpaidChatOnlyAttempts,
  );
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
const AI_REPLY_SWEEP_WAIT_MS = 1_000;
const BOOKING_WAIT_MS = 10_000;
const SELF_THROTTLED_WAIT_MS = 500;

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

// Staff are emailed when this route crashes or keeps answering with a server
// error (rate-limited; see src/lib/monitoring).
export const POST = withErrorReporting("internal/voice/maintenance", handlePost);
