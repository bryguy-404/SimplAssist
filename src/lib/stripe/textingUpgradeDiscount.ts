import { SUPPORT_EMAIL } from "@/lib/support/constants";

/**
 * A subscription that carries a discount (for example a gift or promo code)
 * cannot add texting through the self-serve upgrade: the upgrade prices the
 * change against the undiscounted plan, so the amount shown and the amount
 * charged could disagree. The block is deliberate. This module only gives it
 * its own error code and wording so the owner is told to contact support
 * instead of being asked to "refresh".
 *
 * No "server-only": the wizard components import the code and message too.
 */
export const TEXTING_UPGRADE_DISCOUNT_CODE = "texting_upgrade_discount_unsupported";

export const TEXTING_UPGRADE_DISCOUNT_MESSAGE = `Your subscription has a discount, so texting can't be added online. Contact support at ${SUPPORT_EMAIL} and we'll set it up for you.`;
