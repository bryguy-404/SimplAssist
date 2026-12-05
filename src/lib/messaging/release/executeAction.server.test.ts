import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class AuthorizationError extends Error {
    readonly reason: string;
    constructor(reason: string) {
      super(`denied: ${reason}`);
      this.reason = reason;
    }
  }
  return {
    AuthorizationError,
    rpc: vi.fn(),
    leaseRow: vi.fn(),
    callRow: vi.fn(),
    order: [] as string[],
    release: vi.fn(),
    unassign: vi.fn(),
    deactivate: vi.fn(),
    deleteProfile: vi.fn(),
    deleteVoice: vi.fn(),
    readPhoneNumber: vi.fn(),
    readCampaign: vi.fn(),
    readMessagingProfile: vi.fn(),
    readVoiceApplication: vi.fn(),
    readNumberAssignment: vi.fn(),
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    rpc: mocks.rpc,
    from: (table: string) => {
      const builder: Record<string, unknown> = {};
      for (const method of ["select", "eq"]) builder[method] = () => builder;
      builder.maybeSingle = () =>
        table === "telnyx_release_automation_provider_calls"
          ? mocks.callRow()
          : mocks.leaseRow();
      return builder;
    },
  },
}));
vi.mock("@/lib/messaging/telnyxDestructive", () => ({
  TelnyxRemoteMutationAuthorizationError: mocks.AuthorizationError,
  releaseTelnyxPhoneNumber: mocks.release,
  unassignTelnyxPhoneNumberCampaign: mocks.unassign,
  deactivateTelnyxCampaign: mocks.deactivate,
  deleteTelnyxMessagingProfile: mocks.deleteProfile,
  deleteTelnyxVoiceApplication: mocks.deleteVoice,
}));
vi.mock("./telnyxRead.server", async () => {
  const actual =
    await vi.importActual<typeof import("./telnyxRead.server")>(
      "./telnyxRead.server"
    );
  return {
    ...actual,
    readPhoneNumber: mocks.readPhoneNumber,
    readCampaign: mocks.readCampaign,
    readMessagingProfile: mocks.readMessagingProfile,
    readVoiceApplication: mocks.readVoiceApplication,
    readNumberAssignment: mocks.readNumberAssignment,
  };
});
vi.mock("@/lib/messaging/client", () => ({ telnyx: {} }));

import { executeReleaseAction } from "./executeAction.server";
import type { ClaimedReleaseAction } from "./types";

const BUSINESS = "10000000-0000-4000-a000-000000000001";
const PROFILE = "20000000-0000-4000-a000-000000000002";
const NOW = new Date("2027-03-01T12:00:00.000Z");

function action(
  overrides: Partial<ClaimedReleaseAction> = {}
): ClaimedReleaseAction {
  return {
    id: "action-1",
    runId: "run-1",
    businessId: BUSINESS,
    resourceType: "phone_number",
    providerId: "1293384261075734001",
    canonicalE164: "+13175550001",
    expectedParentCampaignId: null,
    leaseToken: "lease-1",
    attemptCount: 1,
    ...overrides,
  };
}

function rpcCalls(name: string) {
  return mocks.rpc.mock.calls.filter(([called]) => called === name);
}

function finishCalls() {
  return rpcCalls("finish_telnyx_release_action");
}

/** What each database call answers; a test replaces one entry. */
let rpcAnswers: Record<string, () => unknown>;

function lastFinish() {
  const calls = finishCalls();
  return calls[calls.length - 1][1] as Record<string, unknown>;
}

function ownedPhone() {
  return {
    found: true,
    id: "1293384261075734001",
    phoneNumber: "+13175550001",
    customerReference: BUSINESS,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("TELNYX_REMOTE_RELEASE_ENABLED", "1");
  vi.stubEnv(
    "TELNYX_PROTECTED_MESSAGING_PROFILE_ID",
    "0a000000-0000-4000-a000-0000000000aa"
  );
  vi.stubEnv("TELNYX_PROTECTED_VOICE_APPLICATION_ID", "9990001");
  mocks.order.length = 0;
  rpcAnswers = {
    begin_telnyx_release_provider_call: () => ({ go: true, provider_attempts: 1 }),
    revoke_telnyx_release_provider_call: () => true,
    finish_telnyx_release_action: () => true,
  };
  mocks.rpc.mockImplementation(async (name: string) => {
    mocks.order.push(name);
    const answer = rpcAnswers[name];
    if (!answer) throw new Error(`unexpected rpc ${name}`);
    const data = answer();
    return data instanceof Error
      ? { data: null, error: { message: data.message } }
      : { data, error: null };
  });
  mocks.leaseRow.mockResolvedValue({ data: { id: "action-1" }, error: null });
  // No call to Telnyx has ever been started for this step.
  mocks.callRow.mockImplementation(async () => {
    mocks.order.push("read_earlier_calls");
    return { data: null, error: null };
  });
  mocks.readPhoneNumber.mockImplementation(async () => {
    mocks.order.push("telnyx_read");
    return ownedPhone();
  });
  mocks.release.mockImplementation(async () => {
    mocks.order.push("telnyx_release");
  });
  mocks.unassign.mockResolvedValue(undefined);
  mocks.deleteProfile.mockResolvedValue(undefined);
  mocks.deleteVoice.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("order of checks", () => {
  it("reads Telnyx, then asks Stripe, then the database last, then sends", async () => {
    const liveCheck = vi.fn(async () => {
      mocks.order.push("live_check");
      return null;
    });
    await expect(
      executeReleaseAction(action(), NOW, { liveCheck })
    ).resolves.toEqual({
      status: "succeeded",
      code: "phone_number_release_accepted",
    });
    expect(mocks.order).toEqual([
      "read_earlier_calls",
      "telnyx_read",
      "live_check",
      "begin_telnyx_release_provider_call",
      "telnyx_release",
      "finish_telnyx_release_action",
    ]);
    expect(rpcCalls("begin_telnyx_release_provider_call")[0][1]).toEqual({
      p_business_id: BUSINESS,
      p_run_id: "run-1",
      p_action_id: "action-1",
      p_lease_token: "lease-1",
    });
  });

  it.each([
    ["the customer resubscribed", "customer_has_other_subscription"],
    ["Stripe could not be asked", "check_unavailable"],
  ])("sends and records nothing when %s since the claim", async (_label, reason) => {
    await expect(
      executeReleaseAction(action(), NOW, { liveCheck: async () => reason })
    ).resolves.toEqual({ status: "stopped", code: reason });
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("sends nothing when the live check throws", async () => {
    await expect(
      executeReleaseAction(action(), NOW, {
        liveCheck: async () => {
          throw new Error("boom");
        },
      })
    ).resolves.toEqual({ status: "stopped", code: "check_unavailable" });
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ["the customer came back", { go: false, reason: "subscription_active_again" }, "subscription_active_again"],
    ["a partner took the account over", { go: false, reason: "partner_managed" }, "partner_managed"],
    ["the daily cap is reached", { go: false, reason: "daily_release_cap_reached" }, "daily_release_cap_reached"],
    ["the reservation is gone", { go: false, reason: "lease_lost" }, "lease_lost"],
    ["the answer has no reason", { go: false }, "check_unavailable"],
    ["the reason is not a plain code", { go: false, reason: "Bad Reason!" }, "check_unavailable"],
    ["the answer is empty", null, "check_unavailable"],
    ["the answer is a list", [], "check_unavailable"],
    ["the answer is just true", true, "check_unavailable"],
    ["go comes without a call count", { go: true }, "check_unavailable"],
    ["go comes with a zero call count", { go: true, provider_attempts: 0 }, "check_unavailable"],
    ["the call errors", new Error("db"), "check_unavailable"],
  ])(
    "sends nothing when the database's final check says no: %s",
    async (_label, answer, code) => {
      rpcAnswers.begin_telnyx_release_provider_call = () => answer;
      await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
        status: "stopped",
        code,
      });
      expect(mocks.release).not.toHaveBeenCalled();
      // Still reserved and unrecorded: the worker decides what happens next.
      expect(finishCalls()).toHaveLength(0);
      expect(rpcCalls("revoke_telnyx_release_provider_call")).toHaveLength(0);
    }
  );

  it("sends nothing when the final check throws", async () => {
    mocks.rpc.mockRejectedValue(new Error("network"));
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "stopped",
      code: "check_unavailable",
    });
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it.each([
    ["errors", { data: null, error: { message: "db" } }],
    ["returns a row it cannot read", { data: { call_count: "2" }, error: null }],
    ["returns a zero count", { data: { call_count: 0 }, error: null }],
  ])("sends nothing when the record of earlier calls %s", async (_label, row) => {
    mocks.callRow.mockResolvedValue(row);
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "stopped",
      code: "check_unavailable",
    });
    expect(mocks.readPhoneNumber).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("sends nothing when the record of earlier calls cannot be read at all", async () => {
    mocks.callRow.mockRejectedValue(new Error("network"));
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "stopped",
      code: "check_unavailable",
    });
    expect(mocks.release).not.toHaveBeenCalled();
  });
});

describe("releasing a phone number", () => {
  it("releases an owned number through the guarded wrapper and records it", async () => {
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "succeeded",
      code: "phone_number_release_accepted",
    });
    expect(mocks.release).toHaveBeenCalledExactlyOnceWith({
      businessId: BUSINESS,
      context: "release_worker",
      providerId: "1293384261075734001",
      actionId: "action-1",
      leaseToken: "lease-1",
    });
    expect(lastFinish()).toEqual({
      p_action_id: "action-1",
      p_lease_token: "lease-1",
      p_outcome: "succeeded",
      p_provider_confirmation_code: "phone_number_release_accepted",
      p_error_code: null,
      p_error_message: null,
      p_retry_at: null,
    });
  });

  it("parks a number Telnyx cannot find when no release was ever sent for it", async () => {
    mocks.readPhoneNumber.mockResolvedValue({ found: false });
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "blocked",
      code: "provider_resource_missing",
    });
    expect(mocks.release).not.toHaveBeenCalled();
    expect(rpcCalls("begin_telnyx_release_provider_call")).toHaveLength(0);
    // Never recorded as released on a bare "not found".
    expect(finishCalls()).toHaveLength(1);
    expect(lastFinish()).toMatchObject({
      p_outcome: "blocked",
      p_provider_confirmation_code: null,
      p_error_code: "provider_resource_missing",
    });
  });

  it("accepts a number as gone only after an earlier release call was started", async () => {
    mocks.callRow.mockResolvedValue({ data: { call_count: 1 }, error: null });
    mocks.readPhoneNumber.mockResolvedValue({ found: false });
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "succeeded",
      code: "phone_number_already_gone",
    });
    expect(mocks.release).not.toHaveBeenCalled();
    expect(lastFinish()).toMatchObject({
      p_outcome: "succeeded",
      p_provider_confirmation_code: "phone_number_already_gone",
    });
  });

  it.each([
    ["restamped for another business", { customerReference: "someone-else" }],
    ["now a different number", { phoneNumber: "+13175559999" }],
    ["without any stamp", { customerReference: null }],
  ])("never releases a number %s", async (_label, overrides) => {
    mocks.readPhoneNumber.mockResolvedValue({ ...ownedPhone(), ...overrides });
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "blocked",
      code: "provider_ownership_changed",
    });
    expect(mocks.release).not.toHaveBeenCalled();
    expect(lastFinish()).toMatchObject({
      p_outcome: "blocked",
      p_error_code: "provider_ownership_changed",
    });
  });

  it("does not release, and records nothing, when the lookup fails", async () => {
    mocks.readPhoneNumber.mockRejectedValue(new Error("timeout"));
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "stopped",
      code: "provider_lookup_failed",
    });
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("does not release when the kill switch was flipped after the claim", async () => {
    vi.stubEnv("TELNYX_REMOTE_RELEASE_ENABLED", "0");
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "stopped",
      code: "release_switched_off",
    });
    expect(mocks.readPhoneNumber).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("takes the call record back when the authorization gate refuses", async () => {
    mocks.release.mockRejectedValue(
      new mocks.AuthorizationError("release_action_not_authorized")
    );
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "refused",
      code: "not_authorized_release_action_not_authorized",
    });
    // The gate refuses before anything is sent, so the release stays one
    // that can be undone cleanly.
    expect(rpcCalls("revoke_telnyx_release_provider_call")).toEqual([
      [
        "revoke_telnyx_release_provider_call",
        { p_action_id: "action-1", p_lease_token: "lease-1" },
      ],
    ]);
    expect(finishCalls()).toHaveLength(0);
  });

  it("still reports the refusal when the call record cannot be taken back", async () => {
    mocks.release.mockRejectedValue(
      new mocks.AuthorizationError("release_action_not_authorized")
    );
    rpcAnswers.revoke_telnyx_release_provider_call = () => {
      throw new Error("network");
    };
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "refused",
      code: "not_authorized_release_action_not_authorized",
    });
  });

  it("treats a 404 from the release call itself as unknown, never as done", async () => {
    mocks.release.mockRejectedValue(
      Object.assign(new Error("gone"), { status: 404 })
    );
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "retry",
      code: "provider_outcome_unknown",
    });
    expect(lastFinish()).toMatchObject({
      p_outcome: "retryable",
      p_provider_confirmation_code: null,
      p_error_code: "provider_outcome_unknown",
    });
    expect(rpcCalls("revoke_telnyx_release_provider_call")).toHaveLength(0);
  });

  it("retries an unknown outcome with a growing delay and stores no message", async () => {
    rpcAnswers.begin_telnyx_release_provider_call = () => ({
      go: true,
      provider_attempts: 3,
    });
    mocks.release.mockRejectedValue(new Error("socket hang up: +13175550001"));
    await expect(
      // Many earlier looks do not matter: only calls actually sent count.
      executeReleaseAction(action({ attemptCount: 40 }), NOW)
    ).resolves.toEqual({ status: "retry", code: "provider_outcome_unknown" });
    expect(lastFinish()).toEqual({
      p_action_id: "action-1",
      p_lease_token: "lease-1",
      p_outcome: "retryable",
      p_provider_confirmation_code: null,
      p_error_code: "provider_outcome_unknown",
      p_error_message: null,
      p_retry_at: "2027-03-01T15:00:00.000Z",
    });
  });

  it("never waits more than six hours between tries", async () => {
    rpcAnswers.begin_telnyx_release_provider_call = () => ({
      go: true,
      provider_attempts: 4,
    });
    mocks.release.mockRejectedValue(new Error("still failing"));
    await executeReleaseAction(action(), NOW);
    expect(lastFinish().p_retry_at).toBe("2027-03-01T16:00:00.000Z");
  });

  it("parks the step for staff after the fifth call with an unknown outcome", async () => {
    rpcAnswers.begin_telnyx_release_provider_call = () => ({
      go: true,
      provider_attempts: 5,
    });
    mocks.release.mockRejectedValue(new Error("still failing"));
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "blocked",
      code: "provider_outcome_unknown",
    });
    expect(lastFinish()).toMatchObject({
      p_outcome: "blocked",
      p_error_code: "provider_outcome_unknown",
      p_retry_at: null,
    });
  });

  it("reports a release that could not be recorded", async () => {
    rpcAnswers.finish_telnyx_release_action = () => false;
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "blocked",
      code: "result_not_recorded",
    });
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it("survives the result RPC throwing", async () => {
    rpcAnswers.finish_telnyx_release_action = () => {
      throw new Error("db down");
    };
    await expect(executeReleaseAction(action(), NOW)).resolves.toEqual({
      status: "blocked",
      code: "result_not_recorded",
    });
  });
});

describe("removing a number from its campaign", () => {
  const assignment = action({
    resourceType: "phone_number_assignment",
    expectedParentCampaignId: "CABC123",
  });

  it("unassigns when Telnyx shows the expected campaign", async () => {
    mocks.readNumberAssignment.mockResolvedValue({
      found: true,
      phoneNumber: "+13175550001",
      campaignIds: ["cabc123"],
      status: "ASSIGNED",
    });
    await expect(executeReleaseAction(assignment, NOW)).resolves.toEqual({
      status: "succeeded",
      code: "campaign_unassign_accepted",
    });
    expect(mocks.unassign).toHaveBeenCalledOnce();
  });

  it.each([
    ["no assignment exists", { found: false }],
    [
      "the assignment has no campaign",
      { found: true, phoneNumber: "+13175550001", campaignIds: [], status: null },
    ],
  ])(
    "is done when %s and the number is still readable as this business's",
    async (_label, read) => {
      mocks.readNumberAssignment.mockResolvedValue(read);
      await expect(executeReleaseAction(assignment, NOW)).resolves.toEqual({
        status: "succeeded",
        code: "campaign_assignment_already_gone",
      });
      expect(mocks.readPhoneNumber).toHaveBeenCalledWith("1293384261075734001");
      expect(mocks.unassign).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["cannot be found either", { found: false }],
    ["is stamped for another business", { ...ownedPhone(), customerReference: "other" }],
  ])(
    "parks a missing assignment when the number %s",
    async (_label, phone) => {
      mocks.readNumberAssignment.mockResolvedValue({ found: false });
      mocks.readPhoneNumber.mockResolvedValue(phone);
      await expect(executeReleaseAction(assignment, NOW)).resolves.toEqual({
        status: "blocked",
        code: "provider_resource_missing",
      });
      expect(mocks.unassign).not.toHaveBeenCalled();
    }
  );

  it("accepts a missing assignment after an earlier unassign call was started", async () => {
    mocks.callRow.mockResolvedValue({ data: { call_count: 2 }, error: null });
    mocks.readNumberAssignment.mockResolvedValue({ found: false });
    mocks.readPhoneNumber.mockResolvedValue({ found: false });
    await expect(executeReleaseAction(assignment, NOW)).resolves.toEqual({
      status: "succeeded",
      code: "campaign_assignment_already_gone",
    });
  });

  it("never unassigns a number from someone else's campaign", async () => {
    mocks.readNumberAssignment.mockResolvedValue({
      found: true,
      phoneNumber: "+13175550001",
      campaignIds: ["COTHER"],
      status: "ASSIGNED",
    });
    await expect(executeReleaseAction(assignment, NOW)).resolves.toMatchObject({
      status: "blocked",
    });
    expect(mocks.unassign).not.toHaveBeenCalled();
  });

  it("blocks an assignment action that lost its expected campaign", async () => {
    await expect(
      executeReleaseAction(
        action({ resourceType: "phone_number_assignment" }),
        NOW
      )
    ).resolves.toMatchObject({ status: "blocked" });
    expect(mocks.readNumberAssignment).not.toHaveBeenCalled();
  });
});

describe("deactivating a campaign", () => {
  const campaign = action({
    resourceType: "campaign",
    providerId: "CABC123",
    canonicalE164: null,
  });

  beforeEach(() => {
    mocks.readCampaign.mockResolvedValue({
      found: true,
      campaignId: "CABC123",
      brandId: "brand",
      referenceId: BUSINESS,
      status: "ACTIVE",
    });
    mocks.deactivate.mockImplementation(
      async (_scope: unknown, options: { beforeMutation: () => Promise<string> }) =>
        (await options.beforeMutation()) === "proceed" ? "deactivated" : "skipped"
    );
  });

  it("deactivates an owned, active campaign while the lease is held", async () => {
    await expect(executeReleaseAction(campaign, NOW)).resolves.toEqual({
      status: "succeeded",
      code: "campaign_deactivate_accepted",
    });
  });

  it("sends nothing and takes the call record back when the lease is no longer held", async () => {
    mocks.leaseRow.mockResolvedValue({ data: null, error: null });
    await expect(executeReleaseAction(campaign, NOW)).resolves.toEqual({
      status: "stopped",
      code: "release_fence_declined",
    });
    expect(rpcCalls("revoke_telnyx_release_provider_call")).toHaveLength(1);
    expect(finishCalls()).toHaveLength(0);
  });

  it("sends nothing when the switch is flipped at the fence", async () => {
    mocks.deactivate.mockImplementation(
      async (_scope: unknown, options: { beforeMutation: () => Promise<string> }) => {
        vi.stubEnv("TELNYX_REMOTE_RELEASE_ENABLED", "");
        return (await options.beforeMutation()) === "proceed"
          ? "deactivated"
          : "skipped";
      }
    );
    await expect(executeReleaseAction(campaign, NOW)).resolves.toEqual({
      status: "stopped",
      code: "release_fence_declined",
    });
    expect(rpcCalls("revoke_telnyx_release_provider_call")).toHaveLength(1);
  });

  it("is done when Telnyx itself shows the campaign expired", async () => {
    mocks.readCampaign.mockResolvedValue({
      found: true,
      campaignId: "CABC123",
      brandId: "brand",
      referenceId: BUSINESS,
      status: "EXPIRED",
    });
    await expect(executeReleaseAction(campaign, NOW)).resolves.toEqual({
      status: "succeeded",
      code: "campaign_already_gone",
    });
    expect(mocks.deactivate).not.toHaveBeenCalled();
  });

  it("parks a campaign Telnyx cannot find when nothing was ever sent for it", async () => {
    mocks.readCampaign.mockResolvedValue({ found: false });
    await expect(executeReleaseAction(campaign, NOW)).resolves.toEqual({
      status: "blocked",
      code: "provider_resource_missing",
    });
    expect(mocks.deactivate).not.toHaveBeenCalled();
  });

  it("never deactivates a campaign stamped for another business", async () => {
    mocks.readCampaign.mockResolvedValue({
      found: true,
      campaignId: "CABC123",
      brandId: "brand",
      referenceId: "other",
      status: "ACTIVE",
    });
    await expect(executeReleaseAction(campaign, NOW)).resolves.toMatchObject({
      status: "blocked",
      code: "provider_ownership_changed",
    });
    expect(mocks.deactivate).not.toHaveBeenCalled();
  });
});

describe("deleting the per-business profile and voice application", () => {
  it("deletes a profile named for the business", async () => {
    mocks.readMessagingProfile.mockResolvedValue({
      found: true,
      id: PROFILE,
      name: `Acme (${BUSINESS})`,
    });
    await expect(
      executeReleaseAction(
        action({
          resourceType: "messaging_profile",
          providerId: PROFILE,
          canonicalE164: null,
        }),
        NOW
      )
    ).resolves.toEqual({
      status: "succeeded",
      code: "messaging_profile_delete_accepted",
    });
    expect(mocks.deleteProfile).toHaveBeenCalledOnce();
  });

  it("never deletes a profile named for someone else", async () => {
    mocks.readMessagingProfile.mockResolvedValue({
      found: true,
      id: PROFILE,
      name: "SimplAssist shared profile",
    });
    await expect(
      executeReleaseAction(
        action({
          resourceType: "messaging_profile",
          providerId: PROFILE,
          canonicalE164: null,
        }),
        NOW
      )
    ).resolves.toMatchObject({ status: "blocked" });
    expect(mocks.deleteProfile).not.toHaveBeenCalled();
  });

  it("deletes a voice application named for the business", async () => {
    const voice = action({
      resourceType: "voice_application",
      providerId: "5550001",
      canonicalE164: null,
    });
    mocks.readVoiceApplication.mockResolvedValue({
      found: true,
      id: "5550001",
      name: `Acme (${BUSINESS})`,
    });
    await expect(executeReleaseAction(voice, NOW)).resolves.toEqual({
      status: "succeeded",
      code: "voice_application_delete_accepted",
    });
    expect(mocks.deleteVoice).toHaveBeenCalledOnce();
  });

  it.each([
    ["messaging_profile", PROFILE, "messaging_profile_already_gone"],
    ["voice_application", "5550001", "voice_application_already_gone"],
  ] as const)(
    "accepts a missing %s only after an earlier delete call was started",
    async (resourceType, providerId, goneCode) => {
      const step = action({ resourceType, providerId, canonicalE164: null });
      mocks.readMessagingProfile.mockResolvedValue({ found: false });
      mocks.readVoiceApplication.mockResolvedValue({ found: false });

      await expect(executeReleaseAction(step, NOW)).resolves.toEqual({
        status: "blocked",
        code: "provider_resource_missing",
      });

      mocks.callRow.mockResolvedValue({ data: { call_count: 1 }, error: null });
      await expect(executeReleaseAction(step, NOW)).resolves.toEqual({
        status: "succeeded",
        code: goneCode,
      });
      expect(mocks.deleteProfile).not.toHaveBeenCalled();
      expect(mocks.deleteVoice).not.toHaveBeenCalled();
    }
  );
});
