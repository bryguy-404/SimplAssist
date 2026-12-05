import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { runTelnyxReleaseTick } from "@/lib/messaging/release/worker.server";

/**
 * Trigger for the automatic Telnyx release worker.
 *
 * Call it on a schedule (any frequency: the worker does real work at most
 * once an hour) with `Authorization: Bearer <TELNYX_RELEASE_WORKER_TOKEN>`.
 * The token must be at least 32 characters; while it is unset the route
 * answers 404 to everyone.
 *
 * This route is not the kill switch. Whether anything is released is decided
 * by TELNYX_REMOTE_RELEASE_ENABLED and the release configuration row in the
 * database; see docs/telnyx-number-release.md.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  const token = process.env.TELNYX_RELEASE_WORKER_TOKEN || "";
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(request.headers.get("authorization") || "");
  if (
    token.length < 32 ||
    expected.length !== actual.length ||
    !timingSafeEqual(expected, actual)
  ) {
    return new NextResponse("Not found", { status: 404 });
  }

  const headers = { "Cache-Control": "no-store" };
  try {
    const result = await runTelnyxReleaseTick();
    // Counts only: ids and phone numbers go to staff by email, not to the
    // scheduler's response log.
    return NextResponse.json(
      {
        ran: result.ran,
        skipped: result.skipped ?? null,
        prepared: result.prepared,
        completed: result.completed,
        canceled: result.canceled,
        deferred: result.deferred,
        released: result.released.length,
        failures: result.failures.length,
        attention: result.attention.length,
      },
      {
        status:
          result.skipped === "state_unavailable" || result.failures.length > 0
            ? 503
            : 200,
        headers,
      }
    );
  } catch {
    return NextResponse.json(
      { error: "Number release needs retry" },
      { status: 503, headers }
    );
  }
}
