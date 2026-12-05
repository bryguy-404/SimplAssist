import type { RegistrationStatus } from "@/types/database";

export interface MappedStatus {
  // null means "intermediate state — audit only, do not write to row, do not email".
  dbStatus: RegistrationStatus | null;
  isTerminal: boolean;
}

export interface BrandStatusInput {
  identityStatus?: string | null;
  status?: string | null;
}

export interface CampaignStatusInput {
  campaignStatus?: string | null;
  submissionStatus?: string | null;
  status?: string | null;
  notificationType?: string | null;
}

// Brand mapping. Telnyx enums (verified against
// node_modules/telnyx/resources/messaging-10dlc/brand/brand.d.ts):
//   identityStatus: VERIFIED | UNVERIFIED | SELF_DECLARED | VETTED_VERIFIED
//   status:         OK | REGISTRATION_PENDING | REGISTRATION_FAILED
type BrandStatusKind =
  | "approved"
  | "rejected"
  | "pending"
  | "self_declared"
  | "heartbeat"
  | "unknown";

function classifyBrandStatus(
  identity: string | null,
  status: string | null
): BrandStatusKind {
  if (identity === "VERIFIED" || identity === "VETTED_VERIFIED") {
    return "approved";
  }

  // Only the full shape rejects. A failure status with no identity field is
  // left unknown on purpose: a webhook is not enough to turn an account (which
  // may already be approved) into "rejected" and email the customer. The
  // pending-brand sweep reads the whole brand from the carrier and decides.
  if (identity === "UNVERIFIED" && status === "REGISTRATION_FAILED") {
    return "rejected";
  }

  if (
    status === "REGISTRATION_PENDING" &&
    (identity === "UNVERIFIED" || identity === null)
  ) {
    return "pending";
  }

  if (identity === "SELF_DECLARED") return "self_declared";

  // Heartbeat / metadata sync without status transition.
  if (identity === null && status === "OK") return "heartbeat";

  return "unknown";
}

export function mapBrandStatus(input: BrandStatusInput): MappedStatus {
  const identity = normalizeStatus(input.identityStatus);
  const status = normalizeStatus(input.status);

  switch (classifyBrandStatus(identity, status)) {
    case "approved":
      return { dbStatus: "approved", isTerminal: true };
    case "rejected":
      return { dbStatus: "rejected", isTerminal: true };
    case "pending":
    case "heartbeat":
      return { dbStatus: null, isTerminal: false };
    case "self_declared":
      // Sole Proprietor OTP path — Phase 11 territory. Audit only here.
      console.warn(
        "[statusMapper] SELF_DECLARED brand status received — Phase 11 OTP flow, ignoring"
      );
      return { dbStatus: null, isTerminal: false };
    case "unknown":
      console.warn(
        `[statusMapper] unknown brand status: identityStatus=${identity} status=${status}`
      );
      return { dbStatus: null, isTerminal: false };
  }
}

/**
 * Names a brand status the mapper does not understand, or returns null when
 * it does. The account is left untouched for such a status, so the customer
 * would otherwise wait in "pending" with nobody told; callers pass the result
 * to the staff alert.
 *
 * An event that carries no status fields at all is not reported: that is a
 * metadata-only delivery, not a status. Values are reduced to plain enum
 * characters so the result is safe to store, compare and email.
 */
export function describeUnrecognizedBrandStatus(
  input: BrandStatusInput
): string | null {
  const identity = normalizeStatus(input.identityStatus);
  const status = normalizeStatus(input.status);
  if (identity === null && status === null) return null;
  if (classifyBrandStatus(identity, status) !== "unknown") return null;
  return `identityStatus=${enumText(identity)} status=${enumText(status)}`;
}

function enumText(value: string | null): string {
  if (value === null) return "none";
  return value.replace(/[^A-Z0-9_]/g, "_").slice(0, 60);
}

// Campaign mapping. Telnyx enums (verified against
// node_modules/telnyx/resources/messaging-10dlc/campaign/campaign.d.ts:204):
//   campaignStatus: TCR_PENDING | TCR_SUSPENDED | TCR_EXPIRED | TCR_ACCEPTED |
//                   TCR_FAILED | TELNYX_ACCEPTED | TELNYX_FAILED | MNO_PENDING |
//                   MNO_ACCEPTED | MNO_REJECTED | MNO_PROVISIONED |
//                   MNO_PROVISIONING_FAILED
//   submissionStatus: CREATED | FAILED | PENDING
// Real 10DLC campaign webhooks can also send high-level ACCEPTED/REJECTED,
// while the live campaign retrieve endpoint exposes ACTIVE/EXPIRED.
export function mapCampaignStatus(input: CampaignStatusInput): MappedStatus {
  const campaign = normalizeStatus(input.campaignStatus);
  const submission = normalizeStatus(input.submissionStatus);
  const status = normalizeStatus(input.status);
  const notificationType = normalizeStatus(input.notificationType);

  if (
    status === "REJECTED" ||
    status === "FAILED" ||
    status === "EXPIRED"
  ) {
    return { dbStatus: "rejected", isTerminal: true };
  }

  switch (campaign) {
    case "TCR_FAILED":
    case "TELNYX_FAILED":
    case "MNO_REJECTED":
    case "MNO_PROVISIONING_FAILED":
    case "TCR_SUSPENDED":
    case "TCR_EXPIRED":
      return { dbStatus: "rejected", isTerminal: true };

    case null:
      // Early failure can arrive before any campaignStatus is set.
      if (submission === "FAILED") {
        return { dbStatus: "rejected", isTerminal: true };
      }
      break;

    case "MNO_PROVISIONED":
    case "MNO_ACCEPTED":
      return { dbStatus: "approved", isTerminal: true };

    case "TCR_ACCEPTED":
    case "TELNYX_ACCEPTED":
    case "TCR_PENDING":
    case "MNO_PENDING":
      // Evaluate VERIFIED below before treating a lagging detailed status as
      // intermediate.
      break;

    default:
      console.warn(
        `[statusMapper] unknown campaign status: campaignStatus=${campaign} submissionStatus=${submission}`
      );
      return { dbStatus: null, isTerminal: false };
  }

  // Telnyx campaign-update webhooks do not necessarily include the richer
  // campaignStatus field above. Their documented terminal provisioning signal
  // is payload.type=VERIFIED, which means the campaign reached
  // MNO_PROVISIONED. Accept the production shape (status=ACCEPTED) and the
  // documented shape where status is absent, but fail closed on a contradictory
  // high-level status.
  if (
    notificationType === "VERIFIED" &&
    (status === null || status === "ACCEPTED")
  ) {
    return { dbStatus: "approved", isTerminal: true };
  }

  if (
    campaign === "TCR_ACCEPTED" ||
    campaign === "TELNYX_ACCEPTED" ||
    campaign === "TCR_PENDING" ||
    campaign === "MNO_PENDING"
  ) {
    return { dbStatus: null, isTerminal: false };
  }

  if (status === "ACCEPTED") {
    // TELNYX_REVIEW and MNO_REVIEW can emit ACCEPTED before provisioning is
    // final. Keep generic acceptance intermediate until VERIFIED or a stronger
    // campaignStatus arrives.
    return { dbStatus: null, isTerminal: false };
  }

  if (notificationType === "VERIFIED") {
    console.warn(
      `[statusMapper] contradictory VERIFIED campaign notification: status=${status}`
    );
  }
  return { dbStatus: null, isTerminal: false };
}

// Telnyx puts rejection text under various keys depending on the resource and
// payload shape. Try the documented spots in order and fall back to null.
export function extractRejectionReason(
  payload: Record<string, unknown> | null | undefined
): string | null {
  if (!payload) return null;

  const direct = pickString(payload, [
    "description",
    "rejectionReason",
    "rejection_reason",
    "failureReason",
    "failure_reason",
    "reason",
  ]);
  if (direct) return direct;

  const errors = payload.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0];
    if (typeof first === "object" && first !== null) {
      const obj = first as Record<string, unknown>;
      const msg = pickString(obj, ["description", "detail", "message", "title"]);
      if (msg) return msg;
    }
    if (typeof first === "string") return first;
  }

  return null;
}

/**
 * Rejection text for a campaign read back from Telnyx's retrieve endpoint.
 * Unlike a webhook payload, the retrieved object carries the campaign's own
 * `description` (the customer's use-case text), so that key must never be
 * read as the carrier's reason here.
 */
export function extractRetrievedCampaignRejectionReason(
  remoteCampaign: unknown
): string | null {
  if (typeof remoteCampaign !== "object" || remoteCampaign === null) {
    return null;
  }
  const payload = remoteCampaign as Record<string, unknown>;
  const failureReasons = payload.failureReasons;
  if (typeof failureReasons === "string" && failureReasons.trim()) {
    return failureReasons.trim();
  }
  if (Array.isArray(failureReasons)) {
    const reasons = failureReasons
      .filter(
        (reason): reason is string =>
          typeof reason === "string" && reason.trim().length > 0
      )
      .map((reason) => reason.trim());
    if (reasons.length > 0) return reasons.join("; ");
  }

  const direct = pickString(payload, [
    "rejectionReason",
    "rejection_reason",
    "failureReason",
    "failure_reason",
    "reason",
  ]);
  if (direct) return direct.trim();

  const errors = payload.errors;
  if (Array.isArray(errors)) {
    for (const error of errors) {
      if (typeof error === "string" && error.trim()) {
        return error.trim();
      }
      if (typeof error !== "object" || error === null) continue;
      const reason = pickString(error as Record<string, unknown>, [
        "detail",
        "message",
        "title",
        "description",
      ]);
      if (reason) return reason.trim();
    }
  }
  return null;
}

function pickString(
  obj: Record<string, unknown>,
  keys: string[]
): string | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim().length > 0) return v;
  }
  return null;
}

function normalizeStatus(value: string | null | undefined): string | null {
  const normalized = value?.trim().toUpperCase();
  return normalized ? normalized : null;
}
