import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  table: vi.fn(),
  checkSubscriptionEnded: vi.fn(),
  verifyBusinessResources: vi.fn(),
  executeReleaseAction: vi.fn(),
  sendAlert: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    rpc: mocks.rpc,
    // Every query-builder method returns the builder; awaiting it (directly
    // or through maybeSingle) yields whatever the test set for that table.
    from: (table: string) => {
      const builder: Record<string, unknown> = {};
      for (const method of [
        "select",
        "eq",
        "neq",
        "not",
        "in",
        "order",
        "limit",
      ]) {
        builder[method] = () => builder;
      }
      builder.maybeSingle = () => Promise.resolve(mocks.table(table, "single"));
      builder.then = (
        resolve: (value: unknown) => unknown,
        reject: (reason: unknown) => unknown
      ) => Promise.resolve(mocks.table(table, "many")).then(resolve, reject);
      return builder;
    },
  },
}));
vi.mock("./stripeCheck.server", () => ({
  checkSubscriptionEnded: mocks.checkSubscriptionEnded,
}));
vi.mock("./telnyxRead.server", () => ({
  verifyBusinessResources: mocks.verifyBusinessResources,
}));
vi.mock("./executeAction.server", () => ({
  executeReleaseAction: mocks.executeReleaseAction,
}));
vi.mock("@/lib/email/telnyxReleaseAlert", () => ({
  sendTelnyxReleaseAlertEmail: mocks.sendAlert,
}));

import { runTelnyxReleaseTick } from "./worker.server";

const BUSINESS = "10000000-0000-4000-a000-000000000001";
const RUN = "40000000-0000-4000-a000-000000000004";
const NOW = new Date("2027-03-01T12:00:00.000Z");
const ENDED = new Date("2027-01-15T00:00:00.000Z");

const RESOURCES = {
  phone_numbers: [
    {
      phone_number_id: "phone-row-1",
      provider_id: "1293384261075734001",
      e164: "+13175550001",
    },
  ],
  campaign_id: "CABC123",
  messaging_profile_id: null,
  voice_application_id: null,
};

type RpcHandler = (args: Record<string, unknown>) => unknown;
let rpcHandlers: Record<string, RpcHandler>;
let tables: Record<string, { many?: unknown; single?: unknown }>;
/** Actions the claim RPC hands out, in order; then null. */
let claimQueue: unknown[];

function subscriptionCandidate() {
  return {
    business_id: BUSINESS,
    reason_type: "subscription_ended",
    subject_ref: "sub_1",
    stripe_subscription_id: "sub_1",
    stripe_customer_id: "cus_1",
    run_id: null,
  };
}

function claimed(overrides: Record<string, unknown> = {}) {
  return {
    id: "action-1",
    run_id: RUN,
    business_id: BUSINESS,
    resource_type: "phone_number",
    provider_id: "1293384261075734001",
    canonical_e164: "+13175550001",
    expected_parent_campaign_id: null,
    lease_token: "lease-1",
    attempt_count: 1,
    ...overrides,
  };
}

function rpcNames(): string[] {
  return mocks.rpc.mock.calls.map(([name]) => name as string);
}

function rpcArgs(name: string): Array<Record<string, unknown>> {
  return mocks.rpc.mock.calls
    .filter(([called]) => called === name)
    .map(([, args]) => args as Record<string, unknown>);
}

function run() {
  return runTelnyxReleaseTick({ now: () => NOW, budgetMs: 60_000 });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("TELNYX_REMOTE_RELEASE_ENABLED", "1");
  vi.stubEnv(
    "TELNYX_PROTECTED_MESSAGING_PROFILE_ID",
    "0a000000-0000-4000-a000-0000000000aa"
  );
  vi.stubEnv("TELNYX_PROTECTED_VOICE_APPLICATION_ID", "9990001");

  claimQueue = [];
  rpcHandlers = {
    telnyx_release_automation_housekeeping: () => ({ ran: true, items: [] }),
    telnyx_release_automation_begin_tick: () => ({
      claimed: true,
      mode: "enabled",
      single_business_id: null,
      automation_starts_at: "2026-12-05T00:00:00.000Z",
      phone_releases_left_today: 10,
    }),
    telnyx_release_automation_candidates: () => [],
    telnyx_release_automation_blocker: () => null,
    telnyx_release_automation_record_check: () => true,
    prepare_telnyx_release_automation: () => ({
      prepared: true,
      outcome: "prepared",
      run_id: RUN,
    }),
    recheck_telnyx_release_automation: () => null,
    stop_telnyx_release_automation: () => "canceled",
    undo_untouched_telnyx_release_automation: () => "canceled",
    complete_telnyx_release_automation: () => "completed",
    claim_telnyx_release_action: () => claimQueue.shift() ?? null,
    finish_telnyx_release_action: () => true,
  };
  tables = {
    telnyx_release_automation_checks: { many: [] },
    telnyx_resource_release_runs: { many: [] },
    telnyx_resource_release_reasons: {
      many: [
        { reason_type: "subscription_ended", source_subscription_id: "sub_1" },
      ],
    },
    subscriptions: {
      single: {
        stripe_subscription_id: "sub_1",
        stripe_customer_id: "cus_1",
        status: "canceled",
      },
    },
    businesses: {
      single: {
        id: BUSINESS,
        telnyx_brand_id: "brand-1",
        telnyx_campaign_id: "CABC123",
        telnyx_messaging_profile_id: null,
        telnyx_voice_application_id: null,
      },
    },
    phone_numbers: {
      many: [
        {
          id: "phone-row-1",
          phone_number: "+13175550001",
          telnyx_phone_number_id: "1293384261075734001",
          resource_status: "active",
        },
      ],
    },
  };

  mocks.rpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
    const handler = rpcHandlers[name];
    if (!handler) throw new Error(`unexpected rpc ${name}`);
    const data = handler(args);
    return data instanceof Error
      ? { data: null, error: { message: data.message } }
      : { data, error: null };
  });
  mocks.table.mockImplementation((table: string, shape: "many" | "single") => {
    const entry = tables[table];
    if (!entry) throw new Error(`unexpected table ${table}`);
    const data = shape === "single" ? entry.single ?? null : entry.many ?? [];
    return data instanceof Error
      ? { data: null, error: { message: data.message } }
      : { data, error: null };
  });
  mocks.checkSubscriptionEnded.mockResolvedValue({ ok: true, endedAt: ENDED });
  mocks.verifyBusinessResources.mockResolvedValue({
    ok: true,
    resources: RESOURCES,
  });
  // Stands in for the real thing's order: the caller's live (Stripe) check
  // is asked before anything is sent, and a "no" stops the step.
  mocks.executeReleaseAction.mockImplementation(
    async (
      _action: unknown,
      _now: Date,
      options: { liveCheck: () => Promise<string | null> }
    ) => {
      const reason = await options.liveCheck();
      return reason === null
        ? { status: "succeeded", code: "phone_number_release_accepted" }
        : { status: "stopped", code: reason };
    }
  );
  mocks.sendAlert.mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("kill switch", () => {
  it.each([undefined, "", "0", "true", "yes"])(
    "only tidies up when the environment switch is %j",
    async (value) => {
      vi.stubEnv("TELNYX_REMOTE_RELEASE_ENABLED", value as string);
      const result = await run();
      expect(result).toMatchObject({ ran: false, skipped: "runtime_disabled" });
      // Housekeeping can park or undo, never release. Nothing else runs.
      expect(rpcNames()).toEqual(["telnyx_release_automation_housekeeping"]);
      expect(mocks.table).not.toHaveBeenCalled();
      expect(mocks.checkSubscriptionEnded).not.toHaveBeenCalled();
      expect(mocks.verifyBusinessResources).not.toHaveBeenCalled();
      expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
      expect(mocks.sendAlert).not.toHaveBeenCalled();
    }
  );

  it("does nothing when the protected ids are not configured", async () => {
    vi.stubEnv("TELNYX_PROTECTED_VOICE_APPLICATION_ID", "");
    await expect(run()).resolves.toMatchObject({
      ran: false,
      skipped: "runtime_disabled",
    });
    expect(rpcNames()).toEqual(["telnyx_release_automation_housekeeping"]);
  });

  it("raises nothing and claims nothing when the database switch is off", async () => {
    rpcHandlers.telnyx_release_automation_begin_tick = () => ({
      claimed: false,
      reason: "disabled",
    });
    await expect(run()).resolves.toMatchObject({
      ran: false,
      skipped: "database_disabled",
    });
    expect(rpcNames()).toEqual([
      "telnyx_release_automation_housekeeping",
      "telnyx_release_automation_begin_tick",
    ]);
    expect(mocks.table).not.toHaveBeenCalled();
  });

  it("does nothing when another run started within the hour", async () => {
    rpcHandlers.telnyx_release_automation_begin_tick = () => ({
      claimed: false,
      reason: "throttled",
    });
    await expect(run()).resolves.toMatchObject({
      ran: false,
      skipped: "throttled",
    });
    expect(rpcNames()).toEqual([
      "telnyx_release_automation_housekeeping",
      "telnyx_release_automation_begin_tick",
    ]);
    expect(rpcArgs("telnyx_release_automation_begin_tick")[0]).toEqual({
      p_min_interval_seconds: 3600,
    });
  });

  it.each([
    ["errors", () => new Error("db down")],
    ["returns nothing", () => null],
    ["returns no usable cut-off date", () => ({ claimed: true })],
  ])("does nothing when the tick RPC %s", async (_label, handler) => {
    rpcHandlers.telnyx_release_automation_begin_tick = handler;
    await expect(run()).resolves.toMatchObject({
      ran: false,
      skipped: "state_unavailable",
    });
    expect(rpcNames()).toEqual([
      "telnyx_release_automation_housekeeping",
      "telnyx_release_automation_begin_tick",
    ]);
  });

  it("stops claiming the moment the environment switch is flipped mid-run", async () => {
    claimQueue = [claimed(), claimed({ id: "action-2" })];
    mocks.executeReleaseAction.mockImplementation(async () => {
      vi.stubEnv("TELNYX_REMOTE_RELEASE_ENABLED", "0");
      return { status: "succeeded", code: "phone_number_release_accepted" };
    });
    const result = await run();
    expect(result.released).toHaveLength(1);
    expect(rpcArgs("claim_telnyx_release_action")).toHaveLength(1);
  });
});

describe("setting a release up", () => {
  beforeEach(() => {
    rpcHandlers.telnyx_release_automation_candidates = () => [
      subscriptionCandidate(),
    ];
  });

  it("checks the database, Stripe and Telnyx before asking for a release", async () => {
    const result = await run();
    expect(result).toMatchObject({ ran: true, prepared: 1 });
    expect(mocks.checkSubscriptionEnded).toHaveBeenCalledWith({
      businessId: BUSINESS,
      subscriptionId: "sub_1",
      customerId: "cus_1",
      automationStartsAt: new Date("2026-12-05T00:00:00.000Z"),
      now: NOW,
    });
    expect(mocks.verifyBusinessResources).toHaveBeenCalledWith({
      businessId: BUSINESS,
      brandId: "brand-1",
      campaignId: "CABC123",
      messagingProfileId: null,
      voiceApplicationId: null,
      phoneNumbers: [
        {
          id: "phone-row-1",
          e164: "+13175550001",
          providerId: "1293384261075734001",
        },
      ],
      protectedMessagingProfileId: "0a000000-0000-4000-a000-0000000000aa",
      protectedVoiceApplicationId: "9990001",
    });
    expect(rpcArgs("prepare_telnyx_release_automation")).toEqual([
      {
        p_business_id: BUSINESS,
        p_reason_type: "subscription_ended",
        p_subscription_id: "sub_1",
        p_ended_at: ENDED.toISOString(),
        p_resources: RESOURCES,
        p_actor: "telnyx_release_automation",
      },
    ]);
    expect(rpcNames().indexOf("telnyx_release_automation_blocker")).toBeLessThan(
      rpcNames().indexOf("prepare_telnyx_release_automation")
    );
  });

  it("asks neither Stripe nor Telnyx when the database already says no", async () => {
    rpcHandlers.telnyx_release_automation_blocker = () => "partner_managed";
    const result = await run();
    expect(mocks.checkSubscriptionEnded).not.toHaveBeenCalled();
    expect(mocks.verifyBusinessResources).not.toHaveBeenCalled();
    expect(rpcNames()).not.toContain("prepare_telnyx_release_automation");
    expect(rpcArgs("telnyx_release_automation_record_check")).toEqual([
      {
        p_business_id: BUSINESS,
        p_reason_type: "subscription_ended",
        p_subject_ref: "sub_1",
        p_outcome: "partner_managed",
        p_recheck_seconds: 7 * 86_400,
        p_notify: true,
      },
    ]);
    expect(result.attention).toEqual([
      {
        businessId: BUSINESS,
        reasonType: "subscription_ended",
        outcome: "partner_managed",
      },
    ]);
    expect(result.prepared).toBe(0);
  });

  it("does not email staff about reasons that fix themselves", async () => {
    rpcHandlers.telnyx_release_automation_blocker = () =>
      "billing_change_in_flight";
    await run();
    expect(rpcArgs("telnyx_release_automation_record_check")[0]).toMatchObject({
      p_outcome: "billing_change_in_flight",
      p_notify: false,
    });
  });

  it("does not set a release up when Stripe does not confirm the ending", async () => {
    mocks.checkSubscriptionEnded.mockResolvedValue({
      ok: false,
      outcome: "customer_has_other_subscription",
      recheckSeconds: 86_400,
      notify: false,
    });
    const result = await run();
    expect(mocks.verifyBusinessResources).not.toHaveBeenCalled();
    expect(rpcNames()).not.toContain("prepare_telnyx_release_automation");
    expect(rpcArgs("telnyx_release_automation_record_check")[0]).toMatchObject({
      p_outcome: "customer_has_other_subscription",
      p_recheck_seconds: 86_400,
      p_notify: false,
    });
    expect(result.prepared).toBe(0);
  });

  it("does not set a release up when Telnyx ownership is unproven", async () => {
    mocks.verifyBusinessResources.mockResolvedValue({
      ok: false,
      outcome: "phone_number_ownership_unverified",
      recheckSeconds: 7 * 86_400,
      notify: true,
    });
    const result = await run();
    expect(rpcNames()).not.toContain("prepare_telnyx_release_automation");
    expect(result.attention).toEqual([
      expect.objectContaining({ outcome: "phone_number_ownership_unverified" }),
    ]);
  });

  it("does not set a release up when the business cannot be read", async () => {
    tables.phone_numbers = { many: new Error("db") };
    const result = await run();
    expect(mocks.verifyBusinessResources).not.toHaveBeenCalled();
    expect(rpcNames()).not.toContain("prepare_telnyx_release_automation");
    // Written down like any other result: back of the queue for six hours,
    // one email, not one every hour.
    expect(rpcArgs("telnyx_release_automation_record_check")).toEqual([
      {
        p_business_id: BUSINESS,
        p_reason_type: "subscription_ended",
        p_subject_ref: "sub_1",
        p_outcome: "business_unavailable",
        p_recheck_seconds: 6 * 3600,
        p_notify: true,
      },
    ]);
    expect(result.failures).toEqual([]);
    expect(result.attention).toEqual([
      {
        businessId: BUSINESS,
        reasonType: "subscription_ended",
        outcome: "business_unavailable",
      },
    ]);
  });

  it.each([
    ["errors", () => new Error("db")],
    [
      "throws",
      () => {
        throw new Error("network");
      },
    ],
  ])(
    "puts a business whose first check %s to the back of the queue",
    async (_label, handler) => {
      rpcHandlers.telnyx_release_automation_blocker = handler;
      const result = await run();
      expect(mocks.checkSubscriptionEnded).not.toHaveBeenCalled();
      expect(rpcNames()).not.toContain("prepare_telnyx_release_automation");
      expect(rpcArgs("telnyx_release_automation_record_check")[0]).toMatchObject({
        p_outcome: "blocker_check_unavailable",
        p_recheck_seconds: 6 * 3600,
        p_notify: true,
      });
      expect(result.failures).toEqual([]);
      expect(result.attention).toHaveLength(1);
    }
  );

  it("does not email again about a look that keeps failing", async () => {
    rpcHandlers.prepare_telnyx_release_automation = () => new Error("db");
    // The ledger answers false when staff were already told.
    rpcHandlers.telnyx_release_automation_record_check = () => false;
    const result = await run();
    expect(result).toMatchObject({ failures: [], attention: [], prepared: 0 });
    expect(mocks.sendAlert).not.toHaveBeenCalled();
  });

  it("stops looking at businesses when the ledger itself does not answer", async () => {
    rpcHandlers.telnyx_release_automation_candidates = () => [
      subscriptionCandidate(),
      { ...subscriptionCandidate(), business_id: "second-business" },
    ];
    rpcHandlers.prepare_telnyx_release_automation = () => new Error("db");
    rpcHandlers.telnyx_release_automation_record_check = () => new Error("db");
    const result = await run();
    expect(rpcArgs("prepare_telnyx_release_automation")).toHaveLength(1);
    expect(result.failures).toEqual([
      { businessId: BUSINESS, stage: "record_check", code: "ledger_unavailable" },
    ]);
  });

  it("does not set a release up without Stripe ids", async () => {
    rpcHandlers.telnyx_release_automation_candidates = () => [
      { ...subscriptionCandidate(), stripe_customer_id: null },
    ];
    await run();
    expect(mocks.checkSubscriptionEnded).not.toHaveBeenCalled();
    expect(rpcNames()).not.toContain("prepare_telnyx_release_automation");
  });

  it("records the database's refusal and tells staff when it needs a person", async () => {
    rpcHandlers.prepare_telnyx_release_automation = () => ({
      prepared: false,
      outcome: "resource_used_elsewhere",
    });
    const result = await run();
    expect(result.prepared).toBe(0);
    expect(rpcArgs("telnyx_release_automation_record_check")[0]).toMatchObject({
      p_outcome: "resource_used_elsewhere",
      p_notify: true,
    });
  });

  it("stops looking at further businesses once the cap is reached", async () => {
    rpcHandlers.telnyx_release_automation_candidates = () => [
      subscriptionCandidate(),
      { ...subscriptionCandidate(), business_id: "other-business" },
    ];
    rpcHandlers.prepare_telnyx_release_automation = () => ({
      prepared: false,
      outcome: "cap_reached",
    });
    const result = await run();
    expect(rpcArgs("prepare_telnyx_release_automation")).toHaveLength(1);
    expect(rpcNames()).not.toContain("telnyx_release_automation_record_check");
    expect(result.prepared).toBe(0);
  });

  it("reports a failed set-up call and releases nothing for it", async () => {
    rpcHandlers.prepare_telnyx_release_automation = () => new Error("db");
    const result = await run();
    expect(rpcArgs("telnyx_release_automation_record_check")[0]).toMatchObject({
      p_outcome: "prepare_unavailable",
      p_recheck_seconds: 6 * 3600,
      p_notify: true,
    });
    expect(result.attention).toEqual([
      expect.objectContaining({ outcome: "prepare_unavailable" }),
    ]);
    expect(result.failures).toEqual([]);
    expect(result.prepared).toBe(0);
  });

  it("keeps going with the next business after an unexpected error", async () => {
    rpcHandlers.telnyx_release_automation_candidates = () => [
      subscriptionCandidate(),
      { ...subscriptionCandidate(), business_id: "second-business" },
    ];
    mocks.checkSubscriptionEnded
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ ok: true, endedAt: ENDED });
    const result = await run();
    expect(result.prepared).toBe(1);
    expect(result.failures).toEqual([]);
    expect(result.attention).toEqual([
      {
        businessId: BUSINESS,
        reasonType: "subscription_ended",
        outcome: "unexpected_error",
      },
    ]);
  });

  it("sets up an account-deletion release without asking Stripe", async () => {
    rpcHandlers.telnyx_release_automation_candidates = () => [
      {
        business_id: BUSINESS,
        reason_type: "account_deletion",
        subject_ref: RUN,
        stripe_subscription_id: null,
        stripe_customer_id: null,
        run_id: RUN,
      },
    ];
    const result = await run();
    expect(mocks.checkSubscriptionEnded).not.toHaveBeenCalled();
    expect(rpcArgs("prepare_telnyx_release_automation")[0]).toMatchObject({
      p_reason_type: "account_deletion",
      p_subscription_id: null,
      p_ended_at: null,
    });
    expect(result.prepared).toBe(1);
  });

  it("ignores malformed candidate rows", async () => {
    rpcHandlers.telnyx_release_automation_candidates = () => [
      null,
      { business_id: BUSINESS, reason_type: "something_else" },
      { reason_type: "subscription_ended" },
    ];
    const result = await run();
    expect(rpcNames()).not.toContain("telnyx_release_automation_blocker");
    expect(result.prepared).toBe(0);
  });
});

describe("performing due releases", () => {
  it("re-checks, releases, records and emails staff", async () => {
    claimQueue = [claimed()];
    const result = await run();
    expect(rpcArgs("claim_telnyx_release_action")[0]).toEqual({
      p_worker: "telnyx_release_automation",
      p_lease_seconds: 120,
    });
    expect(rpcArgs("recheck_telnyx_release_automation")).toEqual([
      { p_business_id: BUSINESS, p_run_id: RUN },
    ]);
    expect(mocks.checkSubscriptionEnded).toHaveBeenCalledOnce();
    expect(mocks.executeReleaseAction).toHaveBeenCalledExactlyOnceWith(
      {
        id: "action-1",
        runId: RUN,
        businessId: BUSINESS,
        resourceType: "phone_number",
        providerId: "1293384261075734001",
        canonicalE164: "+13175550001",
        expectedParentCampaignId: null,
        leaseToken: "lease-1",
        attemptCount: 1,
      },
      NOW,
      { liveCheck: expect.any(Function) }
    );
    expect(result.released).toEqual([
      {
        businessId: BUSINESS,
        resourceType: "phone_number",
        identifier: "+13175550001",
        code: "phone_number_release_accepted",
      },
    ]);
    expect(rpcArgs("complete_telnyx_release_automation")).toEqual([
      {
        p_business_id: BUSINESS,
        p_run_id: RUN,
        p_actor: "telnyx_release_automation",
      },
    ]);
    expect(mocks.sendAlert).toHaveBeenCalledExactlyOnceWith({
      released: result.released,
      failures: [],
      attention: [],
      observedAt: NOW,
    });
  });

  it("asks Stripe again before every step and never reuses an answer", async () => {
    claimQueue = [
      claimed({
        id: "action-1",
        resource_type: "phone_number_assignment",
        expected_parent_campaign_id: "CABC123",
      }),
      claimed({ id: "action-2" }),
    ];
    mocks.checkSubscriptionEnded
      .mockResolvedValueOnce({ ok: true, endedAt: ENDED })
      .mockResolvedValueOnce({
        ok: false,
        outcome: "customer_has_other_subscription",
        recheckSeconds: 86_400,
        notify: false,
      });
    rpcHandlers.stop_telnyx_release_automation = () => "blocked";
    const result = await run();
    expect(mocks.checkSubscriptionEnded).toHaveBeenCalledTimes(2);
    // The first step went through; the customer then came back, and the
    // number itself was not released.
    expect(result.released).toEqual([
      expect.objectContaining({ resourceType: "phone_number_assignment" }),
    ]);
    expect(rpcArgs("stop_telnyx_release_automation")[0]).toMatchObject({
      p_action_id: "action-2",
      p_lease_token: "lease-1",
      p_reason_code: "customer_has_other_subscription",
    });
    expect(result.failures).toEqual([
      {
        businessId: BUSINESS,
        stage: "release",
        code: "release_stopped_customer_has_other_subscription",
      },
    ]);
  });

  it("does not release when Stripe flips between set-up and release in one run", async () => {
    rpcHandlers.telnyx_release_automation_candidates = () => [
      subscriptionCandidate(),
    ];
    claimQueue = [claimed()];
    mocks.checkSubscriptionEnded
      // Set-up: the subscription has ended.
      .mockResolvedValueOnce({ ok: true, endedAt: ENDED })
      // Seconds later, at release: the customer has resubscribed.
      .mockResolvedValueOnce({
        ok: false,
        outcome: "customer_has_other_subscription",
        recheckSeconds: 86_400,
        notify: false,
      });
    const result = await run();
    expect(result.prepared).toBe(1);
    expect(mocks.checkSubscriptionEnded).toHaveBeenCalledTimes(2);
    expect(result.released).toEqual([]);
    expect(rpcArgs("stop_telnyx_release_automation")[0]).toMatchObject({
      p_reason_code: "customer_has_other_subscription",
    });
    expect(result.canceled).toBe(1);
  });

  it("does not release when Stripe flips between the tidy-up and the release", async () => {
    tables.telnyx_release_automation_checks = {
      many: [
        { business_id: BUSINESS, reason_type: "subscription_ended", run_id: RUN },
      ],
    };
    tables.telnyx_resource_release_runs = {
      many: [{ id: RUN, business_id: BUSINESS, status: "release_pending" }],
    };
    claimQueue = [claimed()];
    mocks.checkSubscriptionEnded
      .mockResolvedValueOnce({ ok: true, endedAt: ENDED })
      .mockResolvedValueOnce({
        ok: false,
        outcome: "subscription_not_ended",
        recheckSeconds: 86_400,
        notify: false,
      });
    const result = await run();
    expect(mocks.checkSubscriptionEnded).toHaveBeenCalledTimes(2);
    expect(result.released).toEqual([]);
    expect(result.canceled).toBe(1);
  });

  it("never releases more than five phone numbers in one run", async () => {
    claimQueue = Array.from({ length: 9 }, (_, index) =>
      claimed({ id: `action-${index}` })
    );
    const result = await run();
    expect(result.released).toHaveLength(5);
    expect(mocks.executeReleaseAction).toHaveBeenCalledTimes(5);
    expect(rpcArgs("claim_telnyx_release_action")).toHaveLength(5);
  });

  it("counts a phone release whose outcome is unknown against the cap", async () => {
    claimQueue = Array.from({ length: 9 }, (_, index) =>
      claimed({ id: `action-${index}` })
    );
    mocks.executeReleaseAction.mockResolvedValue({
      status: "retry",
      code: "provider_outcome_unknown",
    });
    await run();
    expect(mocks.executeReleaseAction).toHaveBeenCalledTimes(5);
  });

  it("releases no more phone numbers than the day has left", async () => {
    rpcHandlers.telnyx_release_automation_begin_tick = () => ({
      claimed: true,
      automation_starts_at: "2026-12-05T00:00:00.000Z",
      phone_releases_left_today: 2,
    });
    claimQueue = Array.from({ length: 9 }, (_, index) =>
      claimed({ id: `action-${index}` })
    );
    const result = await run();
    expect(result.released).toHaveLength(2);
    expect(rpcArgs("claim_telnyx_release_action")).toHaveLength(2);
  });

  it.each([
    ["is used up", 0],
    ["is missing", undefined],
    ["is not a whole number", 2.5],
    ["is text", "10"],
    ["is negative", -1],
  ])("claims nothing when the day's allowance %s", async (_label, left) => {
    rpcHandlers.telnyx_release_automation_begin_tick = () => ({
      claimed: true,
      automation_starts_at: "2026-12-05T00:00:00.000Z",
      phone_releases_left_today: left,
    });
    claimQueue = [claimed()];
    const result = await run();
    expect(result.ran).toBe(true);
    expect(rpcNames()).not.toContain("claim_telnyx_release_action");
    expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
  });

  it("stops for the day when the database says the daily cap is reached", async () => {
    claimQueue = [claimed(), claimed({ id: "action-2" })];
    mocks.executeReleaseAction.mockResolvedValue({
      status: "stopped",
      code: "daily_release_cap_reached",
    });
    const result = await run();
    expect(rpcArgs("claim_telnyx_release_action")).toHaveLength(1);
    expect(rpcArgs("finish_telnyx_release_action")).toEqual([
      expect.objectContaining({
        p_outcome: "retryable",
        p_error_code: "daily_release_cap_reached",
        p_retry_at: "2027-03-01T18:00:00.000Z",
      }),
    ]);
    expect(result).toMatchObject({ released: [], failures: [], deferred: 1 });
    expect(rpcNames()).not.toContain("stop_telnyx_release_automation");
  });

  it("stops the run cleanly when the customer has come back", async () => {
    claimQueue = [claimed()];
    rpcHandlers.recheck_telnyx_release_automation = () =>
      "subscription_active_again";
    const result = await run();
    expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
    expect(rpcArgs("stop_telnyx_release_automation")).toEqual([
      {
        p_business_id: BUSINESS,
        p_run_id: RUN,
        p_action_id: "action-1",
        p_lease_token: "lease-1",
        p_reason_code: "subscription_active_again",
        p_actor: "telnyx_release_automation",
      },
    ]);
    expect(result).toMatchObject({ canceled: 1, released: [], failures: [] });
    expect(mocks.sendAlert).not.toHaveBeenCalled();
  });

  it("does not release when Stripe now shows a new subscription", async () => {
    claimQueue = [claimed()];
    mocks.checkSubscriptionEnded.mockResolvedValue({
      ok: false,
      outcome: "customer_has_other_subscription",
      recheckSeconds: 86_400,
      notify: false,
    });
    const result = await run();
    expect(result.released).toEqual([]);
    expect(rpcArgs("stop_telnyx_release_automation")[0]).toMatchObject({
      p_reason_code: "customer_has_other_subscription",
    });
    expect(result.canceled).toBe(1);
  });

  it("tells staff when a stopped run could not be undone", async () => {
    claimQueue = [claimed()];
    rpcHandlers.recheck_telnyx_release_automation = () =>
      "subscription_active_again";
    rpcHandlers.stop_telnyx_release_automation = () => "blocked";
    const result = await run();
    expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
    expect(result.failures).toEqual([
      {
        businessId: BUSINESS,
        stage: "release",
        code: "release_stopped_subscription_active_again",
      },
    ]);
    expect(mocks.sendAlert).toHaveBeenCalledOnce();
  });

  it("parks the action when the run was not set up by this worker", async () => {
    claimQueue = [claimed()];
    rpcHandlers.recheck_telnyx_release_automation = () =>
      "run_not_prepared_by_automation";
    rpcHandlers.stop_telnyx_release_automation = () =>
      "run_not_prepared_by_automation";
    const result = await run();
    expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
    expect(rpcArgs("finish_telnyx_release_action")).toEqual([
      {
        p_action_id: "action-1",
        p_lease_token: "lease-1",
        p_outcome: "blocked",
        p_provider_confirmation_code: null,
        p_error_code: "run_not_prepared_by_automation",
        p_error_message: null,
        p_retry_at: null,
      },
    ]);
    expect(result.failures).toHaveLength(1);
  });

  it.each([
    ["the database re-check errors", "recheck"],
    ["Stripe cannot be reached", "stripe"],
    ["the run's reasons cannot be read", "reasons"],
    ["the saved subscription no longer matches", "subscription"],
  ])("hands the action back unreleased when %s", async (_label, what) => {
    claimQueue = [claimed()];
    if (what === "recheck") {
      rpcHandlers.recheck_telnyx_release_automation = () => new Error("db");
    } else if (what === "stripe") {
      mocks.checkSubscriptionEnded.mockResolvedValue({
        ok: false,
        outcome: "stripe_unavailable",
        recheckSeconds: 3600,
        notify: false,
      });
    } else if (what === "reasons") {
      tables.telnyx_resource_release_reasons = { many: new Error("db") };
    } else {
      tables.subscriptions = {
        single: {
          stripe_subscription_id: "sub_other",
          stripe_customer_id: "cus_1",
          status: "canceled",
        },
      };
    }
    const result = await run();
    if (what === "recheck") {
      expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
    }
    // Uncertain means no release, no undo and no parking: look again later.
    expect(rpcNames()).not.toContain("stop_telnyx_release_automation");
    expect(rpcNames()).not.toContain("undo_untouched_telnyx_release_automation");
    expect(rpcArgs("finish_telnyx_release_action")).toEqual([
      {
        p_action_id: "action-1",
        p_lease_token: "lease-1",
        p_outcome: "retryable",
        p_provider_confirmation_code: null,
        p_error_code: "check_unavailable",
        p_error_message: null,
        p_retry_at: "2027-03-01T13:00:00.000Z",
      },
    ]);
    expect(result).toMatchObject({ released: [], failures: [], deferred: 1 });
    expect(mocks.sendAlert).not.toHaveBeenCalled();
  });

  it.each([
    ["provider_lookup_failed", "2027-03-01T13:00:00.000Z"],
    ["release_fence_declined", "2027-03-01T13:00:00.000Z"],
    ["deletion_billing_not_closed", "2027-03-01T18:00:00.000Z"],
    ["waiting_period_not_elapsed", "2027-03-01T18:00:00.000Z"],
  ])("waits, without undoing or parking, on %s", async (reason, retryAt) => {
    claimQueue = [claimed({ attempt_count: 47 }), claimed({ id: "action-2" })];
    mocks.executeReleaseAction
      .mockResolvedValueOnce({ status: "stopped", code: reason })
      .mockResolvedValueOnce({
        status: "succeeded",
        code: "phone_number_release_accepted",
      });
    const result = await run();
    expect(rpcArgs("finish_telnyx_release_action")).toEqual([
      expect.objectContaining({
        p_action_id: "action-1",
        p_outcome: "retryable",
        p_error_code: reason,
        p_retry_at: retryAt,
      }),
    ]);
    expect(rpcNames()).not.toContain("stop_telnyx_release_automation");
    // The next step still gets its turn.
    expect(result).toMatchObject({ deferred: 1, failures: [] });
    expect(result.released).toHaveLength(1);
  });

  it("parks a step for staff after 48 looks that never went ahead", async () => {
    claimQueue = [claimed({ attempt_count: 48 })];
    rpcHandlers.recheck_telnyx_release_automation = () =>
      "deletion_billing_not_closed";
    const result = await run();
    expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
    expect(rpcArgs("finish_telnyx_release_action")).toEqual([
      {
        p_action_id: "action-1",
        p_lease_token: "lease-1",
        p_outcome: "blocked",
        p_provider_confirmation_code: null,
        p_error_code: "gave_up_waiting_deletion_billing_not_closed",
        p_error_message: null,
        p_retry_at: null,
      },
    ]);
    expect(result.failures).toEqual([
      {
        businessId: BUSINESS,
        stage: "release",
        code: "gave_up_waiting_deletion_billing_not_closed",
      },
    ]);
    expect(result.deferred).toBe(0);
    expect(mocks.sendAlert).toHaveBeenCalledOnce();
  });

  it.each(["release_disabled", "outside_single_business_test", "release_switched_off"])(
    "never parks a step that waits on a switch staff set (%s)",
    async (reason) => {
      claimQueue = [claimed({ attempt_count: 500 }), claimed({ id: "action-2" })];
      mocks.executeReleaseAction.mockResolvedValue({
        status: "stopped",
        code: reason,
      });
      const result = await run();
      expect(rpcArgs("finish_telnyx_release_action")).toEqual([
        expect.objectContaining({
          p_outcome: "retryable",
          p_error_code: reason,
          p_retry_at: "2027-03-02T12:00:00.000Z",
        }),
      ]);
      // Nothing more is claimed while the switch is off.
      expect(rpcArgs("claim_telnyx_release_action")).toHaveLength(1);
      expect(result).toMatchObject({ deferred: 1, failures: [] });
    }
  );

  it.each([
    "checkout_in_progress",
    "billing_change_in_flight",
    "reactivation_in_progress",
    "texting_upgrade_in_flight",
    "review_texting_in_flight",
  ])("undoes an untouched release when the customer is busy (%s)", async (reason) => {
    claimQueue = [claimed({ attempt_count: 30 })];
    rpcHandlers.recheck_telnyx_release_automation = () => reason;
    const result = await run();
    expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
    expect(rpcArgs("undo_untouched_telnyx_release_automation")).toEqual([
      {
        p_business_id: BUSINESS,
        p_run_id: RUN,
        p_reason_code: reason,
        p_actor: "telnyx_release_automation",
      },
    ]);
    expect(rpcNames()).not.toContain("stop_telnyx_release_automation");
    expect(rpcNames()).not.toContain("finish_telnyx_release_action");
    expect(result).toMatchObject({ canceled: 1, failures: [], deferred: 0 });
    expect(mocks.sendAlert).not.toHaveBeenCalled();
  });

  it.each([
    ["is part-way through", () => "touched"],
    ["belongs to a deleted account", () => "account_deletion_owns_run"],
    ["cannot be undone because the call failed", () => new Error("db")],
  ])(
    "waits instead of parking when the customer is busy and the release %s",
    async (_label, handler) => {
      claimQueue = [claimed()];
      rpcHandlers.recheck_telnyx_release_automation = () =>
        "billing_change_in_flight";
      rpcHandlers.undo_untouched_telnyx_release_automation = handler;
      const result = await run();
      expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
      expect(rpcNames()).not.toContain("stop_telnyx_release_automation");
      expect(rpcArgs("finish_telnyx_release_action")).toEqual([
        expect.objectContaining({
          p_outcome: "retryable",
          p_error_code: "billing_change_in_flight",
          p_retry_at: "2027-03-01T13:00:00.000Z",
        }),
      ]);
      expect(result).toMatchObject({ canceled: 0, deferred: 1, failures: [] });
    }
  );

  it("parks only this step when a deleted account's release must stop for good", async () => {
    claimQueue = [claimed()];
    rpcHandlers.recheck_telnyx_release_automation = () => "partner_managed";
    rpcHandlers.stop_telnyx_release_automation = () =>
      "account_deletion_owns_run";
    const result = await run();
    expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
    expect(rpcArgs("finish_telnyx_release_action")).toEqual([
      expect.objectContaining({
        p_outcome: "blocked",
        p_error_code: "partner_managed",
      }),
    ]);
    expect(result.failures).toEqual([
      {
        businessId: BUSINESS,
        stage: "release",
        code: "release_stopped_partner_managed",
      },
    ]);
  });

  it("waits when the stop itself cannot be recorded", async () => {
    claimQueue = [claimed()];
    rpcHandlers.recheck_telnyx_release_automation = () =>
      "subscription_active_again";
    rpcHandlers.stop_telnyx_release_automation = () => new Error("db");
    const result = await run();
    expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
    expect(rpcArgs("finish_telnyx_release_action")).toEqual([
      expect.objectContaining({
        p_outcome: "retryable",
        p_error_code: "check_unavailable",
      }),
    ]);
    expect(result).toMatchObject({ deferred: 1, failures: [], released: [] });
  });

  it("does nothing more for a step whose reservation is gone", async () => {
    claimQueue = [claimed(), claimed({ id: "action-2" })];
    mocks.executeReleaseAction
      .mockResolvedValueOnce({ status: "stopped", code: "lease_lost" })
      .mockResolvedValueOnce({
        status: "succeeded",
        code: "phone_number_release_accepted",
      });
    const result = await run();
    expect(rpcNames()).not.toContain("finish_telnyx_release_action");
    expect(rpcNames()).not.toContain("stop_telnyx_release_automation");
    expect(result).toMatchObject({ failures: [], deferred: 0 });
    expect(result.released).toHaveLength(1);
  });

  it("acts on what changed when the gate refuses at the last moment", async () => {
    claimQueue = [claimed()];
    // The first look passes; by the time the gate refused, the customer is
    // back.
    const answers: Array<string | null> = [null, "subscription_active_again"];
    rpcHandlers.recheck_telnyx_release_automation = () => answers.shift() ?? null;
    mocks.executeReleaseAction.mockResolvedValue({
      status: "refused",
      code: "not_authorized_release_action_not_authorized",
    });
    const result = await run();
    expect(rpcArgs("recheck_telnyx_release_automation")).toHaveLength(2);
    expect(rpcArgs("stop_telnyx_release_automation")[0]).toMatchObject({
      p_action_id: "action-1",
      p_reason_code: "subscription_active_again",
    });
    expect(result).toMatchObject({ canceled: 1, released: [], failures: [] });
  });

  it.each([
    ["no reason can be found", () => null],
    ["the reason cannot be read", () => new Error("db")],
  ])("waits and tells staff when the gate refuses and %s", async (_label, second) => {
    claimQueue = [claimed()];
    let calls = 0;
    rpcHandlers.recheck_telnyx_release_automation = () =>
      ++calls === 1 ? null : second();
    mocks.executeReleaseAction.mockResolvedValue({
      status: "refused",
      code: "not_authorized_release_action_not_authorized",
    });
    const result = await run();
    expect(rpcNames()).not.toContain("stop_telnyx_release_automation");
    expect(rpcArgs("finish_telnyx_release_action")).toEqual([
      expect.objectContaining({
        p_outcome: "retryable",
        p_error_code: "not_authorized_release_action_not_authorized",
        p_retry_at: "2027-03-01T18:00:00.000Z",
      }),
    ]);
    expect(result.failures).toEqual([
      {
        businessId: BUSINESS,
        stage: "release",
        code: "not_authorized_release_action_not_authorized",
      },
    ]);
    expect(result.released).toEqual([]);
  });

  it("skips Stripe for an account-deletion run", async () => {
    claimQueue = [claimed()];
    tables.telnyx_resource_release_reasons = {
      many: [{ reason_type: "account_deletion", source_subscription_id: null }],
    };
    const result = await run();
    expect(mocks.checkSubscriptionEnded).not.toHaveBeenCalled();
    expect(result.released).toHaveLength(1);
  });

  it("reports a failed action and carries on with the next", async () => {
    claimQueue = [
      claimed({ id: "action-1", resource_type: "campaign", provider_id: "CABC123", canonical_e164: null }),
      claimed({ id: "action-2" }),
    ];
    mocks.executeReleaseAction
      .mockResolvedValueOnce({ status: "retry", code: "provider_outcome_unknown" })
      .mockResolvedValueOnce({
        status: "succeeded",
        code: "phone_number_release_accepted",
      });
    const result = await run();
    expect(result.failures).toEqual([
      { businessId: BUSINESS, stage: "campaign", code: "provider_outcome_unknown" },
    ]);
    expect(result.released).toHaveLength(1);
  });

  it("never spins on an action that comes straight back", async () => {
    claimQueue = [claimed(), claimed(), claimed()];
    mocks.executeReleaseAction.mockResolvedValue({
      status: "retry",
      code: "not_authorized_authorization_response_invalid",
    });
    const result = await run();
    expect(mocks.executeReleaseAction).toHaveBeenCalledOnce();
    expect(result.failures).toContainEqual({
      businessId: BUSINESS,
      stage: "claim",
      code: "action_repeated",
    });
  });

  it.each([
    ["an unknown resource type", { resource_type: "brand" }],
    ["no provider id", { provider_id: null }],
    ["no lease token", { lease_token: null }],
  ])("refuses a claimed action with %s", async (_label, overrides) => {
    claimQueue = [claimed(overrides), claimed({ id: "action-2" })];
    const result = await run();
    expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
    expect(result.failures).toEqual([
      { businessId: null, stage: "claim", code: "claim_response_invalid" },
    ]);
  });

  it("stops when the claim RPC fails, for example configuration not ready", async () => {
    rpcHandlers.claim_telnyx_release_action = () =>
      new Error("telnyx_release_configuration_not_ready");
    const result = await run();
    expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
    expect(result.failures).toEqual([
      { businessId: null, stage: "claim", code: "claim_unavailable" },
    ]);
  });

  it("starts no new work once the time budget is spent", async () => {
    claimQueue = [claimed()];
    rpcHandlers.telnyx_release_automation_candidates = () => [
      subscriptionCandidate(),
    ];
    const result = await runTelnyxReleaseTick({ now: () => NOW, budgetMs: 0 });
    expect(result.ran).toBe(true);
    expect(rpcNames()).not.toContain("prepare_telnyx_release_automation");
    expect(rpcNames()).not.toContain("claim_telnyx_release_action");
  });
});

describe("tidying up runs that are already set up", () => {
  beforeEach(() => {
    tables.telnyx_release_automation_checks = {
      many: [
        { business_id: BUSINESS, reason_type: "subscription_ended", run_id: RUN },
      ],
    };
  });

  it("closes a subscription run whose last action is done", async () => {
    tables.telnyx_resource_release_runs = {
      many: [{ id: RUN, business_id: BUSINESS, status: "released" }],
    };
    const result = await run();
    expect(result.completed).toBe(1);
    expect(rpcNames()).not.toContain("stop_telnyx_release_automation");
  });

  it("undoes a waiting run when the customer has come back", async () => {
    tables.telnyx_resource_release_runs = {
      many: [{ id: RUN, business_id: BUSINESS, status: "release_pending" }],
    };
    mocks.checkSubscriptionEnded.mockResolvedValue({
      ok: false,
      outcome: "customer_has_other_subscription",
      recheckSeconds: 86_400,
      notify: false,
    });
    const result = await run();
    expect(rpcArgs("stop_telnyx_release_automation")).toEqual([
      {
        p_business_id: BUSINESS,
        p_run_id: RUN,
        p_action_id: null,
        p_lease_token: null,
        p_reason_code: "customer_has_other_subscription",
        p_actor: "telnyx_release_automation",
      },
    ]);
    expect(result.canceled).toBe(1);
  });

  it("leaves a waiting run alone when the checks still pass or cannot be made", async () => {
    tables.telnyx_resource_release_runs = {
      many: [{ id: RUN, business_id: BUSINESS, status: "release_pending" }],
    };
    await run();
    expect(rpcNames()).not.toContain("stop_telnyx_release_automation");

    rpcHandlers.recheck_telnyx_release_automation = () => new Error("db");
    await run();
    expect(rpcNames()).not.toContain("stop_telnyx_release_automation");
  });

  it("asks Stripe afresh on every run of the worker", async () => {
    tables.telnyx_resource_release_runs = {
      many: [{ id: RUN, business_id: BUSINESS, status: "release_pending" }],
    };
    await run();
    await run();
    expect(mocks.checkSubscriptionEnded).toHaveBeenCalledTimes(2);
  });

  it("undoes an untouched waiting run while the customer is at the checkout", async () => {
    tables.telnyx_resource_release_runs = {
      many: [{ id: RUN, business_id: BUSINESS, status: "release_pending" }],
    };
    rpcHandlers.recheck_telnyx_release_automation = () => "checkout_in_progress";
    const result = await run();
    expect(rpcArgs("undo_untouched_telnyx_release_automation")).toEqual([
      {
        p_business_id: BUSINESS,
        p_run_id: RUN,
        p_reason_code: "checkout_in_progress",
        p_actor: "telnyx_release_automation",
      },
    ]);
    expect(rpcNames()).not.toContain("stop_telnyx_release_automation");
    expect(result).toMatchObject({ canceled: 1, failures: [] });
  });

  it("leaves a part-way run alone while the customer is at the checkout", async () => {
    tables.telnyx_resource_release_runs = {
      many: [{ id: RUN, business_id: BUSINESS, status: "release_pending" }],
    };
    rpcHandlers.recheck_telnyx_release_automation = () => "checkout_in_progress";
    rpcHandlers.undo_untouched_telnyx_release_automation = () => "touched";
    const result = await run();
    expect(rpcNames()).not.toContain("stop_telnyx_release_automation");
    expect(result).toMatchObject({ canceled: 0, failures: [] });
  });

  it.each(["release_disabled", "waiting_period_not_elapsed", "daily_release_cap_reached"])(
    "leaves a waiting run alone on %s",
    async (reason) => {
      tables.telnyx_resource_release_runs = {
        many: [{ id: RUN, business_id: BUSINESS, status: "release_pending" }],
      };
      rpcHandlers.recheck_telnyx_release_automation = () => reason;
      const result = await run();
      expect(rpcNames()).not.toContain("stop_telnyx_release_automation");
      expect(rpcNames()).not.toContain("undo_untouched_telnyx_release_automation");
      expect(result.failures).toEqual([]);
    }
  );

  it("tells staff when a waiting run must stop but is part-way through", async () => {
    tables.telnyx_resource_release_runs = {
      many: [{ id: RUN, business_id: BUSINESS, status: "release_pending" }],
    };
    rpcHandlers.recheck_telnyx_release_automation = () => "partner_managed";
    rpcHandlers.stop_telnyx_release_automation = () => "blocked";
    const result = await run();
    expect(result.failures).toEqual([
      { businessId: BUSINESS, stage: "sweep", code: "stop_blocked_partner_managed" },
    ]);
  });

  it("never stops or closes an account-deletion run", async () => {
    tables.telnyx_release_automation_checks = {
      many: [
        { business_id: BUSINESS, reason_type: "account_deletion", run_id: RUN },
      ],
    };
    tables.telnyx_resource_release_runs = {
      many: [{ id: RUN, business_id: BUSINESS, status: "released" }],
    };
    await run();
    expect(rpcNames()).not.toContain("stop_telnyx_release_automation");
    expect(rpcNames()).not.toContain("complete_telnyx_release_automation");
  });

  it("reports an unreadable ledger and still does the rest", async () => {
    tables.telnyx_release_automation_checks = { many: new Error("db") };
    const result = await run();
    expect(result.failures).toEqual([
      { businessId: null, stage: "sweep", code: "ledger_unavailable" },
    ]);
    expect(rpcNames()).toContain("telnyx_release_automation_candidates");
    expect(rpcNames()).toContain("claim_telnyx_release_action");
  });
});

describe("housekeeping", () => {
  it("asks the database to tidy open releases at most once an hour", async () => {
    await run();
    expect(rpcArgs("telnyx_release_automation_housekeeping")).toEqual([
      {
        p_min_interval_seconds: 3600,
        p_limit: 20,
        p_actor: "telnyx_release_automation",
      },
    ]);
    expect(rpcNames()[0]).toBe("telnyx_release_automation_housekeeping");
  });

  it("tells staff about every release it parked, even with the switch off", async () => {
    vi.stubEnv("TELNYX_REMOTE_RELEASE_ENABLED", "0");
    rpcHandlers.telnyx_release_automation_housekeeping = () => ({
      ran: true,
      items: [
        {
          business_id: BUSINESS,
          run_id: RUN,
          reason_type: "account_deletion",
          outcome: "release_overdue",
        },
        {
          business_id: "second-business",
          run_id: "run-2",
          reason_type: "subscription_ended",
          outcome: "stopped_after_blocked_step",
        },
        {
          business_id: "third-business",
          run_id: "run-3",
          reason_type: "subscription_ended",
          outcome: "customer_returned_release_blocked",
        },
        {
          // A deleted account that was never verified: number kept and billed.
          business_id: "fourth-business",
          run_id: null,
          reason_type: "account_deletion",
          outcome: "deletion_not_verified_number_kept",
        },
      ],
    });
    const result = await run();
    expect(result).toMatchObject({
      ran: false,
      skipped: "runtime_disabled",
      canceled: 0,
      released: [],
    });
    expect(result.attention).toEqual([
      {
        businessId: BUSINESS,
        reasonType: "account_deletion",
        outcome: "release_overdue",
      },
      {
        businessId: "second-business",
        reasonType: "subscription_ended",
        outcome: "stopped_after_blocked_step",
      },
      {
        businessId: "third-business",
        reasonType: "subscription_ended",
        outcome: "customer_returned_release_blocked",
      },
      {
        businessId: "fourth-business",
        reasonType: "account_deletion",
        outcome: "deletion_not_verified_number_kept",
      },
    ]);
    expect(mocks.sendAlert).toHaveBeenCalledExactlyOnceWith({
      released: [],
      failures: [],
      attention: result.attention,
      observedAt: NOW,
    });
    expect(mocks.executeReleaseAction).not.toHaveBeenCalled();
  });

  it("counts a returning customer's undone release without bothering staff", async () => {
    rpcHandlers.telnyx_release_automation_housekeeping = () => ({
      ran: true,
      items: [
        {
          business_id: BUSINESS,
          run_id: RUN,
          reason_type: "subscription_ended",
          outcome: "customer_returned_release_canceled",
        },
      ],
    });
    const result = await run();
    expect(result).toMatchObject({ ran: true, canceled: 1, attention: [] });
    expect(mocks.sendAlert).not.toHaveBeenCalled();
  });

  it.each([
    ["errors", () => new Error("function does not exist")],
    ["returns nothing", () => null],
    ["was run less than an hour ago", () => ({ ran: false, items: [] })],
    ["returns rows it does not understand", () => ({
      ran: true,
      items: [
        null,
        "text",
        { business_id: BUSINESS, reason_type: "other", outcome: "x" },
        { reason_type: "subscription_ended", outcome: "x" },
        { business_id: BUSINESS, reason_type: "subscription_ended" },
      ],
    })],
  ])("carries on quietly when housekeeping %s", async (_label, handler) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    rpcHandlers.telnyx_release_automation_housekeeping = handler;
    claimQueue = [claimed()];
    const result = await run();
    expect(result).toMatchObject({ ran: true, failures: [], attention: [] });
    expect(result.released).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it("carries on quietly when the housekeeping call throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    rpcHandlers.telnyx_release_automation_housekeeping = () => {
      throw new Error("network");
    };
    await expect(run()).resolves.toMatchObject({ ran: true, failures: [] });
    vi.restoreAllMocks();
  });
});

describe("one run at a time", () => {
  it("refuses to start beside a run that is still going, then runs again after it", async () => {
    let letGo: (value: unknown) => void = () => undefined;
    const held = new Promise((resolve) => {
      letGo = resolve;
    });
    rpcHandlers.telnyx_release_automation_candidates = () => [];
    mocks.rpc.mockImplementationOnce(async () => {
      // The first run is stuck in its very first database call.
      await held;
      return { data: { ran: true, items: [] }, error: null };
    });
    const first = run();
    const second = await run();
    expect(second).toEqual({
      ran: false,
      skipped: "already_running",
      prepared: 0,
      completed: 0,
      canceled: 0,
      deferred: 0,
      released: [],
      failures: [],
      attention: [],
    });
    // The refused run touched nothing: one call in all, the first run's.
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    letGo(null);
    await expect(first).resolves.toMatchObject({ ran: true });
    await expect(run()).resolves.toMatchObject({ ran: true });
  });

  it("stops waiting for a run that has been stuck for ten minutes", async () => {
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(1_000_000);
    let letGo: (value: unknown) => void = () => undefined;
    const held = new Promise((resolve) => {
      letGo = resolve;
    });
    mocks.rpc.mockImplementationOnce(async () => {
      await held;
      return { data: { ran: true, items: [] }, error: null };
    });
    const stuck = run();

    clock.mockReturnValue(1_000_000 + 10 * 60_000 - 1);
    await expect(run()).resolves.toMatchObject({ skipped: "already_running" });

    clock.mockReturnValue(1_000_000 + 10 * 60_000);
    await expect(run()).resolves.toMatchObject({ ran: true });

    // The stuck run finishing late must not free a newer run's guard.
    let letGoSecond: (value: unknown) => void = () => undefined;
    const heldSecond = new Promise((resolve) => {
      letGoSecond = resolve;
    });
    mocks.rpc.mockImplementationOnce(async () => {
      await heldSecond;
      return { data: { ran: true, items: [] }, error: null };
    });
    const newer = run();
    letGo(null);
    await stuck;
    await expect(run()).resolves.toMatchObject({ skipped: "already_running" });
    letGoSecond(null);
    await newer;
    clock.mockRestore();
    await expect(run()).resolves.toMatchObject({ ran: true });
  });

  it("frees the guard when a run throws", async () => {
    mocks.sendAlert.mockRejectedValueOnce(new Error("mail down"));
    rpcHandlers.telnyx_release_automation_candidates = () => new Error("db");
    await expect(run()).rejects.toThrow("mail down");
    await expect(run()).resolves.toMatchObject({ ran: true });
  });
});

describe("staff email", () => {
  it("is not sent when nothing happened", async () => {
    const result = await run();
    expect(result).toMatchObject({
      ran: true,
      prepared: 0,
      deferred: 0,
      released: [],
      failures: [],
      attention: [],
    });
    expect(mocks.sendAlert).not.toHaveBeenCalled();
  });

  it("is sent once for a failure even when nothing was released", async () => {
    rpcHandlers.telnyx_release_automation_candidates = () => new Error("db");
    await run();
    expect(mocks.sendAlert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        released: [],
        failures: [
          { businessId: null, stage: "discover", code: "candidates_unavailable" },
        ],
      })
    );
  });

  it("is not repeated for a business staff were already told about", async () => {
    rpcHandlers.telnyx_release_automation_candidates = () => [
      subscriptionCandidate(),
    ];
    rpcHandlers.telnyx_release_automation_blocker = () => "partner_managed";
    rpcHandlers.telnyx_release_automation_record_check = () => false;
    const result = await run();
    expect(result.attention).toEqual([]);
    expect(mocks.sendAlert).not.toHaveBeenCalled();
  });
});
