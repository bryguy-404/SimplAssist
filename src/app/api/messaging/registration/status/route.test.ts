vi.mock("@/lib/billing/reviewTextingHandoff.server",()=>({reconcileReviewTextingCampaignEvent:vi.fn().mockResolvedValue(false)}));
vi.mock("@/lib/messaging/sharedBrandEvents.server",()=>({handleSharedBrandEvent:vi.fn().mockResolvedValue(false)}));
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  continuePendingBrandRegistration: vi.fn(),
  unwrap: vi.fn(),
  claimEvent: vi.fn(),
  completeEvent: vi.fn(),
  releaseClaim: vi.fn(),
  from: vi.fn(),
  appendRegistrationEvent: vi.fn(),
  serializeError: vi.fn(),
  applyObservedCampaignStatus: vi.fn(),
  ensureCampaignAssignmentForBusiness: vi.fn(),
  mapBrandStatus: vi.fn(),
  mapCampaignStatus: vi.fn(),
  extractRejectionReason: vi.fn(),
  dedupeRecipients: vi.fn(),
  sendBrandApprovedEmail: vi.fn(),
  sendBrandRejectedEmail: vi.fn(),
  sendCampaignApprovedEmail: vi.fn(),
  sendCampaignRejectedEmail: vi.fn(),
}));

vi.mock("@/lib/messaging/client", () => ({
  telnyx: { webhooks: { unwrap: mocks.unwrap } },
}));
vi.mock("@/lib/messaging/idempotency", async (importOriginal) => {
  // Keep the REAL RetryableWebhookError class the route throws.
  const actual =
    await importOriginal<typeof import("@/lib/messaging/idempotency")>();
  return {
    ...actual,
    claimTelnyxWebhookEvent: mocks.claimEvent,
    completeMessagingWebhookEvent: mocks.completeEvent,
    releaseMessagingWebhookClaim: mocks.releaseClaim,
  };
});
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
    auth: { admin: { getUserById: vi.fn().mockResolvedValue({ data: { user: { email: "owner@test.dev" } }, error: null }) } },
  },
}));
vi.mock("@/lib/messaging/registration/audit", () => ({
  appendRegistrationEvent: mocks.appendRegistrationEvent,
  serializeError: mocks.serializeError,
}));
vi.mock(
  "@/lib/messaging/registration/campaignStatusTransition",
  () => ({
    applyObservedCampaignStatus: mocks.applyObservedCampaignStatus,
  })
);
vi.mock("@/lib/messaging/registration/phoneNumberAssignment", () => ({
  ensureCampaignAssignmentForBusiness: mocks.ensureCampaignAssignmentForBusiness,
}));
vi.mock("@/lib/messaging/registration/statusMapper", () => ({
  mapBrandStatus: mocks.mapBrandStatus,
  mapCampaignStatus: mocks.mapCampaignStatus,
  extractRejectionReason: mocks.extractRejectionReason,
}));
vi.mock("@/lib/email/registrationStatus", () => ({
  dedupeRecipients: mocks.dedupeRecipients,
  sendBrandApprovedEmail: mocks.sendBrandApprovedEmail,
  sendBrandRejectedEmail: mocks.sendBrandRejectedEmail,
  sendCampaignApprovedEmail: mocks.sendCampaignApprovedEmail,
  sendCampaignRejectedEmail: mocks.sendCampaignRejectedEmail,
}));

vi.mock("@/lib/onboarding/continueRegistration.server", () => ({
  continuePendingBrandRegistration: mocks.continuePendingBrandRegistration,
}));

import { POST as statusWebhook } from "./route";

const CLAIM_TOKEN = "11111111-1111-4111-8111-111111111111";
const FRESH_CLAIM = { outcome: "claimed", claimToken: CLAIM_TOKEN, reclaimed: false } as const;
const TAKEN_OVER_CLAIM = { outcome: "claimed", claimToken: CLAIM_TOKEN, reclaimed: true } as const;

const CAMPAIGN_ID = "4b30019f-8814-cb6c-1e77-950fa70e0410";
const BRAND_ID = "4b20019d-e93e-d697-b8ee-c6233e9bf533";
const MESSAGING_PROFILE_ID = "40019f88-14ce-429f-a024-17fd89a4fe92";
const VERIFIED_OCCURRED_AT = "2026-07-27T20:39:22.993+00:00";
const VERIFIED_OBSERVED_AT = "2026-07-27T20:39:22.993Z";

const CAMPAIGN_SNAPSHOT = {
  id: "00000000-0000-4000-8000-00000000b1z1",
  owner_id: "00000000-0000-4000-8000-00000000own1",
  updated_at: "2026-07-27T20:38:00.000Z",
  deleted_at: null,
  telnyx_unique_claims_released_at: null,
  active_telnyx_release_run_id: null,
  telnyx_resource_state: "active",
  telnyx_submission_disabled: false,
  telnyx_brand_id: BRAND_ID,
  telnyx_campaign_id: CAMPAIGN_ID,
  telnyx_messaging_profile_id: MESSAGING_PROFILE_ID,
  brand_status: "approved",
  campaign_status: "rejected",
  campaign_status_updated_at: "2026-07-22T19:34:14.666+00:00",
  campaign_rejection_reason: "Carrier rejection",
  onboarding_registration_status: "failed",
  onboarding_registration_submitted_at: null,
  onboarding_registration_error: "Carrier rejection",
} as const;

const BUSINESS = {
  ...CAMPAIGN_SNAPSHOT,
  name: "Test Biz",
  authorized_rep_email: "rep@test.dev",
};
const TOMBSTONED_BUSINESS = {
  ...BUSINESS,
  deleted_at: "2026-07-22T12:00:00.000Z",
  telnyx_unique_claims_released_at: null,
};

// Chainable, awaitable supabase query mock: every method returns the chain,
// awaiting it resolves the queued result. from() consumes results FIFO.
type QueryChain = Record<string, ReturnType<typeof vi.fn>>;
const chains: QueryChain[] = [];

function applyIsFiltersToRow(row: Record<string, unknown>) {
  return (chain: QueryChain) => {
    const matches = chain.is.mock.calls.every(
      ([column, value]) => row[String(column)] === value
    );
    return { data: matches ? row : null, error: null };
  };
}

function queueResults(...results: unknown[]) {
  const queue = [...results];
  chains.length = 0;
  mocks.from.mockImplementation(() => {
    const result = queue.shift() ?? { data: null, error: null };
    const chain: QueryChain = {};
    for (const m of [
      "select",
      "update",
      "eq",
      "is",
      "or",
      "maybeSingle",
      "single",
    ]) {
      chain[m] = vi.fn(() => chain);
    }
    const promise = Promise.resolve().then(() =>
      typeof result === "function"
        ? (result as (query: QueryChain) => unknown)(chain)
        : result
    );
    (chain as Record<string, unknown>).then = promise.then.bind(promise);
    (chain as Record<string, unknown>).catch = promise.catch.bind(promise);
    chains.push(chain);
    return chain;
  });
}

function request() {
  return new NextRequest("http://localhost/api/messaging/registration/status", {
    method: "POST",
    body: "{}",
  });
}

function campaignEvent(
  id = "04b94a66-d98b-46b1-a3da-299c2ac18241",
  overrides: {
    eventType?: string;
    occurredAt?: string;
    payload?: Record<string, unknown>;
  } = {}
) {
  return {
    data: {
      id,
      event_type: overrides.eventType ?? "10dlc.campaign.update",
      occurred_at: overrides.occurredAt ?? VERIFIED_OCCURRED_AT,
      payload:
        overrides.payload ??
        ({
          type: "VERIFIED",
          cspId: "TNX",
          status: "ACCEPTED",
          brandId: BRAND_ID,
          campaignId: CAMPAIGN_ID,
          createDate: "2026-07-22T04:30:38.000Z",
          description: "Campaign is now provisioned",
          isTMobileRegistered: true,
        } satisfies Record<string, unknown>),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  mocks.claimEvent.mockResolvedValue(FRESH_CLAIM);
  mocks.completeEvent.mockResolvedValue(undefined);
  mocks.releaseClaim.mockResolvedValue(undefined);
  mocks.appendRegistrationEvent.mockResolvedValue(undefined);
  mocks.serializeError.mockReturnValue({ error: "serialized" });
  mocks.applyObservedCampaignStatus.mockResolvedValue({
    outcome: "applied",
    statusChanged: true,
    repairedRejectedOnboarding: true,
  });
  mocks.ensureCampaignAssignmentForBusiness.mockResolvedValue(undefined);
  mocks.continuePendingBrandRegistration.mockResolvedValue(undefined);
  mocks.mapCampaignStatus.mockReturnValue({
    dbStatus: "approved",
    isTerminal: true,
  });
  mocks.extractRejectionReason.mockReturnValue(null);
  mocks.dedupeRecipients.mockReturnValue(["rep@test.dev"]);
  mocks.sendCampaignApprovedEmail.mockResolvedValue(undefined);
  queueResults();
});

describe("POST /api/messaging/registration/status", () => {
  it.each([{ transitionRows: [] }, { transitionRows: [{ id: BUSINESS.id }] }])("continues brand approval even when the status was already written", async ({ transitionRows }) => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_brand", { eventType: "10dlc.brand.identityStatus", payload: { brandId: BRAND_ID, identityStatus: "VERIFIED" } }));
    mocks.mapBrandStatus.mockReturnValue({ dbStatus: "approved", isTerminal: true });
    queueResults({ data: BUSINESS, error: null }, { data: transitionRows, error: null });
    expect((await statusWebhook(request())).status).toBe(200);
    expect(mocks.continuePendingBrandRegistration).toHaveBeenCalledWith(BUSINESS.id);
  });
  it("releases an approval event for redelivery if continuation fails", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_brand_failure", { payload: { brandId: BRAND_ID, identityStatus: "VERIFIED" } }));
    mocks.mapBrandStatus.mockReturnValue({ dbStatus: "approved", isTerminal: true });
    mocks.continuePendingBrandRegistration.mockRejectedValueOnce(new Error("database temporarily unavailable"));
    queueResults({ data: BUSINESS, error: null }, { data: [], error: null });
    expect((await statusWebhook(request())).status).toBe(500);
    expect(mocks.releaseClaim).toHaveBeenCalledWith("evt_brand_failure", CLAIM_TOKEN);
  });
  it("forwards a full snapshot and provider ordering time, then awaits exactly one assignment for an applied VERIFIED approval", async () => {
    const event = campaignEvent();
    mocks.unwrap.mockResolvedValue(event);
    queueResults({ data: BUSINESS, error: null });

    let finishAssignment!: () => void;
    mocks.ensureCampaignAssignmentForBusiness.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishAssignment = resolve;
      })
    );

    let responseSettled = false;
    const responsePromise = statusWebhook(request()).then((response) => {
      responseSettled = true;
      return response;
    });

    await vi.waitFor(() => {
      expect(mocks.ensureCampaignAssignmentForBusiness).toHaveBeenCalledTimes(1);
    });
    await Promise.resolve();
    expect(responseSettled).toBe(false);

    finishAssignment();
    const response = await responsePromise;

    expect(response.status).toBe(200);
    expect(mocks.mapCampaignStatus).toHaveBeenCalledWith({
      campaignStatus: null,
      submissionStatus: null,
      status: "ACCEPTED",
      notificationType: "VERIFIED",
    });
    expect(mocks.applyObservedCampaignStatus).toHaveBeenCalledWith({
      snapshot: expect.objectContaining(CAMPAIGN_SNAPSHOT),
      newStatus: "approved",
      rejectionReason: null,
      observedAt: VERIFIED_OBSERVED_AT,
      touchIfUnchanged: true,
    });
    expect(mocks.ensureCampaignAssignmentForBusiness).toHaveBeenCalledWith(
      BUSINESS.id,
      {
        force: true,
        reason: "campaign_approved_webhook",
      }
    );
    expect(mocks.appendRegistrationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BUSINESS.id,
        resourceId: CAMPAIGN_ID,
        status: "approved",
        rawPayload: event,
      })
    );
    expect(chains[0].is).toHaveBeenNthCalledWith(1, "deleted_at", null);
    expect(chains[0].is).toHaveBeenNthCalledWith(
      2,
      "telnyx_unique_claims_released_at",
      null
    );
    await vi.waitFor(() => {
      expect(mocks.sendCampaignApprovedEmail).toHaveBeenCalledTimes(1);
    });
    expect(mocks.sendCampaignApprovedEmail).toHaveBeenCalledWith({
      businessId: BUSINESS.id,
      businessName: BUSINESS.name,
      recipients: ["rep@test.dev"],
    });
    expect(mocks.releaseClaim).not.toHaveBeenCalled();
  });

  it("audits a campaign-shaped event with the wrong outer event type without mapping or transitioning it", async () => {
    const event = campaignEvent("evt_wrong_outer_type", {
      eventType: "campaign.status.update",
    });
    mocks.unwrap.mockResolvedValue(event);
    queueResults({ data: BUSINESS, error: null });

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.mapCampaignStatus).not.toHaveBeenCalled();
    expect(mocks.applyObservedCampaignStatus).not.toHaveBeenCalled();
    expect(mocks.ensureCampaignAssignmentForBusiness).not.toHaveBeenCalled();
    expect(mocks.sendCampaignApprovedEmail).not.toHaveBeenCalled();
    expect(mocks.appendRegistrationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BUSINESS.id,
        eventType: "campaign_status_changed",
        resourceType: "campaign",
        resourceId: CAMPAIGN_ID,
        rawPayload: event,
      })
    );
    expect(mocks.releaseClaim).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", null],
    ["mismatched", "4b20019d-ffff-ffff-ffff-c6233e9bf533"],
  ])(
    "keeps a VERIFIED event with a %s brand identity audit-only",
    async (_label, eventBrandId) => {
      const event = campaignEvent("evt_brand_identity");
      const payload = event.data.payload as Record<string, unknown>;
      if (eventBrandId) {
        payload.brandId = eventBrandId;
      } else {
        delete payload.brandId;
      }
      mocks.unwrap.mockResolvedValue(event);
      queueResults({ data: BUSINESS, error: null });

      const response = await statusWebhook(request());

      expect(response.status).toBe(200);
      expect(mocks.appendRegistrationEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          businessId: BUSINESS.id,
          status: "audit_only_identity_mismatch",
          rawPayload: event,
        })
      );
      expect(mocks.mapCampaignStatus).not.toHaveBeenCalled();
      expect(mocks.applyObservedCampaignStatus).not.toHaveBeenCalled();
      expect(mocks.ensureCampaignAssignmentForBusiness).not.toHaveBeenCalled();
      expect(mocks.sendCampaignApprovedEmail).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["missing", null],
    ["invalid", "not-a-time"],
  ])(
    "keeps a VERIFIED event with %s occurred_at audit-only",
    async (_label, occurredAt) => {
      const event = campaignEvent("evt_invalid_time");
      const eventData = event.data as Record<string, unknown>;
      if (occurredAt) {
        eventData.occurred_at = occurredAt;
      } else {
        delete eventData.occurred_at;
      }
      mocks.unwrap.mockResolvedValue(event);
      queueResults({ data: BUSINESS, error: null });

      const response = await statusWebhook(request());

      expect(response.status).toBe(200);
      expect(mocks.appendRegistrationEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          businessId: BUSINESS.id,
          status: "audit_only_invalid_occurred_at",
          rawPayload: event,
        })
      );
      expect(mocks.mapCampaignStatus).not.toHaveBeenCalled();
      expect(mocks.applyObservedCampaignStatus).not.toHaveBeenCalled();
      expect(mocks.ensureCampaignAssignmentForBusiness).not.toHaveBeenCalled();
      expect(mocks.sendCampaignApprovedEmail).not.toHaveBeenCalled();
    }
  );

  it("keeps a stale/CAS-missed VERIFIED observation audit-only", async () => {
    const event = campaignEvent("fdf7d442-8be4-49ef-8470-e01ade0e8807", {
      occurredAt: "2026-07-27T20:39:25.476+00:00",
    });
    mocks.unwrap.mockResolvedValue(event);
    mocks.applyObservedCampaignStatus.mockResolvedValueOnce({
      outcome: "stale",
      statusChanged: false,
      repairedRejectedOnboarding: false,
    });
    queueResults({ data: BUSINESS, error: null });

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.applyObservedCampaignStatus).toHaveBeenCalledWith({
      snapshot: expect.objectContaining(CAMPAIGN_SNAPSHOT),
      newStatus: "approved",
      rejectionReason: null,
      observedAt: "2026-07-27T20:39:25.476Z",
      touchIfUnchanged: true,
    });
    expect(mocks.appendRegistrationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BUSINESS.id,
        resourceId: CAMPAIGN_ID,
        rawPayload: event,
      })
    );
    expect(mocks.ensureCampaignAssignmentForBusiness).not.toHaveBeenCalled();
    expect(mocks.sendCampaignApprovedEmail).not.toHaveBeenCalled();
    expect(mocks.releaseClaim).not.toHaveBeenCalled();
  });

  it("processes both production VERIFIED event IDs, rechecks assignment idempotently, and emails only once", async () => {
    const firstEvent = campaignEvent(
      "04b94a66-d98b-46b1-a3da-299c2ac18241"
    );
    const secondEvent = campaignEvent(
      "fdf7d442-8be4-49ef-8470-e01ade0e8807",
      { occurredAt: "2026-07-27T20:39:25.476+00:00" }
    );
    mocks.unwrap
      .mockResolvedValueOnce(firstEvent)
      .mockResolvedValueOnce(secondEvent);
    mocks.applyObservedCampaignStatus
      .mockResolvedValueOnce({
        outcome: "applied",
        statusChanged: true,
        repairedRejectedOnboarding: true,
      })
      .mockResolvedValueOnce({
        outcome: "applied",
        statusChanged: false,
        repairedRejectedOnboarding: false,
      });
    queueResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null }
    );

    const firstResponse = await statusWebhook(request());
    const secondResponse = await statusWebhook(request());

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);
    expect(mocks.claimEvent).toHaveBeenNthCalledWith(
      1,
      "04b94a66-d98b-46b1-a3da-299c2ac18241"
    );
    expect(mocks.claimEvent).toHaveBeenNthCalledWith(
      2,
      "fdf7d442-8be4-49ef-8470-e01ade0e8807"
    );
    expect(mocks.applyObservedCampaignStatus).toHaveBeenCalledTimes(2);
    expect(mocks.appendRegistrationEvent).toHaveBeenCalledTimes(2);
    expect(mocks.ensureCampaignAssignmentForBusiness).toHaveBeenCalledTimes(2);
    expect(mocks.ensureCampaignAssignmentForBusiness).toHaveBeenNthCalledWith(
      1,
      BUSINESS.id,
      {
        force: true,
        reason: "campaign_approved_webhook",
      }
    );
    expect(mocks.ensureCampaignAssignmentForBusiness).toHaveBeenNthCalledWith(
      2,
      BUSINESS.id,
      {
        force: false,
        reason: "campaign_approved_webhook",
      }
    );
    await vi.waitFor(() => {
      expect(mocks.sendCampaignApprovedEmail).toHaveBeenCalledTimes(1);
    });
  });

  it("heals assignment without emailing when a shared transition applies only an onboarding repair", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_repair_only"));
    mocks.applyObservedCampaignStatus.mockResolvedValueOnce({
      outcome: "applied",
      statusChanged: false,
      repairedRejectedOnboarding: true,
    });
    queueResults({ data: BUSINESS, error: null });

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.applyObservedCampaignStatus).toHaveBeenCalledTimes(1);
    expect(mocks.ensureCampaignAssignmentForBusiness).toHaveBeenCalledWith(
      BUSINESS.id,
      {
        force: false,
        reason: "campaign_approved_webhook",
      }
    );
    expect(mocks.sendCampaignApprovedEmail).not.toHaveBeenCalled();
  });

  it("rechecks assignment on an unchanged approved replay after a prior post-CAS crash", async () => {
    mocks.unwrap.mockResolvedValue(
      campaignEvent("evt_unchanged_approved_replay")
    );
    mocks.applyObservedCampaignStatus.mockResolvedValueOnce({
      outcome: "unchanged",
      statusChanged: false,
      repairedRejectedOnboarding: false,
    });
    queueResults({
      data: { ...BUSINESS, campaign_status: "approved" },
      error: null,
    });

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.ensureCampaignAssignmentForBusiness).toHaveBeenCalledWith(
      BUSINESS.id,
      {
        force: false,
        reason: "campaign_approved_webhook",
      }
    );
    expect(mocks.sendCampaignApprovedEmail).not.toHaveBeenCalled();
  });

  it("releases the claim when an exact-row campaign CAS conflicts so Telnyx can retry", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_cas_conflict"));
    mocks.applyObservedCampaignStatus.mockResolvedValueOnce({
      outcome: "conflict",
      statusChanged: false,
      repairedRejectedOnboarding: false,
    });
    queueResults({ data: BUSINESS, error: null });

    const response = await statusWebhook(request());

    expect(response.status).toBe(500);
    expect(mocks.appendRegistrationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BUSINESS.id,
        status: "error",
      })
    );
    expect(mocks.releaseClaim).toHaveBeenCalledWith("evt_cas_conflict", CLAIM_TOKEN);
    expect(mocks.ensureCampaignAssignmentForBusiness).not.toHaveBeenCalled();
    expect(mocks.sendCampaignApprovedEmail).not.toHaveBeenCalled();
  });

  it("dedups duplicate deliveries without touching the database", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_status_1"));
    mocks.claimEvent.mockResolvedValue({ outcome: "completed", claimToken: null });

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.releaseClaim).not.toHaveBeenCalled();
  });

  it("releases the claim and 500s when the business lookup hits a DB error", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_status_1"));
    queueResults({ data: null, error: { message: "connection reset" } });

    const response = await statusWebhook(request());

    expect(response.status).toBe(500);
    expect(mocks.releaseClaim).toHaveBeenCalledWith("evt_status_1", CLAIM_TOKEN);
  });

  it("acks a genuine not-found (archived/foreign resource) without releasing", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_status_1"));
    queueResults({ data: null, error: null });

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.releaseClaim).not.toHaveBeenCalled();
  });

  it("acks a late event for a tombstoned business without resolving or mutating it", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_status_1"));
    queueResults(
      applyIsFiltersToRow(TOMBSTONED_BUSINESS),
      { data: [{ id: BUSINESS.id }], error: null }
    );

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.from).toHaveBeenCalledTimes(1);
    expect(chains).toHaveLength(1);
    expect(chains[0].update).not.toHaveBeenCalled();
    expect(mocks.mapCampaignStatus).not.toHaveBeenCalled();
    expect(mocks.applyObservedCampaignStatus).not.toHaveBeenCalled();
    expect(mocks.appendRegistrationEvent).not.toHaveBeenCalled();
    expect(mocks.ensureCampaignAssignmentForBusiness).not.toHaveBeenCalled();
    expect(mocks.dedupeRecipients).not.toHaveBeenCalled();
    expect(mocks.sendCampaignApprovedEmail).not.toHaveBeenCalled();
    expect(mocks.releaseClaim).not.toHaveBeenCalled();
  });

  it("audits, releases, and 500s when the shared transition fails", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_status_1"));
    mocks.applyObservedCampaignStatus.mockRejectedValueOnce(
      new Error("serialization failure")
    );
    queueResults({ data: BUSINESS, error: null });

    const response = await statusWebhook(request());

    expect(response.status).toBe(500);
    // The error-audit path still records the failure before rethrowing.
    expect(mocks.appendRegistrationEvent).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BUSINESS.id, status: "error" })
    );
    expect(mocks.releaseClaim).toHaveBeenCalledWith("evt_status_1", CLAIM_TOKEN);
  });

  it("releases the webhook claim when assignment setup fails so a retry can heal it", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_assignment_failure"));
    mocks.ensureCampaignAssignmentForBusiness.mockRejectedValueOnce(
      new Error("database unavailable")
    );
    queueResults({ data: BUSINESS, error: null });

    const response = await statusWebhook(request());

    expect(response.status).toBe(500);
    expect(mocks.ensureCampaignAssignmentForBusiness).toHaveBeenCalledOnce();
    expect(mocks.appendRegistrationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BUSINESS.id,
        status: "error",
      })
    );
    expect(mocks.releaseClaim).toHaveBeenCalledWith("evt_assignment_failure", CLAIM_TOKEN);
  });

  // NOTE deliberately absent: an "audit append fails → 500" test would be
  // theater — the real appendRegistrationEvent swallows its own DB errors
  // and never rejects (src/lib/messaging/registration/audit.ts), so that
  // branch is unreachable in production. Audit writes are best-effort.

  it("returns 403 before any claim when the signature fails", async () => {
    mocks.unwrap.mockRejectedValue(new Error("bad signature"));

    const response = await statusWebhook(request());

    expect(response.status).toBe(403);
    expect(mocks.claimEvent).not.toHaveBeenCalled();
  });
});

describe("crash-safe event claim", () => {
  const brandEvent = (
    id: string,
    identityStatus: string,
    occurredAt = "2026-08-01T12:00:00.000Z"
  ) =>
    campaignEvent(id, {
      eventType: "10dlc.brand.identityStatus",
      occurredAt,
      payload: { brandId: BRAND_ID, identityStatus },
    });

  it("claims before handling and marks the event complete only after the work is done", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_lifecycle"));
    queueResults({ data: BUSINESS, error: null });

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.claimEvent).toHaveBeenCalledExactlyOnceWith("evt_lifecycle");
    expect(mocks.completeEvent).toHaveBeenCalledExactlyOnceWith(
      "evt_lifecycle",
      CLAIM_TOKEN
    );
    expect(mocks.claimEvent.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.applyObservedCampaignStatus.mock.invocationCallOrder[0]
    );
    expect(
      mocks.applyObservedCampaignStatus.mock.invocationCallOrder[0]
    ).toBeLessThan(mocks.completeEvent.mock.invocationCallOrder[0]);
    expect(mocks.releaseClaim).not.toHaveBeenCalled();
  });

  it("asks for a retry instead of acknowledging while another delivery still holds the event", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_in_flight"));
    mocks.claimEvent.mockResolvedValue({
      outcome: "in_progress",
      claimToken: null,
    });

    const response = await statusWebhook(request());

    expect(response.status).toBe(500);
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.applyObservedCampaignStatus).not.toHaveBeenCalled();
    expect(mocks.completeEvent).not.toHaveBeenCalled();
    expect(mocks.releaseClaim).not.toHaveBeenCalled();
  });

  it("asks for a retry when the claim itself cannot be made", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_claim_down"));
    mocks.claimEvent.mockRejectedValue(new Error("connection reset"));

    const response = await statusWebhook(request());

    expect(response.status).toBe(500);
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.completeEvent).not.toHaveBeenCalled();
  });

  it("never marks a failed event complete", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_failed"));
    queueResults({ data: null, error: { message: "connection reset" } });

    const response = await statusWebhook(request());

    expect(response.status).toBe(500);
    expect(mocks.releaseClaim).toHaveBeenCalledExactlyOnceWith(
      "evt_failed",
      CLAIM_TOKEN
    );
    expect(mocks.completeEvent).not.toHaveBeenCalled();
  });

  it("still answers 500 when the release fails, leaving the claim for a later takeover", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_release_down"));
    mocks.releaseClaim.mockRejectedValue(new Error("Lost release claim"));
    queueResults({ data: null, error: { message: "connection reset" } });

    const response = await statusWebhook(request());

    expect(response.status).toBe(500);
    expect(mocks.completeEvent).not.toHaveBeenCalled();
  });

  it("acknowledges finished work even when recording completion fails", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_complete_down"));
    mocks.completeEvent.mockRejectedValue(new Error("connection reset"));
    queueResults({ data: BUSINESS, error: null });

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.applyObservedCampaignStatus).toHaveBeenCalledOnce();
    expect(mocks.releaseClaim).not.toHaveBeenCalled();
  });

  it("completes a deliberate acknowledgement (no matching account) so it is not replayed", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_foreign"));
    queueResults({ data: null, error: null });

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.completeEvent).toHaveBeenCalledExactlyOnceWith(
      "evt_foreign",
      CLAIM_TOKEN
    );
  });

  it("replays a taken-over campaign event in full (ordering is the transition's job)", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_campaign_takeover"));
    mocks.claimEvent.mockResolvedValue(TAKEN_OVER_CLAIM);
    queueResults({ data: BUSINESS, error: null });

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.applyObservedCampaignStatus).toHaveBeenCalledOnce();
    expect(mocks.completeEvent).toHaveBeenCalledOnce();
  });

  it("does not let a taken-over brand event undo a newer brand decision", async () => {
    mocks.unwrap.mockResolvedValue(brandEvent("evt_brand_stale", "UNVERIFIED"));
    mocks.claimEvent.mockResolvedValue(TAKEN_OVER_CLAIM);
    mocks.mapBrandStatus.mockReturnValue({ dbStatus: "rejected", isTerminal: true });
    queueResults({
      data: {
        ...BUSINESS,
        brand_status: "approved",
        // Recorded after the replayed event happened.
        brand_status_updated_at: "2026-08-01T12:30:00.000Z",
      },
      error: null,
    });

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.from).toHaveBeenCalledTimes(1); // lookup only, no status write
    expect(chains[0].update).not.toHaveBeenCalled();
    expect(mocks.appendRegistrationEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        businessId: BUSINESS.id,
        status: "audit_only_stale_replay",
      })
    );
    expect(mocks.continuePendingBrandRegistration).not.toHaveBeenCalled();
    expect(mocks.dedupeRecipients).not.toHaveBeenCalled();
    expect(mocks.completeEvent).toHaveBeenCalledOnce();
  });

  it("applies a taken-over brand event when the recorded status is older than the event", async () => {
    mocks.unwrap.mockResolvedValue(brandEvent("evt_brand_recovered", "VERIFIED"));
    mocks.claimEvent.mockResolvedValue(TAKEN_OVER_CLAIM);
    mocks.mapBrandStatus.mockReturnValue({ dbStatus: "approved", isTerminal: true });
    queueResults(
      {
        data: {
          ...BUSINESS,
          brand_status: "pending",
          brand_status_updated_at: "2026-08-01T09:00:00.000Z",
        },
        error: null,
      },
      { data: [{ id: BUSINESS.id }], error: null }
    );

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(chains[1].update).toHaveBeenCalledWith(
      expect.objectContaining({ brand_status: "approved" })
    );
    expect(mocks.continuePendingBrandRegistration).toHaveBeenCalledWith(
      BUSINESS.id
    );
  });

  it("finishes the follow-up work when a taken-over brand event had already written its status", async () => {
    mocks.unwrap.mockResolvedValue(brandEvent("evt_brand_half_done", "VERIFIED"));
    mocks.claimEvent.mockResolvedValue(TAKEN_OVER_CLAIM);
    mocks.mapBrandStatus.mockReturnValue({ dbStatus: "approved", isTerminal: true });
    queueResults(
      {
        data: {
          ...BUSINESS,
          brand_status: "approved",
          brand_status_updated_at: "2026-08-01T12:00:05.000Z",
        },
        error: null,
      },
      { data: [], error: null }
    );

    const response = await statusWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.continuePendingBrandRegistration).toHaveBeenCalledWith(
      BUSINESS.id
    );
    expect(mocks.appendRegistrationEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "audit_only_stale_replay" })
    );
  });

  it.each([
    { label: "the event carries no usable time", occurredAt: "not-a-date", recordedAt: "2026-08-01T12:30:00.000Z" },
    { label: "the account has no recorded brand time", occurredAt: "2026-08-01T12:00:00.000Z", recordedAt: null },
  ])("applies a taken-over brand event when $label", async ({ occurredAt, recordedAt }) => {
    mocks.unwrap.mockResolvedValue(brandEvent("evt_brand_uncomparable", "UNVERIFIED", occurredAt));
    mocks.claimEvent.mockResolvedValue(TAKEN_OVER_CLAIM);
    mocks.mapBrandStatus.mockReturnValue({ dbStatus: "rejected", isTerminal: true });
    queueResults(
      { data: { ...BUSINESS, brand_status: "approved", brand_status_updated_at: recordedAt }, error: null },
      { data: [{ id: BUSINESS.id }], error: null }
    );

    expect((await statusWebhook(request())).status).toBe(200);
    expect(chains[1].update).toHaveBeenCalledWith(
      expect.objectContaining({ brand_status: "rejected" })
    );
  });

  it("keeps first-delivery brand handling unchanged even when a newer status time is on record", async () => {
    mocks.unwrap.mockResolvedValue(brandEvent("evt_brand_first_delivery", "UNVERIFIED"));
    mocks.mapBrandStatus.mockReturnValue({ dbStatus: "rejected", isTerminal: true });
    queueResults(
      {
        data: {
          ...BUSINESS,
          brand_status: "approved",
          brand_status_updated_at: "2026-08-01T12:30:00.000Z",
        },
        error: null,
      },
      { data: [{ id: BUSINESS.id }], error: null }
    );

    expect((await statusWebhook(request())).status).toBe(200);
    expect(chains[1].update).toHaveBeenCalledWith(
      expect.objectContaining({ brand_status: "rejected" })
    );
  });

  it("asks the lookup for the brand status time the stale-replay check needs", async () => {
    mocks.unwrap.mockResolvedValue(campaignEvent("evt_select"));
    queueResults({ data: BUSINESS, error: null });

    await statusWebhook(request());

    expect(String(chains[0].select.mock.calls[0][0])).toContain(
      "brand_status_updated_at"
    );
  });
});
