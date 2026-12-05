"use client";

import { useEffect } from "react";

import { reportErrorScreen } from "@/lib/monitoring/reportErrorScreen";

/**
 * Last-resort screen for a failure in the root layout itself, where the
 * normal error screen (and the site's styles) may not be available. Kept
 * deliberately plain and self-contained.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    reportErrorScreen(error.digest);
  }, [error.digest]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 16,
          fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
          background: "#f9fafb",
          color: "#0f172a",
        }}
      >
        <div style={{ textAlign: "center", maxWidth: 420 }}>
          <h1 style={{ fontSize: 24, margin: "0 0 8px" }}>Something went wrong</h1>
          <p style={{ color: "#475569", margin: "0 0 24px" }}>
            An unexpected error occurred. Please try again.
          </p>
          <button
            onClick={reset}
            style={{
              padding: "10px 20px",
              fontSize: 16,
              fontWeight: 500,
              color: "#ffffff",
              background: "#0f172a",
              border: 0,
              borderRadius: 8,
              cursor: "pointer",
            }}
          >
            Try again
          </button>
        </div>
      </body>
    </html>
  );
}
