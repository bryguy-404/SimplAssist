export type ReleaseReasonType = "subscription_ended" | "account_deletion";

/** A business the database says is worth looking at. */
export interface ReleaseCandidate {
  businessId: string;
  reasonType: ReleaseReasonType;
  /** Stripe subscription id, or the release run id for an account deletion. */
  subjectRef: string | null;
  stripeSubscriptionId: string | null;
  stripeCustomerId: string | null;
  runId: string | null;
}

/** A check that did not end in a release, and how to treat it. */
export interface ReleaseSkip {
  /** Short code, lowercase letters, digits and underscores only. */
  outcome: string;
  /** When to look at this business again. */
  recheckSeconds: number;
  /** Whether staff need to decide something. */
  notify: boolean;
}

/** The exact resources verified live at Telnyx as belonging to a business. */
export interface VerifiedResources {
  phone_numbers: Array<{
    phone_number_id: string;
    provider_id: string;
    e164: string;
  }>;
  campaign_id: string | null;
  messaging_profile_id: string | null;
  voice_application_id: string | null;
}

export type ReleaseActionType =
  | "phone_number_assignment"
  | "phone_number"
  | "campaign"
  | "messaging_profile"
  | "voice_application";

/** One provider action reserved for this worker by the database. */
export interface ClaimedReleaseAction {
  id: string;
  runId: string;
  businessId: string;
  resourceType: ReleaseActionType;
  providerId: string;
  canonicalE164: string | null;
  expectedParentCampaignId: string | null;
  leaseToken: string;
  attemptCount: number;
}

export type ReleaseActionResult =
  | { status: "succeeded"; code: string }
  /** A call was sent and its outcome is unknown: tried again later. */
  | { status: "retry"; code: string }
  /** Parked for staff. */
  | { status: "blocked"; code: string }
  /**
   * A check said "not now" or "stop" before anything was sent. The step is
   * still reserved and nothing was recorded: the worker decides what next.
   */
  | { status: "stopped"; code: string }
  /** The authorization gate refused. Nothing was sent or recorded. */
  | { status: "refused"; code: string };

export interface ReleasedItem {
  businessId: string;
  resourceType: ReleaseActionType;
  /** Phone number in E.164 for numbers, otherwise the provider id. */
  identifier: string;
  code: string;
}

export interface ReleaseFailureItem {
  businessId: string | null;
  stage: string;
  code: string;
}

export interface ReleaseAttentionItem {
  businessId: string;
  reasonType: ReleaseReasonType;
  outcome: string;
}

export interface TelnyxReleaseTickResult {
  ran: boolean;
  skipped?:
    | "runtime_disabled"
    | "database_disabled"
    | "throttled"
    | "state_unavailable"
    /** Another run of the worker is still going in this process. */
    | "already_running";
  prepared: number;
  completed: number;
  canceled: number;
  /** Steps handed back untouched to be looked at again later. */
  deferred: number;
  released: ReleasedItem[];
  failures: ReleaseFailureItem[];
  attention: ReleaseAttentionItem[];
}
