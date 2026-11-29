import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/script", () => ({ default: () => null }));

import { comparisonGroups } from "@/lib/billing/publicPlanCatalog";
import { SETUP_FEE_CENTS, SUBSCRIPTION_PLANS } from "@/lib/stripe/config";
import sitemap from "../../sitemap";
import PricingPage, { generateMetadata } from "./page";

afterEach(() => vi.unstubAllEnvs());

function decode(html: string): string {
  return html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function planCards(html: string): string[] {
  return Array.from(html.matchAll(/data-plan-card="([a-z_]+)"/g)).map((match) => match[1]);
}

describe("pricing page", () => {
  it("has a self-referencing canonical, matching schema, one H1, and a sitemap entry", () => {
    const metadata = generateMetadata();
    const html = renderToStaticMarkup(<PricingPage />);
    const canonical = metadata.alternates?.canonical;

    expect(canonical).toBe("https://simplassist.com/pricing");
    expect(metadata.openGraph).toMatchObject({ url: canonical });
    expect(sitemap().some((entry) => entry.url === canonical)).toBe(true);
    expect(String(metadata.title).length).toBeLessThanOrEqual(60);
    expect(String(metadata.description).length).toBeLessThanOrEqual(160);
    expect(html.match(/<h1\b/g)).toHaveLength(1);

    const schema = JSON.parse(
      html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1],
    );
    expect(schema["@graph"][0].url).toBe(canonical);
  });

  it("offers the same plans as the homepage and never the unlisted SMS Only plan", () => {
    vi.stubEnv("CHAT_ONLY_DIRECT_SALES_ENABLED", "0");
    vi.stubEnv("STRIPE_PRICE_CHAT_ONLY", "");
    expect(planCards(renderToStaticMarkup(<PricingPage />))).toEqual(["sms_and_chat", "full"]);
    expect(String(generateMetadata().description)).toContain(
      `$${SUBSCRIPTION_PLANS.sms_and_chat.price}/month`,
    );

    vi.stubEnv("CHAT_ONLY_DIRECT_SALES_ENABLED", "1");
    vi.stubEnv("STRIPE_PRICE_CHAT_ONLY", "price_live_chat_only");
    const html = renderToStaticMarkup(<PricingPage />);
    expect(planCards(html)).toEqual(["chat_only", "sms_and_chat", "full"]);
    expect(html).not.toContain('data-comparison-plan="sms_only"');
    expect(String(generateMetadata().description)).toContain(
      `$${SUBSCRIPTION_PLANS.chat_only.price}/month`,
    );
  });

  it("shows every comparison row with prices and fees from the plan configuration", () => {
    const html = decode(renderToStaticMarkup(<PricingPage />));

    for (const group of comparisonGroups) {
      for (const row of group.rows) {
        expect(html).toContain(`data-comparison-feature="${row.feature}"`);
      }
    }
    expect(html).toContain(`$${SUBSCRIPTION_PLANS.sms_and_chat.price}`);
    expect(html).toContain(`$${SUBSCRIPTION_PLANS.full.price}`);
    expect(html).toContain(`$${SETUP_FEE_CENTS / 100}, once per business`);
    expect(html).toContain(`${SUBSCRIPTION_PLANS.full.includedVoiceMinutes} voice minutes per billing month`);
  });

  it("links to signup, the setup-fee explainer, and each feature page", () => {
    const html = renderToStaticMarkup(<PricingPage />);

    expect(html).toContain('href="/signup"');
    expect(html).toContain('href="/support/setup-fee"');
    expect(html).toContain('href="/missed-call-text-back"');
    expect(html).toContain('href="/ai-chatbot-for-small-business"');
    expect(html).toContain('href="/ai-receptionist-for-small-business"');
  });

  it("does not describe billing the product does not do", () => {
    const html = decode(renderToStaticMarkup(<PricingPage />)).toLowerCase();

    for (const claim of ["free trial", "money-back", "unlimited", "per-minute overage", "cheapest"]) {
      expect(html).not.toContain(claim);
    }
  });
});
