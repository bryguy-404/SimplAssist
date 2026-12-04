import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { reconcilePendingBrandRegistrations } from "@/lib/onboarding/continueRegistration.server";
import { reconcilePendingCampaignStatuses } from "@/lib/messaging/registration/campaignStatusReconciler";
import { runAccountSignupAlerts } from "@/lib/account-alerts/runner.server";
import { deliverFeedbackEmail } from "@/lib/feedback/delivery.server";

export const dynamic = "force-dynamic";
export async function POST(request: NextRequest) {
  const token = process.env.VOICE_INTERNAL_TOKEN || "";
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(request.headers.get("authorization") || "");
  if (token.length < 32 || expected.length !== actual.length || !timingSafeEqual(expected, actual))
    return new NextResponse("Not found", { status: 404 });
  try {
    // Notification failures must not block carrier work.
    // Campaigns still waiting on carriers are a separate queue from pending
    // brands; a failure in one must not block the other.
    const [registration, alerts, feedback, campaigns] = await Promise.allSettled([
      reconcilePendingBrandRegistrations(), runAccountSignupAlerts(), deliverFeedbackEmail(),
      reconcilePendingCampaignStatuses(),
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
