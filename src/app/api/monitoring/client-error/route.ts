import { reportClientPageError } from "@/lib/monitoring/serverErrors.server";

export const dynamic = "force-dynamic";

/**
 * The "Something went wrong" screens call this so staff hear when a customer
 * hit one. It is public (signed-out visitors can hit errors too), so it
 * accepts only a short reference code and a page path, ignores everything
 * else, and always answers the same way. The same-origin check only keeps
 * ordinary browsers on other sites out; a script can fake it, so the real
 * protection is that the alert is limited to one email an hour, with its own
 * allowance, however often this is called.
 */

const MAX_BODY_BYTES = 1_000;
// Deliberately narrow: nothing here may look like a link or carry free text,
// because whatever passes ends up in a staff email.
const DIGEST = /^[A-Za-z0-9]{4,40}$/;
const PATH = /^\/[A-Za-z0-9\-_/]{0,120}$/;

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (!origin || !host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

export async function POST(request: Request): Promise<Response> {
  const done = () => new Response(null, { status: 204 });
  try {
    if (!sameOrigin(request)) return done();
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return done();
    const body = JSON.parse(raw) as { digest?: unknown; path?: unknown };
    const digest = typeof body.digest === "string" && DIGEST.test(body.digest) ? body.digest : null;
    const path = typeof body.path === "string" && PATH.test(body.path) ? body.path : null;
    if (!digest && !path) return done();
    reportClientPageError({ digest, path });
  } catch {
    // Malformed reports are dropped silently.
  }
  return done();
}
