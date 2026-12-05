import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type RouteInventory = {
  path: string;
  methods: Array<"GET" | "POST" | "PATCH" | "DELETE">;
  /**
   * For a route whose handler awaits nothing itself and only returns a shared
   * helper's result: the helper that must run the gate before anything else.
   */
  delegatesTo?: { module: string; path: string; fn: string };
};

const REQUIRED_ROUTES: RouteInventory[] = [
  { path: "./account/route.ts", methods: ["DELETE"] },
  { path: "./account/reactivate/route.ts", methods: ["POST"] },
  { path: "./billing/checkout/route.ts", methods: ["POST"] },
  { path: "./billing/finalize/route.ts", methods: ["POST"] },
  { path: "./billing/portal/route.ts", methods: ["POST"] },
  { path: "./booking-requests/[id]/handle/route.ts", methods: ["POST"] },
  {
    path: "./calendar/events/route.ts",
    methods: ["GET", "POST", "PATCH", "DELETE"],
  },
  { path: "./conversations/route.ts", methods: ["GET"] },
  {
    path: "./conversations/route.ts",
    methods: ["DELETE"],
    delegatesTo: {
      module: "@/lib/conversations/delete.server",
      path: "../../lib/conversations/delete.server.ts",
      fn: "deleteConversationsFromRequest",
    },
  },
  {
    path: "./conversations/[id]/route.ts",
    methods: ["DELETE"],
    delegatesTo: {
      module: "@/lib/conversations/delete.server",
      path: "../../lib/conversations/delete.server.ts",
      fn: "deleteConversations",
    },
  },
  { path: "./conversations/[id]/bookings/route.ts", methods: ["GET"] },
  { path: "./conversations/[id]/keep/route.ts", methods: ["PATCH"] },
  { path: "./conversations/[id]/spam/route.ts", methods: ["PATCH"] },
  { path: "./conversations/[id]/voice/route.ts", methods: ["GET"] },
  { path: "./conversations/[id]/voice/transcript/route.ts", methods: ["GET"] },
  { path: "./google/auth/route.ts", methods: ["GET"] },
  { path: "./google/complete/route.ts", methods: ["GET"] },
  { path: "./google/disconnect/route.ts", methods: ["POST"] },
  { path: "./messaging/numbers/purchase/route.ts", methods: ["POST"] },
  { path: "./messaging/numbers/search/route.ts", methods: ["GET"] },
  { path: "./messaging/send/route.ts", methods: ["POST"] },
  { path: "./onboarding/brand-verification/route.ts", methods: ["POST"] },
  { path: "./onboarding/business-info/route.ts", methods: ["POST"] },
  { path: "./onboarding/refresh-status/route.ts", methods: ["POST"] },
  { path: "./onboarding/retry-registration/route.ts", methods: ["POST"] },
  { path: "./onboarding/sms-use-case/route.ts", methods: ["POST"] },
  { path: "./onboarding/state/route.ts", methods: ["GET"] },
  { path: "./onboarding/submit-registration/route.ts", methods: ["POST"] },
  { path: "./scrape/route.ts", methods: ["POST"] },
  { path: "./settings/call-forwarding/route.ts", methods: ["POST"] },
  { path: "./settings/call-forwarding/nudge/route.ts", methods: ["POST"] },
  { path: "./settings/call-screening/route.ts", methods: ["GET", "PATCH"] },
  { path: "./settings/business-info/route.ts", methods: ["POST"] },
  { path: "./settings/compliance/route.ts", methods: ["POST"] },
  { path: "./settings/goal/route.ts", methods: ["POST"] },
  { path: "./website-scans/route.ts", methods: ["POST"] },
  { path: "./website-scans/current/route.ts", methods: ["GET"] },
  { path: "./website-scans/[scanId]/route.ts", methods: ["GET"] },
  { path: "./website-scans/[scanId]/review/route.ts", methods: ["PATCH"] },
  { path: "./website-scans/[scanId]/publish/route.ts", methods: ["POST"] },
  { path: "./website-scans/[scanId]/cancel/route.ts", methods: ["POST"] },
  { path: "./website-scans/[scanId]/retry/route.ts", methods: ["POST"] },
  { path: "./widget/logo/route.ts", methods: ["POST"] },
  { path: "./widget/preview-config/route.ts", methods: ["GET"] },
];

function routeSource(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

const WRAPPER_IMPORT =
  'import { withErrorReporting } from "@/lib/monitoring/withErrorReporting";';

const NEXT_HANDLER =
  /^(?:export async function |async function handle[A-Z][a-z]+\(|export const (?:GET|POST|PUT|PATCH|DELETE) = )/m;

function handlerSource(source: string, method: string): string {
  let marker = `export async function ${method}(`;
  let start = source.indexOf(marker);
  if (start === -1) {
    // A route wrapped for error reporting keeps its body in `handleMethod`
    // and exports `const METHOD = withErrorReporting("...", handleMethod)`.
    // The wrapper only observes the result, so the gate is still checked on
    // the body, and only when the export really is that body.
    const name = `handle${method[0]}${method.slice(1).toLowerCase()}`;
    const exported = new RegExp(
      `^export const ${method} = withErrorReporting\\("[^"]+", ${name}\\);$`,
      "m",
    );
    if (!exported.test(source)) return "";
    // It must be the real wrapper, imported under its own name.
    if (!source.includes(WRAPPER_IMPORT)) return "";
    marker = `async function ${name}(`;
    start = source.search(new RegExp(`^async function ${name}\\(`, "m"));
    if (start === -1) return "";
  }

  const rest = source.slice(start + marker.length);
  const nextHandler = rest.search(NEXT_HANDLER);
  return source.slice(
    start,
    nextHandler === -1 ? undefined : start + marker.length + nextHandler,
  );
}

describe("error-reporting wrapper used by gated routes", () => {
  const wrapper = readFileSync(
    new URL("../../lib/monitoring/withErrorReporting.ts", import.meta.url),
    "utf8",
  );

  it("does no awaited work of its own before the route's handler runs", () => {
    // Wrapped routes are checked on their handler body, which is only sound
    // while the wrapper itself awaits nothing ahead of the handler (and so
    // ahead of the access gate).
    const firstAwait = wrapper.indexOf("await ");
    expect(firstAwait).toBeGreaterThan(-1);
    expect(wrapper.slice(firstAwait)).toMatch(/^await handler\(\.\.\.args\)/);
    expect(wrapper.match(/await /g)).toHaveLength(1);
  });

  it("refuses a look-alike wrapper", () => {
    const body =
      'async function handlePost() {\n  await requireWorkspaceRouteAccess();\n}\n' +
      'export const POST = withErrorReporting("x", handlePost);\n';
    expect(handlerSource(`${WRAPPER_IMPORT}\n${body}`, "POST")).toContain("handlePost");
    expect(
      handlerSource(`import { withAudit as withErrorReporting } from "@/lib/audit";\n${body}`, "POST"),
    ).toBe("");
    expect(
      handlerSource(`async function withErrorReporting() {}\n${body}`, "POST"),
    ).toBe("");
  });
});

describe("authenticated API workspace-access inventory", () => {
  for (const route of REQUIRED_ROUTES) {
    for (const method of route.methods) {
      it(`${method} ${route.path} gates before every other awaited operation`, () => {
        const source = routeSource(route.path);
        let handler = handlerSource(source, method);
        expect(handler).not.toBe("");

        if (route.delegatesTo) {
          // The route may not do any awaited work of its own before handing
          // off; the gate is then checked inside the shared helper instead.
          const { module, path, fn } = route.delegatesTo;
          expect(source).toContain(`import { ${fn} } from "${module}";`);
          expect(handler).not.toContain("await ");
          expect(handler).toContain(`return ${fn}(`);
          handler = handlerSource(routeSource(path), fn);
          expect(handler).not.toBe("");
        }

        const gate = handler.search(/await require(?:Fresh)?WorkspaceRouteAccess\(\)/);
        expect(gate).toBeGreaterThan(-1);
        expect(gate).toBe(handler.indexOf("await "));
      });
    }
  }

  it("gates only widget config PATCH while GET and OPTIONS remain public", () => {
    const source = routeSource("./widget/config/route.ts");
    const patch = handlerSource(source, "PATCH");

    expect(patch.indexOf("await requireWorkspaceRouteAccess()")).toBe(
      patch.indexOf("await "),
    );
    expect(handlerSource(source, "GET")).not.toContain(
      "requireWorkspaceRouteAccess",
    );
    expect(handlerSource(source, "OPTIONS")).not.toContain(
      "requireWorkspaceRouteAccess",
    );
  });

  it("keeps live widget and provider/auth callback routes exempt", () => {
    for (const path of [
      "./widget/lead/route.ts",
      "./stripe/webhook/route.ts",
      "./messaging/webhook/route.ts",
      "./messaging/registration/status/route.ts",
      "./messaging/voice/route.ts",
      "./auth/callback/route.ts",
      "./google/callback/route.ts",
    ]) {
      expect(routeSource(path)).not.toContain("requireWorkspaceRouteAccess");
    }
  });

  it("keeps live widget chat public while authenticating preview chat", () => {
    const route = routeSource("./widget/chat/route.ts");
    const behavioralTests = routeSource("./widget/routes.test.ts");
    const previewFlag = route.indexOf("const verifiedPreview = preview === true");
    const previewGuard = route.indexOf("if (verifiedPreview)", previewFlag);
    const previewGate = route.indexOf(
      "await requireWorkspaceRouteAccess()",
      previewGuard,
    );
    const firstWidgetRead = route.indexOf('.from("widget_configs")');

    expect(previewFlag).toBeGreaterThan(-1);
    expect(previewGuard).toBeGreaterThan(previewFlag);
    expect(previewGate).toBeGreaterThan(previewGuard);
    expect(firstWidgetRead).toBeGreaterThan(previewGate);
    expect(behavioralTests).toContain(
      'it("serves an unauthenticated non-preview chat request without requiring workspace access"',
    );
    expect(behavioralTests).toContain(
      '"rejects an unverified preview with workspace %i before any chat read or AI work"',
    );
    expect(behavioralTests).toContain(
      'it("rejects a same-session preview marker for another workspace business before AI"',
    );
  });

  it("keeps live widget end public while authenticating preview end", () => {
    const route = routeSource("./widget/end/route.ts");
    const behavioralTests = routeSource("./widget/routes.test.ts");
    const previewFlag = route.indexOf("const verifiedPreview = preview === true");
    const previewGuard = route.indexOf("if (verifiedPreview)", previewFlag);
    const previewGate = route.indexOf(
      "await requireWorkspaceRouteAccess()",
      previewGuard,
    );
    const firstWidgetRead = route.indexOf('.from("widget_configs")');

    expect(previewFlag).toBeGreaterThan(-1);
    expect(previewGuard).toBeGreaterThan(previewFlag);
    expect(previewGate).toBeGreaterThan(previewGuard);
    expect(firstWidgetRead).toBeGreaterThan(previewGate);
    expect(behavioralTests).toContain(
      'it("requires the widget token on end-session before conversation reads"',
    );
    expect(behavioralTests).toContain(
      'it("allows authenticated same-business preview end without a public token"',
    );
  });

  it("protects the sessionless Google callback with exact canonical Host and atomic attempt staging", () => {
    const callback = handlerSource(
      routeSource("./google/callback/route.ts"),
      "GET",
    );
    const exactHost = callback.indexOf(
      'isExactCanonicalGoogleCallbackHost(request.headers.get("host"))',
    );
    const stage = callback.indexOf("await stageGoogleCalendarOAuthHandoff(");

    expect(exactHost).toBeGreaterThan(-1);
    expect(stage).toBeGreaterThan(exactHost);
    expect(stage).toBe(callback.indexOf("await "));
    expect(callback).not.toContain("supabaseAdmin");
    expect(callback).not.toContain(".rpc(");
  });

  it("uses optional workspace attribution for support tickets", () => {
    const source = routeSource("./support/route.ts");
    const optionalAccess = source.indexOf(
      "await getOptionalWorkspaceRouteAccess()",
    );
    const businessAttachment = source.indexOf('.from("businesses")');

    expect(optionalAccess).toBeGreaterThan(-1);
    expect(businessAttachment).toBeGreaterThan(optionalAccess);
  });
});
