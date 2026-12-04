import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listPhoneNumbers: vi.fn(),
  listAvailablePhoneNumbers: vi.fn(),
  createNumberOrder: vi.fn(),
  listNumberOrders: vi.fn(),
  updatePhoneNumber: vi.fn(),
  updatePhoneMessaging: vi.fn(),
  from: vi.fn(),
  beginProviderCreateIntent: vi.fn(),
  resolveProviderCreateIntent: vi.fn(),
  readUnresolvedProviderCreateIntent: vi.fn(),
  releaseProviderCreateIntentIfRejected: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/messaging/client", () => ({
  telnyx: {
    phoneNumbers: {
      list: mocks.listPhoneNumbers,
      update: mocks.updatePhoneNumber,
      messaging: { update: mocks.updatePhoneMessaging },
    },
    numberOrders: {
      create: mocks.createNumberOrder,
      list: mocks.listNumberOrders,
    },
    availablePhoneNumbers: { list: mocks.listAvailablePhoneNumbers },
  },
}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: mocks.from },
}));
vi.mock("@/lib/messaging/registration/providerCreateIntent", () => ({
  beginProviderCreateIntent: mocks.beginProviderCreateIntent,
  resolveProviderCreateIntent: mocks.resolveProviderCreateIntent,
  readUnresolvedProviderCreateIntent: mocks.readUnresolvedProviderCreateIntent,
  releaseProviderCreateIntentIfRejected:
    mocks.releaseProviderCreateIntentIfRejected,
}));

import {
  attachOwnedNumberToCustomerProfile,
  findOwnedNumberId,
  isNanpTollFreeNumber,
  normalizeTelnyxPhoneNumberResourceId,
  NumberUnavailableError,
  purchaseNumber,
  PurchasedNumberResolutionError,
  searchAvailableNumbers,
  TollFreeNumberUnsupportedError,
} from "./numbers";

const BUSINESS_ID = "00000000-0000-4000-8000-000000000381";
const PHONE_NUMBER = "+15745550381";
// Deliberately exceeds Number.MAX_SAFE_INTEGER. Telnyx resource IDs must stay
// strings through lookup, persistence, and provider updates.
const PHONE_NUMBER_RESOURCE_ID = "3026446889630303742";
const NUMBER_ORDER_ID = "a0000000-0000-4000-8000-000000000381";
const NUMBER_ORDER_PHONE_NUMBER_ID = "b0000000-0000-4000-8000-000000000381";
const PROFILE_ID = "20000000-0000-4000-8000-000000000381";
const VOICE_ID = "12345678901";

type PhoneNumberListItem = {
  id?: string;
  phone_number?: string;
  customer_reference?: string | null;
  record_type?: string;
};

function phoneNumberList(
  items: PhoneNumberListItem[],
  options: {
    throwAfter?: number;
    error?: Error;
    onExhausted?: () => void;
  } = {}
) {
  return {
    data: items,
    async *[Symbol.asyncIterator]() {
      for (let index = 0; index < items.length; index += 1) {
        yield items[index];
        if (options.throwAfter === index + 1) {
          throw options.error ?? new Error("later Telnyx page failed");
        }
      }
      options.onExhausted?.();
    },
  };
}

type NumberOrderListItem = {
  id?: string;
  status?: string;
  created_at?: string;
  customer_reference?: string;
};

function numberOrderList(
  items: NumberOrderListItem[],
  options: { throwAfter?: number } = {}
) {
  return {
    data: items,
    async *[Symbol.asyncIterator]() {
      for (let index = 0; index < items.length; index += 1) {
        yield items[index];
        if (options.throwAfter === index + 1) {
          throw new Error("later Telnyx order page failed");
        }
      }
    },
  };
}

function setBusiness(overrides: Record<string, unknown> = {}) {
  const chain: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const method of ["select", "eq", "single"]) {
    chain[method] = vi.fn(() => chain);
  }
  chain.single.mockResolvedValue({
    data: {
      telnyx_messaging_profile_id: PROFILE_ID,
      telnyx_voice_application_id: VOICE_ID,
      ...overrides,
    },
    error: null,
  });
  mocks.from.mockReturnValue(chain);
  return chain;
}

function setOwnedNumberList(
  id: string = PHONE_NUMBER_RESOURCE_ID,
  phoneNumber: string = PHONE_NUMBER
) {
  mocks.listPhoneNumbers.mockResolvedValue(
    phoneNumberList([ownedNumber({ id, phone_number: phoneNumber })])
  );
}

function ownedNumber(
  overrides: PhoneNumberListItem = {}
): PhoneNumberListItem {
  return {
    id: PHONE_NUMBER_RESOURCE_ID,
    phone_number: PHONE_NUMBER,
    customer_reference: BUSINESS_ID,
    record_type: "phone_number",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setBusiness();
  mocks.listPhoneNumbers.mockResolvedValue(phoneNumberList([]));
  mocks.listAvailablePhoneNumbers.mockResolvedValue({ data: [] });
  mocks.createNumberOrder.mockResolvedValue({
    data: {
      id: NUMBER_ORDER_ID,
      status: "success",
      phone_numbers: [
        {
          id: NUMBER_ORDER_PHONE_NUMBER_ID,
          phone_number: PHONE_NUMBER,
          record_type: "number_order_phone_number",
        },
      ],
    },
  });
  mocks.updatePhoneNumber.mockResolvedValue(undefined);
  mocks.updatePhoneMessaging.mockResolvedValue(undefined);
  mocks.beginProviderCreateIntent.mockResolvedValue(
    "c0000000-0000-4000-8000-000000000381"
  );
  mocks.resolveProviderCreateIntent.mockResolvedValue(undefined);
  mocks.readUnresolvedProviderCreateIntent.mockResolvedValue(null);
  mocks.releaseProviderCreateIntentIfRejected.mockResolvedValue(false);
  mocks.listNumberOrders.mockResolvedValue(numberOrderList([]));
});

describe("local number inventory", () => {
  it.each(["800", "833", "844", "855", "866", "877", "888"])(
    "recognizes NANP %s numbers as toll-free",
    (areaCode) => {
      expect(isNanpTollFreeNumber(`+1${areaCode}5550381`)).toBe(true);
      expect(isNanpTollFreeNumber(`1 (${areaCode}) 555-0381`)).toBe(true);
    }
  );

  it.each(["+15745550381", "574-555-0381", "+442071838750", "1800555038"])(
    "does not classify %s as a NANP toll-free number",
    (phoneNumber) => {
      expect(isNanpTollFreeNumber(phoneNumber)).toBe(false);
    }
  );

  it("requests local, non-best-effort inventory and drops a defensive toll-free response", async () => {
    mocks.listAvailablePhoneNumbers.mockResolvedValue({
      data: [
        { phone_number: "+15745550381", vanity_format: "574-555-0381" },
        { phone_number: "+18885550381", vanity_format: "888-555-0381" },
      ],
    });

    await expect(searchAvailableNumbers("574")).resolves.toEqual([
      { phoneNumber: "+15745550381", friendlyName: "574-555-0381" },
    ]);
    expect(mocks.listAvailablePhoneNumbers).toHaveBeenCalledWith({
      filter: {
        country_code: "US",
        national_destination_code: "574",
        phone_number_type: "local",
        features: ["sms", "voice"],
        best_effort: false,
        limit: 10,
      },
    });
  });
});

describe("managed phone-number resource IDs", () => {
  it("normalizes a decimal string without numeric coercion", () => {
    expect(
      normalizeTelnyxPhoneNumberResourceId(
        `  ${PHONE_NUMBER_RESOURCE_ID}  `,
        "from test"
      )
    ).toBe(PHONE_NUMBER_RESOURCE_ID);
    expect(BigInt(PHONE_NUMBER_RESOURCE_ID)).toBeGreaterThan(
      BigInt(Number.MAX_SAFE_INTEGER)
    );
  });

  it.each([
    NUMBER_ORDER_PHONE_NUMBER_ID,
    "legacy-non-uuid",
    "123-not-decimal",
    "",
    3026446889630303742,
    null,
  ])("rejects a non-decimal managed resource id (%s)", (value) => {
    expect(() =>
      normalizeTelnyxPhoneNumberResourceId(value, "from test")
    ).toThrow("Invalid Telnyx phone number resource id");
  });
});

describe("owned-number lookup", () => {
  it("exhausts the provider iterator before returning the one exact business-scoped match", async () => {
    const onExhausted = vi.fn();
    mocks.listPhoneNumbers.mockResolvedValue(
      phoneNumberList(
        [
          ownedNumber({
            id: "3026446889630303999",
            phone_number: "+15745550999",
          }),
          ownedNumber({
            id: `  ${PHONE_NUMBER_RESOURCE_ID}  `,
            phone_number: PHONE_NUMBER,
          }),
          ownedNumber({
            id: "3026446889630303888",
            phone_number: "+15745550888",
          }),
        ],
        { onExhausted }
      )
    );

    await expect(findOwnedNumberId(PHONE_NUMBER, BUSINESS_ID)).resolves.toBe(
      PHONE_NUMBER_RESOURCE_ID
    );

    expect(onExhausted).toHaveBeenCalledOnce();
    expect(mocks.listPhoneNumbers).toHaveBeenCalledWith({
      filter: {
        phone_number: "15745550381",
        customer_reference: BUSINESS_ID,
      },
    });
  });

  it("returns null only after a complete list has no exact E.164 match", async () => {
    const onExhausted = vi.fn();
    mocks.listPhoneNumbers.mockResolvedValue(
      phoneNumberList(
        [ownedNumber({ phone_number: "+15745550999" })],
        { onExhausted }
      )
    );

    await expect(findOwnedNumberId(PHONE_NUMBER, BUSINESS_ID)).resolves.toBeNull();
    expect(onExhausted).toHaveBeenCalledOnce();
  });

  it("ignores exact E.164 candidates whose response reference or resource type does not match", async () => {
    const onExhausted = vi.fn();
    mocks.listPhoneNumbers.mockResolvedValue(
      phoneNumberList(
        [
          ownedNumber({ customer_reference: "other-business" }),
          ownedNumber({ record_type: "number_order_phone_number" }),
        ],
        { onExhausted }
      )
    );

    await expect(findOwnedNumberId(PHONE_NUMBER, BUSINESS_ID)).resolves.toBeNull();
    expect(onExhausted).toHaveBeenCalledOnce();
  });

  it("fails closed when a later result makes the exact match ambiguous", async () => {
    mocks.listPhoneNumbers.mockResolvedValue(
      phoneNumberList([
        ownedNumber(),
        ownedNumber({ id: "3026446889630303999" }),
      ])
    );

    await expect(findOwnedNumberId(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow(
      "found 2 exact matches"
    );
  });

  it("fails closed when the exact match has a malformed managed resource id", async () => {
    setOwnedNumberList(NUMBER_ORDER_PHONE_NUMBER_ID);

    await expect(findOwnedNumberId(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow(
      "Invalid Telnyx phone number resource id"
    );
  });

  it("fails closed when listing errors before returning results", async () => {
    mocks.listPhoneNumbers.mockRejectedValue(new Error("Telnyx list unavailable"));

    await expect(findOwnedNumberId(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow(
      "Telnyx list unavailable"
    );
  });

  it("never returns a candidate from a partial iterator that later errors", async () => {
    mocks.listPhoneNumbers.mockResolvedValue(
      phoneNumberList(
        [ownedNumber()],
        { throwAfter: 1, error: new Error("next page failed") }
      )
    );

    await expect(findOwnedNumberId(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow(
      "next page failed"
    );
  });
});

describe("number purchase ID provenance", () => {
  it.each(["+18005550381", "+18335550381", "+18885550381"])(
    "rejects toll-free selection %s before any intent or paid provider POST",
    async (phoneNumber) => {
      await expect(purchaseNumber(phoneNumber, BUSINESS_ID)).rejects.toBeInstanceOf(
        TollFreeNumberUnsupportedError
      );

      expect(mocks.from).not.toHaveBeenCalled();
      expect(mocks.beginProviderCreateIntent).not.toHaveBeenCalled();
      expect(mocks.createNumberOrder).not.toHaveBeenCalled();
      expect(mocks.listPhoneNumbers).not.toHaveBeenCalled();
    }
  );

  it("places one scoped order, then returns only the exhausted owned-list ID as the managed resource ID", async () => {
    setOwnedNumberList();

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).resolves.toEqual({
      phoneNumber: PHONE_NUMBER,
      phoneNumberId: PHONE_NUMBER_RESOURCE_ID,
      numberOrderId: NUMBER_ORDER_ID,
      numberOrderPhoneNumberId: NUMBER_ORDER_PHONE_NUMBER_ID,
      providerCreateIntentId: "c0000000-0000-4000-8000-000000000381",
      status: "success",
    });

    expect(mocks.createNumberOrder).toHaveBeenCalledWith(
      {
        phone_numbers: [{ phone_number: PHONE_NUMBER }],
        connection_id: VOICE_ID,
        messaging_profile_id: PROFILE_ID,
        customer_reference: BUSINESS_ID,
      },
      { maxRetries: 0 }
    );
    expect(mocks.beginProviderCreateIntent).toHaveBeenCalledWith({
      businessId: BUSINESS_ID,
      spec: {
        eventType: "phone_number_order_create_intent",
        resourceType: "phone_number",
      },
      rawPayload: { phoneNumber: PHONE_NUMBER },
    });
    expect(
      mocks.beginProviderCreateIntent.mock.invocationCallOrder[0]
    ).toBeLessThan(mocks.createNumberOrder.mock.invocationCallOrder[0]);
    expect(mocks.listPhoneNumbers).toHaveBeenCalledWith({
      filter: {
        phone_number: "15745550381",
        customer_reference: BUSINESS_ID,
      },
    });
    expect(mocks.createNumberOrder.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.listPhoneNumbers.mock.invocationCallOrder[0]
    );
  });

  it("does not require order UUIDs when the complete owned list resolves the managed resource", async () => {
    mocks.createNumberOrder.mockResolvedValue({
      data: {
        status: "pending",
        phone_numbers: [{ phone_number: PHONE_NUMBER }],
      },
    });
    setOwnedNumberList();

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).resolves.toEqual({
      phoneNumber: PHONE_NUMBER,
      phoneNumberId: PHONE_NUMBER_RESOURCE_ID,
      providerCreateIntentId: "c0000000-0000-4000-8000-000000000381",
      status: "pending",
    });
  });

  it("treats malformed order UUIDs as absent provenance, never as managed IDs", async () => {
    mocks.createNumberOrder.mockResolvedValue({
      data: {
        id: "not-an-order-uuid",
        status: "success",
        phone_numbers: [
          { id: "also-not-a-uuid", phone_number: PHONE_NUMBER },
        ],
      },
    });
    setOwnedNumberList();

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).resolves.toEqual({
      phoneNumber: PHONE_NUMBER,
      phoneNumberId: PHONE_NUMBER_RESOURCE_ID,
      providerCreateIntentId: "c0000000-0000-4000-8000-000000000381",
      status: "success",
    });
  });

  it("throws a typed post-order error with both provenance UUIDs when a complete list has zero matches", async () => {
    mocks.listPhoneNumbers.mockResolvedValue(phoneNumberList([]));

    const error = await purchaseNumber(PHONE_NUMBER, BUSINESS_ID).catch(
      (cause: unknown) => cause
    );

    expect(error).toBeInstanceOf(PurchasedNumberResolutionError);
    expect(error).toMatchObject({
      phoneNumber: PHONE_NUMBER,
      numberOrderId: NUMBER_ORDER_ID,
      numberOrderPhoneNumberId: NUMBER_ORDER_PHONE_NUMBER_ID,
      providerCreateIntentId: "c0000000-0000-4000-8000-000000000381",
      status: "success",
    });
    expect((error as Error).cause).toBeInstanceOf(Error);
  });

  it("exposes absent order UUID provenance on a typed resolution failure", async () => {
    mocks.createNumberOrder.mockResolvedValue({
      data: { status: "success", phone_numbers: [] },
    });

    const error = await purchaseNumber(PHONE_NUMBER, BUSINESS_ID).catch(
      (cause: unknown) => cause
    );

    expect(error).toBeInstanceOf(PurchasedNumberResolutionError);
    expect(error).toMatchObject({
      phoneNumber: PHONE_NUMBER,
      numberOrderId: undefined,
      numberOrderPhoneNumberId: undefined,
      providerCreateIntentId: "c0000000-0000-4000-8000-000000000381",
      status: "success",
    });
  });

  it.each([
    [
      "list request error",
      () => mocks.listPhoneNumbers.mockRejectedValue(new Error("list unavailable")),
    ],
    [
      "malformed managed id",
      () => setOwnedNumberList(NUMBER_ORDER_PHONE_NUMBER_ID),
    ],
    [
      "multiple exact matches",
      () =>
        mocks.listPhoneNumbers.mockResolvedValue(
          phoneNumberList([
            ownedNumber(),
            ownedNumber({ id: "3026446889630303999" }),
          ])
        ),
    ],
    [
      "partial iterator",
      () =>
        mocks.listPhoneNumbers.mockResolvedValue(
          phoneNumberList(
            [ownedNumber()],
            { throwAfter: 1 }
          )
        ),
    ],
  ])("wraps a post-order %s as purchased-but-unresolved", async (_label, setup) => {
    setup();

    const error = await purchaseNumber(PHONE_NUMBER, BUSINESS_ID).catch(
      (cause: unknown) => cause
    );

    expect(error).toBeInstanceOf(PurchasedNumberResolutionError);
    expect(error).toMatchObject({
      phoneNumber: PHONE_NUMBER,
      numberOrderId: NUMBER_ORDER_ID,
      numberOrderPhoneNumberId: NUMBER_ORDER_PHONE_NUMBER_ID,
      providerCreateIntentId: "c0000000-0000-4000-8000-000000000381",
      status: "success",
    });
  });

  it("does not perform ownership resolution for a provider-declared failed order", async () => {
    mocks.createNumberOrder.mockResolvedValue({
      data: { status: "failure", phone_numbers: [] },
    });

    const error = await purchaseNumber(PHONE_NUMBER, BUSINESS_ID).catch(
      (cause: unknown) => cause
    );

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NumberUnavailableError);
    expect((error as Error).message).toContain("Telnyx number order failed");
    expect(mocks.listPhoneNumbers).not.toHaveBeenCalled();
    expect(mocks.resolveProviderCreateIntent).toHaveBeenCalledWith({
      businessId: BUSINESS_ID,
      spec: {
        eventType: "phone_number_order_create_intent",
        resourceType: "phone_number",
      },
      intentId: "c0000000-0000-4000-8000-000000000381",
    });
  });

  it("leaves the durable intent unresolved when the paid POST outcome is ambiguous", async () => {
    mocks.createNumberOrder.mockRejectedValue(new Error("provider timeout"));

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow(
      "provider timeout"
    );

    expect(mocks.beginProviderCreateIntent).toHaveBeenCalledOnce();
    expect(mocks.resolveProviderCreateIntent).not.toHaveBeenCalled();
    expect(mocks.listPhoneNumbers).not.toHaveBeenCalled();
  });

  it("never sends a second paid POST while a prior order intent is unresolved", async () => {
    mocks.beginProviderCreateIntent.mockRejectedValue(
      new Error("unresolved provider attempt")
    );

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow(
      "unresolved provider attempt"
    );

    expect(mocks.createNumberOrder).not.toHaveBeenCalled();
    expect(mocks.listPhoneNumbers).not.toHaveBeenCalled();
    expect(mocks.resolveProviderCreateIntent).not.toHaveBeenCalled();
  });

  it("resolves only the exact intent before typing the proven Telnyx 422/10027 rejection as unavailable", async () => {
    const definiteRejection = {
      status: 422,
      error: {
        errors: [
          {
            code: "10027",
            detail: `We don't recognize the number(s) ['${PHONE_NUMBER}']. Did you first search for the number(s)?`,
            source: { pointer: "/" },
          },
        ],
      },
    };
    mocks.createNumberOrder.mockRejectedValue(definiteRejection);

    const error = await purchaseNumber(PHONE_NUMBER, BUSINESS_ID).catch(
      (cause: unknown) => cause
    );

    expect(error).toBeInstanceOf(NumberUnavailableError);
    expect(error).toMatchObject({ phoneNumber: PHONE_NUMBER });
    expect((error as Error).cause).toBe(definiteRejection);

    expect(mocks.resolveProviderCreateIntent).toHaveBeenCalledWith({
      businessId: BUSINESS_ID,
      spec: {
        eventType: "phone_number_order_create_intent",
        resourceType: "phone_number",
      },
      intentId: "c0000000-0000-4000-8000-000000000381",
    });
  });

  it("does not expose a recoverable unavailable state unless exact intent resolution succeeds", async () => {
    const definiteRejection = {
      status: 422,
      error: {
        errors: [
          {
            code: "10027",
            detail: `We don't recognize the number(s) ['${PHONE_NUMBER}']. Did you first search for the number(s)?`,
            source: { pointer: "/" },
          },
        ],
      },
    };
    mocks.createNumberOrder.mockRejectedValue(definiteRejection);
    mocks.resolveProviderCreateIntent.mockRejectedValue(
      new Error("intent resolution unavailable")
    );

    const error = await purchaseNumber(PHONE_NUMBER, BUSINESS_ID).catch(
      (cause: unknown) => cause
    );

    expect(error).not.toBeInstanceOf(NumberUnavailableError);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("intent resolution unavailable");
  });

  it.each([
    { status: 500, error: { errors: [{ code: "10007" }] } },
    {
      status: 422,
      error: {
        errors: [
          {
            code: "different-code",
            detail: "different validation response",
            source: { pointer: "/" },
          },
        ],
      },
    },
    {
      status: 500,
      error: {
        errors: [
          {
            code: "10027",
            detail: `We don't recognize the number(s) ['${PHONE_NUMBER}']. Did you first search for the number(s)?`,
            source: { pointer: "/" },
          },
        ],
      },
    },
    {
      status: 422,
      error: {
        errors: [
          {
            code: "10027",
            detail: `We don't recognize the number(s) ['${PHONE_NUMBER}']. Did you first search for the number(s)?`,
            source: { pointer: "/phone_numbers" },
          },
        ],
      },
    },
    {
      status: 422,
      error: {
        errors: [
          {
            code: "10027",
            detail:
              "We don't recognize the number(s) ['+15745550999']. Did you first search for the number(s)?",
            source: { pointer: "/" },
          },
        ],
      },
    },
  ])("keeps every non-allowlisted provider rejection unresolved", async (error) => {
    mocks.createNumberOrder.mockRejectedValue(error);

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).rejects.toBe(error);
    expect(mocks.resolveProviderCreateIntent).not.toHaveBeenCalled();
  });

  it.each([
    ["messaging profile", { telnyx_messaging_profile_id: null }],
    ["voice application", { telnyx_voice_application_id: null }],
  ])("refuses to order without a %s", async (_label, overrides) => {
    setBusiness(overrides);

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow();

    expect(mocks.createNumberOrder).not.toHaveBeenCalled();
    expect(mocks.listPhoneNumbers).not.toHaveBeenCalled();
  });
});

describe("an earlier order attempt with an unknown outcome", () => {
  const INTENT_SPEC = {
    eventType: "phone_number_order_create_intent",
    resourceType: "phone_number",
  };
  const ATTEMPT_STARTED_AT = "2026-12-01T12:00:00.000Z";
  const FIFTEEN_MINUTES_MS = 15 * 60_000;

  const EARLIER_INTENT_ID = "d0000000-0000-4000-8000-000000000381";
  const PROOF_REQUEST_OPTIONS = { maxRetries: 1, timeout: 10_000 };

  /** Listing 1 is filtered to the business; listing 2 is the whole account. */
  function setOrderListings(
    ownOrders: NumberOrderListItem[],
    allOrders: NumberOrderListItem[] = ownOrders
  ) {
    mocks.listNumberOrders.mockImplementation(async (query: Record<string, unknown>) =>
      numberOrderList("filter" in query ? ownOrders : allOrders)
    );
  }

  function setUnresolvedAttempt(overrides: Record<string, unknown> = {}) {
    mocks.readUnresolvedProviderCreateIntent.mockResolvedValue({
      id: EARLIER_INTENT_ID,
      createdAt: ATTEMPT_STARTED_AT,
      rawPayload: { phoneNumber: PHONE_NUMBER, version: 1 },
      ...overrides,
    });
  }

  function expectNoRetirement() {
    expect(mocks.beginProviderCreateIntent).toHaveBeenCalledOnce();
    expect(mocks.beginProviderCreateIntent.mock.calls[0][0]).toEqual({
      businessId: BUSINESS_ID,
      spec: INTENT_SPEC,
      rawPayload: { phoneNumber: PHONE_NUMBER },
    });
  }

  function expectRetirementAllowed() {
    expect(mocks.beginProviderCreateIntent).toHaveBeenCalledOnce();
    expect(mocks.beginProviderCreateIntent.mock.calls[0][0]).toEqual({
      businessId: BUSINESS_ID,
      spec: INTENT_SPEC,
      rawPayload: { phoneNumber: PHONE_NUMBER },
      abandonUnresolvedAfterMs: FIFTEEN_MINUTES_MS,
      // Only the attempt the proof was about may be retired.
      abandonUnresolvedIntentId: EARLIER_INTENT_ID,
    });
  }

  it("asks Telnyx nothing extra when there is no earlier attempt", async () => {
    setOwnedNumberList();

    await purchaseNumber(PHONE_NUMBER, BUSINESS_ID);

    expect(mocks.readUnresolvedProviderCreateIntent).toHaveBeenCalledWith({
      businessId: BUSINESS_ID,
      spec: INTENT_SPEC,
    });
    expect(mocks.listNumberOrders).not.toHaveBeenCalled();
    // Only the post-order ownership lookup.
    expect(mocks.listPhoneNumbers).toHaveBeenCalledOnce();
    expectNoRetirement();
  });

  it("allows the earlier attempt to be retired when Telnyx shows it bought nothing", async () => {
    setUnresolvedAttempt();
    mocks.listPhoneNumbers
      .mockResolvedValueOnce(phoneNumberList([]))
      .mockResolvedValueOnce(phoneNumberList([ownedNumber()]));

    await purchaseNumber(PHONE_NUMBER, BUSINESS_ID);

    // Two complete listings: this business's orders, then the whole account.
    expect(mocks.listNumberOrders.mock.calls).toEqual([
      [{ filter: { customer_reference: BUSINESS_ID } }, PROOF_REQUEST_OPTIONS],
      [{ "page[size]": 250 }, PROOF_REQUEST_OPTIONS],
    ]);
    expect(mocks.listPhoneNumbers.mock.calls[0][1]).toEqual(PROOF_REQUEST_OPTIONS);
    expectRetirementAllowed();
    expect(mocks.createNumberOrder).toHaveBeenCalledOnce();
  });

  it("keeps the block when only the whole-account listing shows the order", async () => {
    // The filtered listing came back short; the answer must not rest on it.
    setUnresolvedAttempt();
    mocks.beginProviderCreateIntent.mockRejectedValue(
      new Error("unresolved provider attempt")
    );
    setOrderListings(
      [],
      [
        {
          status: "pending",
          created_at: "2026-12-01T12:00:02.000Z",
          customer_reference: BUSINESS_ID,
        },
      ]
    );

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow(
      "unresolved provider attempt"
    );

    expectNoRetirement();
    expect(mocks.createNumberOrder).not.toHaveBeenCalled();
  });

  it("does not let unrelated account orders hold the block", async () => {
    // Orders placed by hand in the Telnyx portal carry no business reference,
    // and other businesses' orders carry theirs.
    setUnresolvedAttempt();
    mocks.listPhoneNumbers
      .mockResolvedValueOnce(phoneNumberList([]))
      .mockResolvedValueOnce(phoneNumberList([ownedNumber()]));
    setOrderListings(
      [],
      [
        { status: "pending", created_at: "2026-12-01T12:00:02.000Z" },
        {
          status: "success",
          created_at: "2026-12-01T12:00:02.000Z",
          customer_reference: "00000000-0000-4000-8000-000000000999",
        },
      ]
    );

    await purchaseNumber(PHONE_NUMBER, BUSINESS_ID);

    expectRetirementAllowed();
  });

  it("finishes the Telnyx lookups before the caller's last pre-payment check", async () => {
    setUnresolvedAttempt();
    mocks.listPhoneNumbers
      .mockResolvedValueOnce(phoneNumberList([]))
      .mockResolvedValueOnce(phoneNumberList([ownedNumber()]));
    const beforePaidSubmit = vi.fn(async () => undefined);

    await purchaseNumber(PHONE_NUMBER, BUSINESS_ID, { beforePaidSubmit });

    const lastLookup = Math.max(...mocks.listNumberOrders.mock.invocationCallOrder);
    expect(lastLookup).toBeLessThan(beforePaidSubmit.mock.invocationCallOrder[0]);
    expect(beforePaidSubmit.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.beginProviderCreateIntent.mock.invocationCallOrder[0]
    );
    expect(mocks.beginProviderCreateIntent.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.createNumberOrder.mock.invocationCallOrder[0]
    );
  });

  it("orders nothing when the pre-payment check refuses, even with proof in hand", async () => {
    setUnresolvedAttempt();
    const beforePaidSubmit = vi.fn(async () => {
      throw new Error("claim lost");
    });

    await expect(
      purchaseNumber(PHONE_NUMBER, BUSINESS_ID, { beforePaidSubmit })
    ).rejects.toThrow("claim lost");

    expect(mocks.beginProviderCreateIntent).not.toHaveBeenCalled();
    expect(mocks.createNumberOrder).not.toHaveBeenCalled();
  });

  it("ignores failed orders, orders from before the attempt, and another business's orders", async () => {
    setUnresolvedAttempt();
    mocks.listPhoneNumbers
      .mockResolvedValueOnce(phoneNumberList([]))
      .mockResolvedValueOnce(phoneNumberList([ownedNumber()]));
    mocks.listNumberOrders.mockResolvedValue(
      numberOrderList([
        {
          status: "failure",
          created_at: "2026-12-01T12:00:02.000Z",
          customer_reference: BUSINESS_ID,
        },
        {
          status: "success",
          created_at: "2026-11-01T09:00:00.000Z",
          customer_reference: BUSINESS_ID,
        },
        {
          status: "pending",
          created_at: "2026-12-01T12:00:02.000Z",
          customer_reference: "00000000-0000-4000-8000-000000000999",
        },
      ])
    );

    await purchaseNumber(PHONE_NUMBER, BUSINESS_ID);

    expectRetirementAllowed();
  });

  it.each([
    ["pending", "2026-12-01T12:00:02.000Z"],
    ["success", "2026-12-01T12:00:02.000Z"],
    // Inside the clock allowance just before the attempt was recorded.
    ["success", "2026-12-01T11:57:00.000Z"],
    // No usable timestamp: cannot be ruled out.
    ["pending", undefined],
    ["success", "not-a-date"],
    // An unknown status is never read as a failure.
    [undefined, "2026-12-01T12:00:02.000Z"],
  ])(
    "keeps the block when Telnyx lists a %s order placed at %s",
    async (status, createdAt) => {
      setUnresolvedAttempt();
      mocks.beginProviderCreateIntent.mockRejectedValue(
        new Error("unresolved provider attempt")
      );
      mocks.listNumberOrders.mockResolvedValue(
        numberOrderList([
          {
            status: "failure",
            created_at: "2026-12-01T12:00:01.000Z",
            customer_reference: BUSINESS_ID,
          },
          {
            ...(status ? { status } : {}),
            ...(createdAt ? { created_at: createdAt } : {}),
            customer_reference: BUSINESS_ID,
          },
        ])
      );

      await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow(
        "unresolved provider attempt"
      );

      expectNoRetirement();
      expect(mocks.createNumberOrder).not.toHaveBeenCalled();
    }
  );

  it("keeps the block for a listed order that carries no business reference", async () => {
    setUnresolvedAttempt();
    mocks.beginProviderCreateIntent.mockRejectedValue(
      new Error("unresolved provider attempt")
    );
    mocks.listNumberOrders.mockResolvedValue(
      numberOrderList([
        { status: "pending", created_at: "2026-12-01T12:00:02.000Z" },
      ])
    );

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow(
      "unresolved provider attempt"
    );

    expectNoRetirement();
  });

  it("keeps the block when the business already owns the attempted number", async () => {
    setUnresolvedAttempt();
    setOwnedNumberList();
    mocks.beginProviderCreateIntent.mockRejectedValue(
      new Error("unresolved provider attempt")
    );

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow(
      "unresolved provider attempt"
    );

    expect(mocks.listNumberOrders).not.toHaveBeenCalled();
    expectNoRetirement();
    expect(mocks.createNumberOrder).not.toHaveBeenCalled();
  });

  it("checks the number the earlier attempt asked for, not the one requested now", async () => {
    const earlierNumber = "+15745550999";
    setUnresolvedAttempt({
      rawPayload: { phoneNumber: earlierNumber, version: 1 },
    });
    mocks.listPhoneNumbers
      .mockResolvedValueOnce(phoneNumberList([]))
      .mockResolvedValueOnce(phoneNumberList([ownedNumber()]));

    await purchaseNumber(PHONE_NUMBER, BUSINESS_ID);

    expect(mocks.listPhoneNumbers.mock.calls[0][0]).toEqual({
      filter: { phone_number: "15745550999", customer_reference: BUSINESS_ID },
    });
    expectRetirementAllowed();
  });

  it.each([
    ["an unreadable start time", { createdAt: "not-a-date" }],
    ["a missing start time", { createdAt: null }],
    ["no recorded number", { rawPayload: { version: 1 } }],
    ["a malformed recorded number", { rawPayload: { phoneNumber: "5745550381" } }],
    ["a non-object payload", { rawPayload: "phoneNumber" }],
  ])("keeps the block and asks Telnyx nothing for %s", async (_label, overrides) => {
    setUnresolvedAttempt(overrides);
    mocks.beginProviderCreateIntent.mockRejectedValue(
      new Error("unresolved provider attempt")
    );

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow(
      "unresolved provider attempt"
    );

    expect(mocks.listPhoneNumbers).not.toHaveBeenCalled();
    expect(mocks.listNumberOrders).not.toHaveBeenCalled();
    expectNoRetirement();
  });

  it("never treats a failed or partial Telnyx lookup as proof", async () => {
    setUnresolvedAttempt();
    mocks.listNumberOrders.mockResolvedValue(
      numberOrderList(
        [
          {
            status: "failure",
            created_at: "2026-12-01T12:00:01.000Z",
            customer_reference: BUSINESS_ID,
          },
        ],
        { throwAfter: 1 }
      )
    );

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow(
      "later Telnyx order page failed"
    );

    expect(mocks.beginProviderCreateIntent).not.toHaveBeenCalled();
    expect(mocks.createNumberOrder).not.toHaveBeenCalled();
  });

  it("orders nothing when the earlier attempt cannot be read", async () => {
    mocks.readUnresolvedProviderCreateIntent.mockRejectedValue(
      new Error("database unavailable")
    );

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).rejects.toThrow(
      "database unavailable"
    );

    expect(mocks.beginProviderCreateIntent).not.toHaveBeenCalled();
    expect(mocks.createNumberOrder).not.toHaveBeenCalled();
  });
});

describe("a number order Telnyx refuses", () => {
  const INTENT_ID = "c0000000-0000-4000-8000-000000000381";

  it("hands every other refusal to the release check and rethrows the original error", async () => {
    const refusal = {
      status: 403,
      error: { errors: [{ code: "20100", detail: "Insufficient funds" }] },
    };
    mocks.createNumberOrder.mockRejectedValue(refusal);
    mocks.releaseProviderCreateIntentIfRejected.mockResolvedValue(true);

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).rejects.toBe(refusal);

    expect(mocks.releaseProviderCreateIntentIfRejected).toHaveBeenCalledOnce();
    expect(mocks.releaseProviderCreateIntentIfRejected).toHaveBeenCalledWith({
      businessId: BUSINESS_ID,
      spec: {
        eventType: "phone_number_order_create_intent",
        resourceType: "phone_number",
      },
      intentId: INTENT_ID,
      providerError: refusal,
    });
    expect(mocks.resolveProviderCreateIntent).not.toHaveBeenCalled();
    expect(mocks.listPhoneNumbers).not.toHaveBeenCalled();
  });

  it("offers a timeout to the same check, which alone decides to keep the block", async () => {
    const timeout = new Error("provider timeout");
    mocks.createNumberOrder.mockRejectedValue(timeout);

    await expect(purchaseNumber(PHONE_NUMBER, BUSINESS_ID)).rejects.toBe(timeout);

    expect(mocks.releaseProviderCreateIntentIfRejected).toHaveBeenCalledWith(
      expect.objectContaining({ intentId: INTENT_ID, providerError: timeout })
    );
    expect(mocks.resolveProviderCreateIntent).not.toHaveBeenCalled();
  });

  it("does not run the release check for the proven number-unavailable refusal", async () => {
    mocks.createNumberOrder.mockRejectedValue({
      status: 422,
      error: {
        errors: [
          {
            code: "10027",
            detail: `We don't recognize the number(s) ['${PHONE_NUMBER}']. Did you first search for the number(s)?`,
            source: { pointer: "/" },
          },
        ],
      },
    });

    await expect(
      purchaseNumber(PHONE_NUMBER, BUSINESS_ID)
    ).rejects.toBeInstanceOf(NumberUnavailableError);

    expect(mocks.releaseProviderCreateIntentIfRejected).not.toHaveBeenCalled();
  });
});

describe("managed phone-number attachment", () => {
  it("rejects a number-order child UUID before any database or provider call", async () => {
    await expect(
      attachOwnedNumberToCustomerProfile(
        BUSINESS_ID,
        NUMBER_ORDER_PHONE_NUMBER_ID
      )
    ).rejects.toThrow("Invalid Telnyx phone number resource id");

    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.updatePhoneNumber).not.toHaveBeenCalled();
    expect(mocks.updatePhoneMessaging).not.toHaveBeenCalled();
  });

  it("normalizes a decimal resource ID before reasserting voice and messaging routing", async () => {
    await attachOwnedNumberToCustomerProfile(
      BUSINESS_ID,
      `  ${PHONE_NUMBER_RESOURCE_ID}  `
    );

    expect(mocks.updatePhoneNumber).toHaveBeenCalledWith(
      PHONE_NUMBER_RESOURCE_ID,
      {
        connection_id: VOICE_ID,
        customer_reference: BUSINESS_ID,
      }
    );
    expect(mocks.updatePhoneMessaging).toHaveBeenCalledWith(
      PHONE_NUMBER_RESOURCE_ID,
      {
        messaging_profile_id: PROFILE_ID,
      }
    );
  });
});
