import {
  createErrorAlerter,
  isFrameworkControlFlowError,
  type ErrorAlert,
  type ErrorReport,
} from "./errorAlerts";

/**
 * The web app's one way to tell staff about an unexpected failure.
 *
 * Call `reportServerError` from anywhere on the server. It returns at once,
 * never throws and never waits on the email. Rate limits and data scrubbing
 * live in `errorAlerts.ts`.
 *
 * Alerts are only sent from a production build, and can be switched off
 * without a deploy by setting SERVER_ERROR_ALERTS=off on the web service.
 */

// The email stack is loaded lazily, once, so that loading this module can
// never fail a request and nothing is loaded until there is something to send.
let emailModule: Promise<typeof import("@/lib/email/serverErrorAlert")> | null = null;
async function sendAlert(alert: ErrorAlert): Promise<boolean> {
  emailModule ??= import("@/lib/email/serverErrorAlert");
  try {
    const { sendServerErrorAlertEmail } = await emailModule;
    return await sendServerErrorAlertEmail(alert);
  } catch {
    emailModule = null;
    return false;
  }
}

const alerter = createErrorAlerter({ send: sendAlert });

// Reports that arrive from browsers get their own, much smaller allowance so
// that nobody outside can use them to crowd out the server's own alerts.
const clientAlerter = createErrorAlerter({ hourlyCap: 1, send: sendAlert });

// The same error can be seen twice (a route wrapper and the framework hook).
const alreadyReported = new WeakSet<object>();

export function serverErrorAlertsEnabled(): boolean {
  return (
    process.env.NODE_ENV === "production" &&
    process.env.SERVER_ERROR_ALERTS?.trim().toLowerCase() !== "off"
  );
}

export type ServerErrorContext = Omit<ErrorReport, "error" | "kind"> & {
  kind?: ErrorReport["kind"];
};

export function reportServerError(error: unknown, context: ServerErrorContext): void {
  try {
    if (!serverErrorAlertsEnabled()) return;
    if (isFrameworkControlFlowError(error)) return;
    if (error && typeof error === "object") {
      if (alreadyReported.has(error)) return;
      alreadyReported.add(error);
    }
    alerter.report({ ...context, kind: context.kind ?? "thrown", error });
  } catch {
    // Reporting a problem must never become a problem.
  }
}

/** A handler chose to answer with a 5xx. Alerts only when that keeps happening. */
export function reportServerErrorResponse(context: Omit<ServerErrorContext, "kind"> & { status: number }): void {
  try {
    if (!serverErrorAlertsEnabled()) return;
    alerter.report({ ...context, kind: "response" });
  } catch {
    // Reporting a problem must never become a problem.
  }
}

/**
 * A browser showed the "Something went wrong" screen. Every such report is
 * treated as the same problem (the page is carried as detail, not identity),
 * so this can never send more than one email an hour.
 */
export function reportClientPageError(details: { digest: string | null; path: string | null }): void {
  try {
    if (!serverErrorAlertsEnabled()) return;
    clientAlerter.report({
      source: "error-screen",
      kind: "client",
      digest: [details.digest, details.path ? `page ${details.path}` : null].filter(Boolean).join(" on ") || undefined,
    });
  } catch {
    // Reporting a problem must never become a problem.
  }
}

/** Test hook: forget every quiet period and count. */
export function resetServerErrorAlertsForTests(): void {
  alerter.reset();
  clientAlerter.reset();
}
