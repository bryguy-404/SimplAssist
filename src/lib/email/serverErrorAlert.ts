import "server-only";

import type { ErrorAlert } from "@/lib/monitoring/errorAlerts";
import { resolveBusinessEmailBrand } from "./businessEmailBrand.server";
import { internalAlertRecipients } from "./internalAlertRecipients";
import { sendBusinessEmail } from "./sender";

/**
 * Staff-only alert: the web app hit an unexpected error.
 *
 * Best-effort like the other staff alerts: a delivery failure is logged and
 * reported as `false`, never thrown. The alert carries only what
 * `errorAlerts.ts` already scrubbed: phone numbers, email addresses, tokens
 * and long secrets are removed from the error text by pattern, and request
 * bodies, headers and query strings are never included. A short error text
 * can still quote a few words of whatever caused it.
 */

function alertRecipients(): string[] {
  // An optional dedicated list for error alerts; otherwise the same people
  // who get every other staff alert. An empty or comma-only value is skipped.
  const dedicated = (process.env.SERVER_ERROR_ALERT_EMAIL ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  return dedicated.length > 0 ? dedicated : internalAlertRecipients();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const WHAT_HAPPENED: Record<ErrorAlert["kind"], string> = {
  thrown: "A request crashed with an unexpected error.",
  unhandled: "Background work in the web app failed with an unexpected error.",
  response: "A part of the app kept answering with a server error.",
  client: "A customer was shown the \"Something went wrong\" screen.",
};

export function serverErrorAlertLines(alert: ErrorAlert): string[] {
  const where = [alert.method, alert.route].filter(Boolean).join(" ");
  const details = [
    `Where: ${alert.source}${where ? ` (${where})` : ""}`,
    alert.status !== null ? `Status returned: ${alert.status}` : null,
    alert.errorName ? `Error type: ${alert.errorName}` : null,
    alert.message ? `Error text (phone numbers, emails and keys removed): ${alert.message}` : null,
    alert.digest ? `Reference to search for in the Railway logs: ${alert.digest}` : null,
    `When: ${alert.observedAt.toISOString()} (UTC)`,
    alert.occurrences > 1 ? `Times seen since the last alert about this: ${alert.occurrences}` : null,
  ].filter((line): line is string => line !== null);

  return [
    WHAT_HAPPENED[alert.kind],
    details.join("\n"),
    "This alert is sent at most once an hour for the same problem, so one email can stand for many failures. The full details are in the web service logs on Railway at the time above.",
    ...(alert.droppedByCap > 0
      ? [`${alert.droppedByCap} alert(s) about other problems were held back in the last hour to avoid flooding this inbox. Check the logs for those too.`]
      : []),
  ];
}

export async function sendServerErrorAlertEmail(alert: ErrorAlert): Promise<boolean> {
  const recipients = alertRecipients();
  if (recipients.length === 0) {
    console.warn("[email:serverError] no recipients configured, skipping");
    return false;
  }

  try {
    const brand = await resolveBusinessEmailBrand(null);
    const lines = serverErrorAlertLines(alert);
    await sendBusinessEmail({
      brand,
      context: "serverError",
      internal: true,
      message: {
        to: recipients,
        subject: `SimplAssist error: ${alert.source}`.slice(0, 120),
        text: lines.join("\n\n"),
        html: lines
          .map((line) => `<p>${escapeHtml(line).replace(/\n/g, "<br>")}</p>`)
          .join(""),
      },
    });
    return true;
  } catch (error) {
    // Name only: this path must not log (or re-alert on) provider details.
    console.error(
      "[email:serverError] send failed",
      error instanceof Error ? error.name : "unknown"
    );
    return false;
  }
}
