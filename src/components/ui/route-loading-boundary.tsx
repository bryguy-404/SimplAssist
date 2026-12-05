"use client";

import { Suspense, type ReactNode } from "react";
import { useSelectedLayoutSegment } from "next/navigation";

/**
 * Top-level folders whose pages must arrive as complete, plain HTML.
 * `null` is the homepage itself.
 */
const PLAIN_HTML_SEGMENTS: ReadonlySet<string | null> = new Set([null, "(public)"]);

/**
 * Shows the loading placeholder while a private page (dashboard, sign-in,
 * onboarding, admin, …) loads. This replaces the old root `loading.tsx`.
 *
 * Public pages are deliberately left out. With React 19 a page inside a
 * loading placeholder is sent hidden and swapped in by a script, so its raw
 * HTML would show only "Loading…". Carrier reviewers, search engines and our
 * own compliance-page check read the raw HTML of the marketing, legal and
 * per-business pages, so those must stay outside any placeholder.
 */
export function RouteLoadingBoundary({
  fallback,
  children,
}: {
  fallback: ReactNode;
  children: ReactNode;
}) {
  const segment = useSelectedLayoutSegment();
  if (PLAIN_HTML_SEGMENTS.has(segment)) return <>{children}</>;
  // Keyed like Next.js's own loading placeholder: moving to another top-level
  // section shows the placeholder again instead of holding the old page.
  return (
    <Suspense key={segment} fallback={fallback}>
      {children}
    </Suspense>
  );
}
