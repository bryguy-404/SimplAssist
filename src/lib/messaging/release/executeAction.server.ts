import "server-only";

import { supabaseAdmin } from "@/lib/supabase/admin";
import {
  deactivateTelnyxCampaign,
  deleteTelnyxMessagingProfile,
  deleteTelnyxVoiceApplication,
  releaseTelnyxPhoneNumber,
  TelnyxRemoteMutationAuthorizationError,
  unassignTelnyxPhoneNumberCampaign,
  type TelnyxRemoteMutationScope,
} from "@/lib/messaging/telnyxDestructive";
import { MAX_ACTION_ATTEMPTS, releaseRuntimeGate } from "./config";
import {
  ownsCampaign,
  ownsNamedResource,
  ownsPhoneNumber,
  readCampaign,
  readMessagingProfile,
  readNumberAssignment,
  readPhoneNumber,
  readVoiceApplication,
} from "./telnyxRead.server";
import type { ClaimedReleaseAction, ReleaseActionResult } from "./types";

/**
 * Performs exactly one claimed release action at Telnyx.
 *
 * Order of every action. Nothing is sent to Telnyx before step 5:
 *   1. Has a call to Telnyx ever been started for this step before?
 *   2. Look the resource up (read-only). A resource that no longer carries
 *      this business's stamp is never touched. "Not found" counts as done
 *      only when an earlier call was started and its outcome was unknown;
 *      on a first attempt it is parked for staff instead, because a wrong
 *      API key or a Telnyx incident also answers "not found".
 *   3. The caller's live check outside the database (Stripe), read fresh.
 *   4. The database's final check, last of all: one transaction under the
 *      business row lock that re-checks the release, enforces the daily cap
 *      and records that a call is about to start.
 *   5. The guarded wrapper in telnyxDestructive.ts, whose authorization gate
 *      repeats the database check twice more and refuses a step that was not
 *      recorded in step 4.
 *
 * A provider result (done, unknown, not ours) is recorded here with
 * finish_telnyx_release_action. When a check says "not now" or "stop", the
 * step is returned still reserved and unrecorded ("stopped" / "refused"), and
 * the worker decides whether to wait, undo the release or park it.
 *
 * Only short codes are stored. Provider payloads and messages are never
 * written to the database: the release event log must stay free of
 * personal data.
 */

const HOUR_MS = 3_600_000;

type Finish = "succeeded" | "retryable" | "blocked";

async function finish(
  action: ClaimedReleaseAction,
  outcome: Finish,
  code: string,
  retryAt?: Date
): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "finish_telnyx_release_action",
      {
        p_action_id: action.id,
        p_lease_token: action.leaseToken,
        p_outcome: outcome,
        p_provider_confirmation_code: outcome === "succeeded" ? code : null,
        p_error_code: outcome === "succeeded" ? null : code,
        p_error_message: null,
        p_retry_at: outcome === "retryable" ? retryAt!.toISOString() : null,
      }
    );
    return !error && data === true;
  } catch {
    return false;
  }
}

async function succeed(
  action: ClaimedReleaseAction,
  code: string
): Promise<ReleaseActionResult> {
  if (await finish(action, "succeeded", code)) {
    return { status: "succeeded", code };
  }
  // The provider step is done but could not be recorded (or the local row no
  // longer matched). The database has parked it or will hand it out again;
  // the next attempt finds the resource already gone. Staff are told.
  return { status: "blocked", code: "result_not_recorded" };
}

async function block(
  action: ClaimedReleaseAction,
  code: string
): Promise<ReleaseActionResult> {
  await finish(action, "blocked", code);
  return { status: "blocked", code };
}

/** True only while this worker still holds the action's reservation. */
async function stillHoldsLease(action: ClaimedReleaseAction): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("telnyx_resource_release_actions")
    .select("id")
    .eq("id", action.id)
    .eq("state", "leased")
    .eq("lease_token", action.leaseToken)
    .maybeSingle();
  if (error) throw new Error("release_lease_check_failed");
  return Boolean(data);
}

/**
 * How many times a call to Telnyx was started for this step before now.
 * null when the answer could not be read.
 */
async function earlierProviderCalls(
  action: ClaimedReleaseAction
): Promise<number | null> {
  try {
    const { data, error } = await supabaseAdmin
      .from("telnyx_release_automation_provider_calls")
      .select("call_count")
      .eq("action_id", action.id)
      .maybeSingle();
    if (error) return null;
    if (!data) return 0;
    return typeof data.call_count === "number" && data.call_count > 0
      ? data.call_count
      : null;
  } catch {
    return null;
  }
}

type FinalCheck =
  | { go: true; providerAttempts: number }
  | { go: false; reason: string };

/** Step 4: the database's final check, which also records the call. */
async function beginProviderCall(
  action: ClaimedReleaseAction
): Promise<FinalCheck> {
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "begin_telnyx_release_provider_call",
      {
        p_business_id: action.businessId,
        p_run_id: action.runId,
        p_action_id: action.id,
        p_lease_token: action.leaseToken,
      }
    );
    if (error || !data || typeof data !== "object" || Array.isArray(data)) {
      return { go: false, reason: "check_unavailable" };
    }
    const row = data as Record<string, unknown>;
    if (
      row.go === true &&
      typeof row.provider_attempts === "number" &&
      row.provider_attempts >= 1
    ) {
      return { go: true, providerAttempts: row.provider_attempts };
    }
    return {
      go: false,
      reason:
        row.go === false &&
        typeof row.reason === "string" &&
        /^[a-z0-9_]{1,96}$/.test(row.reason)
          ? row.reason
          : "check_unavailable",
    };
  } catch {
    return { go: false, reason: "check_unavailable" };
  }
}

/** Takes the record of step 4 back after a refusal: nothing was sent. */
async function revokeProviderCall(action: ClaimedReleaseAction): Promise<void> {
  try {
    await supabaseAdmin.rpc("revoke_telnyx_release_provider_call", {
      p_action_id: action.id,
      p_lease_token: action.leaseToken,
    });
  } catch {
    // The record stays: the release is then treated as possibly sent, which
    // is the safe side.
  }
}

/**
 * proceed: it exists and carries this business's stamp.
 * done:    Telnyx itself shows the end state (a positive answer).
 * missing: Telnyx answered "not found".
 * not_ours: it exists but is not stamped as this business's.
 */
type Preflight = "proceed" | "done" | "missing" | "not_ours";

async function preflight(action: ClaimedReleaseAction): Promise<Preflight> {
  const { businessId, providerId } = action;
  switch (action.resourceType) {
    case "phone_number_assignment": {
      if (!action.canonicalE164 || !action.expectedParentCampaignId) {
        return "not_ours";
      }
      const read = await readNumberAssignment(action.canonicalE164);
      if (!read.found || read.campaignIds.length === 0) {
        // "No assignment" is only believed when the number itself can be
        // read and is stamped as this business's.
        const phone = await readPhoneNumber(providerId);
        return ownsPhoneNumber(phone, {
          providerId,
          e164: action.canonicalE164,
          businessId,
        })
          ? "done"
          : "missing";
      }
      const expected = action.expectedParentCampaignId.toUpperCase();
      return read.phoneNumber === action.canonicalE164 &&
        read.campaignIds.some((id) => id.toUpperCase() === expected)
        ? "proceed"
        : "not_ours";
    }
    case "phone_number": {
      if (!action.canonicalE164) return "not_ours";
      const read = await readPhoneNumber(providerId);
      if (!read.found) return "missing";
      return ownsPhoneNumber(read, {
        providerId,
        e164: action.canonicalE164,
        businessId,
      })
        ? "proceed"
        : "not_ours";
    }
    case "campaign": {
      const read = await readCampaign(providerId);
      if (!read.found) return "missing";
      if (!ownsCampaign(read, { campaignId: providerId, businessId })) {
        return "not_ours";
      }
      // A deactivated campaign stays readable at Telnyx with this status.
      return read.status === "EXPIRED" ? "done" : "proceed";
    }
    case "messaging_profile": {
      const read = await readMessagingProfile(providerId);
      if (!read.found) return "missing";
      return ownsNamedResource(read, { providerId, businessId })
        ? "proceed"
        : "not_ours";
    }
    case "voice_application": {
      const read = await readVoiceApplication(providerId);
      if (!read.found) return "missing";
      return ownsNamedResource(read, { providerId, businessId })
        ? "proceed"
        : "not_ours";
    }
  }
}

/** Returns false when the campaign fence declined, so nothing was sent. */
async function mutate(
  action: ClaimedReleaseAction,
  scope: TelnyxRemoteMutationScope
): Promise<boolean> {
  switch (action.resourceType) {
    case "phone_number_assignment":
      await unassignTelnyxPhoneNumberCampaign(scope);
      return true;
    case "phone_number":
      await releaseTelnyxPhoneNumber(scope);
      return true;
    case "campaign": {
      const result = await deactivateTelnyxCampaign(scope, {
        beforeMutation: async () =>
          releaseRuntimeGate().enabled && (await stillHoldsLease(action))
            ? "proceed"
            : "skip",
      });
      return result === "deactivated";
    }
    case "messaging_profile":
      await deleteTelnyxMessagingProfile(scope);
      return true;
    case "voice_application":
      await deleteTelnyxVoiceApplication(scope);
      return true;
  }
}

const SUCCESS_CODE: Record<ClaimedReleaseAction["resourceType"], string> = {
  phone_number_assignment: "campaign_unassign_accepted",
  phone_number: "phone_number_release_accepted",
  campaign: "campaign_deactivate_accepted",
  messaging_profile: "messaging_profile_delete_accepted",
  voice_application: "voice_application_delete_accepted",
};

const GONE_CODE: Record<ClaimedReleaseAction["resourceType"], string> = {
  phone_number_assignment: "campaign_assignment_already_gone",
  phone_number: "phone_number_already_gone",
  campaign: "campaign_already_gone",
  messaging_profile: "messaging_profile_already_gone",
  voice_application: "voice_application_already_gone",
};

export interface ExecuteReleaseOptions {
  /**
   * The caller's live check outside the database (Stripe), read fresh. null
   * means the release is still right; anything else is the reason to stop or
   * wait ("check_unavailable" when the lookup itself failed).
   */
  liveCheck?: () => Promise<string | null>;
}

export async function executeReleaseAction(
  action: ClaimedReleaseAction,
  now: Date = new Date(),
  options: ExecuteReleaseOptions = {}
): Promise<ReleaseActionResult> {
  // The kill switch may have been flipped since the action was claimed.
  if (!releaseRuntimeGate().enabled) {
    return { status: "stopped", code: "release_switched_off" };
  }

  const earlierCalls = await earlierProviderCalls(action);
  if (earlierCalls === null) {
    return { status: "stopped", code: "check_unavailable" };
  }

  let check: Preflight;
  try {
    check = await preflight(action);
  } catch {
    // Telnyx could not answer. Nothing was sent.
    return { status: "stopped", code: "provider_lookup_failed" };
  }

  if (check === "done") {
    return succeed(action, GONE_CODE[action.resourceType]);
  }
  if (check === "missing") {
    if (earlierCalls > 0) {
      // An earlier call was sent and its outcome was unknown: it went through.
      return succeed(action, GONE_CODE[action.resourceType]);
    }
    // Nothing was ever sent for this step, yet Telnyx says it does not
    // exist. Never mark a number released on that: a person looks.
    return block(action, "provider_resource_missing");
  }
  if (check === "not_ours") {
    // The resource no longer carries this business's stamp. Never guess.
    return block(action, "provider_ownership_changed");
  }

  if (options.liveCheck) {
    let reason: string | null;
    try {
      reason = await options.liveCheck();
    } catch {
      reason = "check_unavailable";
    }
    if (reason !== null) return { status: "stopped", code: reason };
  }

  // Last of all, and immediately before the call.
  const finalCheck = await beginProviderCall(action);
  if (!finalCheck.go) {
    return { status: "stopped", code: finalCheck.reason };
  }

  const scope: TelnyxRemoteMutationScope = {
    businessId: action.businessId,
    context: "release_worker",
    providerId: action.providerId,
    actionId: action.id,
    leaseToken: action.leaseToken,
  };

  try {
    const sent = await mutate(action, scope);
    if (!sent) {
      await revokeProviderCall(action);
      return { status: "stopped", code: "release_fence_declined" };
    }
  } catch (error) {
    if (error instanceof TelnyxRemoteMutationAuthorizationError) {
      // Refused by the gate before anything was sent to Telnyx.
      await revokeProviderCall(action);
      return { status: "refused", code: `not_authorized_${error.reason}` };
    }
    // Unknown outcome, including "not found" from the call itself. The next
    // attempt looks the resource up first, so a release that did go through
    // is recognised instead of repeated.
    const code = "provider_outcome_unknown";
    if (finalCheck.providerAttempts >= MAX_ACTION_ATTEMPTS) {
      return block(action, code);
    }
    const delayMs =
      HOUR_MS * Math.min(Math.max(finalCheck.providerAttempts, 1), 6);
    await finish(action, "retryable", code, new Date(now.getTime() + delayMs));
    return { status: "retry", code };
  }

  return succeed(action, SUCCESS_CODE[action.resourceType]);
}
