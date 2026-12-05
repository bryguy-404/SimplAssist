import {
  isSubscriptionPlan,
  planRequiresSmsProvisioning,
} from "@/lib/billing/features";
import { normalizeHttpsGoalUrl } from "@/lib/goals/primaryGoal";
import type { SubscriptionPlan } from "@/types/database";

/**
 * How long a "Go to my website" link may be.
 *
 * A business whose main goal is its website gets one carrier campaign sample
 * that contains the link. Carriers cap every sample at 255 characters, so the
 * business name and the link have to fit in one sample together. This module
 * is the only place that builds that sample and knows the limit: the campaign
 * filing, the goal forms, the Settings route and the carrier-review screen all
 * read it from here, so the number can never drift between them.
 *
 * No "server-only" and no database access: client forms import this too.
 */

export const TELNYX_CAMPAIGN_SAMPLE_MAX_CHARACTERS = 255;

/** A link shorter than this cannot be a real https address ("https://a.co"). */
const SHORTEST_REAL_LINK_LENGTH = 12;

function cleanBusinessName(value: string | null | undefined): string {
  const cleaned = (value ?? "").trim();
  return cleaned || "Your Business";
}

/** The exact campaign sample filed for a website-goal business. */
export function buildSignupCampaignSample(
  businessName: string | null | undefined,
  normalizedGoalUrl: string
): string {
  return `Thanks for contacting ${cleanBusinessName(businessName)}. Here's the website link you requested: ${normalizedGoalUrl}. Reply STOP to opt out.`;
}

/** Longest link that still fits in the sample next to this business name. */
export function maxSignupLinkLength(
  businessName: string | null | undefined
): number {
  return (
    TELNYX_CAMPAIGN_SAMPLE_MAX_CHARACTERS -
    buildSignupCampaignSample(businessName, "").length
  );
}

/**
 * True only for a valid https link that is too long to file. A missing or
 * malformed link is a different problem and is reported by its own check.
 */
export function isSignupLinkTooLong(
  businessName: string | null | undefined,
  goalUrl: string | null | undefined
): boolean {
  const normalized = normalizeHttpsGoalUrl(goalUrl);
  if (!normalized) return false;
  return (
    buildSignupCampaignSample(businessName, normalized).length >
    TELNYX_CAMPAIGN_SAMPLE_MAX_CHARACTERS
  );
}

/**
 * Whether the limit applies to a business at all.
 *
 * Only a business that files a carrier campaign has a sample for the link to
 * fit in. A Chat Only business never files one, so its website link may be
 * any length. The plan question is answered by the billing capability table
 * (`planRequiresSmsProvisioning`), never by comparing plan names here.
 *
 * Two cases are limited even without a texting plan:
 *  - a texting upgrade is in progress: the campaign is about to be filed, so
 *    a link that could not be filed must not be saved now;
 *  - the plan is not known yet: an account with no plan chosen is on the
 *    texting signup path everywhere else in onboarding.
 *
 * Every goal form and the Settings route ask this one function.
 */
export function signupLinkLimitApplies(input: {
  plan: SubscriptionPlan | null | undefined;
  textingUpgradeInProgress?: boolean;
}): boolean {
  if (input.textingUpgradeInProgress) return true;
  if (!isSubscriptionPlan(input.plan)) return true;
  return planRequiresSmsProvisioning(input.plan);
}

const SIGNUP_LINK_TOO_LONG_PREFIX = "Your website link is too long.";

/** Customer-facing wording for a link that does not fit. */
export function signupLinkTooLongMessage(
  businessName: string | null | undefined
): string {
  const max = maxSignupLinkLength(businessName);
  if (max < SHORTEST_REAL_LINK_LENGTH) {
    return "Your business name is too long to use with a website link. Contact support for help.";
  }
  return `${SIGNUP_LINK_TOO_LONG_PREFIX} Use a link with ${max} characters or fewer.`;
}

/** Saved on the account when the link is missing or not a valid https link. */
export const SIGNUP_LINK_INVALID_MESSAGE =
  "Add a valid HTTPS website link for your primary goal before retrying SMS registration.";

/**
 * The wording saved on accounts that hit the limit before the message was
 * rewritten. Kept so those accounts are still offered the fix.
 */
const LEGACY_SIGNUP_LINK_TOO_LONG_MESSAGE =
  "The website link is too long for a carrier campaign sample. Add a shorter direct HTTPS website link before retrying SMS registration.";

/**
 * Whether a saved registration error is one the owner can fix by entering a
 * different website link. Registration errors are stored as plain text, so
 * this matches the exact wording produced above.
 */
export function isFixableSignupLinkError(
  message: string | null | undefined
): boolean {
  if (!message) return false;
  return (
    message === SIGNUP_LINK_INVALID_MESSAGE ||
    message === LEGACY_SIGNUP_LINK_TOO_LONG_MESSAGE ||
    message.startsWith(SIGNUP_LINK_TOO_LONG_PREFIX)
  );
}
