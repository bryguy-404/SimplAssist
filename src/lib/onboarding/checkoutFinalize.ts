export const CHECKOUT_FINALIZE_ERROR =
  "Checkout succeeded, but we could not finish setup automatically. Retry finalization to continue.";

export type CheckoutFinalizeFailureAction =
  | { kind: "resume_onboarding" }
  | { kind: "retry_finalization"; message: string; canRetry: boolean };

export function checkoutFinalizeErrorMessage(
  responseOk: boolean,
  payloadError?: string,
): string | null {
  if (responseOk && !payloadError) return null;

  const detail = payloadError?.trim();
  return detail
    ? `${CHECKOUT_FINALIZE_ERROR} ${detail}`
    : CHECKOUT_FINALIZE_ERROR;
}

export function checkoutFinalizeFailureAction(args: {
  responseOk: boolean;
  payloadError?: string;
  /**
   * Sent by the finalize route when its message is already complete: it says
   * what is known about the payment and whether trying again can help.
   */
  payloadRetryable?: unknown;
  hasState: boolean;
}): CheckoutFinalizeFailureAction | null {
  const message = checkoutFinalizeErrorMessage(
    args.responseOk,
    args.payloadError,
  );
  if (!message) return null;
  if (args.hasState) return { kind: "resume_onboarding" };

  const detail = args.payloadError?.trim();
  if (detail && typeof args.payloadRetryable === "boolean") {
    // Shown as written. Adding "Checkout succeeded" in front would claim a
    // payment the server could not confirm, and Retry is hidden when it
    // cannot help.
    return {
      kind: "retry_finalization",
      message: detail,
      canRetry: args.payloadRetryable,
    };
  }
  return { kind: "retry_finalization", message, canRetry: true };
}
