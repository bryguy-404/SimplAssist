import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  retrieveCharge: vi.fn(),
  sendChargeDisputeAlertEmail: vi.fn(),
  reportServerError: vi.fn(),
  subscription: { data: null, error: null } as { data: unknown; error: unknown },
  business: { data: null, error: null } as { data: unknown; error: unknown },
  filters: [] as Array<[string, string, unknown]>,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/stripe/client", () => ({
  stripe: { charges: { retrieve: mocks.retrieveCharge } },
}));
vi.mock("@/lib/email/chargeDisputeAlert", () => ({
  sendChargeDisputeAlertEmail: mocks.sendChargeDisputeAlertEmail,
}));
vi.mock("@/lib/monitoring/serverErrors.server", () => ({
  reportServerError: mocks.reportServerError,
}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.limit = () => chain;
      chain.eq = (column: string, value: unknown) => {
        mocks.filters.push([table, column, value]);
        return chain;
      };
      chain.maybeSingle = async () =>
        table === "subscriptions" ? mocks.subscription : mocks.business;
      return chain;
    },
  },
}));

import {
  DISPUTE_ALERT_RETRY_WINDOW_MS,
  handleChargeDisputeCreated,
} from "./chargeDispute";

const BUSINESS_ID = "10000000-0000-4000-a000-000000000042";
const DUE_BY = Math.floor(Date.parse("2026-12-18T23:59:59.000Z") / 1000);

function dispute(overrides: Record<string, unknown> = {}): Stripe.Dispute {
  return {
    id: "dp_1TestDispute",
    object: "dispute",
    amount: 6500,
    currency: "usd",
    charge: "ch_1TestCharge",
    reason: "fraudulent",
    livemode: true,
    evidence_details: { due_by: DUE_BY },
    ...overrides,
  } as unknown as Stripe.Dispute;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.filters.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  mocks.retrieveCharge.mockResolvedValue({ id: "ch_1TestCharge", customer: "cus_1Test" });
  mocks.subscription = { data: { business_id: BUSINESS_ID }, error: null };
  mocks.business = { data: { name: " Acme Plumbing " }, error: null };
  mocks.sendChargeDisputeAlertEmail.mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("handling a new charge dispute", () => {
  it("alerts staff with the matched account and the dispute facts", async () => {
    await handleChargeDisputeCreated(dispute());

    expect(mocks.retrieveCharge).toHaveBeenCalledExactlyOnceWith("ch_1TestCharge");
    expect(mocks.filters).toEqual([
      ["subscriptions", "stripe_customer_id", "cus_1Test"],
      ["businesses", "id", BUSINESS_ID],
    ]);
    expect(mocks.sendChargeDisputeAlertEmail).toHaveBeenCalledExactlyOnceWith({
      disputeId: "dp_1TestDispute",
      amountCents: 6500,
      currency: "usd",
      reason: "fraudulent",
      respondBy: new Date(DUE_BY * 1000),
      livemode: true,
      businessId: BUSINESS_ID,
      businessName: "Acme Plumbing",
    });
  });

  it("passes nothing but the alert on: no card data, no evidence text", async () => {
    await handleChargeDisputeCreated(
      dispute({
        evidence: { customer_communication: "private words", uncategorized_text: "secret" },
        payment_method_details: { card: { brand: "visa", network_reason_code: "10.4" } },
      }),
    );

    const sent = JSON.stringify(mocks.sendChargeDisputeAlertEmail.mock.calls);
    expect(sent).not.toContain("private words");
    expect(sent).not.toContain("secret");
    expect(sent).not.toContain("visa");
  });

  it("uses an already expanded charge without another Stripe read", async () => {
    await handleChargeDisputeCreated(
      dispute({ charge: { id: "ch_1TestCharge", customer: { id: "cus_1Test" } } }),
    );

    expect(mocks.retrieveCharge).not.toHaveBeenCalled();
    expect(mocks.sendChargeDisputeAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BUSINESS_ID }),
    );
  });

  it.each([
    ["Stripe cannot return the charge", () => mocks.retrieveCharge.mockRejectedValue(new Error("stripe down"))],
    ["the charge has no customer", () => mocks.retrieveCharge.mockResolvedValue({ id: "ch_1TestCharge", customer: null })],
    ["no subscription matches the customer", () => { mocks.subscription = { data: null, error: null }; }],
    ["the subscription lookup fails", () => { mocks.subscription = { data: null, error: { message: "down" } }; }],
  ])("still alerts, unmatched, when %s", async (_label, arrange) => {
    arrange();

    await expect(handleChargeDisputeCreated(dispute())).resolves.toBeUndefined();

    expect(mocks.sendChargeDisputeAlertEmail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        disputeId: "dp_1TestDispute",
        businessId: null,
        businessName: null,
      }),
    );
  });

  it("keeps the account link when only the business name cannot be read", async () => {
    mocks.business = { data: null, error: { message: "down" } };

    await handleChargeDisputeCreated(dispute());

    expect(mocks.sendChargeDisputeAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BUSINESS_ID, businessName: null }),
    );
  });

  it("sends no deadline when Stripe gives none", async () => {
    await handleChargeDisputeCreated(dispute({ evidence_details: { due_by: null } }));

    expect(mocks.sendChargeDisputeAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({ respondBy: null }),
    );
  });

});

describe("a staff alert that cannot be sent", () => {
  const NOW = new Date("2026-12-05T12:00:00.000Z");
  const secondsAgo = (ms: number) => Math.floor((NOW.getTime() - ms) / 1000);
  const ONE_MINUTE = 60_000;

  beforeEach(() => {
    mocks.sendChargeDisputeAlertEmail.mockResolvedValue(false);
  });

  it.each([
    ["just arrived", ONE_MINUTE],
    ["is one minute inside the limit", DISPUTE_ALERT_RETRY_WINDOW_MS - ONE_MINUTE],
  ])(
    "throws while the event %s, so Stripe delivers it again",
    async (_label, ageMs) => {
      await expect(
        handleChargeDisputeCreated(dispute(), { created: secondsAgo(ageMs) }, NOW),
      ).rejects.toThrow("Staff alert for dispute dp_1TestDispute could not be sent");

      expect(mocks.reportServerError).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["has reached the limit", DISPUTE_ALERT_RETRY_WINDOW_MS],
    ["is days old", 3 * 24 * 60 * 60 * 1000],
  ])(
    "stops asking for redelivery once the event %s, and says so loudly",
    async (_label, ageMs) => {
      await expect(
        handleChargeDisputeCreated(dispute(), { created: secondsAgo(ageMs) }, NOW),
      ).resolves.toBeUndefined();

      // The send was still attempted on this last delivery.
      expect(mocks.sendChargeDisputeAlertEmail).toHaveBeenCalledOnce();
      const logged = vi
        .mocked(console.error)
        .mock.calls.map((call) => String(call[0]))
        .join("\n");
      expect(logged).toContain("GIVING UP on the staff alert for dispute dp_1TestDispute");
      expect(logged).toContain("NOBODY HAS BEEN EMAILED");
      expect(mocks.reportServerError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: expect.stringContaining("dp_1TestDispute"),
        }),
        { source: "stripe/webhook", route: "/api/stripe/webhook", method: "POST" },
      );
    },
  );

  it("still alerts normally on a late delivery when the email works again", async () => {
    mocks.sendChargeDisputeAlertEmail.mockResolvedValue(true);

    await handleChargeDisputeCreated(
      dispute(),
      { created: secondsAgo(3 * 24 * 60 * 60 * 1000) },
      NOW,
    );

    expect(mocks.sendChargeDisputeAlertEmail).toHaveBeenCalledOnce();
    expect(console.error).not.toHaveBeenCalled();
    expect(mocks.reportServerError).not.toHaveBeenCalled();
  });

  it("falls back to the dispute's own timestamp when the event carries none", async () => {
    await expect(
      handleChargeDisputeCreated(
        dispute({ created: secondsAgo(ONE_MINUTE) }),
        {},
        NOW,
      ),
    ).rejects.toThrow("could not be sent");

    await expect(
      handleChargeDisputeCreated(
        dispute({ created: secondsAgo(DISPUTE_ALERT_RETRY_WINDOW_MS) }),
        { created: null },
        NOW,
      ),
    ).resolves.toBeUndefined();
  });

  it.each([
    ["no timestamp at all", {}],
    ["a zero timestamp", { created: 0 }],
    ["a nonsense timestamp", { created: Number.NaN }],
  ])("never retries without limit when there is %s", async (_label, event) => {
    await expect(
      handleChargeDisputeCreated(dispute(), event, NOW),
    ).resolves.toBeUndefined();

    expect(mocks.reportServerError).toHaveBeenCalledOnce();
  });

  it("keeps an unreadable dispute id out of the log line", async () => {
    await handleChargeDisputeCreated(
      dispute({ id: "dp_bad id\nwith newline" }),
      { created: secondsAgo(DISPUTE_ALERT_RETRY_WINDOW_MS) },
      NOW,
    );

    const logged = String(vi.mocked(console.error).mock.calls.at(-1)?.[0]);
    expect(logged).toContain("dispute (unreadable id)");
    expect(logged).not.toContain("with newline");
  });
});
