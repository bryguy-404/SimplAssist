import "server-only";

import { sendBrandStatusUnrecognizedAlertEmail } from "@/lib/email/brandStatusUnrecognizedAlert";
import { supabaseAdmin } from "@/lib/supabase/admin";
import {
  describeUnrecognizedBrandStatus,
  type BrandStatusInput,
} from "./statusMapper";

/**
 * Tells SimplAssist staff when Telnyx reports a brand status the mapper does
 * not understand. Such a status changes nothing on the account, so without
 * this the customer waits in "pending" and nobody is told.
 *
 * Best-effort, like the stuck-create alerts: it never throws and never waits
 * longer than the deadline, because it runs inside webhook and status-check
 * work that must not fail or stall because of an alert.
 *
 * One email per brand and status. The record of "already told" is a row in
 * the registration audit table, written before the email is sent.
 */

/**
 * Audit `event_type` for the "already told" record. The column is free text
 * (see TELNYX_EVENT_TYPES in src/types/database.ts); the admin activity view
 * shows unknown types under a generic title.
 */
export const BRAND_STATUS_UNRECOGNIZED_EVENT = "brand_status_unrecognized";

/** Replaces the status on a record whose email could not be sent. */
const ALERT_NOT_SENT_STATUS = "alert_not_sent";

const ALERT_DEADLINE_MS = 8_000;

async function withinDeadline(work: () => Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.warn("[registration:brandStatusAlert] still sending");
      resolve();
    }, ALERT_DEADLINE_MS);
  });
  try {
    await Promise.race([
      work().catch((error) => {
        console.error(
          "[registration:brandStatusAlert] failed",
          error instanceof Error ? error.message : "unknown"
        );
      }),
      deadline,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function recordsFor(businessId: string, brandId: string, statusShape: string) {
  return supabaseAdmin
    .from("telnyx_registration_events")
    .select("id")
    .eq("business_id", businessId)
    .eq("event_type", BRAND_STATUS_UNRECOGNIZED_EVENT)
    .eq("telnyx_resource_id", brandId)
    .eq("status", statusShape);
}

export async function alertUnrecognizedBrandStatus(
  args: BrandStatusInput & {
    businessId: string;
    brandId: string | null | undefined;
    /** Where the status was seen, kept on the audit row. */
    source: "webhook" | "status_check";
  }
): Promise<void> {
  const statusShape = describeUnrecognizedBrandStatus(args);
  const brandId = args.brandId?.trim();
  // A status the mapper understands, or one with no brand to name, is not
  // reported.
  if (!statusShape || !brandId) return;

  await withinDeadline(async () => {
    const { data: earlier, error: earlierError } = await recordsFor(
      args.businessId,
      brandId,
      statusShape
    ).limit(1);
    if (earlierError) throw new Error("alert history read failed");
    if (earlier && earlier.length > 0) return;

    const { data: recorded, error: recordError } = await supabaseAdmin
      .from("telnyx_registration_events")
      .insert({
        business_id: args.businessId,
        event_type: BRAND_STATUS_UNRECOGNIZED_EVENT,
        telnyx_resource_type: "brand",
        telnyx_resource_id: brandId,
        status: statusShape,
        raw_payload: { source: args.source, statusShape },
      })
      .select("id")
      .single<{ id: string }>();
    if (recordError || !recorded) throw new Error("alert record failed");

    // Two deliveries arriving together can both get this far. Each has a
    // record now, so only the one holding the earliest record sends.
    const { data: first, error: firstError } = await recordsFor(
      args.businessId,
      brandId,
      statusShape
    )
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(1)
      .maybeSingle<{ id: string }>();
    if (firstError) throw new Error("alert order read failed");
    if (first && first.id !== recorded.id) return;

    const sent = await sendBrandStatusUnrecognizedAlertEmail({
      businessId: args.businessId,
      brandId,
      statusShape,
    });
    if (!sent) {
      // Nobody was told. Keep the row for the audit trail but stop it counting
      // as "already told", so the next time this status is seen (the next
      // delivery or status check) the alert is tried again.
      const { error: releaseError } = await supabaseAdmin
        .from("telnyx_registration_events")
        .update({ status: ALERT_NOT_SENT_STATUS })
        .eq("id", recorded.id)
        .eq("business_id", args.businessId)
        .eq("event_type", BRAND_STATUS_UNRECOGNIZED_EVENT);
      if (releaseError) throw new Error("alert record release failed");
    }
  });
}
