import "server-only";

import { sendVoiceLinesFullAlertEmail } from "@/lib/email/voiceLinesFullAlert";
import { VOICE_WORKER_MAX_LIVE_CALLS } from "./routing";

/**
 * Tells SimplAssist staff when the voice worker had every line in use while a
 * new call was being routed. Runs on the path that answers a live call, so it
 * returns at once, never throws, and sends in the background.
 *
 * At most one email an hour per web process: a busy stretch produces one
 * alert, not one per caller. The hour is kept in memory, so a restart (or a
 * second web instance) can send one more; that is acceptable for an alert.
 */

const QUIET_MS = 60 * 60_000;
let quietUntil = 0;

export function notifyVoiceLinesFull(activeCalls: number): void {
  try {
    const now = Date.now();
    if (now < quietUntil) return;
    quietUntil = now + QUIET_MS;
    console.warn(
      `[voice:capacity] all lines in use (${activeCalls} of ${VOICE_WORKER_MAX_LIVE_CALLS}) while routing a new call`
    );
    void sendVoiceLinesFullAlertEmail({
      activeCalls,
      lineLimit: VOICE_WORKER_MAX_LIVE_CALLS,
      observedAt: new Date(now),
    })
      .then((sent) => {
        // Nobody was told, so the next full moment may try again.
        if (!sent) quietUntil = 0;
      })
      .catch(() => {
        quietUntil = 0;
      });
  } catch {
    // An alert must never affect call routing.
  }
}

/** Test hook: forget the quiet hour. */
export function resetVoiceLinesFullAlertForTests(): void {
  quietUntil = 0;
}
