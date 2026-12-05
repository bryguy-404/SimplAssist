import { afterEach, describe, expect, it, vi } from "vitest";

import { SUPPORT_EMAIL } from "@/lib/support/constants";
import { internalAlertRecipients } from "./internalAlertRecipients";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("internal alert recipients", () => {
  it("uses the staff alert list first, trimmed and lower-cased", () => {
    vi.stubEnv("A2P_REVIEW_EMAIL", " Ops@Example.test ,second@example.test,, ");
    vi.stubEnv("SUPPORT_EMAIL", "help@example.test");

    expect(internalAlertRecipients()).toEqual([
      "ops@example.test",
      "second@example.test",
    ]);
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["spaces", "   "],
    ["only separators", " , ,"],
  ])("moves on to the support variable when the staff list is %s", (_label, value) => {
    vi.stubEnv("A2P_REVIEW_EMAIL", value);
    vi.stubEnv("SUPPORT_EMAIL", "Help@Example.test");

    expect(internalAlertRecipients()).toEqual(["help@example.test"]);
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["spaces", "   "],
    ["only separators", ","],
  ])("always ends at the built-in support address when both variables are %s", (_label, value) => {
    vi.stubEnv("A2P_REVIEW_EMAIL", value);
    vi.stubEnv("SUPPORT_EMAIL", value);

    expect(internalAlertRecipients()).toEqual([SUPPORT_EMAIL.toLowerCase()]);
  });
});
