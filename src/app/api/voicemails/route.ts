import { NextRequest, NextResponse } from "next/server";
import { requireFreshWorkspaceRouteAccess } from "@/lib/customer/workspaceRouteResponse.server";
import {
  listVoicemails,
  listVoicemailsForConversation,
} from "@/lib/voice/voicemail.server";

export const dynamic = "force-dynamic";

/**
 * Voicemails for the signed-in owner's own business. With `?conversation=`
 * it returns only those left by that conversation's contact.
 */
export async function GET(request: NextRequest) {
  const workspace = await requireFreshWorkspaceRouteAccess();
  if (!workspace.ok) return workspace.response;
  const headers = {
    "Cache-Control": "private, no-store, max-age=0",
    Vary: "Cookie",
  };
  const businessId = workspace.access.business.id;
  const conversationId = request.nextUrl.searchParams.get("conversation");
  try {
    if (conversationId) {
      const voicemails = await listVoicemailsForConversation(
        businessId,
        conversationId,
      );
      if (voicemails === null)
        return NextResponse.json(
          { error: "Conversation not found" },
          { status: 404, headers },
        );
      return NextResponse.json({ conversationId, voicemails }, { headers });
    }
    return NextResponse.json(
      { voicemails: await listVoicemails(businessId) },
      { headers },
    );
  } catch {
    return NextResponse.json(
      { error: "Voicemails are temporarily unavailable", retryable: true },
      { status: 503, headers },
    );
  }
}
