/**
 * Customer-facing text for the SMS billing codes that starting a Checkout can
 * return. The code itself still travels in the response's `code` field for
 * clients that branch on it; this is only what a person reads.
 */
const TRY_AGAIN = "Checkout is temporarily unavailable. Try again shortly.";

const MESSAGES: Record<string, string> = {
  sms_billing_operation_in_progress:
    "Another billing change is still in progress for this account. Wait a moment and try again.",
  sms_billing_checkout_expired:
    "Your previous Checkout expired. Try again to start a new one.",
  sms_billing_existing_subscription:
    "This account already has a subscription. Manage it from Billing instead of starting a new Checkout.",
  sms_billing_recovery_required:
    "We are still verifying an earlier payment request. Contact support before trying again.",
  sms_billing_payment_sync_required:
    "Your payment is still being confirmed. Try again shortly.",
  sms_billing_plan_unavailable: "This plan is not available for purchase yet.",
  sms_billing_source_changed:
    "Your billing details changed. Refresh the page and try again.",
  sms_billing_customer_changed:
    "Your billing details changed. Refresh the page and try again.",
  sms_billing_forbidden: "Checkout is not available for this workspace.",
};

export function smsCheckoutErrorMessage(code: string): string {
  return MESSAGES[code] ?? TRY_AGAIN;
}
