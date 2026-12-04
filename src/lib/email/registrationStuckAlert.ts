import "server-only";

import { getCanonicalAppOrigin } from "@/lib/branding/defaultBrand";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { SUPPORT_EMAIL } from "@/lib/support/constants";
import { resolveBusinessEmailBrand } from "./businessEmailBrand.server";
import { sendBusinessEmail } from "./sender";

/**
 * Staff-only alert: a customer's texting setup has stopped at a Telnyx step
 * and will keep failing on Retry until someone looks at it (or, for the
 * self-clearing kind, until the wait is over).
 *
 * Best-effort like the other staff alerts: a delivery failure is logged and
 * swallowed so it can never fail the registration attempt that raised it.
 */

export type RegistrationStuckAlertInput = {
  businessId: string;
  /** Plain name of the Telnyx step, e.g. "messaging profile". */
  resourceLabel: string;
  /** Audit row id, so the exact attempt can be found later. */
  intentId: string;
} & (
  | {
      kind: "blocked";
      /**
       * Minutes until the block lifts on its own, or null when it never does
       * and a person has to check Telnyx first.
       */
      clearsInMinutes: number | null;
    }
  | {
      kind: "rejected";
      /** Short summary of Telnyx's refusal. */
      reason: string;
    }
);

function alertRecipients(): string[] {
  const configured =
    process.env.A2P_REVIEW_EMAIL ?? process.env.SUPPORT_EMAIL ?? SUPPORT_EMAIL;
  return configured
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function readBusinessName(businessId: string): Promise<string> {
  const { data } = await supabaseAdmin
    .from("businesses")
    .select("name")
    .eq("id", businessId)
    .maybeSingle<{ name: string | null }>();
  return data?.name?.trim() || "a business";
}

function explanationLines(input: RegistrationStuckAlertInput): string[] {
  if (input.kind === "rejected") {
    return [
      `Telnyx refused the request to create the ${input.resourceLabel}: ${input.reason}`,
      "Nothing was created and nothing was charged. The customer can press Retry, but it will most likely be refused again until the cause is fixed.",
      "If the reason mentions sign-in, permission or balance, check the Telnyx account first, because that would affect every new customer.",
    ];
  }

  const lead = `An earlier request to create the ${input.resourceLabel} did not get a clear answer from Telnyx. To avoid creating a duplicate, the customer's Retry is being refused.`;
  if (input.clearsInMinutes === null) {
    return [
      lead,
      "This one does not clear by itself, because a second attempt could cost money. Someone needs to check Telnyx for this business before the block is removed.",
    ];
  }
  return [
    lead,
    input.clearsInMinutes <= 0
      ? "The wait is over. Ask the customer to press Retry on their setup page."
      : `This clears by itself in about ${input.clearsInMinutes} minute${input.clearsInMinutes === 1 ? "" : "s"}. After that, ask the customer to press Retry on their setup page. Setup does not restart on its own.`,
  ];
}

export async function sendRegistrationStuckAlertEmail(
  input: RegistrationStuckAlertInput
): Promise<boolean> {
  const recipients = alertRecipients();
  if (recipients.length === 0) {
    console.warn("[email:registrationStuck] no recipients configured, skipping");
    return false;
  }

  try {
    const [brand, businessName] = await Promise.all([
      resolveBusinessEmailBrand(input.businessId),
      readBusinessName(input.businessId),
    ]);
    const adminUrl = new URL(
      `/admin/${input.businessId}`,
      getCanonicalAppOrigin()
    ).toString();
    const lines = [
      `Texting setup for ${businessName} needs a hand.`,
      ...explanationLines(input),
      `Account: ${adminUrl}`,
      `Business ID: ${input.businessId}`,
      `Attempt reference: ${input.intentId}`,
    ];

    await sendBusinessEmail({
      brand,
      context: "registrationStuck",
      internal: true,
      message: {
        to: recipients,
        subject:
          input.kind === "rejected"
            ? `Texting setup refused by Telnyx: ${businessName}`
            : `Texting setup is stuck: ${businessName}`,
        text: lines.join("\n\n"),
        html: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join(""),
      },
    });
    return true;
  } catch (error) {
    console.error(
      "[email:registrationStuck] send failed",
      error instanceof Error ? error.name : "unknown"
    );
    return false;
  }
}
