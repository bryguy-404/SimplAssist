/**
 * Decides when an unexpected server problem is worth a staff email.
 *
 * Runtime-neutral on purpose (no `server-only`, no imports): the web app and
 * the worker scripts can both use it, each supplying its own way to send.
 *
 * Rules:
 * - One alert per distinct problem per quiet period (an hour by default). A
 *   problem repeating inside that hour is counted and the count is reported
 *   with the next alert, so a storm produces one email, not thousands.
 * - A hard cap on alerts per hour across all problems.
 * - A route that *returns* a 5xx (rather than crashing) only alerts once it
 *   has done so several times in a short window, because a single 503 is
 *   often a deliberate "try again shortly".
 * - Error text is scrubbed of phone numbers, email addresses, tokens and
 *   long secrets before it leaves the process, and cut short. This is
 *   pattern matching, not a guarantee: a name or a few words of free text
 *   quoted inside an error message would pass. Alerts go only to staff.
 * - Reporting never throws and never waits on the send.
 */

export type ErrorReportKind = "thrown" | "unhandled" | "response" | "client";

export type ErrorReport = {
  /** Short stable name for where this was seen, e.g. "stripe-webhook". */
  source: string;
  kind: ErrorReportKind;
  route?: string;
  method?: string;
  status?: number;
  digest?: string;
  error?: unknown;
};

export type ErrorAlert = {
  source: string;
  kind: ErrorReportKind;
  route: string | null;
  method: string | null;
  status: number | null;
  digest: string | null;
  errorName: string | null;
  /** Scrubbed and shortened. Never the raw error text. */
  message: string | null;
  observedAt: Date;
  /** Times this same problem was seen since its previous alert, this one included. */
  occurrences: number;
  /** Alerts for other problems that were dropped by the hourly cap since the last email. */
  droppedByCap: number;
};

export type ErrorAlerterOptions = {
  /** Returns true when somebody was actually told. */
  send: (alert: ErrorAlert) => Promise<boolean>;
  now?: () => number;
  quietMs?: number;
  hourlyCap?: number;
  responseThreshold?: number;
  responseWindowMs?: number;
  maxTracked?: number;
  /** After a failed send, how long before another send is attempted at all. */
  failureBackoffMs?: number;
};

const HOUR_MS = 60 * 60_000;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Removes personal data and secrets from text that is about to be emailed. */
export function scrubErrorText(value: string, maxLength = 300): string {
  // Record ids are not personal data and are the most useful part of an
  // error, so they are set aside before the number scrub and put back after.
  const ids: string[] = [];
  const withoutIds = value.replace(UUID, (match) => {
    ids.push(match);
    return `\u0000${ids.length - 1}\u0000`;
  });
  const scrubbed = withoutIds
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "[token]")
    .replace(/\b(?:sk|pk|rk|whsec|re|key|KEY)_[A-Za-z0-9_]{8,}/g, "[secret]")
    .replace(/\+?\d[\d\s().-]{5,}\d/g, "[number]")
    .replace(/[A-Za-z0-9_\-+/=]{32,}/g, (match) => (looksLikeRoutePath(match) ? match : "[long-value]"))
    // eslint-disable-next-line no-control-regex
    .replace(/\u0000(\d+)\u0000/g, (_match, index: string) => ids[Number(index)] ?? "[id]");
  const singleLine = scrubbed.replace(/\s+/g, " ").trim();
  return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength)}…` : singleLine;
}

/**
 * A long run of letters, hyphens and slashes is usually a secret, but it is
 * also what a route such as internal/messaging/ai-reply-jobs/sweep looks
 * like, and the route is the most useful line of an alert. A value is kept
 * only when every part between slashes is a short lowercase word.
 */
function looksLikeRoutePath(value: string): boolean {
  if (!value.includes("/")) return false;
  return value.split("/").every((part) => part === "" || /^[a-z][a-z-]{0,29}$/.test(part));
}

function describeError(error: unknown): { name: string | null; message: string | null } {
  if (error instanceof Error) {
    return {
      name: scrubErrorText(error.name || "Error", 80),
      message: error.message ? scrubErrorText(error.message) : null,
    };
  }
  if (typeof error === "string" && error) return { name: null, message: scrubErrorText(error) };
  if (error && typeof error === "object") {
    const record = error as { name?: unknown; message?: unknown; code?: unknown };
    const name = typeof record.name === "string" ? record.name : typeof record.code === "string" ? record.code : null;
    return {
      name: name ? scrubErrorText(name, 80) : null,
      message: typeof record.message === "string" && record.message ? scrubErrorText(record.message) : null,
    };
  }
  return { name: null, message: null };
}

type Tracked = { quietUntil: number; pending: number; responseTimes: number[]; touched: number };

export function createErrorAlerter(options: ErrorAlerterOptions) {
  const now = options.now ?? Date.now;
  const quietMs = options.quietMs ?? HOUR_MS;
  const hourlyCap = options.hourlyCap ?? 6;
  const responseThreshold = options.responseThreshold ?? 3;
  const responseWindowMs = options.responseWindowMs ?? 10 * 60_000;
  const maxTracked = options.maxTracked ?? 500;
  const failureBackoffMs = options.failureBackoffMs ?? 5 * 60_000;

  const tracked = new Map<string, Tracked>();
  let sentTimes: number[] = [];
  let droppedByCap = 0;
  // While the email provider is failing, nothing is sent until this time, so
  // an error storm cannot turn into a storm of calls to the provider (which
  // customer email shares).
  let sendBlockedUntil = 0;

  function entry(fingerprint: string, at: number): Tracked {
    let state = tracked.get(fingerprint);
    if (!state) {
      if (tracked.size >= maxTracked) {
        // Forget the problem seen longest ago; the map must not grow forever.
        let oldestKey: string | null = null;
        let oldest = Infinity;
        tracked.forEach((value, key) => {
          if (value.touched < oldest) {
            oldest = value.touched;
            oldestKey = key;
          }
        });
        if (oldestKey !== null) tracked.delete(oldestKey);
      }
      state = { quietUntil: 0, pending: 0, responseTimes: [], touched: at };
      tracked.set(fingerprint, state);
    }
    state.touched = at;
    return state;
  }

  function report(input: ErrorReport): void {
    try {
      const at = now();
      const described = describeError(input.error);
      const source = scrubErrorText(input.source, 80);
      const route = input.route ? scrubErrorText(input.route.split("?")[0], 160) : null;
      const method = input.method ? input.method.toUpperCase().slice(0, 10) : null;
      const status = typeof input.status === "number" ? input.status : null;
      const digest = input.digest ? scrubErrorText(input.digest, 80) : null;
      const fingerprint = [source, input.kind, method, route, status, described.name, described.message?.slice(0, 120)].join("|");
      const state = entry(fingerprint, at);

      if (input.kind === "response") {
        state.responseTimes = state.responseTimes.filter((time) => at - time < responseWindowMs);
        state.responseTimes.push(at);
        if (state.responseTimes.length < responseThreshold) return;
      }

      state.pending += 1;
      if (at < state.quietUntil || at < sendBlockedUntil) return;

      sentTimes = sentTimes.filter((time) => at - time < HOUR_MS);
      if (sentTimes.length >= hourlyCap) {
        droppedByCap += 1;
        return;
      }

      const alert: ErrorAlert = {
        source, kind: input.kind, route, method, status, digest,
        errorName: described.name, message: described.message,
        observedAt: new Date(at), occurrences: state.pending, droppedByCap,
      };
      const occurrences = state.pending;
      const dropped = droppedByCap;
      state.quietUntil = at + quietMs;
      state.pending = 0;
      state.responseTimes = [];
      droppedByCap = 0;
      sentTimes.push(at);

      const undo = () => {
        // Nobody was told: let a later occurrence try again once the backoff
        // has passed, and give the hourly allowance back.
        state.quietUntil = 0;
        sendBlockedUntil = Math.max(sendBlockedUntil, now() + failureBackoffMs);
        state.pending += occurrences;
        droppedByCap += dropped;
        const index = sentTimes.indexOf(at);
        if (index >= 0) sentTimes.splice(index, 1);
      };
      void Promise.resolve()
        .then(() => options.send(alert))
        .then((sent) => {
          if (!sent) undo();
        })
        .catch(undo);
    } catch {
      // Reporting a problem must never become a problem.
    }
  }

  return {
    report,
    /** Test hook: forget everything. */
    reset(): void {
      tracked.clear();
      sentTimes = [];
      droppedByCap = 0;
      sendBlockedUntil = 0;
    },
  };
}

/**
 * Next.js signals redirects, "not found" and rendering bail-outs by throwing.
 * Those are normal control flow, not failures.
 */
export function isFrameworkControlFlowError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const digest = (error as { digest?: unknown }).digest;
  if (typeof digest !== "string") return false;
  return (
    digest.startsWith("NEXT_REDIRECT") ||
    digest.startsWith("NEXT_NOT_FOUND") ||
    digest.startsWith("NEXT_HTTP_ERROR_FALLBACK") ||
    digest === "DYNAMIC_SERVER_USAGE" ||
    digest === "BAILOUT_TO_CLIENT_SIDE_RENDERING"
  );
}
