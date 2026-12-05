import { withErrorReporting } from "@/lib/monitoring/withErrorReporting";
import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { reconcilePendingBrandRegistrations } from "@/lib/onboarding/continueRegistration.server";
import { reconcilePendingCampaignStatuses } from "@/lib/messaging/registration/campaignStatusReconciler";
import { runAccountSignupAlerts } from "@/lib/account-alerts/runner.server";
import { deliverFeedbackEmail } from "@/lib/feedback/delivery.server";
import { runTelnyxReleaseTick } from "@/lib/messaging/release/worker.server";

export const dynamic = "force-dynamic";

// The caller gives this request two minutes. The release run is only waited
// for this long; a slower run finishes in the background, and no second copy
// starts until it has finished.
const NUMBER_RELEASE_WAIT_MS = 30_000;
let numberReleaseInFlight: Promise<void> | null = null;

async function runNumberReleaseWithinWait(): Promise<void> {
  if (!numberReleaseInFlight) {
    numberReleaseInFlight = (async () => {
      try {
        await runTelnyxReleaseTick();
      } catch {
        console.warn("[telnyx-release] background run needs retry");
      }
    })().finally(() => {
      numberReleaseInFlight = null;
    });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    numberReleaseInFlight,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, NUMBER_RELEASE_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
}
async function handlePost(request: NextRequest) {
  const token = process.env.VOICE_INTERNAL_TOKEN || "";
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(request.headers.get("authorization") || "");
  if (token.length < 32 || expected.length !== actual.length || !timingSafeEqual(expected, actual))
    return new NextResponse("Not found", { status: 404 });
  try {
    // Notification failures must not block carrier work.
    // Campaigns still waiting on carriers are a separate queue from pending
    // brands; a failure in one must not block the other.
    // The phone-number release run decides for itself whether it is switched
    // on and due (at most hourly); it never affects the answer of this route
    // and cannot hold it up for more than its wait.
    const [registration, alerts, feedback, campaigns] = await Promise.allSettled([
      reconcilePendingBrandRegistrations(), runAccountSignupAlerts(), deliverFeedbackEmail(),
      reconcilePendingCampaignStatuses(), runNumberReleaseWithinWait(),
    ]);
    if (campaigns.status === "rejected") console.warn("[registration] campaign status check needs retry");
    if (feedback.status === "rejected") console.warn("[feedback] background delivery needs retry");
    if (alerts.status === "rejected") console.warn("[account-alerts] background delivery needs retry");
    if (registration.status === "rejected") throw new Error("registration_check_failed");
    const result = registration.value;
    const accountAlerts = alerts.status === "fulfilled" ? alerts.value : { error: "Account alerts need retry" };
    const alertFailure = alerts.status === "rejected" || (alerts.status === "fulfilled" && (alerts.value.retry > 0 || alerts.value.needsReview > 0));
    const campaignStatus = campaigns.status === "fulfilled" ? campaigns.value : { error: "Campaign status check needs retry" };
    const campaignFailure = campaigns.status === "rejected" || campaigns.value.failed > 0;
    return NextResponse.json({ ...result, accountAlerts, campaignStatus }, { status: result.failed || alertFailure || campaignFailure || feedback.status === "rejected" ? 503 : 200,
      headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Registration check needs retry" }, { status: 503 });
  }
}

// Staff are emailed when this route crashes or keeps answering with a server
// error (rate-limited; see src/lib/monitoring).
export const POST = withErrorReporting("internal/onboarding/reconcile", handlePost);
