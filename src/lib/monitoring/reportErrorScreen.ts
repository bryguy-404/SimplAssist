/**
 * Browser side of error monitoring: tells the server that this visitor was
 * shown a "Something went wrong" screen. Sends only the framework's short
 * reference code and the page path (no query string, no error text), and
 * never throws or blocks the screen.
 */
export function reportErrorScreen(digest: string | undefined): void {
  try {
    if (typeof window === "undefined") return;
    const body = JSON.stringify({
      ...(digest ? { digest } : {}),
      path: window.location.pathname.slice(0, 200),
    });
    void fetch("/api/monitoring/client-error", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    // Monitoring is optional.
  }
}
