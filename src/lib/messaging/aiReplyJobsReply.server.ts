import "server-only";
import { sendTenantSms } from "@/lib/messaging/tenantSmsSend.server";
import { isBookingConfirmationEnabled } from "@/lib/booking/draft";
import {
  claimBookingSummarySend,
  recordBookingSummaryAcceptance,
  markBookingSummaryUncertain,
  finalizeBookingSummarySend,
  type BookingSummarySend,
} from "@/lib/booking/summarySend.server";
import { getOutboundSendContext } from "@/lib/messaging/lookup";
import {
  insertPausedSystemMessageIfNeeded,
  type PausedReason,
} from "@/lib/messaging/pausedNotice";
import {
  isOutboundSmsOperationalBlockReason,
  resolveOutboundSmsOperationalAccess,
  type OutboundSmsPurpose,
} from "@/lib/messaging/outboundSmsOperational.server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import {
  AIProcessingBlockedError,
  processIncomingMessageDetailed,
} from "@/lib/ai/engine";
import { finalizeGoalLinkEvent } from "@/lib/ai/goalEvents";
import { recordKnowledgeGap } from "@/lib/ai/knowledgeGaps";
import {
  addMessage,
  getConversationAiState,
  isAiHandlingActive,
} from "@/lib/ai/conversations";
import {
  canUseFeature,
  resolveBusinessEntitlements,
} from "@/lib/billing/entitlements";
import type { Contact, Conversation, SmsBlockReason } from "@/types/database";
import {
  preflightOutboundSms,
  recordOutboundSmsUsage,
  type UsageBlockReason,
} from "@/lib/billing/usage";
import { buildAiConversationSourceKey } from "@/lib/metrics/sourceKeys.server";
import { recordBusinessMetricEventBestEffort } from "@/lib/metrics/recording.server";

/**
 * The automated reply to one inbound customer text: the AI answer, or the
 * short "I can't process images" note for a photo sent without a caption.
 *
 * This used to live inside the inbound text webhook. It moved here unchanged
 * so the sweeper that finishes interrupted replies runs exactly the same
 * checks and the same send as the webhook does. Each function now also
 * returns a short code saying how the reply was settled, for the job record.
 */

export type AutomatedReplyPurpose = Extract<
  OutboundSmsPurpose,
  "ai_reply" | "mms_fallback"
>;

export const MMS_FALLBACK_MESSAGE =
  "I can't process images yet — please describe what you need in text and I'll help.";

export interface PersistedInboundContext {
  businessId: string;
  /** The customer's number. */
  from: string;
  /** The business's SimplAssist number the customer texted. */
  to: string;
  text: string;
  mediaCount: number;
  appendAiOptOut: boolean;
  sourceMessageId: string;
  contact: Contact;
  conversation: Conversation;
  /**
   * Set when a reply is being finished late by the sweeper. The customer has
   * already waited, so the business's "wait before replying" setting is not
   * added on top.
   */
  skipResponseDelay?: boolean;
  /**
   * Called once, just before the text is handed to the phone provider, with
   * the send key about to be used. Whoever tracks this reply uses it for a
   * last look and may stop the reply by throwing AutomatedReplyHalted.
   */
  beforeSend?: (sendKey: string) => Promise<void>;
}

/**
 * Thrown to stop a reply for a known reason instead of an unexpected error.
 *   done      - settled, nothing (more) to send
 *   failed    - a reply was wanted and cannot be made
 *   defer     - an earlier send has no known result yet; look again shortly
 *   abandoned - another worker has taken this reply over
 * The code is a short label, never message text.
 */
export class AutomatedReplyHalted extends Error {
  constructor(
    public readonly kind: "done" | "failed" | "defer" | "abandoned",
    public readonly code: string,
  ) {
    super(`Automated reply stopped: ${code}`);
    this.name = "AutomatedReplyHalted";
  }
}

/** The idempotency key of the one send allowed for this inbound text. */
export function automatedReplySendKey(
  purpose: AutomatedReplyPurpose,
  sourceMessageId: string,
): string {
  return purpose === "mms_fallback"
    ? `mms-fallback:${sourceMessageId}`
    : `ai-reply:${sourceMessageId}`;
}

/** The idempotency key of the one send allowed for a booking read-back. */
export function bookingSummarySendKey(
  draftId: string,
  revision: number,
): string {
  return `booking-summary:${draftId}:${revision}`;
}

const BOOKING_SUMMARY_SEND_KEY =
  /^booking-summary:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-9]\d{0,8})$/i;

export function parseBookingSummarySendKey(
  sendKey: string,
): { draftId: string; revision: number } | null {
  const match = BOOKING_SUMMARY_SEND_KEY.exec(sendKey);
  return match ? { draftId: match[1], revision: Number(match[2]) } : null;
}

/**
 * Where a booking read-back that was claimed earlier really stands:
 *   sent        - the phone provider accepted it; its bookkeeping is complete
 *                 (finished here if an interruption had left it half done)
 *   unconfirmed - handed to the provider, result not known yet
 *   refused     - the provider definitely refused it, or it was given up
 *   never_sent  - claimed but never handed to the provider
 */
export type ClaimedBookingSummaryState =
  | "sent"
  | "unconfirmed"
  | "refused"
  | "never_sent";

/**
 * Work out, from the send record, what happened to a read-back whose claim
 * already exists, and finish its bookkeeping when the provider accepted it.
 *
 * Why this exists: the claim row is written before the send. If the server
 * stops between the provider accepting the text and the claim being marked
 * accepted, the claim stays "submitting" for good: the read-back the customer
 * received is missing from the conversation and the booking can never be
 * confirmed. The send record (tenant_sms_sends) knows the truth, so the claim
 * is brought in line with it here. Nothing is sent by this function.
 */
export async function settleClaimedBookingSummary(
  businessId: string,
  record: BookingSummarySend,
): Promise<ClaimedBookingSummaryState> {
  if (record.status === "accepted") {
    await finalizeBookingSummarySend(record);
    return "sent";
  }

  const send = await supabaseAdmin
    .from("tenant_sms_sends")
    .select("status,provider_message_id,created_at")
    .eq("business_id", businessId)
    .eq(
      "idempotency_key",
      bookingSummarySendKey(record.draft_id, record.revision),
    )
    .maybeSingle<{
      status: "submitting" | "accepted" | "uncertain" | "not_sent";
      provider_message_id: string | null;
      created_at: string;
    }>();
  if (send.error) throw new Error("booking_summary_send_lookup_failed");

  if (!send.data) {
    // No send record means the provider was never contacted for it.
    return record.status === "failed" ? "refused" : "never_sent";
  }
  if (send.data.status === "not_sent") return "refused";
  if (send.data.status !== "accepted" || !send.data.provider_message_id) {
    return "unconfirmed";
  }

  const accepted = await markClaimedBookingSummaryAccepted(
    record,
    send.data.provider_message_id,
    send.data.created_at,
  );
  await finalizeBookingSummarySend(accepted);
  return "sent";
}

/** Same as settleClaimedBookingSummary, starting from the read-back's send key. */
export async function settleBookingSummaryForSendKey(
  businessId: string,
  sendKey: string,
): Promise<ClaimedBookingSummaryState | "unknown"> {
  const parsed = parseBookingSummarySendKey(sendKey);
  if (!parsed) return "unknown";
  const claim = await supabaseAdmin
    .from("booking_summary_sends")
    .select("*")
    .eq("draft_id", parsed.draftId)
    .eq("business_id", businessId)
    .maybeSingle<BookingSummarySend>();
  if (claim.error) throw new Error("booking_summary_claim_lookup_failed");
  if (!claim.data || claim.data.revision !== parsed.revision) return "unknown";
  return settleClaimedBookingSummary(businessId, claim.data);
}

/**
 * Mark a claim accepted when the send record proves the provider accepted
 * the read-back. Unlike recordBookingSummaryAcceptance this also repairs a
 * claim that was left "uncertain".
 */
async function markClaimedBookingSummaryAccepted(
  record: BookingSummarySend,
  providerMessageId: string,
  acceptedAt: string,
): Promise<BookingSummarySend> {
  const saved = await supabaseAdmin
    .from("booking_summary_sends")
    .update({
      status: "accepted",
      provider_message_id: providerMessageId,
      accepted_at: acceptedAt,
    })
    .eq("draft_id", record.draft_id)
    .eq("business_id", record.business_id)
    .in("status", ["submitting", "uncertain"]);
  if (saved.error) throw new Error("booking_summary_acceptance_not_saved");
  return {
    ...record,
    status: "accepted",
    provider_message_id: providerMessageId,
    accepted_at: acceptedAt,
  };
}

export async function sendFallbackReply(
  context: PersistedInboundContext,
): Promise<string> {
  if (!(await canStillSendAutomatedReply(context, "mms_fallback")))
    return "no_longer_allowed";

  const fallbackReply = context.appendAiOptOut
    ? `${MMS_FALLBACK_MESSAGE}\n\nReply STOP to opt out.`
    : MMS_FALLBACK_MESSAGE;

  const sendContext = await getOutboundSendContext(context.to);
  assertSendContextBusiness(sendContext.businessId, context.businessId);

  if (!sendContext.smsReady) {
    console.warn(
      `[messaging:webhook] MMS fallback blocked: reason=${sendContext.blockReason} campaign_status=${sendContext.campaignStatus} assignment_status=${sendContext.assignmentStatus} for business ${context.businessId}`,
    );
    await insertPausedSystemMessageIfNeeded({
      conversationId: context.conversation.id,
      businessId: context.businessId,
      channel: "sms",
      context: "mms_fallback",
      reason: toPausedReason(sendContext.blockReason),
    });
    return "blocked_sms_not_ready";
  }

  const usage = await preflightOutboundSms({
    businessId: context.businessId,
    text: fallbackReply,
    purpose: "mms_fallback",
  });
  if (!usage.allowed) {
    console.warn(
      `[messaging:webhook] MMS fallback blocked by usage gate: reason=${usage.reason} for business ${context.businessId}`,
    );
    await insertPausedSystemMessageIfNeeded({
      conversationId: context.conversation.id,
      businessId: context.businessId,
      channel: "sms",
      context: "mms_fallback",
      reason: usageToPausedReason(usage.reason),
    });
    return "blocked_usage";
  }

  if (!sendContext.messagingProfileId) {
    throw new Error(
      `[messaging:webhook] Missing messaging profile for ${context.to}`,
    );
  }

  const sendKey = automatedReplySendKey(
    "mms_fallback",
    context.sourceMessageId,
  );
  // Before the last permission check, so that check stays the final thing
  // read before the text is handed over.
  await context.beforeSend?.(sendKey);

  // Human takeover or a downgrade may have happened while preflight ran.
  if (!(await canStillSendAutomatedReply(context, "mms_fallback")))
    return "no_longer_allowed";

  const result = await sendTenantSms({
    businessId: context.businessId,
    from: context.to,
    to: context.from,
    text: fallbackReply,
    messagingProfileId: sendContext.messagingProfileId,
    purpose: "mms_fallback",
    idempotencyKey: sendKey,
    conversationId: context.conversation.id,
  });
  if (result.replayed) return "send_replayed";
  await addMessage(
    context.conversation.id,
    context.businessId,
    "assistant",
    fallbackReply,
    "sms",
  );
  await recordOutboundSmsUsage({
    businessId: context.businessId,
    text: fallbackReply,
    source: "mms_fallback",
    providerMessageId: result.data?.id ?? null,
    idempotencyKey: result.data?.id
      ? `outbound:mms_fallback:${result.data.id}`
      : undefined,
    metadata: { from: context.to, to: context.from },
  });
  return "sent";
}

export async function processAndReply(
  context: PersistedInboundContext,
): Promise<string> {
  const sendContext = await getOutboundSendContext(context.to);
  assertSendContextBusiness(sendContext.businessId, context.businessId);

  if (!sendContext.smsReady) {
    console.warn(
      `[messaging:webhook] AI reply blocked: reason=${sendContext.blockReason} campaign_status=${sendContext.campaignStatus} assignment_status=${sendContext.assignmentStatus} for business ${context.businessId}`,
    );
    await insertPausedSystemMessageIfNeeded({
      conversationId: context.conversation.id,
      businessId: context.businessId,
      channel: "sms",
      context: "ai_reply",
      reason: toPausedReason(sendContext.blockReason),
    });
    return "blocked_sms_not_ready";
  }

  if (!sendContext.messagingProfileId) {
    throw new Error(
      `[messaging:webhook] Missing messaging profile for ${context.to}`,
    );
  }

  console.log(
    `[messaging:webhook] Generating AI reply (appendOptOut=${context.appendAiOptOut})`,
  );
  let aiResult;
  try {
    const liveReview = isBookingConfirmationEnabled()
      ? await supabaseAdmin.rpc("has_live_booking_review", {
          p_business_id: context.businessId,
          p_caller: context.from,
        })
      : { data: false, error: null };
    if (liveReview.error) throw new Error("booking_review_lookup_failed");
    aiResult = liveReview.data
      ? {
          text: "Please tell the assistant on your call what needs correcting, so we can review the latest details together.",
          actions: [],
          knowledgeGapDetected: false,
          sourceMessageId: context.sourceMessageId,
          bookingReview: undefined,
        }
      : await processIncomingMessageDetailed(
          context.businessId,
          context.from,
          null,
          context.text,
          "sms",
          null,
          {
            persistCustomer: false,
            persistAssistant: false,
            sourceMessageId: context.sourceMessageId,
            contact: context.contact,
            conversation: context.conversation,
          },
        );
  } catch (error) {
    if (!isOperationalAiProcessingBlock(error)) throw error;

    console.warn(
      `[messaging:webhook] AI reply suppressed by AI engine operational control: reason=${error.reason} for business ${context.businessId}`,
    );
    await insertPausedSystemMessageIfNeeded({
      conversationId: context.conversation.id,
      businessId: context.businessId,
      channel: "sms",
      context: "ai_reply",
      reason: error.reason,
    });
    return `blocked_${error.reason}`;
  }

  if (!context.skipResponseDelay) {
    const { data: aiSettings, error: settingsError } = await supabaseAdmin
      .from("ai_settings")
      .select("sms_response_delay_seconds")
      .eq("business_id", context.businessId)
      .maybeSingle<{ sms_response_delay_seconds: number }>();
    if (settingsError) {
      throw new Error(
        `[messaging:webhook] AI delay lookup failed: ${settingsError.message}`,
      );
    }

    const delayMs = (aiSettings?.sms_response_delay_seconds ?? 0) * 1000;
    if (delayMs > 0) {
      console.log(`[messaging:webhook] Applying delay: ${delayMs}ms`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  // Re-read both billing and takeover state immediately before billing/send.
  // This prevents a delayed AI response from racing a downgrade or a human
  // agent who took control while Anthropic was working.
  if (!(await canStillSendAutomatedReply(context, "ai_reply")))
    return "no_longer_allowed";

  const finalReply = context.appendAiOptOut
    ? `${aiResult.text}\n\nReply STOP to opt out.`
    : aiResult.text;
  const usage = await preflightOutboundSms({
    businessId: context.businessId,
    text: finalReply,
    purpose: "ai_reply",
  });
  if (!usage.allowed) {
    console.warn(
      `[messaging:webhook] AI reply blocked by usage gate: reason=${usage.reason} for business ${context.businessId}`,
    );
    await insertPausedSystemMessageIfNeeded({
      conversationId: context.conversation.id,
      businessId: context.businessId,
      channel: "sms",
      context: "ai_reply",
      reason: usageToPausedReason(usage.reason),
    });
    return "blocked_usage";
  }

  // Before the last permission check, so that check stays the final thing
  // read before the text is handed over.
  await context.beforeSend?.(
    aiResult.bookingReview
      ? bookingSummarySendKey(
          aiResult.bookingReview.draftId,
          aiResult.bookingReview.revision,
        )
      : automatedReplySendKey("ai_reply", context.sourceMessageId),
  );

  if (!(await canStillSendAutomatedReply(context, "ai_reply")))
    return "no_longer_allowed";

  // A booking read-back has a durable claim before the provider boundary.
  // Unknown acceptance is never retried as another send.
  const summaryClaim = aiResult.bookingReview
    ? await claimBookingSummarySend({
        businessId: context.businessId,
        draftId: aiResult.bookingReview.draftId,
        revision: aiResult.bookingReview.revision,
        sender: context.to,
        destination: context.from,
        content: finalReply,
      })
    : null;
  // The text that goes out and is recorded. For a read-back claimed earlier
  // it is the claimed text, which can no longer change.
  let replyText = finalReply;
  let resumedSummary = false;
  if (summaryClaim && !summaryClaim.send) {
    // This read-back was claimed before (an earlier try for this text, or an
    // earlier text). What happens next depends on what became of it.
    const state = await settleClaimedBookingSummary(
      context.businessId,
      summaryClaim.record,
    );
    if (state === "sent") return "booking_summary_already_sent";
    if (state === "unconfirmed") {
      throw new AutomatedReplyHalted("defer", "send_unconfirmed");
    }
    if (state === "refused") {
      throw new AutomatedReplyHalted("failed", "booking_summary_not_sent");
    }
    // Claimed, but the provider was never contacted (the earlier try stopped
    // or was refused before that). Send it now under the same key, which
    // still allows exactly one request to the provider.
    replyText = summaryClaim.record.content;
    resumedSummary = true;
  }
  let result;
  let summaryMessage: { id: string } | null = null;
  try {
    result = await sendTenantSms({
      businessId: context.businessId,
      from: context.to,
      to: context.from,
      text: replyText,
      messagingProfileId: sendContext.messagingProfileId!,
      purpose: "ai_reply",
      conversationId: context.conversation.id,
      idempotencyKey: summaryClaim
        ? `booking-summary:${summaryClaim.record.draft_id}:${summaryClaim.record.revision}`
        : automatedReplySendKey("ai_reply", context.sourceMessageId),
    });
    if (result.replayed && !summaryClaim) return "send_replayed";
    if (summaryClaim) {
      if (!result.data?.id)
        throw new Error("booking_summary_acceptance_unknown");
      const acceptedAt = new Date().toISOString();
      const accepted = resumedSummary
        ? await markClaimedBookingSummaryAccepted(
            summaryClaim.record,
            result.data.id,
            acceptedAt,
          )
        : await recordBookingSummaryAcceptance(
            summaryClaim.record,
            result.data.id,
            acceptedAt,
          );
      summaryMessage = await finalizeBookingSummarySend(accepted);
    }
  } catch (error) {
    if (summaryClaim) await markBookingSummaryUncertain(summaryClaim.record);
    throw error;
  }
  const occurredAt = new Date();
  try {
    recordBusinessMetricEventBestEffort({
      businessId: context.businessId,
      metricKey: "ai_conversation_engaged",
      quantity: 1,
      occurredAt,
      sourceKey: buildAiConversationSourceKey(
        context.conversation.id,
        occurredAt,
      ),
      origin: null,
    });
  } catch {
    console.error("[messaging:webhook] Metric recording failed:", {
      businessId: context.businessId,
      metricKey: "ai_conversation_engaged",
    });
  }
  const assistantMessage =
    summaryMessage ??
    (await addMessage(
      context.conversation.id,
      context.businessId,
      "assistant",
      replyText,
      "sms",
    ));
  for (const action of aiResult.actions ?? []) {
    try {
      await finalizeGoalLinkEvent({
        businessId: context.businessId,
        action,
        assistantMessageId: assistantMessage.id,
        occurredAt,
      });
    } catch (error) {
      console.error(
        "[messaging:webhook] Goal event finalization failed:",
        {
          businessId: context.businessId,
          conversationId: context.conversation.id,
          sourceMessageId: action.sourceMessageId,
          assistantMessageId: assistantMessage.id,
        },
        error,
      );
    }
  }
  if (!summaryClaim)
    await recordOutboundSmsUsage({
      businessId: context.businessId,
      text: replyText,
      source: "ai_reply",
      providerMessageId: result.data?.id ?? null,
      idempotencyKey: result.data?.id
        ? `outbound:ai_reply:${result.data.id}`
        : undefined,
      metadata: { from: context.to, to: context.from },
    });
  if (aiResult.knowledgeGapDetected && aiResult.sourceMessageId) {
    const sourceMessageId = aiResult.sourceMessageId;
    try {
      await recordKnowledgeGap({
        businessId: context.businessId,
        sourceMessageId,
        aiResponseText: replyText,
      });
    } catch (error) {
      console.error(
        "[messaging:webhook] Knowledge gap capture failed:",
        { businessId: context.businessId, sourceMessageId },
        error,
      );
    }
  }
  return "sent";
}

export async function shouldAppendAiOptOut(
  conversationId: string,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("messages")
    .select("id")
    .eq("conversation_id", conversationId)
    .eq("role", "assistant")
    .eq("channel", "sms")
    .limit(1)
    .maybeSingle<{ id: string }>();

  if (error) {
    throw new Error(
      `[messaging:webhook] Failed to determine prior SMS replies for conversation ${conversationId}: ${error.message}`,
    );
  }
  return !data;
}

export async function canStillSendAutomatedReply(
  context: Pick<PersistedInboundContext, "businessId" | "conversation">,
  purpose: AutomatedReplyPurpose,
): Promise<boolean> {
  const [entitlements, conversation] = await Promise.all([
    resolveBusinessEntitlements(context.businessId),
    getConversationAiState(context.conversation.id),
  ]);
  if (
    !canUseFeature(entitlements, "ai_sms_conversations") ||
    !isAiHandlingActive(conversation)
  ) {
    return false;
  }

  // Keep the uncached operational resolver as the final await in this
  // decision. On the pre-send call, this preserves Diff 3A's narrowest
  // possible state-read-to-Telnyx race window. Resolver uncertainty throws so
  // the background path fails closed rather than treating it as allowed.
  return canSendOutboundSmsOperationally(context, purpose);
}

function isOperationalAiProcessingBlock(
  error: unknown,
): error is AIProcessingBlockedError & {
  reason: Extract<
    PausedReason,
    "account_suspended" | "texting_paused" | "ai_replies_paused"
  >;
} {
  return (
    error instanceof AIProcessingBlockedError &&
    (error.reason === "account_suspended" ||
      error.reason === "texting_paused" ||
      error.reason === "ai_replies_paused")
  );
}

export async function canSendOutboundSmsOperationally(
  context: Pick<PersistedInboundContext, "businessId" | "conversation">,
  purpose: AutomatedReplyPurpose,
): Promise<boolean> {
  const access = await resolveOutboundSmsOperationalAccess(
    context.businessId,
    purpose,
  );
  if (access.allowed) return true;

  console.warn(
    `[messaging:webhook] ${purpose} blocked by operational controls: reason=${access.reason} for business ${context.businessId}`,
  );
  await insertPausedSystemMessageIfNeeded({
    conversationId: context.conversation.id,
    businessId: context.businessId,
    channel: "sms",
    context: purpose,
    reason: access.reason,
  });
  return false;
}

function assertSendContextBusiness(
  resolvedBusinessId: string,
  expectedBusinessId: string,
): void {
  if (resolvedBusinessId !== expectedBusinessId) {
    throw new Error(
      `[messaging:webhook] Outbound number resolved to business ${resolvedBusinessId}, expected ${expectedBusinessId}.`,
    );
  }
}

function toPausedReason(
  reason: SmsBlockReason | null,
): "campaign_not_approved" | "assignment_pending" | "assignment_failed" {
  if (reason === "assignment_failed") return "assignment_failed";
  if (reason === "assignment_pending") return "assignment_pending";
  return "campaign_not_approved";
}

function usageToPausedReason(reason: UsageBlockReason): PausedReason {
  if (isOutboundSmsOperationalBlockReason(reason)) return reason;
  if (reason === "usage_limit_reached") return "usage_limit_reached";
  if (reason === "telnyx_submission_disabled") {
    return "submission_disabled";
  }
  return "billing_paused";
}
