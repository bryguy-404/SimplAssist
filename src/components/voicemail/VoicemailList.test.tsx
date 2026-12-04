import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { VoicemailInbox, VoicemailPanel, VoicemailPlayer } from "./VoicemailList";

const voicemail = {
  id: "rec_1",
  callerPhone: "+15745550100",
  recordedAt: "2026-12-02T15:00:21.000Z",
  durationSeconds: 81,
  expiresAt: "2027-01-01T15:00:21.000Z",
  url: "/api/voicemails/rec_1/audio",
};

describe("voicemail playback", () => {
  it("plays through the authenticated route and never preloads audio", () => {
    const html = renderToStaticMarkup(
      <VoicemailPlayer voicemail={voicemail} showCaller />,
    );

    expect(html).toContain('src="/api/voicemails/rec_1/audio"');
    expect(html).toContain('preload="none"');
    expect(html).toContain("(574) 555-0100");
    expect(html).toContain("1:21");
    expect(html).toContain('aria-label="Voicemail from (574) 555-0100"');
    expect(html).toContain("Kept until");
  });

  it("does not print a withheld caller ID as a number", () => {
    const html = renderToStaticMarkup(
      <VoicemailPlayer
        voicemail={{ ...voicemail, callerPhone: "anonymous", durationSeconds: null }}
        showCaller
      />,
    );

    expect(html).toContain("Hidden number");
    expect(html).not.toContain("anonymous");
  });

  it("adds nothing to a conversation until a voicemail is known to exist", () => {
    expect(
      renderToStaticMarkup(<VoicemailPanel conversationId="conversation" />),
    ).toBe("");
  });

  it("shows a loading state on the voicemails page", () => {
    expect(renderToStaticMarkup(<VoicemailInbox />)).toContain(
      "Loading voicemails",
    );
  });
});
