import "server-only";

import { telnyx } from "@/lib/messaging/client";
import type { ReleaseSkip, VerifiedResources } from "./types";

/**
 * Read-only Telnyx lookups for the release worker. Nothing in this file
 * changes anything at Telnyx.
 *
 * Two jobs:
 *  1. Before a release is set up, prove each resource carries this
 *     business's own stamp at Telnyx (the business id SimplAssist writes on
 *     every number, campaign, messaging profile and voice application it
 *     creates). A resource without that stamp is never released
 *     automatically.
 *  2. Before each release call, see whether the resource is already gone, so
 *     a retry after an unclear failure does not count as a second release.
 */

const READ_OPTIONS = { maxRetries: 0, timeout: 10_000 };
const DAY = 86_400;
const HOUR = 3600;

export function providerHttpStatus(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : null;
}

export function isProviderNotFound(error: unknown): boolean {
  return providerHttpStatus(error) === 404;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** The suffix SimplAssist puts on every per-business profile and application. */
export function businessNameStamp(businessId: string): string {
  return `(${businessId})`;
}

export type PhoneNumberRead =
  | { found: false }
  | {
      found: true;
      id: string | null;
      phoneNumber: string | null;
      customerReference: string | null;
    };

export async function readPhoneNumber(
  providerId: string
): Promise<PhoneNumberRead> {
  try {
    const response = await telnyx.phoneNumbers.retrieve(
      providerId,
      READ_OPTIONS
    );
    const data = (response?.data ?? null) as Record<string, unknown> | null;
    if (!data) throw new Error("telnyx_phone_number_response_empty");
    return {
      found: true,
      id: text(data.id),
      phoneNumber: text(data.phone_number),
      customerReference: text(data.customer_reference),
    };
  } catch (error) {
    if (isProviderNotFound(error)) return { found: false };
    throw error;
  }
}

export type CampaignRead =
  | { found: false }
  | {
      found: true;
      campaignId: string | null;
      brandId: string | null;
      referenceId: string | null;
      status: string | null;
    };

export async function readCampaign(providerId: string): Promise<CampaignRead> {
  try {
    const campaign = (await telnyx.messaging10dlc.campaign.retrieve(
      providerId,
      READ_OPTIONS
    )) as unknown as Record<string, unknown> | null;
    if (!campaign) throw new Error("telnyx_campaign_response_empty");
    return {
      found: true,
      campaignId: text(campaign.campaignId),
      brandId: text(campaign.brandId),
      referenceId: text(campaign.referenceId),
      status: text(campaign.status),
    };
  } catch (error) {
    if (isProviderNotFound(error)) return { found: false };
    throw error;
  }
}

export type NamedResourceRead =
  | { found: false }
  | { found: true; id: string | null; name: string | null };

export async function readMessagingProfile(
  providerId: string
): Promise<NamedResourceRead> {
  try {
    const response = await telnyx.messagingProfiles.retrieve(
      providerId,
      READ_OPTIONS
    );
    const data = (response?.data ?? null) as Record<string, unknown> | null;
    if (!data) throw new Error("telnyx_messaging_profile_response_empty");
    return { found: true, id: text(data.id), name: text(data.name) };
  } catch (error) {
    if (isProviderNotFound(error)) return { found: false };
    throw error;
  }
}

export async function readVoiceApplication(
  providerId: string
): Promise<NamedResourceRead> {
  try {
    const response = await telnyx.callControlApplications.retrieve(
      providerId,
      READ_OPTIONS
    );
    const data = (response?.data ?? null) as Record<string, unknown> | null;
    if (!data) throw new Error("telnyx_voice_application_response_empty");
    return {
      found: true,
      id: text(data.id),
      name: text(data.application_name),
    };
  } catch (error) {
    if (isProviderNotFound(error)) return { found: false };
    throw error;
  }
}

export type NumberAssignmentRead =
  | { found: false }
  | {
      found: true;
      phoneNumber: string | null;
      campaignIds: string[];
      status: string | null;
    };

export async function readNumberAssignment(
  e164: string
): Promise<NumberAssignmentRead> {
  try {
    const assignment =
      (await telnyx.messaging10dlc.phoneNumberCampaigns.retrieve(
        e164,
        READ_OPTIONS
      )) as unknown as Record<string, unknown> | null;
    if (!assignment) throw new Error("telnyx_assignment_response_empty");
    return {
      found: true,
      phoneNumber: text(assignment.phoneNumber),
      campaignIds: [
        assignment.campaignId,
        assignment.telnyxCampaignId,
        assignment.tcrCampaignId,
      ]
        .map(text)
        .filter((id): id is string => id !== null),
      status: text(assignment.assignmentStatus),
    };
  } catch (error) {
    if (isProviderNotFound(error)) return { found: false };
    throw error;
  }
}

export function ownsPhoneNumber(
  read: PhoneNumberRead,
  expected: { providerId: string; e164: string; businessId: string }
): boolean {
  return (
    read.found &&
    read.id === expected.providerId &&
    read.phoneNumber === expected.e164 &&
    read.customerReference === expected.businessId
  );
}

export function ownsCampaign(
  read: CampaignRead,
  expected: { campaignId: string; businessId: string }
): boolean {
  return (
    read.found &&
    read.campaignId !== null &&
    read.campaignId.toUpperCase() === expected.campaignId.toUpperCase() &&
    read.referenceId === expected.businessId
  );
}

export function ownsNamedResource(
  read: NamedResourceRead,
  expected: { providerId: string; businessId: string }
): boolean {
  return (
    read.found &&
    read.id !== null &&
    read.id.toLowerCase() === expected.providerId.toLowerCase() &&
    read.name !== null &&
    read.name.trim().endsWith(businessNameStamp(expected.businessId))
  );
}

export interface BusinessResourcePointers {
  businessId: string;
  brandId: string | null;
  campaignId: string | null;
  messagingProfileId: string | null;
  voiceApplicationId: string | null;
  /** Every phone row of the business that is not already released. */
  phoneNumbers: Array<{
    id: string;
    e164: string;
    providerId: string | null;
  }>;
  /** SimplAssist's own shared resources: kept, never verified for release. */
  protectedMessagingProfileId: string;
  protectedVoiceApplicationId: string;
}

export type ResourceVerification =
  | { ok: true; resources: VerifiedResources }
  | ({ ok: false } & ReleaseSkip);

function manual(outcome: string): ResourceVerification {
  return { ok: false, outcome, recheckSeconds: 7 * DAY, notify: true };
}

/**
 * Confirms, live, that every resource the business holds is stamped with the
 * business's own id at Telnyx. Any lookup that errors makes the whole answer
 * "not now"; any resource that is missing or stamped differently makes it
 * "staff must decide".
 */
export async function verifyBusinessResources(
  pointers: BusinessResourcePointers
): Promise<ResourceVerification> {
  const { businessId } = pointers;
  const resources: VerifiedResources = {
    phone_numbers: [],
    campaign_id: null,
    messaging_profile_id: null,
    voice_application_id: null,
  };

  try {
    for (const phone of pointers.phoneNumbers) {
      // Rows saved before owned-number ids existed hold an order id that is
      // not valid for a release call. Staff repair those by hand.
      if (!phone.providerId || !/^[0-9]+$/.test(phone.providerId)) {
        return manual("phone_number_id_not_releasable");
      }
      const read = await readPhoneNumber(phone.providerId);
      if (
        !ownsPhoneNumber(read, {
          providerId: phone.providerId,
          e164: phone.e164,
          businessId,
        })
      ) {
        return manual("phone_number_ownership_unverified");
      }
      resources.phone_numbers.push({
        phone_number_id: phone.id,
        provider_id: phone.providerId,
        e164: phone.e164,
      });
    }

    if (pointers.campaignId) {
      const read = await readCampaign(pointers.campaignId);
      if (
        !ownsCampaign(read, {
          campaignId: pointers.campaignId,
          businessId,
        }) ||
        !read.found ||
        (pointers.brandId !== null &&
          (read.brandId === null ||
            read.brandId.toLowerCase() !== pointers.brandId.toLowerCase()))
      ) {
        return manual("campaign_ownership_unverified");
      }
      resources.campaign_id = pointers.campaignId;
    }

    if (
      pointers.messagingProfileId &&
      pointers.messagingProfileId.toLowerCase() !==
        pointers.protectedMessagingProfileId.toLowerCase()
    ) {
      const read = await readMessagingProfile(pointers.messagingProfileId);
      if (
        !ownsNamedResource(read, {
          providerId: pointers.messagingProfileId,
          businessId,
        })
      ) {
        return manual("messaging_profile_ownership_unverified");
      }
      resources.messaging_profile_id = pointers.messagingProfileId;
    }

    if (
      pointers.voiceApplicationId &&
      pointers.voiceApplicationId !== pointers.protectedVoiceApplicationId
    ) {
      const read = await readVoiceApplication(pointers.voiceApplicationId);
      if (
        !ownsNamedResource(read, {
          providerId: pointers.voiceApplicationId,
          businessId,
        })
      ) {
        return manual("voice_application_ownership_unverified");
      }
      resources.voice_application_id = pointers.voiceApplicationId;
    }
  } catch {
    // Telnyx could not answer. Uncertain means no release; try again later.
    return {
      ok: false,
      outcome: "telnyx_unavailable",
      recheckSeconds: HOUR,
      notify: false,
    };
  }

  if (
    resources.phone_numbers.length === 0 &&
    !resources.campaign_id &&
    !resources.messaging_profile_id &&
    !resources.voice_application_id
  ) {
    return {
      ok: false,
      outcome: "nothing_to_release",
      recheckSeconds: 30 * DAY,
      notify: false,
    };
  }

  return { ok: true, resources };
}
