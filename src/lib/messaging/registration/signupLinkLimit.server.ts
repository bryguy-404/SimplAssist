import "server-only";

import { resolveSmsProvisioningAccess } from "@/lib/billing/entitlements";
import { getTextingUpgrade } from "@/lib/billing/textingUpgradeStore.server";
import type { TextingUpgradeRecord } from "@/lib/billing/textingUpgrade";

import { signupLinkLimitApplies } from "./signupLinkLimit";

/**
 * Whether the carrier link limit applies to this business right now.
 *
 * - "applies": the business files (or is about to file) a carrier campaign.
 * - "exempt": a Chat Only business with no texting upgrade under way.
 * - "unknown": billing or upgrade state could not be read. The caller must
 *   ask the customer to try again; guessing would either block a Chat Only
 *   business or let a texting business save a link that cannot be filed.
 */
export type SignupLinkLimitScope = "applies" | "exempt" | "unknown";

/**
 * An upgrade counts from the moment the customer starts it (a saved draft)
 * until it is abandoned. A finished upgrade is a texting plan and is caught
 * by the plan check as well.
 */
function textingUpgradeIsInProgress(
  upgrade: TextingUpgradeRecord | null
): boolean {
  return upgrade !== null && upgrade.state !== "abandoned";
}

export async function resolveSignupLinkLimitScope(
  businessId: string
): Promise<SignupLinkLimitScope> {
  try {
    // `resolveSmsProvisioningAccess` is the same decision that lets a
    // business into carrier setup. It reads the billed plan, a partner plan,
    // or the plan chosen before checkout.
    const [upgrade, access] = await Promise.all([
      getTextingUpgrade(businessId),
      resolveSmsProvisioningAccess(businessId, {
        allowDirectPrecheckout: true,
      }),
    ]);
    const textingUpgradeInProgress = textingUpgradeIsInProgress(upgrade);

    if (!access.allowed && access.reason === "billing_state_unavailable") {
      return textingUpgradeInProgress ? "applies" : "unknown";
    }

    // A denial that names a texting plan (for example a paused upgrade) still
    // files a campaign later; only a plan with no texting is exempt.
    return signupLinkLimitApplies({
      plan: access.plan,
      textingUpgradeInProgress,
    })
      ? "applies"
      : "exempt";
  } catch {
    return "unknown";
  }
}
