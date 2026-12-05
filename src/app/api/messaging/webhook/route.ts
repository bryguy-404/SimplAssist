import { withErrorReporting } from "@/lib/monitoring/withErrorReporting";
import {
  processTenantSmsInbound,
  reconcileTenantSmsReceipt,
  type TenantSmsReceipt,
} from "@/lib/messaging/tenantSmsSend.server";
import { createHash } from "node:crypto";
import { isReviewTextingHandoffPaused } from "@/lib/billing/reviewTextingHandoff.server";
import { NextRequest, NextResponse } from "next/server";
import { telnyx } from "@/lib/messaging/client";
import {
  claimMessagingWebhookEvent,
  completeMessagingWebhookEvent,
  releaseMessagingWebhookClaim,
} from "@/lib/messaging/idempotency";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { findOrCreateContact } from "@/lib/ai/contacts";
import {
  addInboundMessageOnce,
  getOrCreateConversation,
  isAiHandlingActive,
} from "@/lib/ai/conversations";
import {
  canUseFeature,
  resolveBusinessEntitlements,
} from "@/lib/billing/entitlements";
import { recordInboundMessagingUsage } from "@/lib/billing/usage";
import { processReviewTextConsent } from "@/lib/reviews/consent.server";
import { enqueueAiReplyJob } from "@/lib/messaging/aiReplyJobs.server";
import {
  canSendOutboundSmsOperationally,
  shouldAppendAiOptOut,
  type AutomatedReplyPurpose,
  type PersistedInboundContext,
} from "@/lib/messaging/aiReplyJobsReply.server";
import {
  dispatchAutomatedReply,
  requestAiReplySweep,
} from "@/lib/messaging/aiReplyJobsRunner.server";

// A photo sent with no caption arrives with empty text. Saving it blank hides
// the message from the owner's inbox and, worse, makes the model provider
// reject every later request in the thread. Save a visible marker instead.
const MEDIA_ONLY_TRANSCRIPT_TEXT = "[Photo or attachment]";

function inboundTranscriptText(text: string, mediaCount: number): string {
  if (text.trim().length > 0) return text;
  return mediaCount > 0 ? MEDIA_ONLY_TRANSCRIPT_TEXT : text;
}

interface TelnyxMessagePayload {
  id?: string;
  from?: { phone_number?: string };
  to?: Array<{ phone_number?: string }>;
  text?: string;
  media?: unknown[];
  messaging_profile_id?: string;
}

// Telnyx posts all messaging event types to this endpoint. For an inbound
// message we synchronously establish entitlement state and durably persist the
// usage + transcript before acknowledging. Known plan/manual denials are
// successful no-op automation decisions (200); indeterminate DB/persistence
// failures release the claim and return 500 so Telnyx can redeliver the lead.
async function handlePost(request: NextRequest) {
  const rawBody = await request.text();
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });

  let event: unknown;
  try {
    event = await telnyx.webhooks.unwrap(rawBody, { headers });
  } catch (error) {
    console.warn("[messaging:webhook] Signature verification failed:", error);
    return new NextResponse("Forbidden", { status: 403 });
  }

  const eventData = (
    event as {
      data?: {
        id?: string;
        event_type?: string;
        occurred_at?: string;
        payload?: unknown;
      };
    }
  ).data;
  const eventType = eventData?.event_type;
  const providerEventId = eventData?.id;

  console.log(
    `[messaging:webhook] event_type=${eventType} event_id=${providerEventId}`,
  );

  // Safety net for the scheduled sweep: any verified messaging traffic also
  // nudges interrupted AI replies along. Throttled, and never waited on.
  requestAiReplySweep();

  if (eventType === "message.sent" || eventType === "message.finalized") {
    try {
      await reconcileTenantSmsReceipt(
        eventData?.payload as TenantSmsReceipt,
        request.nextUrl.searchParams.get("smsReservation"),
      );
      return new NextResponse("OK", { status: 200 });
    } catch {
      return new NextResponse("Retry", { status: 500 });
    }
  }

  if (eventType !== "message.received") {
    console.log(`[messaging:webhook] Ignoring non-inbound event: ${eventType}`);
    return new NextResponse("OK", { status: 200 });
  }

  const eventKey = messageEventKey(providerEventId, rawBody);
  let claimToken: string | null = null;
  try {
    const claim = await claimMessagingWebhookEvent(eventKey);
    if (claim.outcome === "completed") {
      console.log(
        `[messaging:webhook] Idempotency: event ${eventKey} already completed, skipping`,
      );
      return new NextResponse("OK", { status: 200 });
    }
    if (claim.outcome === "in_progress") {
      // Do not acknowledge a duplicate while its holder is still working. If
      // that holder fails, this delivery's retry can acquire the released (or
      // stale) claim instead of silently losing the lead.
      console.warn(
        `[messaging:webhook] Event ${eventKey} is still in progress; requesting retry`,
      );
      return new NextResponse("Retry", { status: 500 });
    }
    claimToken = claim.claimToken;
  } catch (error) {
    console.error(
      `[messaging:webhook] Failed to claim event ${eventKey}:`,
      error,
    );
    return new NextResponse("Retry", { status: 500 });
  }

  if (!claimToken) {
    console.error(
      `[messaging:webhook] Claim RPC did not provide an owner token for ${eventKey}`,
    );
    return new NextResponse("Retry", { status: 500 });
  }
  const ownedClaimToken = claimToken;

  try {
    const payload = eventData?.payload as TelnyxMessagePayload | undefined;
    if (!payload) {
      console.warn("[messaging:webhook] Missing message.received payload");
      await completeMessagingWebhookEvent(eventKey, ownedClaimToken);
      return new NextResponse("OK", { status: 200 });
    }

    const from = payload.from?.phone_number;
    const to = payload.to?.[0]?.phone_number;
    const text = payload.text ?? "";
    const mediaCount = payload.media?.length ?? 0;

    if (!from || !to) {
      console.warn(
        `[messaging:webhook] Missing from or to: from=${from} to=${to}`,
      );
      await completeMessagingWebhookEvent(eventKey, ownedClaimToken);
      return new NextResponse("OK", { status: 200 });
    }

    console.log(
      `[messaging:webhook] message.received from=${from} to=${to} text.length=${text.length} media.count=${mediaCount}`,
    );

    const { data: phoneNumberRow, error: lookupError } = await supabaseAdmin
      .from("phone_numbers")
      .select("business_id")
      .eq("phone_number", to)
      .eq("is_active", true)
      .maybeSingle<{ business_id: string }>();

    if (lookupError) {
      throw new Error(
        `[messaging:webhook] Phone lookup failed for ${to}: ${lookupError.message}`,
      );
    }
    if (!phoneNumberRow) {
      // This destination is not ours. A retry cannot make the payload valid.
      console.warn(`[messaging:webhook] No active business found for to=${to}`);
      await completeMessagingWebhookEvent(eventKey, ownedClaimToken);
      return new NextResponse("OK", { status: 200 });
    }

    const businessId = phoneNumberRow.business_id;
    const entitlements = await resolveBusinessEntitlements(businessId);
    const canUseAi = canUseFeature(entitlements, "ai_sms_conversations");

    const contact = await findOrCreateContact(businessId, from, null, "sms");
    const conversation = await getOrCreateConversation(
      businessId,
      contact.id,
      "sms",
      { defaultAiHandling: canUseAi },
    );

    // These writes are independently idempotent by the same deterministic
    // key. If either succeeds and the other fails, release+retry heals the
    // missing side without double-counting or duplicating the transcript.
    await recordInboundMessagingUsage({
      businessId,
      text,
      mediaCount,
      source: "telnyx_message_received",
      providerEventId: eventKey,
      metadata: { from, to, telnyxEventId: providerEventId ?? null },
    });
    const inboundMessage = await addInboundMessageOnce(
      conversation.id,
      businessId,
      inboundTranscriptText(text, mediaCount),
      "sms",
      eventKey,
    );

    const inboundProfile = await supabaseAdmin
      .from("businesses")
      .select("telnyx_messaging_profile_id")
      .eq("id", businessId)
      .single();
    if (
      inboundProfile.error ||
      !inboundProfile.data?.telnyx_messaging_profile_id
    )
      throw new Error("Inbound SMS profile unavailable");
    const inboundState = await processTenantSmsInbound({
      businessId,
      messagingProfileId: inboundProfile.data.telnyx_messaging_profile_id,
      phone: from,
      text,
      conversationId: conversation.id,
    });
    if (
      await processReviewTextConsent({
        businessId,
        messagingProfileId: inboundProfile.data.telnyx_messaging_profile_id,
        from,
        to,
        text,
        conversationId: conversation.id,
        sourceMessageId: inboundMessage.id,
        providerMessageId:
          payload.messaging_profile_id ===
          inboundProfile.data.telnyx_messaging_profile_id
            ? payload.id
            : undefined,
        occurredAt: eventData?.occurred_at,
      })
    ) {
      await completeMessagingWebhookEvent(eventKey, ownedClaimToken);
      return new NextResponse("OK", { status: 200 });
    }
    if (inboundState.reviewHeld || inboundState.keyword || await isReviewTextingHandoffPaused(businessId)) {
      // Telnyx's configured profile handles STOP/START/HELP confirmations.
      // These controls must never enter AI processing or create a second reply.
      await completeMessagingWebhookEvent(eventKey, ownedClaimToken);
      return new NextResponse("OK", { status: 200 });
    }

    if (mediaCount === 0 && text.trim().length === 0) {
      // A blank text with no attachment has nothing to answer, and a blank
      // message cannot be sent to the model. The inbound record is durable.
      await completeMessagingWebhookEvent(eventKey, ownedClaimToken);
      return new NextResponse("OK", { status: 200 });
    }

    const automatedReplyPurpose: AutomatedReplyPurpose =
      mediaCount > 0 && text.trim().length < 5 ? "mms_fallback" : "ai_reply";
    if (
      !(await canSendOutboundSmsOperationally(
        { businessId, conversation },
        automatedReplyPurpose,
      ))
    ) {
      // The inbound usage + transcript are durable, and a known pause cannot
      // be healed by provider redelivery. Complete the claim so reactivation
      // applies only to newly delivered inbound events.
      await completeMessagingWebhookEvent(eventKey, ownedClaimToken);
      return new NextResponse("OK", { status: 200 });
    }

    if (!canUseAi) {
      console.log(
        `[messaging:webhook] Inbound message saved; AI SMS is not entitled for business ${businessId}`,
      );
      await completeMessagingWebhookEvent(eventKey, ownedClaimToken);
      return new NextResponse("OK", { status: 200 });
    }

    if (!isAiHandlingActive(conversation)) {
      console.log(
        `[messaging:webhook] Inbound message saved in Human mode for conversation ${conversation.id}`,
      );
      await completeMessagingWebhookEvent(eventKey, ownedClaimToken);
      return new NextResponse("OK", { status: 200 });
    }

    // Contact creation is not a retry-stable proxy for the first outbound
    // message: a failed attempt may have created the contact but not sent a
    // reply. Base compliance copy on the durable transcript instead.
    const appendAiOptOut = await shouldAppendAiOptOut(conversation.id);
    const context: PersistedInboundContext = {
      businessId,
      from,
      to,
      text,
      mediaCount,
      appendAiOptOut,
      sourceMessageId: inboundMessage.id,
      contact,
      conversation,
    };

    // Write down that this text is owed a reply BEFORE acknowledging it. The
    // reply itself runs after the acknowledgement, in the background; if a
    // restart, crash or error cuts it off, the sweeper finds this record and
    // finishes the reply (see aiReplyJobsRunner.server.ts).
    let replyJobId: string | null = null;
    try {
      replyJobId = await enqueueAiReplyJob({
        sourceMessageId: inboundMessage.id,
        businessId,
        conversationId: conversation.id,
        purpose: automatedReplyPurpose,
        businessNumber: to,
      });
    } catch (error) {
      // Failing to write the record must not cost the customer their reply.
      // Answer exactly as before; only the safety net is missing for this
      // one text.
      console.error(
        "[messaging:webhook] Could not record the reply job; replying without the safety net:",
        error,
      );
    }

    // The durable inbound work is complete. Mark the claim finished before
    // launching the automated reply. Should this fail, the provider is asked
    // to redeliver and the reply job above is still answered exactly once:
    // a job has a single owner, and the send key allows a single text.
    await completeMessagingWebhookEvent(eventKey, ownedClaimToken);

    dispatchAutomatedReply(context, automatedReplyPurpose, replyJobId);

    return new NextResponse("OK", { status: 200 });
  } catch (error) {
    console.error(
      `[messaging:webhook] Retryable processing failure for ${eventKey}:`,
      error,
    );
    try {
      await releaseMessagingWebhookClaim(eventKey, ownedClaimToken);
    } catch (releaseError) {
      console.error(
        `[messaging:webhook] Failed to release event ${eventKey}:`,
        releaseError,
      );
    }
    return new NextResponse("Retry", { status: 500 });
  }
}

function messageEventKey(eventId: string | undefined, rawBody: string): string {
  const stableId =
    eventId?.trim() || createHash("sha256").update(rawBody).digest("hex");
  return `telnyx:message.received:${stableId}`;
}

// Staff are emailed when this route crashes or keeps answering with a server
// error (rate-limited; see src/lib/monitoring).
export const POST = withErrorReporting("messaging/webhook", handlePost);
