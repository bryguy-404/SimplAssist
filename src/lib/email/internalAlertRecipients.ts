import { SUPPORT_EMAIL } from "@/lib/support/constants";

/**
 * Who receives staff-only alerts (stuck setups, risk reviews, busy phone
 * lines, payment disputes).
 *
 * Tried in order: `A2P_REVIEW_EMAIL`, then `SUPPORT_EMAIL`, then the built-in
 * support address. Each may be a comma-separated list. A source that is
 * unset, empty, or holds no usable address (for example just a comma or a
 * space) is skipped, so a mistyped variable can never silence an alert:
 * there is always at least one recipient.
 */
export function internalAlertRecipients(): string[] {
  for (const source of [
    process.env.A2P_REVIEW_EMAIL,
    process.env.SUPPORT_EMAIL,
    SUPPORT_EMAIL,
  ]) {
    const addresses = parseAddressList(source);
    if (addresses.length > 0) return addresses;
  }
  return [];
}

function parseAddressList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}
