import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  buildInput: vi.fn(),
  appendRiskEvent: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: { from: mocks.from } }));
vi.mock("@/lib/messaging/registration/riskScreening", () => ({
  appendRiskEvent: mocks.appendRiskEvent,
  buildA2pRiskInputForBusiness: mocks.buildInput,
  hashA2pRiskInput: () => "hash-1",
}));

import {
  A2pRiskReviewAccountDeletedError,
  approveA2pRiskReview,
} from "./a2pRiskReview";

const BUSINESS_ID = "00000000-0000-4000-8000-000000000123";
const args = {
  businessId: BUSINESS_ID,
  note: "manual review completed",
  reviewedBy: "staff",
  acknowledgeFeeRisk: true as const,
};

let updateFilters: Array<[string, ...unknown[]]>;
let updates: unknown[];

function stubBusiness(read: { data: unknown; error: unknown }) {
  updateFilters = [];
  updates = [];
  mocks.from.mockImplementation(() => ({
    select: () => ({
      eq: () => ({ maybeSingle: async () => read }),
    }),
    update: (values: unknown) => {
      updates.push(values);
      const chain = {
        eq: (...a: unknown[]) => (updateFilters.push(["eq", ...a]), chain),
        is: (...a: unknown[]) => (updateFilters.push(["is", ...a]), chain),
        or: async (...a: unknown[]) => {
          updateFilters.push(["or", ...a]);
          return { error: null };
        },
      };
      return chain;
    },
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.buildInput.mockResolvedValue({ input: {} });
  mocks.appendRiskEvent.mockResolvedValue(undefined);
});

describe("approveA2pRiskReview", () => {
  it("stores nothing for a deleted account", async () => {
    stubBusiness({ data: { deleted_at: "2026-11-01T00:00:00Z" }, error: null });

    await expect(approveA2pRiskReview(args)).rejects.toBeInstanceOf(
      A2pRiskReviewAccountDeletedError,
    );

    expect(mocks.buildInput).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
    expect(mocks.appendRiskEvent).not.toHaveBeenCalled();
  });

  it("stores nothing when the account cannot be read", async () => {
    stubBusiness({ data: null, error: { message: "database down" } });

    await expect(approveA2pRiskReview(args)).rejects.toThrow("Failed to read");

    expect(updates).toEqual([]);
    expect(mocks.appendRiskEvent).not.toHaveBeenCalled();
  });

  it("approves a live account, and the write itself skips deleted rows", async () => {
    stubBusiness({ data: { deleted_at: null }, error: null });

    await expect(approveA2pRiskReview(args)).resolves.toEqual({
      status: "admin_approved",
      inputHash: "hash-1",
    });

    expect(updates).toHaveLength(1);
    expect(updateFilters).toContainEqual(["is", "deleted_at", null]);
    expect(mocks.appendRiskEvent).toHaveBeenCalledOnce();
  });
});
