import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/script", () => ({ default: () => null }));

import { MarketingFooter, MarketingHeader } from "./navigation";

describe("marketing navigation", () => {
  it("sends the header Pricing link to the pricing page, not the homepage section", () => {
    const html = renderToStaticMarkup(<MarketingHeader />);

    expect(html).toMatch(/<a[^>]*href="\/pricing"[^>]*>Pricing<\/a>/);
    expect(html).not.toContain('href="/#pricing"');
  });

  it("keeps the footer Pricing link on the pricing page", () => {
    const html = renderToStaticMarkup(<MarketingFooter />);

    expect(html).toMatch(/<a[^>]*href="\/pricing"[^>]*>Pricing<\/a>/);
  });
});
