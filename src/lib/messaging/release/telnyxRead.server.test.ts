import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  phoneRetrieve: vi.fn(),
  campaignRetrieve: vi.fn(),
  profileRetrieve: vi.fn(),
  voiceRetrieve: vi.fn(),
  assignmentRetrieve: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/messaging/client", () => ({
  telnyx: {
    phoneNumbers: { retrieve: mocks.phoneRetrieve },
    messagingProfiles: { retrieve: mocks.profileRetrieve },
    callControlApplications: { retrieve: mocks.voiceRetrieve },
    messaging10dlc: {
      campaign: { retrieve: mocks.campaignRetrieve },
      phoneNumberCampaigns: { retrieve: mocks.assignmentRetrieve },
    },
  },
}));

import {
  readCampaign,
  readNumberAssignment,
  readPhoneNumber,
  verifyBusinessResources,
  type BusinessResourcePointers,
} from "./telnyxRead.server";

const BUSINESS = "10000000-0000-4000-a000-000000000001";
const PROFILE = "20000000-0000-4000-a000-000000000002";
const SHARED_PROFILE = "0a000000-0000-4000-a000-0000000000aa";
const BRAND = "30000000-0000-4000-a000-000000000003";

function pointers(
  overrides: Partial<BusinessResourcePointers> = {}
): BusinessResourcePointers {
  return {
    businessId: BUSINESS,
    brandId: BRAND,
    campaignId: "CABC123",
    messagingProfileId: PROFILE,
    voiceApplicationId: "5550001",
    phoneNumbers: [
      { id: "phone-row-1", e164: "+13175550001", providerId: "1293384261075734001" },
    ],
    protectedMessagingProfileId: SHARED_PROFILE,
    protectedVoiceApplicationId: "9990001",
    ...overrides,
  };
}

function notFound() {
  return Object.assign(new Error("not found"), { status: 404 });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.phoneRetrieve.mockResolvedValue({
    data: {
      id: "1293384261075734001",
      phone_number: "+13175550001",
      customer_reference: BUSINESS,
    },
  });
  mocks.campaignRetrieve.mockResolvedValue({
    campaignId: "CABC123",
    brandId: BRAND,
    referenceId: BUSINESS,
    status: "ACTIVE",
  });
  mocks.profileRetrieve.mockResolvedValue({
    data: { id: PROFILE, name: `Acme Plumbing (${BUSINESS})` },
  });
  mocks.voiceRetrieve.mockResolvedValue({
    data: { id: "5550001", application_name: `Acme Plumbing (${BUSINESS})` },
  });
});

describe("read-only Telnyx lookups", () => {
  it("never retries and never calls a write method", async () => {
    await readPhoneNumber("1293384261075734001");
    expect(mocks.phoneRetrieve).toHaveBeenCalledWith("1293384261075734001", {
      maxRetries: 0,
      timeout: 10_000,
    });
  });

  it("reports a 404 as not found and rethrows everything else", async () => {
    mocks.phoneRetrieve.mockRejectedValueOnce(notFound());
    await expect(readPhoneNumber("1")).resolves.toEqual({ found: false });

    mocks.phoneRetrieve.mockRejectedValueOnce(
      Object.assign(new Error("server"), { status: 500 })
    );
    await expect(readPhoneNumber("1")).rejects.toThrow("server");

    mocks.campaignRetrieve.mockRejectedValueOnce(notFound());
    await expect(readCampaign("C1")).resolves.toEqual({ found: false });
  });

  it("treats an empty response as an error, not as gone", async () => {
    mocks.phoneRetrieve.mockResolvedValueOnce({ data: null });
    await expect(readPhoneNumber("1")).rejects.toThrow();
  });

  it("collects every campaign id an assignment reports", async () => {
    mocks.assignmentRetrieve.mockResolvedValue({
      phoneNumber: "+13175550001",
      campaignId: "CABC123",
      telnyxCampaignId: "tel-1",
      assignmentStatus: "ASSIGNED",
    });
    await expect(readNumberAssignment("+13175550001")).resolves.toEqual({
      found: true,
      phoneNumber: "+13175550001",
      campaignIds: ["CABC123", "tel-1"],
      status: "ASSIGNED",
    });
  });
});

describe("ownership verification before a release is set up", () => {
  it("returns exactly the resources that carry the business stamp", async () => {
    await expect(verifyBusinessResources(pointers())).resolves.toEqual({
      ok: true,
      resources: {
        phone_numbers: [
          {
            phone_number_id: "phone-row-1",
            provider_id: "1293384261075734001",
            e164: "+13175550001",
          },
        ],
        campaign_id: "CABC123",
        messaging_profile_id: PROFILE,
        voice_application_id: "5550001",
      },
    });
  });

  it("never lists SimplAssist's shared profile or voice application", async () => {
    const result = await verifyBusinessResources(
      pointers({
        messagingProfileId: SHARED_PROFILE.toUpperCase(),
        voiceApplicationId: "9990001",
      })
    );
    expect(result).toMatchObject({
      ok: true,
      resources: { messaging_profile_id: null, voice_application_id: null },
    });
    expect(mocks.profileRetrieve).not.toHaveBeenCalled();
    expect(mocks.voiceRetrieve).not.toHaveBeenCalled();
  });

  it.each([
    ["an old order id", "2f1e9c2e-0000-4000-a000-000000000009"],
    ["a missing id", null],
  ])("hands a number with %s to staff without calling Telnyx", async (_l, id) => {
    const result = await verifyBusinessResources(
      pointers({
        phoneNumbers: [{ id: "phone-row-1", e164: "+13175550001", providerId: id }],
      })
    );
    expect(result).toMatchObject({
      ok: false,
      outcome: "phone_number_id_not_releasable",
      notify: true,
    });
    expect(mocks.phoneRetrieve).not.toHaveBeenCalled();
  });

  it.each([
    ["stamped for another business", { customer_reference: "other" }],
    ["without a stamp", { customer_reference: null }],
    ["with a different number", { phone_number: "+13175559999" }],
    ["with a different id", { id: "42" }],
  ])("refuses a number %s", async (_label, overrides) => {
    mocks.phoneRetrieve.mockResolvedValue({
      data: {
        id: "1293384261075734001",
        phone_number: "+13175550001",
        customer_reference: BUSINESS,
        ...overrides,
      },
    });
    await expect(verifyBusinessResources(pointers())).resolves.toMatchObject({
      ok: false,
      outcome: "phone_number_ownership_unverified",
      notify: true,
    });
  });

  it("refuses a number Telnyx no longer has", async () => {
    mocks.phoneRetrieve.mockRejectedValue(notFound());
    await expect(verifyBusinessResources(pointers())).resolves.toMatchObject({
      ok: false,
      outcome: "phone_number_ownership_unverified",
    });
  });

  it.each([
    ["stamped for another business", { referenceId: "other" }],
    ["without a stamp", { referenceId: undefined }],
    ["under a different brand", { brandId: "other-brand" }],
    ["with a different id", { campaignId: "COTHER" }],
  ])("refuses a campaign %s", async (_label, overrides) => {
    mocks.campaignRetrieve.mockResolvedValue({
      campaignId: "CABC123",
      brandId: BRAND,
      referenceId: BUSINESS,
      status: "ACTIVE",
      ...overrides,
    });
    await expect(verifyBusinessResources(pointers())).resolves.toMatchObject({
      ok: false,
      outcome: "campaign_ownership_unverified",
      notify: true,
    });
  });

  it("refuses a profile or voice application named for someone else", async () => {
    mocks.profileRetrieve.mockResolvedValue({
      data: { id: PROFILE, name: "Acme Plumbing (other-business)" },
    });
    await expect(verifyBusinessResources(pointers())).resolves.toMatchObject({
      ok: false,
      outcome: "messaging_profile_ownership_unverified",
    });

    mocks.profileRetrieve.mockResolvedValue({
      data: { id: PROFILE, name: `Acme Plumbing (${BUSINESS})` },
    });
    mocks.voiceRetrieve.mockResolvedValue({
      data: { id: "5550001", application_name: `(${BUSINESS}) Acme` },
    });
    await expect(verifyBusinessResources(pointers())).resolves.toMatchObject({
      ok: false,
      outcome: "voice_application_ownership_unverified",
    });
  });

  it("treats a Telnyx error as not now, without bothering staff", async () => {
    mocks.campaignRetrieve.mockRejectedValue(
      Object.assign(new Error("timeout"), { status: 503 })
    );
    await expect(verifyBusinessResources(pointers())).resolves.toEqual({
      ok: false,
      outcome: "telnyx_unavailable",
      recheckSeconds: 3600,
      notify: false,
    });
  });

  it("reports a business with nothing left at Telnyx", async () => {
    await expect(
      verifyBusinessResources(
        pointers({
          phoneNumbers: [],
          campaignId: null,
          messagingProfileId: null,
          voiceApplicationId: null,
        })
      )
    ).resolves.toMatchObject({ ok: false, outcome: "nothing_to_release" });
  });
});
