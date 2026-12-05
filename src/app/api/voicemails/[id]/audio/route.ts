import { NextRequest, NextResponse } from "next/server";
import { requireFreshWorkspaceRouteAccess } from "@/lib/customer/workspaceRouteResponse.server";
import { telnyx } from "@/lib/messaging/client";
import { proxyVoiceRecording } from "@/lib/voice/recording";
import { loadVoicemailForPlayback } from "@/lib/voice/voicemail.server";

export const dynamic = "force-dynamic";

/**
 * Streams one voicemail to the signed-in owner of the business it was left
 * for. The lookup is scoped to that business, so another account's recording
 * id is indistinguishable from one that does not exist.
 */
export async function GET(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const workspace = await requireFreshWorkspaceRouteAccess();
  if (!workspace.ok) return workspace.response;
  const params = await props.params;
  let voicemail;
  try {
    voicemail = await loadVoicemailForPlayback(
      workspace.access.business.id,
      params.id,
    );
  } catch {
    return NextResponse.json(
      { error: "Voicemail lookup unavailable" },
      { status: 503 },
    );
  }
  if (!voicemail) return new NextResponse("Not found", { status: 404 });
  try {
    // Re-checks with the provider that this recording belongs to the stored
    // call before any audio is streamed.
    return await proxyVoiceRecording(
      telnyx,
      voicemail.recording_id,
      voicemail,
      request.headers.get("range"),
    );
  } catch {
    return new NextResponse("Recording unavailable", { status: 502 });
  }
}
