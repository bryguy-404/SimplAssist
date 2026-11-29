import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/script", () => ({ default: () => null }));

import { SETUP_FEE_CENTS, SUBSCRIPTION_PLANS } from "@/lib/stripe/config";
import sitemap from "../../sitemap";
import ElectriciansPage, { metadata } from "./page";

function decode(html: string): string {
  return html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

describe("electricians landing page", () => {
  it("has a self-referencing canonical, matching schema, one H1, and a sitemap entry", () => {
    const html = renderToStaticMarkup(<ElectriciansPage />);
    const canonical = metadata.alternates?.canonical;

    expect(canonical).toBe("https://simplassist.com/ai-receptionist-for-electricians");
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
    const html = renderToStaticMarkup(<ElectriciansPage />);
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
    const html = decode(renderToStaticMarkup(<ElectriciansPage />));
    const sms = SUBSCRIPTION_PLANS.sms_and_chat;
    const full = SUBSCRIPTION_PLANS.full;

    expect(html).toContain(`SMS + Web Chat is $${sms.price}/month`);
    expect(html).toContain(`Full Suite is $${full.price}/month`);
    expect(html).toContain(`${full.includedVoiceMinutes} voice minutes per billing month`);
    expect(html).toContain(`one-time $${SETUP_FEE_CENTS / 100} setup fee`);
    expect(String(metadata.description)).toContain(`$${sms.price}/month`);
  });

  it("keeps diagnosis, safety, and emergencies with the electrician", () => {
    const html = decode(renderToStaticMarkup(<ElectriciansPage />));

    expect(html).toContain("SimplAssist does not diagnose electrical problems or judge whether a situation is safe.");
    expect(html).toContain("it does not dispatch electricians, transfer live calls, or promise an urgent response");
    expect(html).toContain("Do not use AI call intake as an emergency response service.");
    expect(html).toContain("do not rely on SimplAssist as an emergency line");
    expect(html).toContain("It does not read or update ServiceTitan, Housecall Pro, Jobber");
    expect(html).toContain("This is a written example for a fictional electrical contractor.");
  });

  it("links to the demo, pricing, and the sibling feature pages", () => {
    const html = renderToStaticMarkup(<ElectriciansPage />);

    expect(html).toContain('href="/ai-receptionist-for-small-business#voice-demo"');
    expect(html).toContain('href="/ai-receptionist-for-small-business"');
    expect(html).toContain('href="/missed-call-text-back"');
    expect(html).toContain('href="/ai-chatbot-for-small-business"');
    expect(html).toContain('href="/pricing"');
    expect(html).toContain('id="service-example"');
  });

  it("does not promise what the product does not do", () => {
    const html = decode(renderToStaticMarkup(<ElectriciansPage />)).toLowerCase();

    for (const claim of ["every missed call gets", "instantly", "within seconds", "guarantee", "never miss", "24/7", "emergency service"]) {
      expect(html).not.toContain(claim);
    }
  });
});
