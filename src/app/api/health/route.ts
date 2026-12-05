import { NextResponse } from "next/server";

// Built once and served as a fixed response, exactly as Next.js 14 did by
// default for a GET handler that reads nothing from the request. Next.js 15
// would otherwise run it on every request.
export const dynamic = "force-static";

export async function GET() {
  return NextResponse.json({ status: "ok", timestamp: new Date().toISOString() });
}
