import { supabaseAdmin } from "@/lib/supabase/admin";

// Legacy bare seen-set. No webhook route uses it any more: a row written here
// is `completed` from the first instant, so a process that died mid-handler
// left the event acknowledged forever. The voice and registration webhooks
// now use claimTelnyxWebhookEvent below; the helpers stay for old callers and
// scripts only.
//
// Claim/release contract: markProcessedOnce CLAIMS the event before the
// handler runs. A caller whose processing then fails must call
// releaseProcessedEvent and return non-2xx so Telnyx's retry redelivers and
// reprocesses — otherwise the claimed row permanently dead-letters the event
// (the retry dedups to a no-op while the failure was never handled). Callers
// that swallow handler errors on purpose (real-time call-control verbs where
// a delayed retry is useless) keep the claim and ack 2xx.
export async function markProcessedOnce(eventId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("processed_webhook_events")
    .upsert(
      { event_id: eventId },
      { onConflict: "event_id", ignoreDuplicates: true }
    )
    .select();

  if (error) throw error;
  return data !== null && data.length > 0;
}

// Throw this (from any handler, any event type) to force release-claim +
// 500: durability is a property of the SIDE EFFECT, not the outer event
// type — e.g. the missed-call SMS can fail under call.answered (forwarding
// dial error), which no static event-type list covers.
export class RetryableWebhookError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RetryableWebhookError";
  }
}

// Release a legacy seen-set claim after a retryable failure (see the note at
// the top of this file: no webhook route uses the legacy pair any more).
export async function releaseProcessedEvent(eventId: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from("processed_webhook_events")
    .delete()
    .eq("event_id", eventId);

  if (error) {
    throw new Error(
      `[messaging:idempotency] Failed to release claim for event ${eventId}: ${error.message}`
    );
  }
}

export type MessagingWebhookClaim =
  | { outcome: "claimed"; claimToken: string }
  | { outcome: "in_progress" | "completed"; claimToken: null };

/**
 * Atomically claim a Telnyx messaging event.
 *
 * `completed` is safe to acknowledge. `in_progress` is deliberately different:
 * the caller must return a retryable response because the current holder could
 * still fail and release its claim.
 */
export async function claimMessagingWebhookEvent(
  eventId: string
): Promise<MessagingWebhookClaim> {
  const { data, error } = await supabaseAdmin.rpc(
    "claim_messaging_webhook_event",
    { p_event_id: eventId }
  );

  if (error) throw error;

  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== "object") {
    throw new Error(
      `[messaging:idempotency] Claim RPC returned no result for event ${eventId}.`
    );
  }

  const outcome = (row as { outcome?: unknown }).outcome;
  const token = (row as { token?: unknown }).token;

  if (outcome === "claimed" && typeof token === "string" && token !== "") {
    return { outcome, claimToken: token };
  }
  if (outcome === "in_progress" || outcome === "completed") {
    return { outcome, claimToken: null };
  }

  throw new Error(
    `[messaging:idempotency] Claim RPC returned an invalid result for event ${eventId}.`
  );
}

/** Mark a messaging event complete, but only for the process that owns it. */
export async function completeMessagingWebhookEvent(
  eventId: string,
  claimToken: string
): Promise<void> {
  const { data, error } = await supabaseAdmin.rpc(
    "complete_messaging_webhook_event",
    { p_event_id: eventId, p_claim_token: claimToken }
  );

  if (error) throw error;
  if (data !== true) {
    throw new Error(
      `[messaging:idempotency] Lost completion claim for event ${eventId}.`
    );
  }
}

/** Release a failed messaging event, but only for the process that owns it. */
export async function releaseMessagingWebhookClaim(
  eventId: string,
  claimToken: string
): Promise<void> {
  const { data, error } = await supabaseAdmin.rpc(
    "release_messaging_webhook_claim",
    { p_event_id: eventId, p_claim_token: claimToken }
  );

  if (error) throw error;
  if (data !== true) {
    throw new Error(
      `[messaging:idempotency] Lost release claim for event ${eventId}.`
    );
  }
}

export type TelnyxWebhookClaim =
  | { outcome: "claimed"; claimToken: string; reclaimed: boolean }
  | { outcome: "in_progress" | "completed"; claimToken: null };

/** The fixed wait of the original claim function (migration 031). */
export const DEFAULT_WEBHOOK_TAKEOVER_SECONDS = 120;

const CLAIM_WITHIN_FUNCTION = "claim_messaging_webhook_event_within";

/**
 * True when the database does not have the newer claim function yet (new
 * code running against a database the migration has not reached). PGRST202
 * is the API layer's "no such function"; 42883 is Postgres saying the same.
 * Nothing else counts: a timeout or a permission error must stay an error.
 */
function isMissingClaimWithinFunction(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "PGRST202" || code === "42883";
}

function readClaimRow(eventId: string, data: unknown): Record<string, unknown> {
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== "object") {
    throw new Error(
      `[messaging:idempotency] Claim RPC returned no result for event ${eventId}.`
    );
  }
  return row as Record<string, unknown>;
}

/**
 * Crash-safe claim for the voice and registration webhooks.
 *
 * Same lifecycle as the messaging webhook (claim -> handle -> complete, or
 * release on a retryable failure), with two extra facts:
 *
 * - `takeoverSeconds` is how long an unfinished claim is protected before a
 *   redelivery may take it over. Two minutes by default. Events that only
 *   record an outcome and are safe to run twice ask for a much shorter wait,
 *   because the carrier may have stopped redelivering by the two-minute mark.
 *
 * - `reclaimed` is true when this delivery took over a claim that an earlier
 *   delivery left unfinished. It comes from the claim statement itself, which
 *   decides under the row lock whether it inserted a new row or took over an
 *   old one. It is never guessed from an earlier read: a first delivery that
 *   fails and releases just as a duplicate arrives leaves the duplicate with
 *   a brand-new claim, and the duplicate must then handle the event in full.
 *   Callers use it to decide what is still safe to run: a saved voicemail or
 *   a carrier status change, yes; answering a call that started a while ago,
 *   no.
 *
 * Finish with completeMessagingWebhookEvent / releaseMessagingWebhookClaim;
 * both are generic over the event id and owner token.
 *
 * Honest limit: there is no stored payload and no sweeper. A crashed event
 * is recovered only when Telnyx redelivers it after the takeover wait.
 */
export async function claimTelnyxWebhookEvent(
  eventId: string,
  options: { takeoverSeconds?: number } = {}
): Promise<TelnyxWebhookClaim> {
  const takeoverSeconds =
    options.takeoverSeconds ?? DEFAULT_WEBHOOK_TAKEOVER_SECONDS;

  const { data, error } = await supabaseAdmin.rpc(CLAIM_WITHIN_FUNCTION, {
    p_event_id: eventId,
    p_takeover_seconds: takeoverSeconds,
  });

  if (error) {
    if (isMissingClaimWithinFunction(error)) {
      return claimTelnyxWebhookEventOnOlderDatabase(eventId);
    }
    throw error;
  }

  const row = readClaimRow(eventId, data);
  const { outcome, token, reclaimed } = row;

  if (
    outcome === "claimed" &&
    typeof token === "string" &&
    token !== "" &&
    typeof reclaimed === "boolean"
  ) {
    return { outcome, claimToken: token, reclaimed };
  }
  if (outcome === "in_progress" || outcome === "completed") {
    return { outcome, claimToken: null };
  }

  throw new Error(
    `[messaging:idempotency] Claim RPC returned an invalid result for event ${eventId}.`
  );
}

/**
 * The same claim on a database that only has the original function, which
 * always waits two minutes and does not say whether it took a claim over.
 *
 * The takeover is worked out from database timestamps on both sides of the
 * claim, never from the earlier read alone. The original function takes a
 * claim over only when it is more than two minutes old, so:
 *
 * - no unfinished claim before ours: a brand-new claim.
 * - an unfinished claim before ours, and ours was stamped two minutes or
 *   less after it: that claim cannot have been taken over, so its holder
 *   released it and ours is brand-new. (This is the release race.)
 * - ours was stamped more than two minutes after it: either a takeover, or
 *   a release by a holder that had already run for over two minutes. The two
 *   cannot be told apart here, and need not be: either way the event first
 *   arrived over two minutes ago, which is exactly what `reclaimed` tells
 *   callers. Treated as a takeover.
 */
async function claimTelnyxWebhookEventOnOlderDatabase(
  eventId: string
): Promise<TelnyxWebhookClaim> {
  const { data: before, error: beforeError } = await supabaseAdmin
    .from("processed_webhook_events")
    .select("processing_status, claimed_at")
    .eq("event_id", eventId)
    .maybeSingle();
  if (beforeError) throw beforeError;

  const prior = (before ?? null) as {
    processing_status?: unknown;
    claimed_at?: unknown;
  } | null;

  // Completed is final: release only ever deletes an in-progress row.
  if (prior?.processing_status === "completed") {
    return { outcome: "completed", claimToken: null };
  }

  const claim = await claimMessagingWebhookEvent(eventId);
  if (claim.outcome !== "claimed") return claim;

  if (prior?.processing_status !== "in_progress") {
    return { ...claim, reclaimed: false };
  }

  const priorClaimedAt =
    typeof prior.claimed_at === "string" ? Date.parse(prior.claimed_at) : NaN;

  let ownClaimedAt = NaN;
  let readFailure: unknown = null;
  try {
    const { data: after, error: afterError } = await supabaseAdmin
      .from("processed_webhook_events")
      .select("claim_token, claimed_at")
      .eq("event_id", eventId)
      .maybeSingle();
    if (afterError) {
      readFailure = afterError;
    } else {
      const own = (after ?? null) as {
        claim_token?: unknown;
        claimed_at?: unknown;
      } | null;
      if (
        own?.claim_token === claim.claimToken &&
        typeof own.claimed_at === "string"
      ) {
        ownClaimedAt = Date.parse(own.claimed_at);
      }
    }
  } catch (err) {
    readFailure = err;
  }

  if (Number.isNaN(priorClaimedAt) || Number.isNaN(ownClaimedAt)) {
    // Could not establish which it was. Do not guess: hand the claim back
    // and let the carrier deliver the event again.
    await releaseMessagingWebhookClaim(eventId, claim.claimToken).catch(
      (releaseError) => {
        console.error(
          `[messaging:idempotency] Could not release the claim for event ${eventId} after an unreadable claim:`,
          releaseError
        );
      }
    );
    throw new Error(
      `[messaging:idempotency] Could not tell a new claim from a takeover for event ${eventId}.`,
      { cause: readFailure ?? undefined }
    );
  }

  return {
    ...claim,
    reclaimed:
      ownClaimedAt - priorClaimedAt > DEFAULT_WEBHOOK_TAKEOVER_SECONDS * 1000,
  };
}
