import "server-only";

import { sendRegistrationStuckAlertEmail } from "@/lib/email/registrationStuckAlert";
import { supabaseAdmin } from "@/lib/supabase/admin";

/**
 * Tells SimplAssist staff when a provider create is stuck. Every export here
 * is best-effort: it never throws and never waits longer than the deadline,
 * because it runs inside a customer's registration attempt.
 */

type AlertedResourceType = "messaging_profile" | "voice_application" | "phone_number";

const RESOURCE_LABELS: Record<AlertedResourceType, string> = {
  messaging_profile: "messaging profile",
  voice_application: "voice application",
  phone_number: "phone number order",
};

const ALERT_DEADLINE_MS = 8_000;
const REJECTION_ALERT_QUIET_MS = 24 * 60 * 60 * 1000;

async function withinDeadline(context: string, work: () => Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[registration:stuckAlert] ${context}: still sending`);
      resolve();
    }, ALERT_DEADLINE_MS);
  });
  try {
    await Promise.race([
      work().catch((error) => {
        console.error(
          `[registration:stuckAlert] ${context}: failed`,
          error instanceof Error ? error.name : "unknown"
        );
      }),
      deadline,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const SELF_CLEARING_STAMP = "(expected to clear by itself)";

/**
 * A Retry was refused because an earlier create is still unresolved. The
 * intent row is stamped first, so each stuck intent alerts at most once no
 * matter how many times the customer retries.
 *
 * One exception: staff who were told the block clears by itself are told once
 * more if it later turns out that it will not (the provider now shows the
 * earlier attempt may have created something).
 */
export async function alertBlockedProviderCreate(args: {
  businessId: string;
  resourceType: AlertedResourceType;
  intentId: string;
  /** When the block lifts on its own; null when it never does. */
  clearsAt: number | null;
}): Promise<void> {
  await withinDeadline("blocked", async () => {
    const stampText = `Retry refused while this attempt was unresolved; staff alerted ${new Date().toISOString()}`;
    const { data: firstStamp, error } = await supabaseAdmin
      .from("telnyx_registration_events")
      .update({
        rejection_reason:
          args.clearsAt === null
            ? stampText
            : `${stampText} ${SELF_CLEARING_STAMP}`,
      })
      .eq("id", args.intentId)
      .eq("business_id", args.businessId)
      .eq("status", "started")
      .is("rejection_reason", null)
      .select("id")
      .maybeSingle<{ id: string }>();
    if (error) throw new Error("alert stamp failed");

    let stamped = firstStamp;
    if (!stamped && args.clearsAt === null) {
      const { data: correction, error: correctionError } = await supabaseAdmin
        .from("telnyx_registration_events")
        .update({ rejection_reason: stampText })
        .eq("id", args.intentId)
        .eq("business_id", args.businessId)
        .eq("status", "started")
        .like("rejection_reason", `%${SELF_CLEARING_STAMP}`)
        .select("id")
        .maybeSingle<{ id: string }>();
      if (correctionError) throw new Error("alert stamp failed");
      stamped = correction;
    }
    if (!stamped) return;

    await sendRegistrationStuckAlertEmail({
      kind: "blocked",
      businessId: args.businessId,
      resourceLabel: RESOURCE_LABELS[args.resourceType],
      intentId: args.intentId,
      clearsInMinutes:
        args.clearsAt === null
          ? null
          : Math.max(0, Math.ceil((args.clearsAt - Date.now()) / 60_000)),
    });
  });
}

/**
 * Telnyx definitely refused a create. Each Retry records a new refused
 * attempt, so repeats for the same business and step stay quiet for a day.
 * Call this only for the attempt the caller itself just marked `rejected`.
 */
export async function alertRejectedProviderCreate(args: {
  businessId: string;
  eventType: string;
  resourceType: AlertedResourceType;
  intentId: string;
  reason: string;
}): Promise<void> {
  await withinDeadline("rejected", async () => {
    const since = new Date(Date.now() - REJECTION_ALERT_QUIET_MS).toISOString();
    const { data: earlier, error } = await supabaseAdmin
      .from("telnyx_registration_events")
      .select("id")
      .eq("business_id", args.businessId)
      .eq("event_type", args.eventType)
      .eq("status", "rejected")
      .gte("created_at", since)
      .neq("id", args.intentId)
      .limit(1);
    if (error) throw new Error("alert history read failed");
    if (earlier && earlier.length > 0) return;

    await sendRegistrationStuckAlertEmail({
      kind: "rejected",
      businessId: args.businessId,
      resourceLabel: RESOURCE_LABELS[args.resourceType],
      intentId: args.intentId,
      reason: args.reason,
    });
  });
}
