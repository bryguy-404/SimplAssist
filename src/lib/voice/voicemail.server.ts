import "server-only";

import { supabaseAdmin } from "@/lib/supabase/admin";

/**
 * Voicemails a caller leaves after the greeting.
 *
 * The audio stays with the phone provider, exactly like AI call recordings:
 * this module stores only the identifiers needed to find and verify one
 * recording, and playback streams it through an authenticated route. Each
 * voicemail is also registered in `voice_recordings`, whose existing cleanup
 * deletes the audio at the provider after the retention period and when an
 * account is deleted.
 */

/** Matches the published retention for call audio. */
export const VOICEMAIL_RETENTION_DAYS = 30;

// Saving happens on the call webhook. It may make the owner's email wait a
// moment, but must never hold the provider's acknowledgement for long.
const SAVE_DEADLINE_MS = 3_000;
const LIST_LIMIT = 50;

export type VoicemailSaveInput = {
  businessId: string;
  callerPhone: string;
  recordingId: string;
  callControlId: string;
  callSessionId: string;
  /** Length of the message when the carrier reports it. */
  durationSeconds: number | null;
  recordedAt: string;
};

export type Voicemail = {
  id: string;
  callerPhone: string;
  recordedAt: string;
  durationSeconds: number | null;
  expiresAt: string;
  /** Authenticated playback route; never a provider link. */
  url: string;
};

type VoicemailRow = {
  recording_id: string;
  caller_phone: string;
  duration_seconds: number | null;
  recorded_at: string;
  expires_at: string;
};

type DbError = { code?: string | null } | null;

// The table arrives with its own migration. Until that is applied, reads and
// writes must behave as "no voicemails" instead of failing calls or pages.
function tableMissing(error: DbError): boolean {
  return error?.code === "42P01" || error?.code === "PGRST205";
}

/**
 * Best-effort: resolves true only when the voicemail can be played back.
 * Never throws and never waits longer than a few seconds, because it runs
 * while the provider is waiting for the call webhook to be acknowledged.
 */
export async function saveVoicemailRecording(
  input: VoicemailSaveInput,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      console.warn("[voicemail] save still running; continuing without it");
      resolve(false);
    }, SAVE_DEADLINE_MS);
  });
  try {
    return await Promise.race([persistVoicemail(input), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function persistVoicemail(input: VoicemailSaveInput): Promise<boolean> {
  try {
    const recorded = Date.parse(input.recordedAt);
    const recordedAt = Number.isFinite(recorded) ? recorded : Date.now();
    const expiresAt = new Date(
      recordedAt + VOICEMAIL_RETENTION_DAYS * 86_400_000,
    ).toISOString();
    const duration =
      input.durationSeconds !== null && Number.isFinite(input.durationSeconds)
        ? Math.min(3600, Math.max(0, Math.round(input.durationSeconds)))
        : null;

    // The recording id is the provider's own, so a redelivered webhook lands
    // on the same row and changes nothing.
    const { error } = await supabaseAdmin.from("voicemail_recordings").upsert(
      {
        recording_id: input.recordingId,
        business_id: input.businessId,
        caller_phone: input.callerPhone,
        call_control_id: input.callControlId,
        call_session_id: input.callSessionId,
        duration_seconds: duration,
        recorded_at: new Date(recordedAt).toISOString(),
        expires_at: expiresAt,
      },
      { onConflict: "recording_id", ignoreDuplicates: true },
    );
    if (error) {
      console.warn(
        `[voicemail] not saved for business ${input.businessId}: ${
          tableMissing(error) ? "storage not set up yet" : "write failed"
        }`,
      );
      return false;
    }

    // Hand the audio to the existing cleanup so it is deleted at the provider
    // on the same date, and at once if the account is deleted.
    const { error: cleanupError } = await supabaseAdmin
      .from("voice_recordings")
      .upsert(
        {
          recording_id: input.recordingId,
          session_id: null,
          business_id: input.businessId,
          delete_after: expiresAt,
        },
        { onConflict: "recording_id", ignoreDuplicates: true },
      );
    if (cleanupError) {
      // Still playable; it only means the provider copy is not auto-deleted.
      console.error(
        `[voicemail] audio cleanup was not scheduled for business ${input.businessId}`,
      );
    }
    return true;
  } catch (error) {
    console.error(
      "[voicemail] save failed",
      error instanceof Error ? error.name : "unknown",
    );
    return false;
  }
}

function toVoicemail(row: VoicemailRow): Voicemail {
  return {
    id: row.recording_id,
    callerPhone: row.caller_phone,
    recordedAt: row.recorded_at,
    durationSeconds: row.duration_seconds,
    expiresAt: row.expires_at,
    url: `/api/voicemails/${encodeURIComponent(row.recording_id)}/audio`,
  };
}

/** Unexpired voicemails for one business, newest first. */
export async function listVoicemails(
  businessId: string,
  options: { callerPhone?: string } = {},
): Promise<Voicemail[]> {
  let query = supabaseAdmin
    .from("voicemail_recordings")
    .select("recording_id,caller_phone,duration_seconds,recorded_at,expires_at")
    .eq("business_id", businessId)
    .gt("expires_at", new Date().toISOString());
  if (options.callerPhone) query = query.eq("caller_phone", options.callerPhone);
  const { data, error } = await query
    .order("recorded_at", { ascending: false })
    .limit(LIST_LIMIT);
  if (error) {
    if (tableMissing(error)) return [];
    throw new Error("voicemails_unavailable");
  }
  return ((data ?? []) as VoicemailRow[]).map(toVoicemail);
}

/**
 * Voicemails left by the contact of one conversation. Returns null when the
 * conversation does not belong to this business.
 */
export async function listVoicemailsForConversation(
  businessId: string,
  conversationId: string,
): Promise<Voicemail[] | null> {
  const conversation = await supabaseAdmin
    .from("conversations")
    .select("id,contact_id")
    .eq("id", conversationId)
    .eq("business_id", businessId)
    .maybeSingle();
  if (conversation.error) throw new Error("voicemails_unavailable");
  if (!conversation.data) return null;
  if (!conversation.data.contact_id) return [];
  const contact = await supabaseAdmin
    .from("contacts")
    .select("phone_number")
    .eq("id", conversation.data.contact_id)
    .eq("business_id", businessId)
    .maybeSingle();
  if (contact.error) throw new Error("voicemails_unavailable");
  const phone = contact.data?.phone_number;
  if (typeof phone !== "string" || !phone) return [];
  return listVoicemails(businessId, { callerPhone: phone });
}

export type VoicemailPlayback = {
  recording_id: string;
  call_control_id: string;
  call_session_id: string;
};

/**
 * The identifiers needed to stream one voicemail, only if it belongs to this
 * business and has not expired.
 */
export async function loadVoicemailForPlayback(
  businessId: string,
  recordingId: string,
): Promise<VoicemailPlayback | null> {
  const { data, error } = await supabaseAdmin
    .from("voicemail_recordings")
    .select("recording_id,call_control_id,call_session_id")
    .eq("recording_id", recordingId)
    .eq("business_id", businessId)
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();
  if (error) {
    if (tableMissing(error)) return null;
    throw new Error("voicemail_lookup_unavailable");
  }
  return (data as VoicemailPlayback | null) ?? null;
}

/**
 * Removes the caller details of voicemails past their retention date. The
 * audio itself is deleted separately by the voice recording cleanup. Safe to
 * call from any periodic job; returns how many rows were removed.
 */
export async function purgeExpiredVoicemailRecords(): Promise<number> {
  const { data, error } = await supabaseAdmin
    .from("voicemail_recordings")
    .delete()
    .lt("expires_at", new Date().toISOString())
    .select("recording_id");
  if (error) {
    if (tableMissing(error)) return 0;
    throw new Error("voicemail_purge_failed");
  }
  return data?.length ?? 0;
}

const PURGE_INTERVAL_MS = 60 * 60 * 1000;
let lastPurgeAt = 0;

/**
 * The same purge, at most once an hour per server process, shaped for a
 * frequent maintenance tick. A failed run is retried on the next tick.
 */
export async function purgeExpiredVoicemailRecordsHourly(): Promise<void> {
  const now = Date.now();
  if (now - lastPurgeAt < PURGE_INTERVAL_MS) return;
  await purgeExpiredVoicemailRecords();
  lastPurgeAt = now;
}
