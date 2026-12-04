import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import { AdminFlagForm, describeFreeAccessChange } from "./AdminFlagForm";

const initial = {
  billing_pilot: true,
  billing_comped: true,
  billing_exempt: true,
  telnyx_submission_disabled: false,
  sms_overage_opt_in: true,
  billing_admin_notes: null,
};

function renderForm(
  billingMode: "stripe" | "invoiced" | "comped",
  overrides: Partial<typeof initial> = {},
) {
  return renderToStaticMarkup(
    <AdminFlagForm
      businessId="00000000-0000-4000-8000-000000000123"
      billingMode={billingMode}
      initial={{ ...initial, ...overrides }}
    />
  );
}

describe("AdminFlagForm native partner-billing protection", () => {
  it.each(["invoiced", "comped"] as const)(
    "disables every legacy entitlement control in %s mode",
    (billingMode) => {
      const html = renderForm(billingMode);

      // Pilot, Comped and Billing exempt are one merged "Free account" control.
      for (const label of [
        "Free account",
        "Allow texts past the monthly limit",
      ]) {
        expect(html).toMatch(
          new RegExp(
            `<input(?=[^>]*type="checkbox")(?=[^>]*disabled="")[^>]*\\/><span>${label}<`
          )
        );
      }
      expect(html).toMatch(
        /<input(?=[^>]*type="checkbox")[^>]*\/><span>Hold carrier registration</
      );
      expect(html).not.toMatch(
        /<input(?=[^>]*type="checkbox")(?=[^>]*disabled="")[^>]*\/><span>Hold carrier registration</
      );
      expect(html.match(/<input[^>]*type="checkbox"/g)).toHaveLength(3);
      expect(html).toContain("This account is billed through a partner");
      expect(html).toContain(
        "its partner plan decides what it gets. Free account and the text limit are set there."
      );
    }
  );

  it("keeps all legacy controls editable in Stripe mode", () => {
    const html = renderForm("stripe");

    expect(html).not.toContain('disabled=""');
    expect(html).not.toContain("This account is billed through a partner");
    for (const label of [
      "Free account",
      "Allow texts past the monthly limit",
      "Hold carrier registration",
    ]) {
      expect(html).toContain(`<span>${label}<`);
    }
  });

  it("checks the merged Free account control when any one stored flag is on", () => {
    const freeAccountChecked =
      /<input(?=[^>]*type="checkbox")(?=[^>]*checked="")[^>]*\/><span>Free account</;
    const noFlags = {
      billing_pilot: false,
      billing_comped: false,
      billing_exempt: false,
    };

    for (const key of [
      "billing_pilot",
      "billing_comped",
      "billing_exempt",
    ] as const) {
      expect(renderForm("stripe", { ...noFlags, [key]: true })).toMatch(
        freeAccountChecked,
      );
    }
    expect(renderForm("stripe", noFlags)).not.toMatch(freeAccountChecked);
  });
});

describe("describeFreeAccessChange", () => {
  const none = {
    billing_pilot: false,
    billing_comped: false,
    billing_exempt: false,
    telnyx_submission_disabled: false,
    sms_overage_opt_in: false,
    billing_admin_notes: null,
  };

  it.each(["billing_pilot", "billing_comped", "billing_exempt"] as const)(
    "warns that turning on %s grants the Pro plan free and does not stop Stripe",
    (key) => {
      const warning = describeFreeAccessChange(none, { ...none, [key]: true });

      expect(warning).toContain("Pro plan for free");
      expect(warning).toContain("no monthly text limit");
      expect(warning).toContain("does not stop Stripe");
    },
  );

  it("warns that removing the last free-access flag can stop service", () => {
    const warning = describeFreeAccessChange(
      { ...none, billing_comped: true },
      none,
    );

    expect(warning).toContain("removes the account's free access");
    expect(warning).toContain("stop working right away");
  });

  it("does not warn when free access is unchanged", () => {
    expect(
      describeFreeAccessChange(
        { ...none, billing_pilot: true },
        { ...none, billing_pilot: true, billing_comped: true },
      ),
    ).toBeNull();
    expect(
      describeFreeAccessChange(none, {
        ...none,
        telnyx_submission_disabled: true,
        billing_admin_notes: "note",
      }),
    ).toBeNull();
  });

  it("warns that overage opt-in means unbilled extra texts", () => {
    expect(
      describeFreeAccessChange(none, { ...none, sms_overage_opt_in: true }),
    ).toContain("not billed automatically");
  });
});
