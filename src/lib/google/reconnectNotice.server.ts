import "server-only";

import { sendCalendarDisconnectedEmail } from "@/lib/email/ownerAlerts";
import { supabaseAdmin } from "@/lib/supabase/admin";

/**
 * Tells a business owner, once, that Google has stopped accepting their
 * calendar connection.
 *
 * The fact is written to the database before anything else, so the email is
 * no longer a one-shot: if it cannot be sent it stays owed and the maintenance
 * pass tries again. The row is keyed to the exact credential Google rejected
 * (`credential_version`), which gives three properties for free:
 *
 * - the same broken connection never produces a second email, however many
 *   bookings or page loads run into it;
 * - a later, different rejection is a new incident and is announced again;
 * - a reconnect needs no cleanup, because the new credential has a new
 *   version and the old row simply stops matching.
 *
 * An owner who disconnects Google on purpose is never sent this email. Their
 * disconnect closes any notice that is still unsent, and as a second guard a
 * notice is only ever sent with no stored connection when this server removed
 * the rejected credential itself (`credential_removed`).
 */

const TABLE = "google_calendar_reconnect_notices";

/** A notice that still cannot be sent after this many tries is given up on. */
export const RECONNECT_NOTICE_MAX_ATTEMPTS = 6;
/** Minimum gap between two tries for the same notice. */
export const RECONNECT_NOTICE_RETRY_AFTER_MS = 10 * 60 * 1000;
/** How often the maintenance pass looks for notices still owed. */
const RETRY_PASS_INTERVAL_MS = 10 * 60 * 1000;
const RETRY_PASS_BATCH = 20;
// Recording runs inside calendar work that has its own tight deadline.
const RECORD_DEADLINE_MS = 3_000;

type NoticeRow = {
  business_id: string;
  credential_version: string;
  /** True once this server removed the rejected credential itself. */
  credential_removed: boolean | null;
  notified_at: string | null;
  notice_attempts: number;
  last_attempt_at: string | null;
};

export type ReconnectNoticeOutcome = "sent" | "failed" | "skipped";

/**
 * Durably note that Google rejected this credential. Call it before the
 * credential is removed, so a crash in between cannot lose the notice.
 *
 * Never throws. Returns false when the fact could not be saved.
 */
export async function recordGoogleCalendarReconnectNeeded(input: {
  businessId: string;
  credentialVersion: string;
}): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const write = writeNotice(input);
  // A write that outlives the deadline must not surface as an unhandled
  // rejection later.
  write.catch(() => undefined);
  try {
    await Promise.race([
      write,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("reconnect notice write timed out")),
          RECORD_DEADLINE_MS,
        );
      }),
    ]);
    return true;
  } catch (error) {
    console.error(
      "[google:reconnectNotice] could not record that a reconnect is needed",
      error instanceof Error ? error.message : "unknown",
    );
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function writeNotice(input: {
  businessId: string;
  credentialVersion: string;
}): Promise<void> {
  const { error: insertError } = await supabaseAdmin.from(TABLE).upsert(
    {
      business_id: input.businessId,
      credential_version: input.credentialVersion,
    },
    { onConflict: "business_id", ignoreDuplicates: true },
  );
  if (insertError) throw new Error("reconnect notice insert failed");

  // A row for an older credential describes a past incident. This rejection
  // is a new one: start its notice from scratch. A row for this same
  // credential is left exactly as it is.
  const { error: resetError } = await supabaseAdmin
    .from(TABLE)
    .update({
      credential_version: input.credentialVersion,
      credential_removed: false,
      detected_at: new Date().toISOString(),
      notified_at: null,
      notice_attempts: 0,
      last_attempt_at: null,
    })
    .eq("business_id", input.businessId)
    .neq("credential_version", input.credentialVersion);
  if (resetError) throw new Error("reconnect notice reset failed");
}

/**
 * Send the owner's notice after the rejection has been handled. Callers do
 * not await this: it never throws and never blocks calendar work.
 *
 * `connectionKept` is true when the rejected credential had to stay in place
 * because bookings were still in progress.
 */
export async function notifyGoogleCalendarReconnectNeeded(input: {
  businessId: string;
  connectionKept: boolean;
  /** Result of recordGoogleCalendarReconnectNeeded for this rejection. */
  recorded: boolean;
}): Promise<void> {
  try {
    if (input.recorded) {
      await deliverGoogleCalendarReconnectNotice(input.businessId, {
        // Not kept means this server has just removed the credential itself.
        credentialRemoved: !input.connectionKept,
      });
      return;
    }
    if (input.connectionKept) {
      // Nothing remembers that this owner was told, and the same rejection
      // will be seen again on the next calendar action. Sending now would
      // repeat on every one of them, so wait for a call that can record it.
      console.error(
        "[google:reconnectNotice] notice held back: it could not be recorded, and will be tried on the next calendar action",
      );
      return;
    }
    // The credential is gone, so this is the only chance to tell the owner.
    const sent = await sendCalendarDisconnectedEmail({
      businessId: input.businessId,
    });
    if (!sent) {
      console.error(
        "[google:reconnectNotice] notice could not be recorded or sent; the owner was not told",
      );
    }
  } catch (error) {
    console.error(
      "[google:reconnectNotice] notice failed and will be retried",
      error instanceof Error ? error.message : "unknown",
    );
  }
}

/**
 * Send one owed notice, if it is still true and its turn has come. Safe to
 * call from several places at once: only the caller that wins the claim sends.
 *
 * `credentialRemoved` is passed only by the code that has just removed the
 * rejected credential itself. It is saved on the notice first, so later
 * retries also know a missing connection is this server's doing.
 */
export async function deliverGoogleCalendarReconnectNotice(
  businessId: string,
  options: { credentialRemoved?: boolean } = {},
): Promise<ReconnectNoticeOutcome> {
  const { data: notice, error } = await supabaseAdmin
    .from(TABLE)
    .select(
      "business_id, credential_version, credential_removed, notified_at, notice_attempts, last_attempt_at",
    )
    .eq("business_id", businessId)
    .maybeSingle<NoticeRow>();
  if (error) throw new Error("reconnect notice lookup failed");
  if (!notice || notice.notified_at) return "skipped";

  let removedByServer = notice.credential_removed === true;
  if (options.credentialRemoved && !removedByServer) {
    // Saved before anything can return early, so a notice that has to wait
    // for its turn is not later mistaken for a deliberate disconnect.
    const { error: markError } = await supabaseAdmin
      .from(TABLE)
      .update({ credential_removed: true })
      .eq("business_id", businessId)
      .eq("credential_version", notice.credential_version);
    if (markError) throw new Error("reconnect notice removal mark failed");
    removedByServer = true;
  }

  if (notice.notice_attempts >= RECONNECT_NOTICE_MAX_ATTEMPTS) return "skipped";

  const now = Date.now();
  const lastAttempt = notice.last_attempt_at
    ? Date.parse(notice.last_attempt_at)
    : Number.NaN;
  if (
    Number.isFinite(lastAttempt) &&
    now - lastAttempt < RECONNECT_NOTICE_RETRY_AFTER_MS
  ) {
    return "skipped";
  }

  const { data: token, error: tokenError } = await supabaseAdmin
    .from("google_calendar_tokens")
    .select("credential_version")
    .eq("business_id", businessId)
    .maybeSingle<{ credential_version: string }>();
  if (tokenError) throw new Error("reconnect notice credential lookup failed");

  if (token && token.credential_version !== notice.credential_version) {
    // The owner has connected again since the rejection. Telling them to
    // reconnect now would be wrong, so drop the notice instead of sending it.
    const { error: dropError } = await supabaseAdmin
      .from(TABLE)
      .delete()
      .eq("business_id", businessId)
      .eq("credential_version", notice.credential_version)
      .is("notified_at", null);
    if (dropError) throw new Error("reconnect notice cleanup failed");
    return "skipped";
  }

  // No connection is stored and this server did not remove it, so someone
  // disconnected on purpose (the owner, or staff on their behalf). Asking them
  // to reconnect would be wrong. Nothing is sent; the turn is used up so the
  // notice goes quiet by itself. It is not deleted outright because, for a
  // moment right after this server removes a credential, a notice looks
  // exactly like this until the removal is saved on it just above.
  const deliberatelyDisconnected = !token && !removedByServer;

  // Claim this attempt. The compare on notice_attempts lets exactly one of
  // several simultaneous callers through.
  const attempt = notice.notice_attempts + 1;
  const { data: claimed, error: claimError } = await supabaseAdmin
    .from(TABLE)
    .update({
      notice_attempts: attempt,
      last_attempt_at: new Date(now).toISOString(),
    })
    .eq("business_id", businessId)
    .eq("credential_version", notice.credential_version)
    .eq("notice_attempts", notice.notice_attempts)
    .is("notified_at", null)
    .select("business_id");
  if (claimError) throw new Error("reconnect notice claim failed");
  if (!claimed?.length) return "skipped";
  if (deliberatelyDisconnected) return "skipped";

  const sent = await sendCalendarDisconnectedEmail({
    businessId,
    connectionKept: Boolean(token),
  });
  if (!sent) {
    console.error(
      attempt >= RECONNECT_NOTICE_MAX_ATTEMPTS
        ? `[google:reconnectNotice] notice not sent after ${attempt} attempts; giving up`
        : `[google:reconnectNotice] notice not sent (attempt ${attempt} of ${RECONNECT_NOTICE_MAX_ATTEMPTS}); it will be retried`,
    );
    return "failed";
  }

  const { error: stampError } = await supabaseAdmin
    .from(TABLE)
    .update({ notified_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .eq("credential_version", notice.credential_version);
  if (stampError) {
    // The email went out but is not marked. The worst case is one repeat
    // email after the retry gap, which is better than a silent failure.
    console.error(
      "[google:reconnectNotice] notice sent but could not be marked as sent",
    );
  }
  return "sent";
}

/**
 * The owner has disconnected Google on purpose: close any notice that has not
 * been sent yet, so they are not then emailed to "reconnect".
 *
 * A notice whose credential this server already removed is left alone: there
 * was nothing left for the owner to disconnect, and that notice is still owed.
 *
 * Never throws. Returns false when the notice could not be closed; delivery
 * still refuses to send it (see `deliberatelyDisconnected`).
 */
export async function closeGoogleCalendarReconnectNoticeOnDisconnect(
  businessId: string,
): Promise<boolean> {
  try {
    const { error } = await supabaseAdmin
      .from(TABLE)
      .delete()
      .eq("business_id", businessId)
      .is("notified_at", null)
      .eq("credential_removed", false);
    if (error) throw new Error("reconnect notice close failed");
    return true;
  } catch (error) {
    console.error(
      "[google:reconnectNotice] could not close the pending notice after a disconnect; it will not be sent",
      error instanceof Error ? error.message : "unknown",
    );
    return false;
  }
}

let lastRetryPassAt = 0;

/**
 * Retry notices that are still owed. Shaped for a frequent maintenance tick:
 * it does real work at most once every ten minutes per server process, and a
 * failed pass is retried on the next tick.
 */
export async function retryGoogleCalendarReconnectNotices(): Promise<void> {
  const now = Date.now();
  if (now - lastRetryPassAt < RETRY_PASS_INTERVAL_MS) return;

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select("business_id")
    .is("notified_at", null)
    .lt("notice_attempts", RECONNECT_NOTICE_MAX_ATTEMPTS)
    .order("detected_at", { ascending: true })
    .limit(RETRY_PASS_BATCH);
  if (error) throw new Error("reconnect notice retry lookup failed");
  lastRetryPassAt = now;

  for (const row of (data ?? []) as Array<{ business_id: string }>) {
    try {
      await deliverGoogleCalendarReconnectNotice(row.business_id);
    } catch (deliverError) {
      console.error(
        "[google:reconnectNotice] retry failed for one business; it stays owed",
        deliverError instanceof Error ? deliverError.message : "unknown",
      );
    }
  }
}

/**
 * True when the stored connection is one Google has already rejected, so
 * Settings must not describe it as connected. Fails towards "connected": a
 * lookup problem must not put a false warning in front of a healthy account.
 */
export async function googleCalendarNeedsReconnect(
  businessId: string,
  credentialVersion: string | null | undefined,
): Promise<boolean> {
  if (!credentialVersion) return false;
  try {
    const { data, error } = await supabaseAdmin
      .from(TABLE)
      .select("credential_version")
      .eq("business_id", businessId)
      .maybeSingle<{ credential_version: string }>();
    if (error) throw new Error("reconnect notice lookup failed");
    return data?.credential_version === credentialVersion;
  } catch (error) {
    console.error(
      "[google:reconnectNotice] could not check whether a reconnect is needed",
      error instanceof Error ? error.message : "unknown",
    );
    return false;
  }
}
