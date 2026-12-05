/**
 * Limits and switches for the automatic Telnyx release worker.
 *
 * The rule the worker implements: a business's phone number(s), then its
 * carrier campaign, messaging profile and voice application, are released at
 * Telnyx 30 days after its subscription ends and 60 days after an account
 * deletion. The carrier brand is kept.
 *
 * Releasing a phone number cannot be undone, so every limit here is small on
 * purpose. The database enforces its own copies of the per-hour and per-day
 * limits (see prepare_telnyx_release_automation), so a mistake in this file
 * cannot raise them.
 */

/** Name recorded on every database row the worker writes. */
export const RELEASE_WORKER_NAME = "telnyx_release_automation";

/** The worker does real work at most this often, however often it is triggered. */
export const TICK_MIN_INTERVAL_SECONDS = 3600;

/** Phone numbers released in one run of the worker. */
export const MAX_PHONE_RELEASES_PER_TICK = 5;

/** Provider actions (unassign, release, deactivate, delete) in one run. */
export const MAX_ACTIONS_PER_TICK = 30;

/** Businesses looked at in one run. */
export const MAX_CANDIDATES_PER_TICK = 10;

/** Open releases the housekeeping step looks at in one run. */
export const MAX_HOUSEKEEPING_RUNS_PER_TICK = 20;

/**
 * Phone numbers released in any 24 hours. The database enforces this number
 * itself (begin_telnyx_release_provider_call); this copy only lets the
 * worker stop early.
 */
export const MAX_PHONE_RELEASES_PER_DAY = 10;

/**
 * After this many calls to Telnyx whose outcome stayed unknown, a step is
 * parked for staff.
 */
export const MAX_ACTION_ATTEMPTS = 5;

/**
 * A step that cannot go ahead yet (a lookup failed, billing is not closed,
 * a cap is reached, the customer is at the checkout) is handed back
 * untouched and looked at again one to six hours later. After this many
 * looks it is parked for staff, with an email. Waiting on a switch staff
 * turned off themselves never parks a step.
 */
export const MAX_HANDBACKS = 48;

/** How long one claimed action stays reserved for this worker. */
export const ACTION_LEASE_SECONDS = 120;

/** Stop starting new work after this long; a call in flight still finishes. */
export const DEFAULT_TICK_BUDGET_MS = 20_000;

export const SUBSCRIPTION_WAIT_DAYS = 30;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ReleaseRuntimeGate =
  | {
      enabled: true;
      protectedMessagingProfileId: string;
      protectedVoiceApplicationId: string;
    }
  | { enabled: false };

/**
 * The environment half of the kill switch. Exactly "1" turns release on;
 * "true", "yes" and anything else leave it off. The two protected ids name
 * SimplAssist's own shared messaging profile and voice application, which
 * must never be released; without them nothing can be released at all.
 */
export function releaseRuntimeGate(
  env: NodeJS.ProcessEnv = process.env
): ReleaseRuntimeGate {
  const messagingProfileId = env.TELNYX_PROTECTED_MESSAGING_PROFILE_ID;
  const voiceApplicationId = env.TELNYX_PROTECTED_VOICE_APPLICATION_ID;
  if (
    env.TELNYX_REMOTE_RELEASE_ENABLED !== "1" ||
    typeof messagingProfileId !== "string" ||
    !UUID_PATTERN.test(messagingProfileId) ||
    typeof voiceApplicationId !== "string" ||
    !/^[0-9]+$/.test(voiceApplicationId)
  ) {
    return { enabled: false };
  }
  return {
    enabled: true,
    protectedMessagingProfileId: messagingProfileId.toLowerCase(),
    protectedVoiceApplicationId: voiceApplicationId,
  };
}
