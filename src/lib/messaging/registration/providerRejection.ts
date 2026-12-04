import { APIError } from "telnyx";

/**
 * HTTP statuses on which Telnyx answered the request and refused it, so the
 * create provably produced nothing: malformed or invalid input, missing
 * authentication or permission, insufficient funds, an unknown route, or a
 * rate limit applied before processing.
 *
 * Deliberately absent, because the resource may exist afterwards:
 * - 408 (the request may still complete after the timeout),
 * - 409 (a conflict can mean an earlier attempt already created it),
 * - every 5xx, and every transport failure, which carries no status at all.
 */
const DEFINITE_REJECTION_STATUSES: ReadonlySet<number> = new Set([
  400, 401, 402, 403, 404, 405, 422, 429,
]);

/**
 * True only for a real Telnyx HTTP response in the set above. Connection
 * errors, timeouts, aborts and non-SDK errors (for example a 2xx whose body
 * could not be used) stay ambiguous and must keep the create fenced.
 */
export function isDefiniteProviderRejection(error: unknown): boolean {
  return (
    error instanceof APIError &&
    typeof error.status === "number" &&
    DEFINITE_REJECTION_STATUSES.has(error.status)
  );
}

const MAX_REJECTION_SUMMARY_LENGTH = 300;

/** Short, log-safe summary such as `HTTP 422: Name is too long`. */
export function describeProviderRejection(error: unknown): string {
  if (!(error instanceof APIError) || typeof error.status !== "number") {
    return "Telnyx refused the request.";
  }
  const detail = firstProviderErrorDetail(error.error);
  const summary = detail
    ? `HTTP ${error.status}: ${detail}`
    : `HTTP ${error.status}`;
  return summary.length > MAX_REJECTION_SUMMARY_LENGTH
    ? `${summary.slice(0, MAX_REJECTION_SUMMARY_LENGTH - 1)}…`
    : summary;
}

function firstProviderErrorDetail(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return null;
  for (const item of errors) {
    if (!item || typeof item !== "object") continue;
    const entry = item as { detail?: unknown; title?: unknown };
    for (const value of [entry.detail, entry.title]) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return null;
}
