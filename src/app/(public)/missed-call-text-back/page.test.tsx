import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/script", () => ({ default: () => null }));

import { buildMissedCallSmsCopy } from "@/lib/messaging/complianceCopy";
import { SETUP_FEE_CENTS, SUBSCRIPTION_PLANS } from "@/lib/stripe/config";
import sitemap from "../../sitemap";
import MissedCallTextBackPage, { metadata } from "./page";

afterEach(() => vi.unstubAllEnvs());

function decode(html: string): string {
  return html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

describe("missed-call text back landing page", () => {
  it("has a self-referencing canonical, matching schema, one H1, and a sitemap entry", () => {
    const html = renderToStaticMarkup(<MissedCallTextBackPage />);
    const canonical = metadata.alternates?.canonical;

    expect(canonical).toBe("https://simplassist.com/missed-call-text-back");
    expect(metadata.openGraph).toMatchObject({ url: canonical });
    expect(sitemap().some((entry) => entry.url === canonical)).toBe(true);
    expect(String(metadata.title).length).toBeLessThanOrEqual(60);
    expect(String(metadata.description).length).toBeLessThanOrEqual(160);
    expect(html.match(/<h1\b/g)).toHaveLength(1);

    const schema = JSON.parse(
      html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1],
    );
    expect(schema["@graph"][0].url).toBe(canonical);
    expect(schema["@graph"][1].itemListElement[1].item).toBe(canonical);
  });

  it("shows the text the product actually sends, not a paraphrase", () => {
    const html = decode(renderToStaticMarkup(<MissedCallTextBackPage />));
    const [message, footer] = buildMissedCallSmsCopy("Northside Auto Care").en.split("\n\n");

    expect(html).toContain(message);
    expect(html).toContain(footer);
    expect(html).toContain("Example for a fictional business");
    expect(html).toContain("It is not a customer conversation or a confirmed appointment.");
  });

  it("states plan pricing and the setup fee from the plan configuration", () => {
    const html = decode(renderToStaticMarkup(<MissedCallTextBackPage />));
    const plan = SUBSCRIPTION_PLANS.sms_and_chat;

    expect(html).toContain(`SMS + Web Chat is $${plan.price}/month`);
    expect(html).toContain(`${plan.includedSmsParts.toLocaleString("en-US")} included SMS parts`);
    expect(html).toContain(`$${SETUP_FEE_CENTS / 100} one-time setup fee`);
    expect(String(metadata.description)).toContain(`$${plan.price}/month`);
  });

  it("links to signup, the setup-fee explainer, and the sibling feature pages", () => {
    const html = renderToStaticMarkup(<MissedCallTextBackPage />);

    expect(html).toContain('href="/signup"');
    expect(html).toContain('href="/support/setup-fee"');
    expect(html).toContain('href="/ai-chatbot-for-small-business"');
    expect(html).toContain('href="/ai-receptionist-for-small-business"');
    expect(html).toContain('href="/#pricing"');
    expect(html).toContain('id="how-it-works"');
  });

  it("does not promise what the product does not do", () => {
    const html = decode(renderToStaticMarkup(<MissedCallTextBackPage />)).toLowerCase();

    for (const claim of ["every missed call gets", "instantly", "within seconds", "guarantee", "never miss"]) {
      expect(html).not.toContain(claim);
    }
  });
});
