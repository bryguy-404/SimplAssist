import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  workspace: vi.fn(),
  list: vi.fn(),
  listForConversation: vi.fn(),
}));
vi.mock("@/lib/customer/workspaceRouteResponse.server", () => ({
  requireFreshWorkspaceRouteAccess: mocks.workspace,
}));
vi.mock("@/lib/voice/voicemail.server", () => ({
  listVoicemails: mocks.list,
  listVoicemailsForConversation: mocks.listForConversation,
}));

import { GET } from "./route";

const request = (query = "") =>
  new NextRequest(`https://simplassist.com/api/voicemails${query}`);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.workspace.mockResolvedValue({
    ok: true,
    access: { business: { id: "business" } },
  });
});

describe("GET /api/voicemails", () => {
  it("requires a signed-in workspace before reading anything", async () => {
    mocks.workspace.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Sign in" }, { status: 401 }),
    });

    expect((await GET(request())).status).toBe(401);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.listForConversation).not.toHaveBeenCalled();
  });

  it("lists voicemails for the signed-in business only and is never cached", async () => {
    mocks.list.mockResolvedValue([{ id: "rec_1" }]);

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ voicemails: [{ id: "rec_1" }] });
    expect(mocks.list).toHaveBeenCalledWith("business");
    expect(response.headers.get("Cache-Control")).toContain("no-store");
  });

  it("scopes a conversation's voicemails to the signed-in business", async () => {
    mocks.listForConversation.mockResolvedValue([]);

    const response = await GET(request("?conversation=conversation"));

    expect(await response.json()).toEqual({
      conversationId: "conversation",
      voicemails: [],
    });
    expect(mocks.listForConversation).toHaveBeenCalledWith(
      "business",
      "conversation",
    );
  });

  it("answers 404 for a conversation that is not this business's", async () => {
    mocks.listForConversation.mockResolvedValue(null);

    expect((await GET(request("?conversation=other"))).status).toBe(404);
  });

  it("answers 503 when voicemails cannot be read", async () => {
    mocks.list.mockRejectedValue(new Error("voicemails_unavailable"));

    expect((await GET(request())).status).toBe(503);
  });
});
