import "server-only";

import {
  dedupeRecipients,
  sendCampaignApprovedEmail,
  sendCampaignRejectedEmail,
} from "@/lib/email/registrationStatus";
import { telnyx } from "@/lib/messaging/client";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { appendRegistrationEvent, appendRegistrationEventOrThrow } from "./audit";
import {
  applyObservedCampaignStatus,
  getCampaignAssignmentSafetyBlock,
  type CampaignStatusSnapshot,
} from "./campaignStatusTransition";
import { ensureCampaignAssignmentForBusiness } from "./phoneNumberAssignment";
import {
  extractRetrievedCampaignRejectionReason,
  mapCampaignStatus,
} from "./statusMapper";

/**
 * Carrier decisions on a submitted campaign normally arrive by webhook. This
 * sweep asks Telnyx directly for campaigns still waiting, so one missed
 * webhook cannot leave a customer on "carrier review" forever.
 *
 * It only reads the exact campaign the business already owns and applies the
 * same guarded transition the customer's own "refresh status" button uses.
 * It never creates, resubmits or replaces anything at Telnyx.
 */

const BATCH_SIZE = 3;
// Carrier review takes hours to days, so each waiting campaign is asked about
// once per interval; the batch size bounds the work added to one sweep.
const CHECK_INTERVAL_MS = 10 * 60_000;
const READ_OPTIONS = { maxRetries: 0, timeout: 8_000 };

const CANDIDATE_COLUMNS = "id,telnyx_campaign_id,onboarding_last_saved_at";
const SNAPSHOT_COLUMNS = [
  "id",
  "name",
  "owner_id",
  "authorized_rep_email",
  "updated_at",
  "deleted_at",
  "telnyx_unique_claims_released_at",
  "active_telnyx_release_run_id",
  "telnyx_resource_state",
  "telnyx_submission_disabled",
  "telnyx_brand_id",
  "telnyx_campaign_id",
  "telnyx_messaging_profile_id",
  "brand_status",
  "campaign_status",
  "campaign_status_updated_at",
  "campaign_rejection_reason",
  "onboarding_registration_status",
  "onboarding_registration_submitted_at",
  "onboarding_registration_error",
  "telnyx_campaign_assignment_claim_token",
  "telnyx_campaign_assignment_claimed_at",
].join(",");

type Candidate = {
  id: string;
  telnyx_campaign_id: string;
  onboarding_last_saved_at: string | null;
};

type Snapshot = CampaignStatusSnapshot & {
  name: string | null;
  authorized_rep_email: string | null;
};

export type CampaignStatusSweepResult = {
  checked: number;
  updated: number;
  failed: number;
};

export async function reconcilePendingCampaignStatuses(): Promise<CampaignStatusSweepResult> {
  const before = new Date(Date.now() - CHECK_INTERVAL_MS).toISOString();
  const { data, error } = await supabaseAdmin
    .from("businesses")
    .select(CANDIDATE_COLUMNS)
    .eq("onboarding_registration_status", "submitted")
    .eq("brand_status", "approved")
    .not("telnyx_campaign_id", "is", null)
    .not("telnyx_brand_id", "is", null)
    .not("telnyx_messaging_profile_id", "is", null)
    .or("campaign_status.is.null,campaign_status.eq.pending")
    .is("deleted_at", null)
    .is("operations_suspended_at", null)
    .eq("telnyx_submission_disabled", false)
    .is("telnyx_unique_claims_released_at", null)
    .is("active_telnyx_release_run_id", null)
    .in("telnyx_resource_state", ["provisioning", "active"])
    .or(`onboarding_last_saved_at.is.null,onboarding_last_saved_at.lt.${before}`)
    .order("onboarding_last_saved_at", { ascending: true, nullsFirst: true })
    .limit(BATCH_SIZE);
  if (error) throw new Error("pending_campaigns_unavailable");

  const result: CampaignStatusSweepResult = { checked: 0, updated: 0, failed: 0 };
  for (const row of (data ?? []) as Candidate[]) {
    try {
      if (!(await claimCheck(row))) continue;
      result.checked++;
      if (await reconcileOne(row.id)) result.updated++;
    } catch {
      // One unavailable provider read or account must not starve the rest.
      result.failed++;
      console.warn("[registration] pending campaign check needs retry", {
        businessId: row.id,
      });
    }
  }
  return result;
}

/**
 * Same heartbeat the pending-brand sweep uses: a conditional write gives
 * overlapping sweeps one inspector per campaign and rotates the queue, so a
 * campaign that stays in review does not hold the front of the line.
 */
async function claimCheck(row: Candidate): Promise<boolean> {
  let claim = supabaseAdmin
    .from("businesses")
    .update({ onboarding_last_saved_at: new Date().toISOString() })
    .eq("id", row.id)
    .eq("telnyx_campaign_id", row.telnyx_campaign_id)
    .eq("onboarding_registration_status", "submitted")
    .is("deleted_at", null);
  claim =
    row.onboarding_last_saved_at === null
      ? claim.is("onboarding_last_saved_at", null)
      : claim.eq("onboarding_last_saved_at", row.onboarding_last_saved_at);
  const claimed = await claim.select("id").maybeSingle<{ id: string }>();
  if (claimed.error) throw new Error("pending_campaign_check_claim_failed");
  return Boolean(claimed.data);
}

/** Returns true only when this sweep changed the saved campaign status. */
async function reconcileOne(businessId: string): Promise<boolean> {
  // Read after the heartbeat: the transition below is conditional on the
  // row version, which the heartbeat itself just advanced.
  const { data: snapshot, error } = await supabaseAdmin
    .from("businesses")
    .select(SNAPSHOT_COLUMNS)
    .eq("id", businessId)
    .is("deleted_at", null)
    .is("telnyx_unique_claims_released_at", null)
    .maybeSingle<Snapshot>();
  if (error) throw new Error("pending_campaign_snapshot_failed");
  if (!snapshot) return false;
  if (snapshot.campaign_status !== null && snapshot.campaign_status !== "pending") {
    return false;
  }
  if (getCampaignAssignmentSafetyBlock(snapshot)) return false;

  const remote = await telnyx.messaging10dlc.campaign.retrieve(
    snapshot.telnyx_campaign_id!,
    READ_OPTIONS
  );
  if (
    remote.campaignId !== snapshot.telnyx_campaign_id ||
    remote.brandId !== snapshot.telnyx_brand_id
  ) {
    throw new Error("pending_campaign_identity_mismatch");
  }

  const mapped = mapCampaignStatus({
    campaignStatus: remote.campaignStatus,
    submissionStatus: remote.submissionStatus,
    status: remote.status,
  });
  // Still in review: leave every saved field alone. In particular the status
  // timestamp must not move, or a decision webhook already on its way would
  // look older than this check and be discarded.
  if (!mapped.dbStatus) return false;

  const rejectionReason =
    mapped.dbStatus === "rejected"
      ? extractRetrievedCampaignRejectionReason(remote)
      : null;
  const auditPayload = {
    source: "background_reconcile",
    providerCampaignStatus: remote.campaignStatus ?? null,
    providerSubmissionStatus: remote.submissionStatus ?? null,
    providerStatus: remote.status ?? null,
    previousLocalStatus: snapshot.campaign_status,
  };
  await appendRegistrationEventOrThrow({
    businessId,
    eventType: "campaign_status_refreshed",
    resourceType: "campaign",
    resourceId: snapshot.telnyx_campaign_id,
    status: "reconcile_started",
    rejectionReason,
    rawPayload: { ...auditPayload, outcome: "reconcile_started" },
  });

  const transition = await applyObservedCampaignStatus({
    snapshot,
    newStatus: mapped.dbStatus,
    rejectionReason,
    observedAt: new Date().toISOString(),
    enforceAssignmentSafety: true,
  });
  // Anything else means the webhook or the customer's own refresh settled
  // this campaign first; their path owns the follow-up.
  if (transition.outcome !== "applied" || !transition.statusChanged) return false;

  await appendRegistrationEvent({
    businessId,
    eventType: "campaign_status_refreshed",
    resourceType: "campaign",
    resourceId: snapshot.telnyx_campaign_id,
    status: mapped.dbStatus,
    rejectionReason,
    rawPayload: { ...auditPayload, outcome: "reconciled" },
  });

  // The decision is saved. From here a failure must not report the campaign
  // as unchecked, and the owner should hear about it either way.
  void notifyOwner(snapshot, mapped.dbStatus, rejectionReason);

  if (mapped.dbStatus === "approved") {
    try {
      await ensureCampaignAssignmentForBusiness(businessId, {
        force: true,
        reason: "background_status_reconcile",
      });
    } catch (assignmentError) {
      // The dashboard's own status refresh starts assignment again.
      console.error(
        "[registration] number assignment did not start after background campaign approval",
        {
          businessId,
          message:
            assignmentError instanceof Error ? assignmentError.message : "unknown",
        }
      );
    }
  }
  return true;
}

async function notifyOwner(
  snapshot: Snapshot,
  status: "pending" | "approved" | "rejected",
  rejectionReason: string | null
): Promise<void> {
  try {
    if (status === "pending") return;
    const owner = await supabaseAdmin.auth.admin.getUserById(snapshot.owner_id);
    const recipients = dedupeRecipients([
      snapshot.authorized_rep_email,
      owner.error ? null : owner.data.user?.email,
    ]);
    if (recipients.length === 0) return;
    const businessName = snapshot.name?.trim() || "your business";
    if (status === "approved") {
      await sendCampaignApprovedEmail({
        businessId: snapshot.id,
        businessName,
        recipients,
      });
    } else {
      await sendCampaignRejectedEmail({
        businessId: snapshot.id,
        businessName,
        rejectionReason,
        recipients,
      });
    }
  } catch {
    console.error("[registration] campaign status email was not sent", {
      businessId: snapshot.id,
    });
  }
}
