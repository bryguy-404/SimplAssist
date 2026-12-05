import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdminUser: vi.fn(),
  from: vi.fn(),
  limit: vi.fn(),
  returns: vi.fn(),
}));

vi.mock("@/lib/admin/auth", () => ({
  requireAdminUser: mocks.requireAdminUser,
}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: mocks.from },
}));
vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
vi.mock("./GiftCodeSender", () => ({
  GiftCodeSender: () => <div data-testid="gift-code-sender" />,
}));

import AdminGiftCodesPage from "./page";

function sends(count: number) {
  return Array.from({ length: count }, (_unused, index) => ({
    id: `send-${index + 1}`,
    created_at: "2026-11-25T12:00:00.000Z",
    recipient_email: `person-${index + 1}@example.test`,
    recipient_first_name: null,
    code: `GIFT${index + 1}`,
    offer_summary: "One month free",
    sent_by_email: "staff@example.test",
    status: "sent" as const,
    sent_at: "2026-11-25T12:00:05.000Z",
  }));
}

function installLog(result: { data: unknown; error: unknown }) {
  const query = {
    select: vi.fn(),
    order: vi.fn(),
    limit: mocks.limit,
    returns: mocks.returns,
  };
  query.select.mockReturnValue(query);
  query.order.mockReturnValue(query);
  mocks.limit.mockReturnValue(query);
  mocks.returns.mockResolvedValue(result);
  mocks.from.mockReturnValue(query);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAdminUser.mockResolvedValue({ id: "admin-1", email: null });
  installLog({ data: [], error: null });
});

describe("AdminGiftCodesPage", () => {
  it("authenticates before reading the send log", async () => {
    const html = renderToStaticMarkup(await AdminGiftCodesPage());

    expect(mocks.requireAdminUser).toHaveBeenCalledOnce();
    expect(mocks.requireAdminUser.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.from.mock.invocationCallOrder[0],
    );
    expect(mocks.from).toHaveBeenCalledWith("gift_code_sends");
    expect(html).toContain("No gift codes sent yet.");
  });

  it("reads one row past the visible limit so a capped list can be detected", async () => {
    await AdminGiftCodesPage();

    expect(mocks.limit).toHaveBeenCalledWith(101);
  });

  it("shows a complete log without a capped-list notice", async () => {
    installLog({ data: sends(100), error: null });

    const html = renderToStaticMarkup(await AdminGiftCodesPage());

    expect(html).toContain("person-100@example.test");
    expect(html).toContain("Newest first");
    expect(html).not.toContain("Older sends are not listed here");
  });

  it("tells staff when older sends exist that the page does not list", async () => {
    installLog({ data: sends(101), error: null });

    const html = renderToStaticMarkup(await AdminGiftCodesPage());

    expect(html).toContain(
      "Showing the newest 100 only. Older sends are not listed here.",
    );
    expect(html).toContain("person-100@example.test");
    expect(html).not.toContain("person-101@example.test");
  });

  it("says the log could not be loaded instead of showing an empty one", async () => {
    installLog({ data: null, error: { message: "relation does not exist" } });

    const html = renderToStaticMarkup(await AdminGiftCodesPage());

    expect(html).toContain("The send log could not be loaded.");
    expect(html).not.toContain("No gift codes sent yet.");
  });
});
