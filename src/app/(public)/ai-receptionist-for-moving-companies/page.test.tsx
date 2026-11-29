import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/script", () => ({ default: () => null }));

import { SETUP_FEE_CENTS, SUBSCRIPTION_PLANS } from "@/lib/stripe/config";
import sitemap from "../../sitemap";
import MovingCompaniesPage, { metadata } from "./page";

function decode(html: string): string {
  return html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

describe("moving companies landing page", () => {
  it("has a self-referencing canonical, matching schema, one H1, and a sitemap entry", () => {
    const html = renderToStaticMarkup(<MovingCompaniesPage />);
    const canonical = metadata.alternates?.canonical;

    expect(canonical).toBe("https://simplassist.com/ai-receptionist-for-moving-companies");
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

  it("publishes its questions as FAQ schema that matches the visible answers", () => {
    const html = renderToStaticMarkup(<MovingCompaniesPage />);
    const schemas = Array.from(
      html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g),
    ).map((match) => JSON.parse(match[1]));
    const faq = schemas.find((schema) => schema["@type"] === "FAQPage");
    const visible = decode(html.replace(/<script[\s\S]*?<\/script>/g, ""));

    expect(faq.mainEntity).toHaveLength(8);
    for (const entry of faq.mainEntity) {
      expect(visible).toContain(entry.name);
      expect(visible).toContain(entry.acceptedAnswer.text);
    }
  });

  it("states plan pricing and the setup fee from the plan configuration", () => {
    const html = decode(renderToStaticMarkup(<MovingCompaniesPage />));
    const sms = SUBSCRIPTION_PLANS.sms_and_chat;
    const full = SUBSCRIPTION_PLANS.full;

    expect(html).toContain(`SMS + Web Chat is $${sms.price}/month`);
    expect(html).toContain(`Full Suite is $${full.price}/month`);
    expect(html).toContain(`${full.includedVoiceMinutes} voice minutes per billing month`);
    expect(html).toContain(`one-time $${SETUP_FEE_CENTS / 100} setup fee`);
    expect(String(metadata.description)).toContain(`$${sms.price}/month`);
  });

  it("is honest about what a mover still has to do", () => {
    const html = decode(renderToStaticMarkup(<MovingCompaniesPage />));

    expect(html).toContain("It does not calculate estimates, take an inventory, or issue binding quotes.");
    expect(html).toContain("A calendar appointment does not reserve a move date, a crew, or a truck.");
    expect(html).toContain("SimplAssist does not read or update SmartMoving, Supermove, MoveitPro");
    expect(html).toContain("it does not transfer live calls, dispatch crews, or promise an urgent response");
    expect(html).toContain("This is a written example for a fictional moving company.");
  });

  it("links to the demo, pricing, and the sibling feature pages", () => {
    const html = renderToStaticMarkup(<MovingCompaniesPage />);

    expect(html).toContain('href="/ai-receptionist-for-small-business#voice-demo"');
    expect(html).toContain('href="/ai-receptionist-for-small-business"');
    expect(html).toContain('href="/missed-call-text-back"');
    expect(html).toContain('href="/ai-chatbot-for-small-business"');
    expect(html).toContain('href="/pricing"');
    expect(html).toContain('id="quote-example"');
  });

  it("does not promise what the product does not do", () => {
    const html = decode(renderToStaticMarkup(<MovingCompaniesPage />)).toLowerCase();

    for (const claim of ["every missed call gets", "instantly", "within seconds", "guarantee", "never miss", "24/7"]) {
      expect(html).not.toContain(claim);
    }
  });
});
