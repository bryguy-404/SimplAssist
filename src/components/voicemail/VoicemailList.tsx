"use client";

import { useEffect, useState } from "react";
import { body, card, ink } from "@/lib/theme-v2/theme";
import { formatPhoneForDisplay } from "@/lib/phone/display";

export type VoicemailEntry = {
  id: string;
  callerPhone: string;
  recordedAt: string;
  durationSeconds: number | null;
  expiresAt: string;
  url: string;
};

type LoadState = { key: string; items?: VoicemailEntry[]; error?: boolean };

function useVoicemails(conversationId: string | null, revision = 0): LoadState | null {
  const key = conversationId ?? "all";
  const [state, setState] = useState<LoadState>({ key });
  useEffect(() => {
    const controller = new AbortController();
    setState({ key });
    void (async () => {
      try {
        const query = conversationId
          ? `?conversation=${encodeURIComponent(conversationId)}`
          : "";
        const response = await fetch(`/api/voicemails${query}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const result = await response.json();
        if (!response.ok || !Array.isArray(result.voicemails))
          throw new Error("unavailable");
        if (conversationId && result.conversationId !== conversationId)
          throw new Error("unavailable");
        if (!controller.signal.aborted)
          setState({ key, items: result.voicemails });
      } catch {
        if (!controller.signal.aborted) setState({ key, error: true });
      }
    })();
    return () => controller.abort();
  }, [conversationId, key, revision]);
  return state.key === key ? state : null;
}

function callerLabel(phone: string): string {
  return /^\+\d{8,15}$/.test(phone)
    ? formatPhoneForDisplay(phone)
    : "Hidden number";
}

function timestamp(value: string, withTime: boolean): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Time unavailable";
  return date.toLocaleString(
    "en-US",
    withTime ? { dateStyle: "medium", timeStyle: "short" } : { dateStyle: "medium" },
  );
}

function length(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

export function VoicemailPlayer({
  voicemail,
  showCaller,
}: {
  voicemail: VoicemailEntry;
  showCaller: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const caller = callerLabel(voicemail.callerPhone);
  return (
    <article className="min-w-0 space-y-2 [overflow-wrap:anywhere]">
      <p className={`text-sm ${ink}`}>
        {showCaller ? <span className="font-medium">{caller} · </span> : null}
        <time dateTime={voicemail.recordedAt}>
          {timestamp(voicemail.recordedAt, true)}
        </time>
        {voicemail.durationSeconds !== null
          ? ` · ${length(voicemail.durationSeconds)}`
          : ""}
      </p>
      <audio
        controls
        preload="none"
        className="w-full min-w-0 max-w-full"
        src={voicemail.url}
        onError={() => setFailed(true)}
        aria-label={`Voicemail from ${caller}`}
      />
      {failed ? (
        <p role="alert" className={`text-sm ${body}`}>
          This voicemail could not be played. It may have expired or be
          temporarily unavailable.
        </p>
      ) : null}
      <p className={`text-xs ${body}`}>
        Kept until {timestamp(voicemail.expiresAt, false)}.
      </p>
    </article>
  );
}

/**
 * Voicemails left by this conversation's contact. Renders nothing unless
 * there is at least one, so threads without voicemail look unchanged.
 */
export function VoicemailPanel({ conversationId }: { conversationId: string }) {
  const current = useVoicemails(conversationId);
  if (!current?.items?.length) return null;
  return (
    <section
      aria-label="Voicemail"
      className={`mb-4 space-y-3 rounded-xl border border-stone-200 p-3 dark:border-white/10 ${body}`}
    >
      <h4 className={`text-sm font-medium ${ink}`}>
        {current.items.length === 1
          ? "Voicemail"
          : `Voicemails (${current.items.length})`}
      </h4>
      {current.items.map((voicemail) => (
        <VoicemailPlayer key={voicemail.id} voicemail={voicemail} showCaller={false} />
      ))}
    </section>
  );
}

/** Every recent voicemail for the business, for the Voicemails page. */
export function VoicemailInbox() {
  const [revision, setRevision] = useState(0);
  const current = useVoicemails(null, revision);
  return (
    <section aria-label="Voicemails" className={`${card} space-y-5 p-5`}>
      {current?.error ? (
        <div className="space-y-2">
          <p role="alert" className={`text-sm ${body}`}>
            Voicemails could not be loaded.
          </p>
          <button
            type="button"
            className={`text-sm underline ${ink}`}
            onClick={() => setRevision((value) => value + 1)}
          >
            Try again
          </button>
        </div>
      ) : !current?.items ? (
        <p role="status" className={`text-sm ${body}`}>
          Loading voicemails…
        </p>
      ) : current.items.length === 0 ? (
        <p className={`text-sm ${body}`}>
          No voicemails in the last 30 days.
        </p>
      ) : (
        current.items.map((voicemail) => (
          <VoicemailPlayer key={voicemail.id} voicemail={voicemail} showCaller />
        ))
      )}
    </section>
  );
}
