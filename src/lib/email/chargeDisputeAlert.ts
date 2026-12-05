import "server-only";

import { getCanonicalAppOrigin } from "@/lib/branding/defaultBrand";
import { resolveBusinessEmailBrand } from "./businessEmailBrand.server";
import { internalAlertRecipients } from "./internalAlertRecipients";
import { sendBusinessEmail } from "./sender";

/**
 * Staff-only alert: a customer's bank has opened a dispute (a chargeback) on
 * a payment. Without this nobody is told, and Stripe decides for the bank if
 * no reply is sent by its deadline.
 *
 * It reports only. Nothing about the account is changed here: whether to
 * pause or cancel a disputing customer is a decision for a person.
 *
 * No card details and nothing the customer wrote are included. A delivery
 * failure is logged and reported as `false`, never thrown.
 *
 * It is always sent from our own sender. The account's own email brand is
 * deliberately not looked up: that lookup fails for an account whose partner
 * is inactive or disconnected, and a staff email must not be lost because of
 * the state of the account it is about.
 */

export type ChargeDisputeAlertInput = {
  /** Stripe dispute id, e.g. "dp_...". */
  disputeId: string;
  amountCents: number;
  /** ISO currency code as Stripe reports it, e.g. "usd". */
  currency: string;
  /** Stripe's reason category, e.g. "fraudulent". Not customer-written text. */
  reason: string | null;
  /** Stripe's deadline for a reply, when it gives one. */
  respondBy: Date | null;
  livemode: boolean;
  /** The account the payment belongs to, when it could be matched. */
  businessId: string | null;
  businessName: string | null;
};

const REASONS: Record<string, string> = {
  bank_cannot_process: "the bank could not process the payment",
  check_returned: "a check was returned",
  credit_not_processed: "the customer says a promised refund never arrived",
  customer_initiated: "the customer started the dispute themselves",
  debit_not_authorized: "the customer says the debit was not authorized",
  duplicate: "the customer says they were charged twice",
  fraudulent: "the cardholder says they did not make this payment",
  general: "no specific reason was given",
  incorrect_account_details: "the account details were wrong",
  insufficient_funds: "there were not enough funds",
  product_not_received: "the customer says they did not get the service",
  product_unacceptable: "the customer says the service was not as described",
  subscription_canceled: "the customer says they had already canceled",
  unrecognized: "the customer does not recognize the charge",
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatAmount(amountCents: number, currency: string): string {
  const code = /^[a-z]{3}$/i.test(currency) ? currency.toUpperCase() : "USD";
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
    }).format(amountCents / 100);
  } catch {
    return `${(amountCents / 100).toFixed(2)} ${code}`;
  }
}

function describeReason(reason: string | null): string {
  if (!reason) return REASONS.general;
  // Only a known Stripe category, or its plain letters, is ever printed.
  if (Object.hasOwn(REASONS, reason)) return REASONS[reason];
  const plain = reason
    .replace(/[^a-z_]/gi, "")
    .replace(/_/g, " ")
    .trim()
    .slice(0, 60);
  return plain || REASONS.general;
}

function formatDeadline(respondBy: Date): string {
  return `${new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(respondBy)} (UTC)`;
}

export async function sendChargeDisputeAlertEmail(
  input: ChargeDisputeAlertInput,
): Promise<boolean> {
  const recipients = internalAlertRecipients();
  if (recipients.length === 0) {
    console.warn("[email:chargeDispute] no recipients configured, skipping");
    return false;
  }

  try {
    const brand = await resolveBusinessEmailBrand(null);
    const amount = formatAmount(input.amountCents, input.currency);
    const account = input.businessName?.trim() || null;
    const safeDisputeId = /^[A-Za-z0-9_]{3,80}$/.test(input.disputeId)
      ? input.disputeId
      : null;

    const lines = [
      account
        ? `A customer's bank has opened a dispute (a chargeback) on a payment of ${amount} from ${account}.`
        : `A customer's bank has opened a dispute (a chargeback) on a payment of ${amount}. We could not match it to an account automatically, so look it up in Stripe with the dispute ID below.`,
      `Reason from the bank: ${describeReason(input.reason)}.`,
      input.respondBy && Number.isFinite(input.respondBy.getTime())
        ? `Stripe needs your reply by ${formatDeadline(input.respondBy)}. With no reply, the bank decides for the customer.`
        : "Check the reply deadline in Stripe. With no reply, the bank decides for the customer.",
      "Nothing has been changed on the account. It is still active, and pausing or canceling it is your call.",
      "Stripe usually takes the disputed amount and a dispute fee out of your balance until the bank decides.",
      ...(safeDisputeId
        ? [
            `Reply to the dispute in Stripe: https://dashboard.stripe.com/${input.livemode ? "" : "test/"}disputes/${safeDisputeId}`,
          ]
        : []),
      ...(input.businessId
        ? [
            `Account: ${new URL(`/admin/${input.businessId}`, getCanonicalAppOrigin()).toString()}`,
          ]
        : []),
      `Dispute ID: ${safeDisputeId ?? "not available"}${input.livemode ? "" : " (test mode)"}`,
    ];

    await sendBusinessEmail({
      brand,
      context: "chargeDispute",
      internal: true,
      message: {
        to: recipients,
        subject: account
          ? `Payment dispute opened: ${account}`
          : "Payment dispute opened",
        text: lines.join("\n\n"),
        html: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join(""),
      },
    });
    return true;
  } catch (error) {
    console.error(
      "[email:chargeDispute] send failed",
      error instanceof Error ? error.name : "unknown",
    );
    return false;
  }
}
