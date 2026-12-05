import "server-only";

import { supabaseAdmin } from "@/lib/supabase/admin";
import { formatPhoneForDisplay } from "@/lib/phone/display";
import { supportHref } from "@/lib/support/constants";
import {
  resolveBusinessEmailBrand,
  type BusinessEmailBrand,
} from "./businessEmailBrand.server";
import { sendBusinessEmail } from "./sender";

/**
 * Emails that tell a business owner their assistant needs attention: a
 * monthly allowance running out, a disconnected calendar, a voicemail.
 *
 * Every sender here is best-effort. An alert that cannot be delivered is
 * logged and swallowed, because none of these may block or fail the customer
 * conversation, call or booking that triggered it.
 */

type OwnerAlertContent = {
  subject: string;
  paragraphs: string[];
  linkUrls?: string[];
};

type OwnerAlertBusiness = {
  name: string;
  /** IANA timezone used to show times the way the owner reads them. */
  timezone: string | null;
  /** True when a partner bills this account, so self-serve billing is hidden. */
  partnerBilled: boolean;
};

type OwnerAlertArgs = {
  businessId: string;
  context: string;
  content: (
    brand: BusinessEmailBrand,
    business: OwnerAlertBusiness,
  ) => OwnerAlertContent;
};

// Callers await the alert so it is not lost when a request ends, but a slow
// mail provider must never hold up the reply, call or booking behind it.
const OWNER_ALERT_DEADLINE_MS = 8_000;

async function sendOwnerAlert(args: OwnerAlertArgs): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[email:ownerAlert] ${args.context}: still sending`);
      resolve(false);
    }, OWNER_ALERT_DEADLINE_MS);
  });
  try {
    return await Promise.race([deliverOwnerAlert(args), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function deliverOwnerAlert(args: OwnerAlertArgs): Promise<boolean> {
  try {
    const { data: business, error } = await supabaseAdmin
      .from("businesses")
      .select("name, owner_id, billing_mode, deleted_at, timezone")
      .eq("id", args.businessId)
      .maybeSingle<{
        name: string | null;
        timezone: string | null;
        owner_id: string | null;
        billing_mode: string | null;
        deleted_at: string | null;
      }>();
    if (error) throw new Error("business lookup failed");
    if (!business || business.deleted_at || !business.owner_id) return false;

    const owner = await supabaseAdmin.auth.admin.getUserById(business.owner_id);
    const to = owner.data.user?.email?.trim();
    if (owner.error || !to) {
      console.warn(`[email:ownerAlert] ${args.context}: no owner email`);
      return false;
    }

    const brand = await resolveBusinessEmailBrand(args.businessId);
    const content = args.content(brand, {
      name: business.name?.trim() || "your business",
      timezone: business.timezone?.trim() || null,
      partnerBilled:
        business.billing_mode !== null && business.billing_mode !== "stripe",
    });
    await sendBusinessEmail({
      brand,
      context: `ownerAlert:${args.context}`,
      message: {
        to: [to],
        subject: content.subject,
        text: content.paragraphs.join("\n\n"),
        html: htmlFromParagraphs(content.paragraphs, content.linkUrls),
      },
    });
    return true;
  } catch (error) {
    console.error(
      `[email:ownerAlert] ${args.context}: send failed`,
      error instanceof Error ? error.name : "unknown",
    );
    return false;
  }
}

function htmlFromParagraphs(
  paragraphs: string[],
  linkUrls: string[] = [],
): string {
  return paragraphs
    .map((paragraph) => {
      let html = escapeHtml(paragraph);
      for (const url of linkUrls) {
        const escapedUrl = escapeHtml(url);
        html = html.replace(
          escapedUrl,
          `<a href="${escapedUrl}">${escapedUrl}</a>`,
        );
      }
      return `<p>${html}</p>`;
    })
    .join("");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function absoluteUrl(path: string, brand: BusinessEmailBrand): string {
  return new URL(path, brand.publicOrigin).toString();
}

function formatResetDate(periodEnd: string): string | null {
  const timestamp = Date.parse(periodEnd);
  if (!Number.isFinite(timestamp)) return null;
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(timestamp));
}

function resetSentence(periodEnd: string): string {
  const date = formatResetDate(periodEnd);
  return date
    ? `The allowance resets on ${date}.`
    : "The allowance resets at the start of your next billing month.";
}

function nextStepParagraph(
  brand: BusinessEmailBrand,
  business: OwnerAlertBusiness,
  lead: string,
): { paragraph: string; linkUrls: string[] } {
  if (business.partnerBilled) {
    const supportUrl = absoluteUrl(supportHref("billing"), brand);
    return {
      paragraph: `${lead} contact us at ${supportUrl} and we'll help.`,
      linkUrls: [supportUrl],
    };
  }
  const billingUrl = absoluteUrl("/billing", brand);
  return {
    paragraph: `${lead} you can move to a larger plan here: ${billingUrl}. You can also reply to this email and we'll help.`,
    linkUrls: [billingUrl],
  };
}

export type SmsAllowanceAlertInput = {
  businessId: string;
  usedParts: number;
  includedParts: number;
  periodEnd: string;
};

export async function sendSmsAllowanceWarningEmail(
  input: SmsAllowanceAlertInput,
): Promise<boolean> {
  return sendOwnerAlert({
    businessId: input.businessId,
    context: "sms_allowance_80",
    content: (brand, business) => {
      const next = nextStepParagraph(brand, business, "To avoid a pause,");
      return {
        subject: "You've used 80% of this month's texts",
        paragraphs: [
          "Hi,",
          `${business.name} has used ${input.usedParts} of the ${input.includedParts} text message segments included in your plan this month. (A long text counts as more than one segment.)`,
          `If the allowance runs out, your assistant stops sending texts, including AI replies to your customers. ${resetSentence(input.periodEnd)}`,
          next.paragraph,
          `— The ${brand.name} Team`,
        ],
        linkUrls: next.linkUrls,
      };
    },
  });
}

export async function sendSmsAllowanceReachedEmail(
  input: SmsAllowanceAlertInput,
): Promise<boolean> {
  return sendOwnerAlert({
    businessId: input.businessId,
    context: "sms_allowance_reached",
    content: (brand, business) => {
      const next = nextStepParagraph(
        brand,
        business,
        "To start texting again right away,",
      );
      return {
        subject: "Your assistant has stopped texting: monthly allowance used",
        paragraphs: [
          "Hi,",
          `${business.name} has used all ${input.includedParts} text message segments included in your plan this month.`,
          `Your assistant can't send texts right now, including AI replies to your customers. Incoming texts are still saved to your inbox, so you can call those customers in the meantime. ${resetSentence(input.periodEnd)}`,
          next.paragraph,
          `— The ${brand.name} Team`,
        ],
        linkUrls: next.linkUrls,
      };
    },
  });
}

export async function sendCalendarDisconnectedEmail(input: {
  businessId: string;
  /**
   * True when Google rejected the connection but it could not be removed yet
   * because bookings were still in progress. Reconnecting then has to use the
   * same Google account, so the email says so.
   */
  connectionKept?: boolean;
}): Promise<boolean> {
  return sendOwnerAlert({
    businessId: input.businessId,
    context: "calendar_disconnected",
    content: (brand, business) => {
      const settingsUrl = absoluteUrl("/settings", brand);
      return {
        subject: input.connectionKept
          ? "Your Google Calendar needs reconnecting"
          : "Your Google Calendar was disconnected",
        paragraphs: [
          "Hi,",
          `Google stopped accepting the calendar connection for ${business.name}. This usually happens when access is removed in your Google account or the sign-in expires.`,
          "Until you reconnect, your assistant can't check your availability or add appointments to your calendar. Customers can still ask for an appointment, and those requests are saved for you to review instead of being booked automatically.",
          input.connectionKept
            ? `Reconnect Google Calendar in Settings, using the same Google account as before: ${settingsUrl}`
            : `Reconnect Google Calendar in Settings: ${settingsUrl}`,
          `— The ${brand.name} Team`,
        ],
        linkUrls: [settingsUrl],
      };
    },
  });
}

function formatLocalTime(occurredAt: string, timezone: string | null): string | null {
  const timestamp = Date.parse(occurredAt);
  if (!Number.isFinite(timestamp)) return null;
  const render = (timeZone: string) => {
    const at = new Date(timestamp);
    const weekday = new Intl.DateTimeFormat("en-US", {
      weekday: "long",
      timeZone,
    }).format(at);
    const time = new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
      timeZone,
    }).format(at);
    return `${weekday} at ${time}`;
  };
  try {
    return render(timezone ?? "UTC");
  } catch {
    // A stored timezone the runtime does not recognize must not lose the alert.
    return render("UTC");
  }
}

function describeCaller(callerPhone: string): string {
  return /^\+\d{8,15}$/.test(callerPhone)
    ? formatPhoneForDisplay(callerPhone)
    : "a caller with a hidden number";
}

export async function sendVoicemailLeftEmail(input: {
  businessId: string;
  callerPhone: string;
  /** Length of the recording when the carrier reports it. */
  durationSeconds: number | null;
  occurredAt: string;
  /** True when the recording was kept and can be played in the dashboard. */
  recordingSaved?: boolean;
}): Promise<boolean> {
  return sendOwnerAlert({
    businessId: input.businessId,
    context: "voicemail_left",
    content: (brand, business) => {
      const caller = describeCaller(input.callerPhone);
      const when = formatLocalTime(input.occurredAt, business.timezone);
      const length =
        input.durationSeconds !== null
          ? ` The message was about ${Math.max(1, Math.round(input.durationSeconds))} seconds long.`
          : "";
      const inboxUrl = absoluteUrl("/conversations", brand);
      const voicemailsUrl = absoluteUrl("/voicemails", brand);
      return {
        subject: `Voicemail from ${caller}`,
        paragraphs: [
          "Hi,",
          `${business.name} missed a call from ${caller}${when ? ` on ${when}` : ""}, and the caller left a voicemail.${length}`,
          input.recordingSaved
            ? `Listen to the voicemail here: ${voicemailsUrl} (sign-in required). It is kept for 30 days.`
            : "Voicemail playback isn't available in your dashboard yet, so please call them back to find out what they need.",
          `You can see your recent calls and texts here: ${inboxUrl}`,
          `— The ${brand.name} Team`,
        ],
        linkUrls: input.recordingSaved ? [voicemailsUrl, inboxUrl] : [inboxUrl],
      };
    },
  });
}
