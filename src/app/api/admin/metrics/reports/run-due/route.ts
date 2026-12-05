import { withErrorReporting } from "@/lib/monitoring/withErrorReporting";
import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";

// Constant-time check of the dedicated cron secret, the same way the other
// internal routes do it. An unset secret never matches. Lengths are compared
// first because timingSafeEqual needs equal-length buffers.
function isAuthorizedCronRequest(request: NextRequest): boolean {
  const secret = process.env.METRICS_REPORTS_CRON_SECRET;
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  return (
    expected.length === supplied.length && timingSafeEqual(expected, supplied)
  );
}

async function handlePost(request: NextRequest) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    // Keep all service-role/provider imports behind the dedicated cron secret.
    const { metricsReportRunSummarySchema, runDueMetricsReports } =
      await import("@/lib/admin/metricsReportRunner.server");
    const summary = metricsReportRunSummarySchema.safeParse(
      await runDueMetricsReports(),
    );
    if (!summary.success) throw new Error("invalid_metrics_report_run_summary");
    return NextResponse.json(summary.data);
  } catch {
    // Database/provider errors can contain frozen recipients or payload data.
    // Log only this stable route classification.
    console.error("[metrics-report-runner] run failed");
    return NextResponse.json(
      { error: "metrics_report_run_failed" },
      { status: 500 },
    );
  }
}

// Staff are emailed when this route crashes or keeps answering with a server
// error (rate-limited; see src/lib/monitoring).
export const POST = withErrorReporting("admin/metrics/reports/run-due", handlePost);
