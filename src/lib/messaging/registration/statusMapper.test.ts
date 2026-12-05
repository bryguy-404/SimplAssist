import { describe, expect, it, vi } from "vitest";
import {
  describeUnrecognizedBrandStatus,
  mapBrandStatus,
  mapCampaignStatus,
} from "./statusMapper";

const VERIFIED_PRODUCTION_EVENTS = [
  {
    data: {
      id: "04b94a66-d98b-46b1-a3da-299c2ac18241",
      event_type: "10dlc.campaign.update",
      occurred_at: "2026-07-27T20:39:22.993+00:00",
      payload: {
        brandId: "4b20019d-e93e-d697-b8ee-c6233e9bf533",
        campaignId: "4b30019f-8814-cb6c-1e77-950fa70e0410",
        createDate: "2026-07-22T04:30:38.000Z",
        cspId: "TNX",
        description: "Campaign is now provisioned",
        isTMobileRegistered: true,
        status: "ACCEPTED",
        type: "VERIFIED",
      },
    },
  },
  {
    data: {
      id: "fdf7d442-8be4-49ef-8470-e01ade0e8807",
      event_type: "10dlc.campaign.update",
      occurred_at: "2026-07-27T20:39:25.476+00:00",
      payload: {
        brandId: "4b20019d-e93e-d697-b8ee-c6233e9bf533",
        campaignId: "4b30019f-8814-cb6c-1e77-950fa70e0410",
        createDate: "2026-07-22T04:30:38.000Z",
        cspId: "TNX",
        description: "Campaign is now provisioned",
        isTMobileRegistered: true,
        status: "ACCEPTED",
        type: "VERIFIED",
      },
    },
  },
] as const;

describe("mapCampaignStatus", () => {
  it.each(VERIFIED_PRODUCTION_EVENTS)(
    "maps production VERIFIED event $data.id to terminal approval",
    (event) => {
      const payload = event.data.payload;

      expect(
        mapCampaignStatus({
          campaignStatus: null,
          submissionStatus: null,
          status: payload.status,
          notificationType: payload.type,
        })
      ).toEqual({ dbStatus: "approved", isTerminal: true });
    }
  );

  it("maps the documented VERIFIED shape without a high-level status", () => {
    expect(
      mapCampaignStatus({
        campaignStatus: null,
        submissionStatus: null,
        status: null,
        notificationType: "VERIFIED",
      })
    ).toEqual({ dbStatus: "approved", isTerminal: true });
  });

  it.each(["TELNYX_REVIEW", "MNO_REVIEW"])(
    "keeps %s ACCEPTED intermediate",
    (notificationType) => {
      expect(
        mapCampaignStatus({
          campaignStatus: null,
          submissionStatus: null,
          status: "ACCEPTED",
          notificationType,
        })
      ).toEqual({ dbStatus: null, isTerminal: false });
    }
  );

  it("lets the richer MNO_PROVISIONED status outrank generic ACCEPTED", () => {
    expect(
      mapCampaignStatus({
        campaignStatus: "MNO_PROVISIONED",
        submissionStatus: "CREATED",
        status: "ACCEPTED",
        notificationType: "TELNYX_REVIEW",
      })
    ).toEqual({ dbStatus: "approved", isTerminal: true });
  });

  it.each(["MNO_PENDING", "TCR_ACCEPTED"])(
    "lets VERIFIED outrank lagging detailed status %s",
    (campaignStatus) => {
      expect(
        mapCampaignStatus({
          campaignStatus,
          submissionStatus: "PENDING",
          status: "ACCEPTED",
          notificationType: "VERIFIED",
        })
      ).toEqual({ dbStatus: "approved", isTerminal: true });
    }
  );

  it("lets explicit rejection outrank a contradictory VERIFIED type", () => {
    expect(
      mapCampaignStatus({
        campaignStatus: null,
        submissionStatus: null,
        status: "REJECTED",
        notificationType: "VERIFIED",
      })
    ).toEqual({ dbStatus: "rejected", isTerminal: true });
  });

  it("lets an expired campaign outrank stale provisioning metadata", () => {
    expect(
      mapCampaignStatus({
        campaignStatus: "MNO_PROVISIONED",
        submissionStatus: "CREATED",
        status: "EXPIRED",
      })
    ).toEqual({ dbStatus: "rejected", isTerminal: true });
  });

  it("fails closed on VERIFIED with an unsupported high-level status", () => {
    expect(
      mapCampaignStatus({
        campaignStatus: null,
        submissionStatus: null,
        status: "DORMANT",
        notificationType: "VERIFIED",
      })
    ).toEqual({ dbStatus: null, isTerminal: false });
  });

  it("normalizes provider enum casing and whitespace", () => {
    expect(
      mapCampaignStatus({
        campaignStatus: "  mno_provisioned ",
        submissionStatus: "pending",
      })
    ).toEqual({ dbStatus: "approved", isTerminal: true });
  });

  it("does not infer approval from descriptive metadata or bare acceptance", () => {
    const payloadWithNonStatusMetadata = {
      status: "ACCEPTED",
      description: "Campaign is now provisioned",
      isTMobileRegistered: true,
    };

    expect(mapCampaignStatus(payloadWithNonStatusMetadata)).toEqual({
      dbStatus: null,
      isTerminal: false,
    });
  });
});

describe("mapBrandStatus", () => {
  const approved = { dbStatus: "approved", isTerminal: true };
  const rejected = { dbStatus: "rejected", isTerminal: true };
  const waiting = { dbStatus: null, isTerminal: false };

  it.each([
    ["VERIFIED", "OK"],
    ["VETTED_VERIFIED", "OK"],
    ["VERIFIED", null],
    ["verified", " ok "],
    // A verified identity keeps winning over a contradictory status.
    ["VERIFIED", "REGISTRATION_FAILED"],
  ])("approves identity %s with status %s", (identityStatus, status) => {
    expect(mapBrandStatus({ identityStatus, status })).toEqual(approved);
    expect(describeUnrecognizedBrandStatus({ identityStatus, status })).toBeNull();
  });

  it.each([
    ["UNVERIFIED", "REGISTRATION_FAILED"],
    [" unverified ", " registration_failed "],
  ])("rejects identity %s with status %s", (identityStatus, status) => {
    expect(mapBrandStatus({ identityStatus, status })).toEqual(rejected);
    expect(describeUnrecognizedBrandStatus({ identityStatus, status })).toBeNull();
  });

  it.each([
    [null, "REGISTRATION_FAILED"],
    [undefined, " registration_failed "],
  ])("never rejects on a failure status that arrives without an identity (%s, %s)", (identityStatus, status) => {
    expect(mapBrandStatus({ identityStatus, status })).toEqual({ dbStatus: null, isTerminal: false });
    expect(describeUnrecognizedBrandStatus({ identityStatus, status })).toBe("identityStatus=none status=REGISTRATION_FAILED");
  });

  it.each([
    ["UNVERIFIED", "REGISTRATION_PENDING"],
    [null, "REGISTRATION_PENDING"],
    [null, "OK"],
    ["SELF_DECLARED", "OK"],
    ["SELF_DECLARED", "REGISTRATION_FAILED"],
  ])(
    "leaves the account alone, quietly, for identity %s with status %s",
    (identityStatus, status) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(mapBrandStatus({ identityStatus, status })).toEqual(waiting);
      expect(
        describeUnrecognizedBrandStatus({ identityStatus, status })
      ).toBeNull();
      warn.mockRestore();
    }
  );

  it.each([
    ["UNVERIFIED", "OK", "identityStatus=UNVERIFIED status=OK"],
    ["UNVERIFIED", null, "identityStatus=UNVERIFIED status=none"],
    [null, "ACCEPTED", "identityStatus=none status=ACCEPTED"],
    [null, "SUSPENDED", "identityStatus=none status=SUSPENDED"],
    ["SOMETHING_NEW", "OK", "identityStatus=SOMETHING_NEW status=OK"],
  ])(
    "leaves the account alone and names the unknown status for identity %s with status %s",
    (identityStatus, status, shape) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(mapBrandStatus({ identityStatus, status })).toEqual(waiting);
      expect(describeUnrecognizedBrandStatus({ identityStatus, status })).toBe(
        shape
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("unknown brand status")
      );
      warn.mockRestore();
    }
  );

  it("does not report a delivery that carries no status at all", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(mapBrandStatus({})).toEqual(waiting);
    expect(describeUnrecognizedBrandStatus({})).toBeNull();
    expect(
      describeUnrecognizedBrandStatus({ identityStatus: "  ", status: "" })
    ).toBeNull();
    warn.mockRestore();
  });

  it("reduces provider text to plain enum characters before it is stored or emailed", () => {
    expect(
      describeUnrecognizedBrandStatus({
        identityStatus: "<b>odd value</b>",
        status: "x".repeat(200),
      })
    ).toBe(`identityStatus=_B_ODD_VALUE__B_ status=${"X".repeat(60)}`);
  });
});
