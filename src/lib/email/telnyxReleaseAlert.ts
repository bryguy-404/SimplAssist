import "server-only";

import { resolveBusinessEmailBrand } from "./businessEmailBrand.server";
import { internalAlertRecipients } from "./internalAlertRecipients";
import { sendBusinessEmail } from "./sender";

/**
 * Staff-only alert from the automatic Telnyx release worker.
 *
 * One email per worker run that did anything worth knowing: every phone
 * number, campaign, messaging profile or voice application it released,
 * every step that failed, and every business it would not release on its
 * own and wants a person to look at.
 *
 * Best-effort like the other staff alerts: a delivery failure is logged and
 * reported as `false`, never thrown. Businesses are named by id only; the
 * worker also runs for deleted accounts whose details are already erased.
 */

export type TelnyxReleaseAlertInput = {
  released: Array<{
    businessId: string;
    resourceType: string;
    /** Phone number in E.164 for numbers, otherwise the provider id. */
    identifier: string;
    code: string;
  }>;
  failures: Array<{
    businessId: string | null;
    stage: string;
    code: string;
  }>;
  attention: Array<{
    businessId: string;
    reasonType: string;
    outcome: string;
  }>;
  observedAt: Date;
};

const RESOURCE_LABELS: Record<string, string> = {
  phone_number: "Phone number released",
  phone_number_assignment: "Phone number removed from its campaign",
  campaign: "Carrier campaign deactivated",
  messaging_profile: "Messaging profile deleted",
  voice_application: "Voice application deleted",
};

const REASON_LABELS: Record<string, string> = {
  subscription_ended: "subscription ended",
  account_deletion: "account deleted",
};

/** Plain words for the codes staff most need to act on. */
const CODE_HINTS: Record<string, string> = {
  deletion_not_verified_number_kept:
    "this deleted account was never cleared for release, so its number is still held and billed at Telnyx; release it by hand or decide to keep it",
  release_overdue:
    "a deleted account's release is more than a week late; it is parked for you",
  provider_resource_missing:
    "Telnyx says this does not exist although nothing was ever sent for it; nothing was marked released, check it in the Telnyx portal",
  provider_ownership_changed:
    "at Telnyx this no longer carries the business's stamp; it was not touched",
  provider_outcome_unknown:
    "a call was sent to Telnyx and the answer never arrived; it is checked again before anything is re-sent",
  blocker_check_unavailable: "a database check did not answer; tried again in 6 hours",
  business_unavailable: "the business could not be read; tried again in 6 hours",
  prepare_unavailable: "the set-up step did not answer; tried again in 6 hours",
};

function withHint(code: string): string {
  if (code.startsWith("gave_up_waiting_")) {
    return `${code} (this step waited two days or more without being able to go ahead and is now parked for you)`;
  }
  const hint = CODE_HINTS[code];
  return hint ? `${code} (${hint})` : code;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function subjectFor(input: TelnyxReleaseAlertInput): string {
  const numbers = input.released.filter(
    (item) => item.resourceType === "phone_number"
  ).length;
  const parts: string[] = [];
  if (numbers > 0) {
    parts.push(`${numbers} phone number${numbers === 1 ? "" : "s"} released`);
  } else if (input.released.length > 0) {
    parts.push("carrier resources released");
  }
  if (input.failures.length > 0) {
    parts.push(
      `${input.failures.length} step${input.failures.length === 1 ? "" : "s"} failed`
    );
  }
  if (input.attention.length > 0) {
    parts.push(
      `${input.attention.length} business${input.attention.length === 1 ? "" : "es"} need${input.attention.length === 1 ? "s" : ""} a decision`
    );
  }
  return `Number release: ${parts.join(", ")}`;
}

export async function sendTelnyxReleaseAlertEmail(
  input: TelnyxReleaseAlertInput
): Promise<boolean> {
  if (
    input.released.length === 0 &&
    input.failures.length === 0 &&
    input.attention.length === 0
  ) {
    return false;
  }

  const recipients = internalAlertRecipients();
  if (recipients.length === 0) {
    console.warn("[email:telnyxRelease] no recipients configured, skipping");
    return false;
  }

  try {
    const brand = await resolveBusinessEmailBrand(null);
    const sections: Array<{ heading: string; lines: string[] }> = [];

    if (input.released.length > 0) {
      sections.push({
        heading: "Released at Telnyx (cannot be undone)",
        lines: input.released.map(
          (item) =>
            `${RESOURCE_LABELS[item.resourceType] ?? item.resourceType}: ${item.identifier} (business ${item.businessId}; ${item.code})`
        ),
      });
    }
    if (input.failures.length > 0) {
      sections.push({
        heading:
          "Steps that did not finish (each is retried or parked for you; only a step marked provider_outcome_unknown may have gone through at Telnyx)",
        lines: input.failures.map(
          (item) =>
            `${item.stage}: ${withHint(item.code)}${item.businessId ? ` (business ${item.businessId})` : ""}`
        ),
      });
    }
    if (input.attention.length > 0) {
      sections.push({
        heading:
          "Not released automatically: a person needs to decide (see docs/telnyx-number-release.md)",
        lines: input.attention.map(
          (item) =>
            `Business ${item.businessId} (${REASON_LABELS[item.reasonType] ?? item.reasonType}): ${withHint(item.outcome)}`
        ),
      });
    }

    const intro = `Automatic number release ran at ${input.observedAt.toISOString()} (UTC). Numbers are released 30 days after a subscription ends and 60 days after an account deletion.`;
    const text = [
      intro,
      ...sections.map(
        (section) =>
          `${section.heading}\n${section.lines.map((line) => `- ${line}`).join("\n")}`
      ),
    ].join("\n\n");
    const html = [
      `<p>${escapeHtml(intro)}</p>`,
      ...sections.map(
        (section) =>
          `<p><strong>${escapeHtml(section.heading)}</strong></p><ul>${section.lines
            .map((line) => `<li>${escapeHtml(line)}</li>`)
            .join("")}</ul>`
      ),
    ].join("");

    await sendBusinessEmail({
      brand,
      context: "telnyxRelease",
      internal: true,
      message: {
        to: recipients,
        subject: subjectFor(input),
        text,
        html,
      },
    });
    return true;
  } catch (error) {
    console.error(
      "[email:telnyxRelease] send failed",
      error instanceof Error ? error.name : "unknown"
    );
    return false;
  }
}
