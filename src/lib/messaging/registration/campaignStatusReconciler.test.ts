import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  getUserById: vi.fn(),
  retrieve: vi.fn(),
  appendRegistrationEvent: vi.fn(),
  appendRegistrationEventOrThrow: vi.fn(),
  applyObservedCampaignStatus: vi.fn(),
  ensureCampaignAssignmentForBusiness: vi.fn(),
  sendCampaignApprovedEmail: vi.fn(),
  sendCampaignRejectedEmail: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
    auth: { admin: { getUserById: mocks.getUserById } },
  },
}));
vi.mock("@/lib/messaging/client", () => ({
  telnyx: { messaging10dlc: { campaign: { retrieve: mocks.retrieve } } },
}));
vi.mock("./audit", () => ({
  appendRegistrationEvent: mocks.appendRegistrationEvent,
  appendRegistrationEventOrThrow: mocks.appendRegistrationEventOrThrow,
}));
vi.mock("./campaignStatusTransition", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./campaignStatusTransition")>()),
  applyObservedCampaignStatus: mocks.applyObservedCampaignStatus,
}));
vi.mock("./phoneNumberAssignment", () => ({
  ensureCampaignAssignmentForBusiness: mocks.ensureCampaignAssignmentForBusiness,
}));
vi.mock("@/lib/email/registrationStatus", () => ({
  dedupeRecipients: (emails: (string | null | undefined)[]) =>
    Array.from(
      new Set(emails.filter((email): email is string => Boolean(email)))
    ),
  sendCampaignApprovedEmail: mocks.sendCampaignApprovedEmail,
  sendCampaignRejectedEmail: mocks.sendCampaignRejectedEmail,
}));

import { reconcilePendingCampaignStatuses } from "./campaignStatusReconciler";

const NOW = Date.parse("2026-12-03T18:00:00.000Z");
const BUSINESS_ID = "00000000-0000-4000-8000-000000000401";
const OTHER_BUSINESS_ID = "00000000-0000-4000-8000-000000000402";
const OWNER_ID = "10000000-0000-4000-8000-000000000401";
const BRAND_ID = "BRAND401";
const CAMPAIGN_ID = "CAMP401";
const LAST_SAVED = "2026-12-03T17:00:00.000Z";

function candidate(id = BUSINESS_ID, campaignId = CAMPAIGN_ID) {
  return {
    id,
    telnyx_campaign_id: campaignId,
    onboarding_last_saved_at: LAST_SAVED,
  };
}

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    id: BUSINESS_ID,
    name: "Ruiz Plumbing",
    owner_id: OWNER_ID,
    authorized_rep_email: "rep@example.test",
    updated_at: "2026-12-03T18:00:00.000Z",
    deleted_at: null,
    telnyx_unique_claims_released_at: null,
    active_telnyx_release_run_id: null,
    telnyx_resource_state: "active",
    telnyx_submission_disabled: false,
    telnyx_brand_id: BRAND_ID,
    telnyx_campaign_id: CAMPAIGN_ID,
    telnyx_messaging_profile_id: "20000000-0000-4000-8000-000000000401",
    brand_status: "approved",
    campaign_status: "pending",
    campaign_status_updated_at: "2026-12-01T12:00:00.000Z",
    campaign_rejection_reason: null,
    onboarding_registration_status: "submitted",
    onboarding_registration_submitted_at: "2026-12-01T12:00:00.000Z",
    onboarding_registration_error: null,
    telnyx_campaign_assignment_claim_token: null,
    telnyx_campaign_assignment_claimed_at: null,
    ...overrides,
  };
}

function remote(overrides: Record<string, unknown> = {}) {
  return {
    campaignId: CAMPAIGN_ID,
    brandId: BRAND_ID,
    campaignStatus: "MNO_PROVISIONED",
    submissionStatus: "CREATED",
    status: "ACTIVE",
    ...overrides,
  };
}

type QueryChain = Record<string, ReturnType<typeof vi.fn>>;
const chains: QueryChain[] = [];

function queueResults(...results: unknown[]) {
  const queue = [...results];
  chains.length = 0;
  mocks.from.mockImplementation(() => {
    const result = queue.shift() ?? { data: null, error: null };
    const chain: QueryChain = {};
    for (const method of [
      "select",
      "update",
      "eq",
      "not",
      "or",
      "is",
      "in",
      "order",
      "limit",
      "maybeSingle",
    ]) {
      chain[method] = vi.fn(() => chain);
    }
    const promise = Promise.resolve(result);
    Object.assign(chain, {
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
    });
    chains.push(chain);
    return chain;
  });
}

/** One waiting campaign whose check is claimed and whose row reads cleanly. */
function queueOneCampaign(snapshotOverrides: Record<string, unknown> = {}) {
  queueResults(
    { data: [candidate()], error: null },
    { data: { id: BUSINESS_ID }, error: null },
    { data: snapshot(snapshotOverrides), error: null }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  mocks.retrieve.mockResolvedValue(remote());
  mocks.appendRegistrationEvent.mockResolvedValue(undefined);
  mocks.appendRegistrationEventOrThrow.mockResolvedValue(undefined);
  mocks.applyObservedCampaignStatus.mockResolvedValue({
    outcome: "applied",
    statusChanged: true,
    repairedRejectedOnboarding: false,
  });
  mocks.ensureCampaignAssignmentForBusiness.mockResolvedValue(undefined);
  mocks.sendCampaignApprovedEmail.mockResolvedValue(undefined);
  mocks.sendCampaignRejectedEmail.mockResolvedValue(undefined);
  mocks.getUserById.mockResolvedValue({
    data: { user: { email: "owner@example.test" } },
    error: null,
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("reconcilePendingCampaignStatuses", () => {
  it("only looks at submitted campaigns still waiting, each at most every ten minutes", async () => {
    queueResults({ data: [], error: null });

    await expect(reconcilePendingCampaignStatuses()).resolves.toEqual({
      checked: 0,
      updated: 0,
      failed: 0,
    });

    const query = chains[0];
    expect(mocks.from).toHaveBeenCalledTimes(1);
    expect(query.eq).toHaveBeenCalledWith(
      "onboarding_registration_status",
      "submitted"
    );
    expect(query.eq).toHaveBeenCalledWith("brand_status", "approved");
    expect(query.not).toHaveBeenCalledWith("telnyx_campaign_id", "is", null);
    expect(query.or).toHaveBeenCalledWith(
      "campaign_status.is.null,campaign_status.eq.pending"
    );
    expect(query.or).toHaveBeenCalledWith(
      "onboarding_last_saved_at.is.null,onboarding_last_saved_at.lt.2026-12-03T17:50:00.000Z"
    );
    expect(query.is).toHaveBeenCalledWith("deleted_at", null);
    expect(query.eq).toHaveBeenCalledWith("telnyx_submission_disabled", false);
    expect(query.limit).toHaveBeenCalledWith(3);
    expect(mocks.retrieve).not.toHaveBeenCalled();
  });

  it("applies a missed approval, starts number assignment and emails the owner", async () => {
    queueOneCampaign();

    await expect(reconcilePendingCampaignStatuses()).resolves.toEqual({
      checked: 1,
      updated: 1,
      failed: 0,
    });

    // The check is claimed with a conditional write on the exact row seen.
    expect(chains[1].update).toHaveBeenCalledWith({
      onboarding_last_saved_at: "2026-12-03T18:00:00.000Z",
    });
    expect(chains[1].eq).toHaveBeenCalledWith("telnyx_campaign_id", CAMPAIGN_ID);
    expect(chains[1].eq).toHaveBeenCalledWith(
      "onboarding_last_saved_at",
      LAST_SAVED
    );

    expect(mocks.retrieve).toHaveBeenCalledWith(CAMPAIGN_ID, {
      maxRetries: 0,
      timeout: 8_000,
    });
    expect(mocks.appendRegistrationEventOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BUSINESS_ID,
        eventType: "campaign_status_refreshed",
        resourceId: CAMPAIGN_ID,
        status: "reconcile_started",
        rawPayload: expect.objectContaining({ source: "background_reconcile" }),
      })
    );
    expect(mocks.applyObservedCampaignStatus).toHaveBeenCalledWith({
      snapshot: expect.objectContaining({
        id: BUSINESS_ID,
        updated_at: "2026-12-03T18:00:00.000Z",
      }),
      newStatus: "approved",
      rejectionReason: null,
      observedAt: "2026-12-03T18:00:00.000Z",
      enforceAssignmentSafety: true,
    });
    expect(mocks.ensureCampaignAssignmentForBusiness).toHaveBeenCalledWith(
      BUSINESS_ID,
      { force: true, reason: "background_status_reconcile" }
    );
    await vi.waitFor(() =>
      expect(mocks.sendCampaignApprovedEmail).toHaveBeenCalledWith({
        businessId: BUSINESS_ID,
        businessName: "Ruiz Plumbing",
        recipients: ["rep@example.test", "owner@example.test"],
      })
    );
    expect(mocks.sendCampaignRejectedEmail).not.toHaveBeenCalled();
  });

  it("applies a missed rejection with the carrier's reason and never starts assignment", async () => {
    queueOneCampaign();
    mocks.retrieve.mockResolvedValue(
      remote({
        campaignStatus: "MNO_REJECTED",
        status: "ACTIVE",
        failureReasons: "Sample messages do not match the use case",
        description: "We send appointment reminders to our customers.",
      })
    );

    await expect(reconcilePendingCampaignStatuses()).resolves.toMatchObject({
      checked: 1,
      updated: 1,
    });

    const applied = mocks.applyObservedCampaignStatus.mock.calls[0][0];
    expect(applied.newStatus).toBe("rejected");
    // The retrieved campaign also carries the customer's own description;
    // only the carrier's failure text may be passed on as the reason.
    expect(applied.rejectionReason).toBe(
      "Sample messages do not match the use case"
    );
    expect(mocks.ensureCampaignAssignmentForBusiness).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(mocks.sendCampaignRejectedEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          businessId: BUSINESS_ID,
          rejectionReason: "Sample messages do not match the use case",
        })
      )
    );
    expect(mocks.sendCampaignApprovedEmail).not.toHaveBeenCalled();
  });

  it("changes nothing while the carrier is still reviewing", async () => {
    queueOneCampaign();
    mocks.retrieve.mockResolvedValue(
      remote({ campaignStatus: "TCR_PENDING", status: "ACTIVE" })
    );

    await expect(reconcilePendingCampaignStatuses()).resolves.toEqual({
      checked: 1,
      updated: 0,
      failed: 0,
    });

    // Three reads/writes only: the queue, the heartbeat and the row. Nothing
    // may touch the saved status or its timestamp for an undecided campaign.
    expect(mocks.from).toHaveBeenCalledTimes(3);
    expect(mocks.appendRegistrationEventOrThrow).not.toHaveBeenCalled();
    expect(mocks.applyObservedCampaignStatus).not.toHaveBeenCalled();
    expect(mocks.sendCampaignApprovedEmail).not.toHaveBeenCalled();
  });

  it("skips a campaign another sweep claimed first", async () => {
    queueResults(
      { data: [candidate()], error: null },
      { data: null, error: null }
    );

    await expect(reconcilePendingCampaignStatuses()).resolves.toEqual({
      checked: 0,
      updated: 0,
      failed: 0,
    });
    expect(mocks.retrieve).not.toHaveBeenCalled();
  });

  it.each([
    ["the webhook already decided it", { campaign_status: "approved" }],
    ["a resubmission is in progress", { onboarding_registration_status: "submitting" }],
    ["submission is disabled", { telnyx_submission_disabled: true }],
    ["a release is running", { active_telnyx_release_run_id: "run" }],
    [
      "number assignment holds a live lease",
      {
        telnyx_campaign_assignment_claim_token: "lease",
        telnyx_campaign_assignment_claimed_at: new Date(NOW - 5_000).toISOString(),
      },
    ],
  ])("does not ask Telnyx when %s", async (_label, overrides) => {
    queueOneCampaign(overrides);

    await expect(reconcilePendingCampaignStatuses()).resolves.toEqual({
      checked: 1,
      updated: 0,
      failed: 0,
    });
    expect(mocks.retrieve).not.toHaveBeenCalled();
    expect(mocks.applyObservedCampaignStatus).not.toHaveBeenCalled();
  });

  it("refuses to apply a status read from a different campaign or brand", async () => {
    queueOneCampaign();
    mocks.retrieve.mockResolvedValue(remote({ brandId: "SOMEONE_ELSE" }));

    await expect(reconcilePendingCampaignStatuses()).resolves.toEqual({
      checked: 1,
      updated: 0,
      failed: 1,
    });
    expect(mocks.applyObservedCampaignStatus).not.toHaveBeenCalled();
    expect(mocks.appendRegistrationEventOrThrow).not.toHaveBeenCalled();
  });

  it("leaves the follow-up to whoever won when the saved row changed first", async () => {
    queueOneCampaign();
    mocks.applyObservedCampaignStatus.mockResolvedValue({
      outcome: "conflict",
      statusChanged: false,
      repairedRejectedOnboarding: false,
    });

    await expect(reconcilePendingCampaignStatuses()).resolves.toEqual({
      checked: 1,
      updated: 0,
      failed: 0,
    });
    expect(mocks.ensureCampaignAssignmentForBusiness).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(mocks.sendCampaignApprovedEmail).not.toHaveBeenCalled();
  });

  it("does not apply a decision it could not record first", async () => {
    queueOneCampaign();
    mocks.appendRegistrationEventOrThrow.mockRejectedValue(new Error("audit down"));

    await expect(reconcilePendingCampaignStatuses()).resolves.toEqual({
      checked: 1,
      updated: 0,
      failed: 1,
    });
    expect(mocks.applyObservedCampaignStatus).not.toHaveBeenCalled();
  });

  it("keeps a saved approval even when number assignment could not start", async () => {
    queueOneCampaign();
    mocks.ensureCampaignAssignmentForBusiness.mockRejectedValue(
      new Error("assignment unavailable")
    );

    await expect(reconcilePendingCampaignStatuses()).resolves.toEqual({
      checked: 1,
      updated: 1,
      failed: 0,
    });
    await vi.waitFor(() =>
      expect(mocks.sendCampaignApprovedEmail).toHaveBeenCalledTimes(1)
    );
  });

  it("carries on to the next campaign after one provider read fails", async () => {
    queueResults(
      {
        data: [candidate(), candidate(OTHER_BUSINESS_ID, "CAMP402")],
        error: null,
      },
      { data: { id: BUSINESS_ID }, error: null },
      { data: snapshot(), error: null },
      { data: { id: OTHER_BUSINESS_ID }, error: null },
      {
        data: snapshot({ id: OTHER_BUSINESS_ID, telnyx_campaign_id: "CAMP402" }),
        error: null,
      }
    );
    mocks.retrieve
      .mockRejectedValueOnce(new Error("telnyx timeout"))
      .mockResolvedValueOnce(remote({ campaignId: "CAMP402" }));

    await expect(reconcilePendingCampaignStatuses()).resolves.toEqual({
      checked: 2,
      updated: 1,
      failed: 1,
    });
    expect(mocks.applyObservedCampaignStatus).toHaveBeenCalledTimes(1);
    expect(mocks.applyObservedCampaignStatus.mock.calls[0][0].snapshot.id).toBe(
      OTHER_BUSINESS_ID
    );
  });

  it("still emails the business contact when the owner's login cannot be read", async () => {
    queueOneCampaign();
    mocks.getUserById.mockResolvedValue({ data: { user: null }, error: { message: "x" } });

    await reconcilePendingCampaignStatuses();

    await vi.waitFor(() =>
      expect(mocks.sendCampaignApprovedEmail).toHaveBeenCalledWith(
        expect.objectContaining({ recipients: ["rep@example.test"] })
      )
    );
  });

  it("reports the whole sweep as unavailable when the queue cannot be read", async () => {
    queueResults({ data: null, error: { message: "read unavailable" } });

    await expect(reconcilePendingCampaignStatuses()).rejects.toThrow(
      "pending_campaigns_unavailable"
    );
  });
});
