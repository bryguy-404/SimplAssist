import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  business: null as Record<string, unknown> | null,
  businessError: null as unknown,
  getUserById: vi.fn(),
  resolveBusinessEmailBrand: vi.fn(),
  sendBusinessEmail: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: () => {
      const chain: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.eq = () => chain;
      chain.maybeSingle = async () => ({
        data: mocks.business,
        error: mocks.businessError,
      });
      return chain;
    },
    auth: { admin: { getUserById: mocks.getUserById } },
  },
}));
vi.mock("./businessEmailBrand.server", () => ({
  resolveBusinessEmailBrand: mocks.resolveBusinessEmailBrand,
}));
vi.mock("./sender", () => ({ sendBusinessEmail: mocks.sendBusinessEmail }));

import {
  sendSmsAllowanceReachedEmail,
  sendSmsAllowanceWarningEmail,
} from "./ownerAlerts";

const BUSINESS_ID = "10000000-0000-4000-a000-000000000077";
const INPUT = {
  businessId: BUSINESS_ID,
  usedParts: 400,
  includedParts: 500,
  periodEnd: "2026-08-01T00:00:00.000Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.business = {
    name: "Acme Plumbing",
    owner_id: "20000000-0000-4000-a000-000000000077",
    billing_mode: "stripe",
    deleted_at: null,
  };
  mocks.businessError = null;
  mocks.getUserById.mockResolvedValue({
    data: { user: { email: "owner@acme.test" } },
    error: null,
  });
  mocks.resolveBusinessEmailBrand.mockResolvedValue({
    partnerId: null,
    name: "SimplAssist",
    publicOrigin: "https://simplassist.com",
    from: "SimplAssist <notifications@simplassist.com>",
    usedFallbackSender: false,
  });
  mocks.sendBusinessEmail.mockResolvedValue({ data: { id: "email_1" } });
});

function sentMessage() {
  return mocks.sendBusinessEmail.mock.calls[0][0].message as {
    to: string[];
    subject: string;
    text: string;
    html: string;
  };
}

describe("owner allowance alerts", () => {
  it("warns the owner at 80 percent with usage, reset date and a plan link", async () => {
    await expect(sendSmsAllowanceWarningEmail(INPUT)).resolves.toBe(true);

    const message = sentMessage();
    expect(message.to).toEqual(["owner@acme.test"]);
    expect(message.subject).toBe("You've used 80% of this month's texts");
    expect(message.text).toContain("Acme Plumbing has used 400 of the 500");
    expect(message.text).toContain("The allowance resets on August 1.");
    expect(message.text).toContain("https://simplassist.com/billing");
    expect(message.html).toContain(
      '<a href="https://simplassist.com/billing">',
    );
  });

  it("tells the owner texting has stopped and inbound texts are still saved", async () => {
    await expect(
      sendSmsAllowanceReachedEmail({ ...INPUT, usedParts: 500 }),
    ).resolves.toBe(true);

    const message = sentMessage();
    expect(message.subject).toBe(
      "Your assistant has stopped texting: monthly allowance used",
    );
    expect(message.text).toContain("has used all 500");
    expect(message.text).toContain("Incoming texts are still saved");
  });

  it("points partner-billed accounts to support instead of self-serve billing", async () => {
    mocks.business = { ...mocks.business, billing_mode: "invoiced" };

    await sendSmsAllowanceReachedEmail(INPUT);

    const message = sentMessage();
    expect(message.text).toContain(
      "https://simplassist.com/support?category=billing",
    );
    expect(message.text).not.toContain("/billing.");
    expect(message.text).not.toContain("larger plan");
  });

  it.each([
    ["a deleted business", { deleted_at: "2026-07-01T00:00:00.000Z" }],
    ["a business with no owner", { owner_id: null }],
  ])("sends nothing for %s", async (_, overrides) => {
    mocks.business = { ...mocks.business, ...overrides };

    await expect(sendSmsAllowanceWarningEmail(INPUT)).resolves.toBe(false);
    expect(mocks.sendBusinessEmail).not.toHaveBeenCalled();
  });

  it("never throws when the mail provider fails", async () => {
    mocks.sendBusinessEmail.mockRejectedValue(new Error("provider down"));

    await expect(sendSmsAllowanceReachedEmail(INPUT)).resolves.toBe(false);
  });

  it("never throws when the owner lookup fails", async () => {
    mocks.getUserById.mockRejectedValue(new Error("auth down"));

    await expect(sendSmsAllowanceReachedEmail(INPUT)).resolves.toBe(false);
    expect(mocks.sendBusinessEmail).not.toHaveBeenCalled();
  });
});

describe("calendar disconnected alert", () => {
  it("tells the owner what stopped and where to reconnect", async () => {
    const { sendCalendarDisconnectedEmail } = await import("./ownerAlerts");

    await expect(
      sendCalendarDisconnectedEmail({ businessId: BUSINESS_ID }),
    ).resolves.toBe(true);

    const message = sentMessage();
    expect(message.subject).toBe("Your Google Calendar was disconnected");
    expect(message.text).toContain("connection for Acme Plumbing");
    expect(message.text).toContain("saved for you to review");
    expect(message.text).toContain("https://simplassist.com/settings");
    expect(message.text).not.toContain("same Google account");
  });

  it("asks for the same Google account when the connection had to stay in place", async () => {
    const { sendCalendarDisconnectedEmail } = await import("./ownerAlerts");

    await expect(
      sendCalendarDisconnectedEmail({
        businessId: BUSINESS_ID,
        connectionKept: true,
      }),
    ).resolves.toBe(true);

    const message = sentMessage();
    expect(message.subject).toBe("Your Google Calendar needs reconnecting");
    expect(message.text).toContain("connection for Acme Plumbing");
    expect(message.text).toContain(
      "using the same Google account as before: https://simplassist.com/settings",
    );
    expect(message.html).toContain(
      '<a href="https://simplassist.com/settings">',
    );
  });
});

describe("voicemail alert", () => {
  it("names the caller, the local time and that playback is not available yet", async () => {
    mocks.business = { ...mocks.business, timezone: "America/Indiana/Indianapolis" };
    const { sendVoicemailLeftEmail } = await import("./ownerAlerts");

    await expect(
      sendVoicemailLeftEmail({
        businessId: BUSINESS_ID,
        callerPhone: "+15745550100",
        durationSeconds: 21.4,
        occurredAt: "2026-12-02T19:14:00.000Z",
      }),
    ).resolves.toBe(true);

    const message = sentMessage();
    expect(message.subject).toBe("Voicemail from (574) 555-0100");
    expect(message.text).toContain(
      "Acme Plumbing missed a call from (574) 555-0100 on Wednesday at 2:14 PM EST, and the caller left a voicemail.",
    );
    expect(message.text).toContain("about 21 seconds long");
    expect(message.text).toContain("playback isn't available");
    expect(message.text).toContain("https://simplassist.com/conversations");
  });

  it("points the owner to playback when the recording was kept", async () => {
    const { sendVoicemailLeftEmail } = await import("./ownerAlerts");

    await sendVoicemailLeftEmail({
      businessId: BUSINESS_ID,
      callerPhone: "+15745550100",
      durationSeconds: 21,
      occurredAt: "2026-12-02T19:14:00.000Z",
      recordingSaved: true,
    });

    const message = sentMessage();
    expect(message.text).toContain(
      "Listen to the voicemail here: https://simplassist.com/voicemails (sign-in required). It is kept for 30 days.",
    );
    expect(message.text).not.toContain("playback isn't available");
    expect(message.html).toContain(
      '<a href="https://simplassist.com/voicemails">https://simplassist.com/voicemails</a>',
    );
    expect(message.html).toContain(
      '<a href="https://simplassist.com/conversations">',
    );
  });

  it("does not print a withheld caller ID as if it were a number", async () => {
    const { sendVoicemailLeftEmail } = await import("./ownerAlerts");

    await sendVoicemailLeftEmail({
      businessId: BUSINESS_ID,
      callerPhone: "anonymous",
      durationSeconds: null,
      occurredAt: "not a date",
    });

    const message = sentMessage();
    expect(message.subject).toBe("Voicemail from a caller with a hidden number");
    expect(message.text).not.toContain("seconds long");
    expect(message.text).not.toContain(" on ");
  });
});
