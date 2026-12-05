import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));

import GoogleCalendarConnect from "./GoogleCalendarConnect";

describe("GoogleCalendarConnect", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders the OAuth connect control for every resolved workspace", () => {
    const html = renderToStaticMarkup(
      <GoogleCalendarConnect
        businessId="business-1"
        connectedEmail={null}
      />
    );

    expect(html).toContain("Connect Google Calendar");
  });

  it("keeps existing connection data and disconnect available", () => {
    const html = renderToStaticMarkup(
      <GoogleCalendarConnect
        businessId="business-1"
        connectedEmail={null}
        isConnected
      />
    );

    expect(html).toContain("Connected");
    expect(html).toContain("Disconnect");
    expect(html).not.toContain("Connect Google Calendar");
    expect(html).not.toContain("Needs reconnecting");
  });

  it("does not claim a rejected connection is connected, and offers a reconnect", () => {
    const html = renderToStaticMarkup(
      <GoogleCalendarConnect
        businessId="business-1"
        connectedEmail="owner@example.test"
        isConnected
        needsReconnect
      />
    );

    expect(html).toContain("Needs reconnecting");
    expect(html).toContain("owner@example.test");
    expect(html).toContain("Reconnect Google Calendar");
    expect(html).toContain("same Google account");
    expect(html).toContain("Disconnect");
    expect(html).not.toContain(">Connected<");
    expect(html).not.toContain("bg-green-500");
  });

  it("explains a rejected connection without a reconnect button when the plan cannot connect", () => {
    const html = renderToStaticMarkup(
      <GoogleCalendarConnect
        businessId="business-1"
        connectedEmail="owner@example.test"
        isConnected
        canConnect={false}
        needsReconnect
      />
    );

    expect(html).toContain("Needs reconnecting");
    expect(html).not.toContain("Reconnect Google Calendar");
    expect(html).toContain("Disconnect");
  });

  it("ignores a reconnect flag when nothing is connected", () => {
    const html = renderToStaticMarkup(
      <GoogleCalendarConnect
        businessId="business-1"
        connectedEmail={null}
        needsReconnect
      />
    );

    expect(html).toContain("Connect Google Calendar");
    expect(html).not.toContain("Needs reconnecting");
  });
});
