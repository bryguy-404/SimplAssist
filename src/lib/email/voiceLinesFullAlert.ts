import "server-only";

import { SUPPORT_EMAIL } from "@/lib/support/constants";
import { resolveBusinessEmailBrand } from "./businessEmailBrand.server";
import { sendBusinessEmail } from "./sender";

/**
 * Staff-only alert: every AI phone line was in use when another call arrived.
 *
 * Best-effort like the other staff alerts: a delivery failure is logged and
 * reported as `false`, never thrown, because it is raised from the path that
 * is answering a live phone call.
 */

export type VoiceLinesFullAlertInput = {
  /** Calls the voice worker reported as live. */
  activeCalls: number;
  /** How many calls the worker takes at once. */
  lineLimit: number;
  /** When the full worker was observed. */
  observedAt: Date;
};

function alertRecipients(): string[] {
  // `||`, not `??`: a variable set to an empty string must not silence this.
  const configured =
    process.env.A2P_REVIEW_EMAIL || process.env.SUPPORT_EMAIL || SUPPORT_EMAIL;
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

export async function sendVoiceLinesFullAlertEmail(
  input: VoiceLinesFullAlertInput
): Promise<boolean> {
  const recipients = alertRecipients();
  if (recipients.length === 0) {
    console.warn("[email:voiceLinesFull] no recipients configured, skipping");
    return false;
  }

  try {
    const brand = await resolveBusinessEmailBrand(null);
    const lines = [
      `All ${input.lineLimit} AI phone lines were in use at ${input.observedAt.toISOString()} (UTC) when another call came in.`,
      "That caller may not have reached the AI assistant and would have got the usual missed-call follow-up instead. Calls already in progress were not affected.",
      "Once is not a problem. If this email keeps arriving, more callers want the AI at the same time than it can take, and the line limit on the voice worker needs to be raised.",
      "This alert is sent at most once an hour, so one email can stand for several callers. It is a warning sign, not an exact count: it can occasionally fire when the last free line was taken by the call being checked.",
      `Lines in use when checked: ${input.activeCalls} of ${input.lineLimit}.`,
    ];

    await sendBusinessEmail({
      brand,
      context: "voiceLinesFull",
      internal: true,
      message: {
        to: recipients,
        subject: "All AI phone lines were busy",
        text: lines.join("\n\n"),
        html: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join(""),
      },
    });
    return true;
  } catch (error) {
    console.error(
      "[email:voiceLinesFull] send failed",
      error instanceof Error ? error.name : "unknown"
    );
    return false;
  }
}
