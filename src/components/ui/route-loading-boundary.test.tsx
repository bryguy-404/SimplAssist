import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ segment: null as string | null }));

vi.mock("next/navigation", () => ({
  useSelectedLayoutSegment: () => mocks.segment,
}));

import { RouteLoadingBoundary } from "./route-loading-boundary";

function Suspends(): never {
  throw new Promise(() => {});
}

function render(children: React.ReactNode) {
  return renderToStaticMarkup(
    <RouteLoadingBoundary fallback={<p>Loading…</p>}>{children}</RouteLoadingBoundary>
  );
}

describe("RouteLoadingBoundary", () => {
  beforeEach(() => {
    mocks.segment = null;
  });

  it.each([null, "(public)"])(
    "puts no placeholder around public pages (segment %s), so their HTML stays plain",
    (segment) => {
      mocks.segment = segment;

      expect(render(<main>Page</main>)).toBe("<main>Page</main>");
    }
  );

  it.each(["(dashboard)", "(auth)", "(onboarding)", "(account)", "admin", "demo", "widget"])(
    "shows the placeholder while a private page (segment %s) is still loading",
    (segment) => {
      mocks.segment = segment;

      expect(render(<Suspends />)).toContain("<p>Loading…</p>");
      expect(render(<main>Page</main>)).toContain("<main>Page</main>");
    }
  );
});
