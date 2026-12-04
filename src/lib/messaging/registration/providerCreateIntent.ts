import "server-only";

import { supabaseAdmin } from "@/lib/supabase/admin";
import {
  describeProviderRejection,
  isDefiniteProviderRejection,
} from "./providerRejection";
import {
  alertBlockedProviderCreate,
  alertRejectedProviderCreate,
} from "./stuckIntentAlert";

export type ProviderCreateIntentSpec =
  | {
      eventType: "messaging_profile_create_intent";
      resourceType: "messaging_profile";
    }
  | {
      eventType: "voice_application_create_intent";
      resourceType: "voice_application";
    }
  | {
      eventType: "phone_number_order_create_intent";
      resourceType: "phone_number";
    };

interface ProviderCreateIntentRow {
  id: string;
  raw_payload?: unknown;
  status?: string;
  created_at?: string | null;
}

/**
 * An unresolved intent means a prior POST may have reached Telnyx. Retrying a
 * create while the provider list is stale would risk a duplicate, so this is
 * deliberately a fail-closed support/reconciliation outcome.
 */
export class ProviderCreateReconciliationRequiredError extends Error {
  readonly code = "provider_create_reconciliation_required" as const;

  constructor(businessId: string, resourceType: string) {
    super(
      `[registration:providerCreateIntent] ${resourceType} creation for business ${businessId} has an unresolved provider attempt; reconcile it before another create`
    );
    this.name = "ProviderCreateReconciliationRequiredError";
  }
}

export async function beginProviderCreateIntent({
  businessId,
  spec,
  rawPayload,
  abandonUnresolvedAfterMs,
  abandonUnresolvedIntentId,
}: {
  businessId: string;
  spec: ProviderCreateIntentSpec;
  rawPayload?: Record<string, unknown>;
  /**
   * Pass ONLY when the caller has just completed a full provider lookup that
   * proved no resource exists for this business. An unresolved intent at
   * least this old then provably created nothing (its request ended long
   * ago and the provider list is no longer stale), so it is retired and a
   * fresh create is authorized. Without it, any unresolved intent blocks.
   */
  abandonUnresolvedAfterMs?: number;
  /**
   * When the caller's proof was about one specific intent, name it. Only that
   * intent can then be retired; any other unresolved intent blocks, however
   * old it is.
   */
  abandonUnresolvedIntentId?: string;
}): Promise<string> {
  const { data: existing, error: existingError } = await supabaseAdmin
    .from("telnyx_registration_events")
    .select("id, created_at")
    .eq("business_id", businessId)
    .eq("event_type", spec.eventType)
    .eq("status", "started")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle<ProviderCreateIntentRow>();

  if (existingError) {
    throw new Error(
      `[registration:providerCreateIntent] Could not read ${spec.resourceType} create intent for business ${businessId}: ${existingError.message}`
    );
  }
  if (existing) {
    const startedAt = Date.parse(existing.created_at ?? "");
    const proofCoversThisIntent =
      abandonUnresolvedIntentId === undefined ||
      abandonUnresolvedIntentId === existing.id;
    const clearsAt =
      abandonUnresolvedAfterMs !== undefined &&
      proofCoversThisIntent &&
      Number.isFinite(startedAt)
        ? startedAt + abandonUnresolvedAfterMs
        : null;
    if (clearsAt === null || Date.now() < clearsAt) {
      // Without this the customer sees the same generic failure on every
      // Retry and nobody at SimplAssist ever hears about it.
      await alertBlockedProviderCreate({
        businessId,
        resourceType: spec.resourceType,
        intentId: existing.id,
        clearsAt,
      });
      throw new ProviderCreateReconciliationRequiredError(
        businessId,
        spec.resourceType
      );
    }
    await abandonUnresolvedProviderCreateIntent({
      businessId,
      spec,
      intentId: existing.id,
    });
  }

  const { data: inserted, error: insertError } = await supabaseAdmin
    .from("telnyx_registration_events")
    .insert({
      business_id: businessId,
      event_type: spec.eventType,
      telnyx_resource_type: spec.resourceType,
      status: "started",
      raw_payload: { ...rawPayload, version: 1 },
    })
    .select("id")
    .single<ProviderCreateIntentRow>();

  if (insertError || !inserted) {
    throw new Error(
      `[registration:providerCreateIntent] Could not persist ${spec.resourceType} create intent for business ${businessId}: ${insertError?.message ?? "no row returned"}`
    );
  }

  // Registration claims serialize normal launches. This deterministic
  // oldest-intent check is additional defense for an overlapping stale-claim
  // takeover: only one contender is allowed to reach the provider POST.
  const { data: owner, error: ownerError } = await supabaseAdmin
    .from("telnyx_registration_events")
    .select("id")
    .eq("business_id", businessId)
    .eq("event_type", spec.eventType)
    .eq("status", "started")
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(1)
    .maybeSingle<ProviderCreateIntentRow>();

  if (ownerError || !owner) {
    throw new Error(
      `[registration:providerCreateIntent] Could not verify ${spec.resourceType} create-intent ownership for business ${businessId}: ${ownerError?.message ?? "no row returned"}`
    );
  }
  if (owner.id !== inserted.id) {
    throw new ProviderCreateReconciliationRequiredError(
      businessId,
      spec.resourceType
    );
  }

  return inserted.id;
}

export interface UnresolvedProviderCreateIntent {
  id: string;
  createdAt: string | null;
  rawPayload: unknown;
}

/**
 * The oldest unresolved intent for this business and step, or null. Read-only:
 * a caller uses it to decide which provider lookup can prove that the earlier
 * attempt created nothing, before asking beginProviderCreateIntent to retire
 * it with `abandonUnresolvedAfterMs`.
 */
export async function readUnresolvedProviderCreateIntent({
  businessId,
  spec,
}: {
  businessId: string;
  spec: ProviderCreateIntentSpec;
}): Promise<UnresolvedProviderCreateIntent | null> {
  const { data, error } = await supabaseAdmin
    .from("telnyx_registration_events")
    .select("id, created_at, raw_payload")
    .eq("business_id", businessId)
    .eq("event_type", spec.eventType)
    .eq("status", "started")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle<ProviderCreateIntentRow>();

  if (error) {
    throw new Error(
      `[registration:providerCreateIntent] Could not read unresolved ${spec.resourceType} create intent for business ${businessId}: ${error.message}`
    );
  }
  if (!data) return null;
  return {
    id: data.id,
    createdAt: data.created_at ?? null,
    rawPayload: data.raw_payload,
  };
}

/**
 * Retire one aged, unresolved intent after the caller proved provider-side
 * that it created nothing. A zero-row update means a concurrent attempt
 * already settled it; the unique index and oldest-owner check in
 * beginProviderCreateIntent still allow only one contender to proceed.
 */
async function abandonUnresolvedProviderCreateIntent({
  businessId,
  spec,
  intentId,
}: {
  businessId: string;
  spec: ProviderCreateIntentSpec;
  intentId: string;
}): Promise<void> {
  const { error } = await supabaseAdmin
    .from("telnyx_registration_events")
    .update({
      status: "abandoned",
      rejection_reason:
        "No matching Telnyx resource existed after the wait, so this attempt created nothing and a new attempt was allowed.",
    })
    .eq("id", intentId)
    .eq("business_id", businessId)
    .eq("event_type", spec.eventType)
    .eq("status", "started");

  if (error) {
    throw new Error(
      `[registration:providerCreateIntent] Could not retire stale ${spec.resourceType} create intent ${intentId} for business ${businessId}: ${error.message}`
    );
  }
}

/**
 * Call from the catch around the provider POST, then rethrow the original
 * error. When Telnyx answered with a definite refusal the create provably
 * produced nothing, so the fence is lifted and Retry can try again. Any
 * other failure is ambiguous and leaves the fence in place.
 *
 * Never throws: if the release itself cannot be saved, the fence simply
 * stays, which is the safe direction.
 */
export async function releaseProviderCreateIntentIfRejected({
  businessId,
  spec,
  intentId,
  providerError,
}: {
  businessId: string;
  spec: ProviderCreateIntentSpec;
  intentId: string;
  providerError: unknown;
}): Promise<boolean> {
  if (!isDefiniteProviderRejection(providerError)) return false;
  const reason = describeProviderRejection(providerError);

  try {
    const { data: released, error } = await supabaseAdmin
      .from("telnyx_registration_events")
      .update({ status: "rejected", rejection_reason: reason })
      .eq("id", intentId)
      .eq("business_id", businessId)
      .eq("event_type", spec.eventType)
      .eq("status", "started")
      .select("id")
      .maybeSingle<ProviderCreateIntentRow>();

    if (error) throw new Error(error.message);
    if (!released) return false;
  } catch (error) {
    console.error(
      `[registration:providerCreateIntent] Could not release rejected ${spec.resourceType} create intent ${intentId} for business ${businessId}`,
      error instanceof Error ? error.message : "unknown"
    );
    return false;
  }

  await alertRejectedProviderCreate({
    businessId,
    eventType: spec.eventType,
    resourceType: spec.resourceType,
    intentId,
    reason,
  });
  return true;
}

export async function resolveProviderCreateIntents({
  businessId,
  spec,
}: {
  businessId: string;
  spec: ProviderCreateIntentSpec;
}): Promise<void> {
  const { error } = await supabaseAdmin
    .from("telnyx_registration_events")
    .update({ status: "resolved" })
    .eq("business_id", businessId)
    .eq("event_type", spec.eventType)
    .eq("status", "started");

  if (error) {
    throw new Error(
      `[registration:providerCreateIntent] Could not resolve ${spec.resourceType} create intent for business ${businessId}: ${error.message}`
    );
  }
}

export async function resolveProviderCreateIntent({
  businessId,
  spec,
  intentId,
}: {
  businessId: string;
  spec: ProviderCreateIntentSpec;
  intentId: string;
}): Promise<void> {
  const { data: resolved, error } = await supabaseAdmin
    .from("telnyx_registration_events")
    .update({ status: "resolved" })
    .eq("id", intentId)
    .eq("business_id", businessId)
    .eq("event_type", spec.eventType)
    .eq("telnyx_resource_type", spec.resourceType)
    .eq("status", "started")
    .select("id")
    .maybeSingle<ProviderCreateIntentRow>();

  if (error) {
    throw new Error(
      `[registration:providerCreateIntent] Could not resolve exact ${spec.resourceType} create intent ${intentId} for business ${businessId}: ${error.message}`
    );
  }
  if (resolved) return;

  // A concurrent recovery may have resolved the same exact intent after our
  // read. Proceed only when a fresh read proves that id is already resolved;
  // a silent zero-row update must never let launch continue with an active or
  // missing ambiguity fence.
  const { data: existing, error: verifyError } = await supabaseAdmin
    .from("telnyx_registration_events")
    .select("id, status")
    .eq("id", intentId)
    .eq("business_id", businessId)
    .eq("event_type", spec.eventType)
    .eq("telnyx_resource_type", spec.resourceType)
    .maybeSingle<ProviderCreateIntentRow>();

  if (verifyError || existing?.status !== "resolved") {
    throw new Error(
      `[registration:providerCreateIntent] Could not verify exact ${spec.resourceType} create intent ${intentId} as resolved for business ${businessId}: ${verifyError?.message ?? "intent was not resolved"}`
    );
  }
}

/**
 * Resolve a recovered create only when the one active intent carries the
 * exact durable payload that was just proven provider-side. A phone-number
 * lookup for selection B must never clear an ambiguous order for selection A.
 */
export async function resolveProviderCreateIntentForPayload({
  businessId,
  spec,
  expectedPayload,
}: {
  businessId: string;
  spec: ProviderCreateIntentSpec;
  expectedPayload: Record<string, unknown>;
}): Promise<void> {
  const intentId = await readProviderCreateIntentForPayload({
    businessId,
    spec,
    expectedPayload,
  });
  if (!intentId) return;

  await resolveProviderCreateIntent({ businessId, spec, intentId });
}

/**
 * Validate and capture the one active intent before any recovered-resource
 * mutation. The caller resolves this exact id only after its local/provider
 * recovery work succeeds.
 */
export async function readProviderCreateIntentForPayload({
  businessId,
  spec,
  expectedPayload,
}: {
  businessId: string;
  spec: ProviderCreateIntentSpec;
  expectedPayload: Record<string, unknown>;
}): Promise<string | null> {
  const { data: existing, error: existingError } = await supabaseAdmin
    .from("telnyx_registration_events")
    .select("id, raw_payload")
    .eq("business_id", businessId)
    .eq("event_type", spec.eventType)
    .eq("telnyx_resource_type", spec.resourceType)
    .eq("status", "started")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle<ProviderCreateIntentRow>();

  if (existingError) {
    throw new Error(
      `[registration:providerCreateIntent] Could not read recoverable ${spec.resourceType} create intent for business ${businessId}: ${existingError.message}`
    );
  }
  if (!existing) return null;

  if (!payloadContains(existing.raw_payload, expectedPayload)) {
    throw new ProviderCreateReconciliationRequiredError(
      businessId,
      spec.resourceType
    );
  }

  return existing.id;
}

function payloadContains(
  rawPayload: unknown,
  expectedPayload: Record<string, unknown>
): boolean {
  if (
    !rawPayload ||
    typeof rawPayload !== "object" ||
    Array.isArray(rawPayload)
  ) {
    return false;
  }
  const payload = rawPayload as Record<string, unknown>;
  return Object.entries(expectedPayload).every(
    ([key, value]) => payload[key] === value
  );
}
