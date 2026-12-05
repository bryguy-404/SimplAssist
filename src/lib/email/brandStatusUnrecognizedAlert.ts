import "server-only";

import { getCanonicalAppOrigin } from "@/lib/branding/defaultBrand";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { resolveBusinessEmailBrand } from "./businessEmailBrand.server";
import { internalAlertRecipients } from "./internalAlertRecipients";
import { sendBusinessEmail } from "./sender";

/**
 * Staff-only alert: Telnyx reported a business-verification (brand) status
 * that SimplAssist does not understand. The account is left exactly as it
 * was, so if nobody looks, the customer can wait in "pending" indefinitely.
 *
 * Best-effort like the other staff alerts: a delivery failure is logged and
 * reported as `false`, never thrown. It carries the same account details as
 * the "texting setup is stuck" alert and nothing more.
 */

export type BrandStatusUnrecognizedAlertInput = {
  businessId: string;
  /** Telnyx brand id the status was reported for. */
  brandId: string;
  /** e.g. "identityStatus=UNVERIFIED status=OK". Already reduced to enum text. */
  statusShape: string;
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function readBusiness(
  businessId: string
): Promise<{ name: string; brandStatus: string }> {
  const { data } = await supabaseAdmin
    .from("businesses")
    .select("name, brand_status")
    .eq("id", businessId)
    .maybeSingle<{ name: string | null; brand_status: string | null }>();
  return {
    name: data?.name?.trim() || "a business",
    brandStatus: data?.brand_status ?? "not set",
  };
}

export async function sendBrandStatusUnrecognizedAlertEmail(
  input: BrandStatusUnrecognizedAlertInput
): Promise<boolean> {
  const recipients = internalAlertRecipients();
  if (recipients.length === 0) {
    console.warn(
      "[email:brandStatusUnrecognized] no recipients configured, skipping"
    );
    return false;
  }

  try {
    const [brand, business] = await Promise.all([
      resolveBusinessEmailBrand(input.businessId),
      readBusiness(input.businessId),
    ]);
    const adminUrl = new URL(
      `/admin/${input.businessId}`,
      getCanonicalAppOrigin()
    ).toString();
    const lines = [
      `Texting setup for ${business.name} may be stuck.`,
      `Telnyx reported a business verification status that SimplAssist does not recognise: ${input.statusShape}.`,
      `SimplAssist did not change the account. Its business verification currently shows: ${business.brandStatus}. If that stays "pending", the customer keeps waiting and is never told anything.`,
      "Please look at this brand in Telnyx. If Telnyx shows it failed, treat it as a rejection. If the account already shows approved, nothing needs doing.",
      "You get this email once for this brand and this status.",
      `Account: ${adminUrl}`,
      `Business ID: ${input.businessId}`,
      `Telnyx brand ID: ${input.brandId}`,
    ];

    await sendBusinessEmail({
      brand,
      context: "brandStatusUnrecognized",
      internal: true,
      message: {
        to: recipients,
        subject: `Unrecognised business verification status: ${business.name}`,
        text: lines.join("\n\n"),
        html: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join(""),
      },
    });
    return true;
  } catch (error) {
    console.error(
      "[email:brandStatusUnrecognized] send failed",
      error instanceof Error ? error.name : "unknown"
    );
    return false;
  }
}
