/**
 * Server start-up hook. Its only job is error monitoring: unexpected failures
 * are passed to `reportServerError`, which emails staff (rate-limited, with
 * personal details removed). See src/lib/monitoring.
 *
 * Nothing here may throw or slow a request down.
 */

type RequestErrorRequest = { path?: string; method?: string };
type RequestErrorContext = { routePath?: string; routeType?: string };

const REGISTERED = Symbol.for("simplassist.errorMonitoring.registered");

// Both hooks keep their work inside `if (process.env.NEXT_RUNTIME === "nodejs")`
// written exactly like that: the build then leaves the monitoring and email
// code out of the middleware (edge) bundle, which has no use for it. An early
// `return` on the opposite test does not have that effect.

export async function register(): Promise<void> {
  // The middleware (edge) runtime has no process-level events to watch.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const flags = globalThis as unknown as Record<symbol, boolean>;
    if (flags[REGISTERED]) return;
    flags[REGISTERED] = true;

    try {
      const { reportServerError } = await import("@/lib/monitoring/serverErrors.server");
      // Work started without `await` (for example a reply sent after a webhook
      // was acknowledged) fails here rather than in any request. The framework
      // already listens for these events and keeps the server running; these
      // listeners only add the staff alert.
      process.on("unhandledRejection", (reason) => {
        reportServerError(reason, { source: "background-work", kind: "unhandled" });
      });
      process.on("uncaughtExceptionMonitor", (error) => {
        reportServerError(error, { source: "web-process", kind: "unhandled" });
      });
    } catch {
      // Monitoring is optional; the app must start without it.
    }
  }
}

/**
 * Called by the framework for every uncaught error in a route handler, page
 * or server action (Next.js 15 and later; ignored by earlier versions).
 */
export async function onRequestError(
  error: unknown,
  request: RequestErrorRequest,
  context: RequestErrorContext
): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { reportServerError } = await import("@/lib/monitoring/serverErrors.server");
      const digest =
        error && typeof error === "object" && typeof (error as { digest?: unknown }).digest === "string"
          ? (error as { digest: string }).digest
          : undefined;
      reportServerError(error, {
        // The route pattern (e.g. /api/conversations/[id]), never the real URL.
        source: context?.routePath || "request",
        route: context?.routePath,
        method: request?.method,
        digest,
      });
    } catch {
      // Monitoring is optional.
    }
  }
}
