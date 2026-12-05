import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  workspace: vi.fn(),
  load: vi.fn(),
  proxy: vi.fn(),
}));
vi.mock("@/lib/customer/workspaceRouteResponse.server", () => ({
  requireFreshWorkspaceRouteAccess: mocks.workspace,
}));
vi.mock("@/lib/voice/voicemail.server", () => ({
  loadVoicemailForPlayback: mocks.load,
}));
vi.mock("@/lib/messaging/client", () => ({ telnyx: { marker: "telnyx" } }));
vi.mock("@/lib/voice/recording", () => ({ proxyVoiceRecording: mocks.proxy }));

import { GET } from "./route";

const request = (headers?: Record<string, string>) =>
  new NextRequest("https://simplassist.com/api/voicemails/rec_1/audio", {
    headers,
  });
const params = { params: Promise.resolve({ id: "rec_1" }) };
const VOICEMAIL = {
  recording_id: "rec_1",
  call_control_id: "control_1",
  call_session_id: "session_1",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.workspace.mockResolvedValue({
    ok: true,
    access: { business: { id: "business" } },
  });
});

describe("GET /api/voicemails/[id]/audio", () => {
  it.each([401, 403, 503])(
    "preserves a workspace rejection (%s) before reading a recording id",
    async (status) => {
      mocks.workspace.mockResolvedValue({
        ok: false,
        response: NextResponse.json({ error: "denied" }, { status }),
      });

      expect((await GET(request(), params)).status).toBe(status);
      expect(mocks.load).not.toHaveBeenCalled();
      expect(mocks.proxy).not.toHaveBeenCalled();
    },
  );

  it("streams the owner's voicemail, verified against the stored call", async () => {
    mocks.load.mockResolvedValue(VOICEMAIL);
    mocks.proxy.mockResolvedValue(new Response("audio", { status: 206 }));

    const response = await GET(request({ range: "bytes=0-99" }), params);

    expect(response.status).toBe(206);
    expect(mocks.load).toHaveBeenCalledWith("business", "rec_1");
    expect(mocks.proxy).toHaveBeenCalledWith(
      { marker: "telnyx" },
      "rec_1",
      VOICEMAIL,
      "bytes=0-99",
    );
  });

  it("answers 404 without contacting the provider for another business's or an expired voicemail", async () => {
    mocks.load.mockResolvedValue(null);

    expect((await GET(request(), params)).status).toBe(404);
    expect(mocks.proxy).not.toHaveBeenCalled();
  });

  it("answers 503 when the lookup fails and 502 when the provider does", async () => {
    mocks.load.mockRejectedValue(new Error("voicemail_lookup_unavailable"));
    expect((await GET(request(), params)).status).toBe(503);

    mocks.load.mockResolvedValue(VOICEMAIL);
    mocks.proxy.mockRejectedValue(new Error("provider down"));
    expect((await GET(request(), params)).status).toBe(502);
  });
});
