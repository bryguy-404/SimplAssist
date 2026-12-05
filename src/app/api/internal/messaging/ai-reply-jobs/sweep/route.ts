import { withErrorReporting } from "@/lib/monitoring/withErrorReporting";
import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { sweepAiReplyJobs } from "@/lib/messaging/aiReplyJobsRunner.server";

export const dynamic = "force-dynamic";

// A heartbeat caller waits a limited time. A sweep that needs longer (the AI
// can take minutes on one reply) keeps going in the background; the next call
// joins it instead of starting a second one.
const SWEEP_WAIT_MS = 20_000;

/**
 * Finishes AI text replies that were interrupted by a restart, a crash or an
 * error. Protected like the other internal maintenance routes; meant to be
 * called on a short interval by a worker heartbeat.
 */
async function handlePost(request: NextRequest) {
  const token = process.env.VOICE_INTERNAL_TOKEN || "";
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(request.headers.get("authorization") || "");
  if (
    token.length < 32 ||
    expected.length !== actual.length ||
    !timingSafeEqual(expected, actual)
  )
    return new NextResponse("Not found", { status: 404 });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    sweepAiReplyJobs().then(
      (summary) => ({ state: "finished" as const, summary }),
      () => ({ state: "failed" as const }),
    ),
    new Promise<{ state: "running" }>((resolve) => {
      timer = setTimeout(() => resolve({ state: "running" }), SWEEP_WAIT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);

  const headers = { "Cache-Control": "no-store" };
  if (result.state === "failed")
    return NextResponse.json(
      { error: "AI reply sweep needs retry" },
      { status: 503, headers },
    );
  if (result.state === "running")
    return NextResponse.json({ ok: true, running: true }, { headers });
  return NextResponse.json({ ok: true, ...result.summary }, { headers });
}

// Staff are emailed when this route crashes or keeps answering with a server
// error (rate-limited; see src/lib/monitoring).
export const POST = withErrorReporting("internal/messaging/ai-reply-jobs/sweep", handlePost);
