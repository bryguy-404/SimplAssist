import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
const mocks = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn(), retrieve: vi.fn(), update: vi.fn(), price: vi.fn(),
  invoice: vi.fn(), preview: vi.fn(), customer: vi.fn(), createCheckout: vi.fn(), retrieveCheckout: vi.fn(),
  createSchedule: vi.fn(), retrieveSchedule: vi.fn(), updateSchedule: vi.fn(), releaseSchedule: vi.fn(), sync: vi.fn(), available: vi.fn(),
  expireCheckout: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: { from: mocks.from, rpc: mocks.rpc } }));
vi.mock("@/lib/billing/planAvailability", () => ({ isPlanAvailable: mocks.available }));
vi.mock("./subscriptionSync", () => ({ syncStripeSubscription: mocks.sync }));
vi.mock("./client", () => ({ stripe: { subscriptions: { retrieve: mocks.retrieve, update: mocks.update },
  prices: { retrieve: mocks.price }, invoices: { retrieve: mocks.invoice, createPreview: mocks.preview },
  customers: { create: mocks.customer }, checkout: { sessions: { create: mocks.createCheckout, retrieve: mocks.retrieveCheckout, expire: mocks.expireCheckout } },
  subscriptionSchedules: { create: mocks.createSchedule, retrieve: mocks.retrieveSchedule, update: mocks.updateSchedule, release: mocks.releaseSchedule } } }));
import { confirmSmsPlanChange, createSmsCheckout, previewSmsPlanChange, smsSubscriptionFingerprint, synchronizeSmsBillingOperation,
  preserveSmsSchedulePhase, readSmsBillingChange, bindSmsCheckoutSession, cancelSmsBillingOperation,
  finishSmsDowngrade, releaseFinishedSmsDowngradeSchedule,
  type SmsBillingOperation } from "./smsBilling.server";
const business = "10000000-0000-4000-8000-000000000001", ownerId = "20000000-0000-4000-8000-000000000002", operationId = "30000000-0000-4000-8000-000000000003";
const now = Date.parse("2026-09-17T12:00:00.000Z") / 1000, start = now - 15 * 86400, end = now + 15 * 86400;
let sub: Stripe.Subscription, current: Record<string, unknown> | null, op: SmsBillingOperation | null;
let businessRow: Record<string, unknown>;
const approvedPrice = (plan = "full") => ({ id: `price_${plan}`, active: true, type: "recurring", currency: "usd", unit_amount: plan === "full" ? 6500 : plan === "sms_and_chat" ? 4500 : 2500,
  recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } });
function invoice(overrides = {}) { return { id: "in_upgrade", created: now, customer: "cus_owner", livemode: false, status: "paid", currency: "usd",
  billing_reason: "subscription_update", parent: { subscription_details: { subscription: "sub_owner" } },
  status_transitions: { paid_at: now }, amount_due: 1000, total: 1000, lines: { data: [] }, ...overrides }; }
function fixtureOperation(overrides: Partial<SmsBillingOperation> = {}): SmsBillingOperation {
  return { id: operationId, business_id: business, owner_id: ownerId, kind: "upgrade", state: "prepared", target_plan: "full", target_price_id: "price_full",
    expected_subscription_id: "sub_owner", expected_customer_id: "cus_owner", stripe_customer_id: "cus_owner", stripe_subscription_id: null,
    stripe_item_id: "si_owner", checkout_session_id: null, invoice_id: null, schedule_id: null, source_fingerprint: smsSubscriptionFingerprint(sub),
    source_plan: "sms_and_chat", source_period_start: new Date(start * 1000).toISOString(), source_period_end: new Date(end * 1000).toISOString(),
    proration_at: new Date(now * 1000).toISOString(), payment_effective_at: null, payment_verified_at: null, setup_fee_price_id: null,
    quote: { amountDueCents: 1000, currency: "usd", monthlyPriceCents: 6500, voiceSeconds: 3000 }, created_at: new Date(now * 1000).toISOString(),
    expires_at: new Date((now + 600) * 1000).toISOString(), confirmed_at: null, applied_at: null, ...overrides };
}
beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers(); vi.setSystemTime(now * 1000);
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fixture"); vi.stubEnv("STRIPE_PRICE_FULL", "price_full");
  vi.stubEnv("STRIPE_PRICE_SMS_AND_CHAT", "price_sms_and_chat"); vi.stubEnv("STRIPE_PRICE_SMS_ONLY", "price_sms_only");
  sub = { id: "sub_owner", customer: "cus_owner", metadata: { business_id: business }, livemode: false, status: "active", cancel_at_period_end: false,
    schedule: null, pending_update: null, collection_method: "charge_automatically", discounts: [], latest_invoice: "in_upgrade",
    items: { has_more: false, data: [{ id: "si_owner", quantity: 1, price: approvedPrice("sms_and_chat"), current_period_start: start, current_period_end: end }] } } as unknown as Stripe.Subscription;
  current = { business_id: business, stripe_subscription_id: sub.id, stripe_customer_id: "cus_owner", plan: "sms_and_chat", status: "active" };
  op = null;
  businessRow = { owner_id: ownerId, billing_mode: "stripe", partner_id: null, partner_plan: null, deleted_at: null, operations_suspended_at: null };
  mocks.available.mockReturnValue(true); mocks.retrieve.mockImplementation(async () => sub);
  mocks.price.mockImplementation(async (price: string) => approvedPrice(price.replace("price_", "")));
  mocks.preview.mockResolvedValue({ amount_due: 1000, currency: "usd" }); mocks.invoice.mockImplementation(async () => invoice());
  mocks.from.mockImplementation((table: string) => {
    const chain = { select: vi.fn(), eq: vi.fn(), maybeSingle: vi.fn(), order: vi.fn(), limit: vi.fn() };
    for (const name of ["select", "eq", "order", "limit"] as const) chain[name].mockReturnValue(chain);
    chain.maybeSingle.mockImplementation(async () => ({ error: null, data: table === "businesses" ? businessRow : table === "subscriptions" ? current : op }));
    return chain;
  });
  mocks.rpc.mockImplementation(async (name: string, args: { p_request?: Partial<SmsBillingOperation>; p_details?: Partial<SmsBillingOperation>;
    p_snapshot?: { subscription_id: string; plan: string }; p_payment?: { paid_at: string } }) => {
    if (name === "acquire_sms_billing_operation") op ??= fixtureOperation({ ...args.p_request });
    else if (name === "confirm_sms_billing_operation") op = { ...op!, state: "confirming", confirmed_at: new Date().toISOString() };
    else if (name === "record_sms_billing_operation") op = { ...op!, ...args.p_details };
    else if (name === "finalize_paid_sms_billing_operation") {
      op = { ...op!, state: "applied", payment_effective_at: args.p_payment!.paid_at, applied_at: new Date().toISOString() };
      current = { ...current, stripe_subscription_id: args.p_snapshot!.subscription_id, plan: args.p_snapshot!.plan, status: "active" };
      return { data: true, error: null };
    }
    return { data: op, error: null };
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
describe("paid SMS plan changes", () => {
  it("previews the existing item and stores the exact proration time without updating it", async () => {
    const result = await previewSmsPlanChange(business, ownerId, "full");
    expect(result).toMatchObject({ amountDueCents: 1000, voiceSeconds: 3000, state: "prepared" });
    expect(mocks.preview).toHaveBeenCalledWith(expect.objectContaining({ subscription: "sub_owner", subscription_details: {
      items: [{ id: "si_owner", price: "price_full", quantity: 1 }], proration_date: now, proration_behavior: "always_invoice", billing_cycle_anchor: "unchanged" } }));
    expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.createCheckout).not.toHaveBeenCalled();
  });
  it("holds the old plan on failed payment, with a hosted payment recovery link", async () => {
    op = fixtureOperation();
    mocks.update.mockImplementation(async () => sub = { ...sub, metadata: { ...sub.metadata, sms_billing_operation_id: operationId }, pending_update: { expires_at: now + 3600 } } as unknown as Stripe.Subscription);
    mocks.invoice.mockResolvedValue(invoice({ status: "open", status_transitions: { paid_at: null }, hosted_invoice_url: "https://invoice.stripe.com/test" }));
    const result = await confirmSmsPlanChange(business, ownerId, operationId);
    expect(result).toMatchObject({ state: "pending", paymentUrl: "https://invoice.stripe.com/test" });
    expect(mocks.update).toHaveBeenCalledWith("sub_owner", expect.objectContaining({ payment_behavior: "pending_if_incomplete", proration_behavior: "always_invoice", proration_date: now }), { idempotencyKey: `sms-upgrade:${operationId}` });
    expect(mocks.rpc.mock.calls.some(([name]) => name === "finalize_paid_sms_billing_operation")).toBe(false);
  });
  it.each([1000, 0])("applies only a paid invoice, including legitimate zero due (%i)", async (total) => {
    op = fixtureOperation();
    mocks.invoice.mockResolvedValue(invoice({ total, amount_due: total }));
    mocks.update.mockImplementation(async () => sub = { ...sub, metadata: { ...sub.metadata, sms_billing_operation_id: operationId },
      items: { ...sub.items, data: [{ ...sub.items.data[0], price: approvedPrice() as Stripe.Price }] } });
    expect(await confirmSmsPlanChange(business, ownerId, operationId)).toMatchObject({ state: "applied" });
    expect(mocks.rpc).toHaveBeenCalledWith("finalize_paid_sms_billing_operation", expect.objectContaining({ p_payment: expect.objectContaining({ status: "paid", paid_at: new Date(now * 1000).toISOString() }) }));
  });
  it("rejects another customer before any update or finalization", async () => {
    op = fixtureOperation(); sub.customer = "cus_foreign";
    await expect(confirmSmsPlanChange(business, ownerId, operationId)).rejects.toThrow("sms_billing_source_changed");
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("requires a fresh quote after the price, period or cancellation state changes", async () => {
    op = fixtureOperation(); sub.items.data[0].current_period_end += 86400;
    await expect(confirmSmsPlanChange(business, ownerId, operationId)).rejects.toThrow("sms_billing_source_changed");
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("does not start a prepared purchase after its sales gate closes", async () => {
    op = fixtureOperation(); mocks.available.mockReturnValue(false);
    await expect(confirmSmsPlanChange(business, ownerId, operationId)).rejects.toThrow("sms_billing_plan_unavailable");
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("requires new confirmation if the invoice preview amount changes", async () => {
    op = fixtureOperation(); mocks.preview.mockResolvedValue({ amount_due: 1100, currency: "usd" });
    await expect(confirmSmsPlanChange(business, ownerId, operationId)).rejects.toThrow("sms_billing_source_changed");
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("preserves discount identities, payment method, tax settings and invoice issuer in both schedule phases", () => {
    sub.discounts = ["di_existing"];
    const preserved = preserveSmsSchedulePhase({ items: [{ price: "price_full", quantity: 1, tax_rates: [{ id: "txr_item" }] }],
      add_invoice_items: [], billing_thresholds: null, trial_end: null, currency: "usd", collection_method: "charge_automatically",
      default_payment_method: { id: "pm_saved" }, default_tax_rates: [{ id: "txr_default" }], automatic_tax: { enabled: true, liability: { type: "self" } },
      invoice_settings: { account_tax_ids: ["txi_saved"], days_until_due: null, issuer: { type: "self" } },
    } as unknown as Stripe.SubscriptionSchedule.Phase, sub);
    expect(preserved).toMatchObject({ discounts: [{ discount: "di_existing" }], default_payment_method: "pm_saved",
      default_tax_rates: ["txr_default"], automatic_tax: { enabled: true, liability: { type: "self" } },
      invoice_settings: { account_tax_ids: ["txi_saved"], issuer: { type: "self" } }, items: [{ tax_rates: ["txr_item"] }] });
  });
  it("replays the same provider idempotency key after an uncertain update", async () => {
    op = fixtureOperation();
    mocks.update.mockRejectedValueOnce(new Error("response lost")).mockImplementationOnce(async () => {
      sub = { ...sub, metadata: { ...sub.metadata, sms_billing_operation_id: operationId }, items: { ...sub.items, data: [{ ...sub.items.data[0], price: approvedPrice() as Stripe.Price }] } };
      return sub;
    });
    await expect(confirmSmsPlanChange(business, ownerId, operationId)).rejects.toThrow("response lost");
    await confirmSmsPlanChange(business, ownerId, operationId);
    expect(mocks.update.mock.calls[0]).toEqual(mocks.update.mock.calls[1]);
    expect(mocks.createCheckout).not.toHaveBeenCalled();
  });
  it("read-only refresh recovers a paid upgrade after its response and local invoice record were lost", async () => {
    op = fixtureOperation({ state: "confirming", confirmed_at: new Date(now * 1000).toISOString() });
    sub.metadata.sms_billing_operation_id = operationId; sub.items.data[0].price = approvedPrice() as Stripe.Price;
    expect(await readSmsBillingChange(business, ownerId, operationId)).toMatchObject({ state: "applied" });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls.filter(([name]) => name === "finalize_paid_sms_billing_operation")).toHaveLength(1);
  });
  it("never expires a downgrade that crosses renewal while its schedule is being released", async () => {
    sub.items.data[0].price = approvedPrice() as Stripe.Price;
    op = fixtureOperation({ kind: "downgrade", state: "scheduled", target_plan: "sms_and_chat", target_price_id: "price_sms_and_chat", source_plan: "full", schedule_id: "sub_sched_future" });
    mocks.releaseSchedule.mockImplementation(async () => { sub.items.data[0].price = approvedPrice("sms_and_chat") as Stripe.Price; sub.metadata.sms_billing_operation_id = operationId; return {}; });
    await expect(cancelSmsBillingOperation(business, ownerId, operationId)).rejects.toThrow("sms_billing_already_applied");
    expect(mocks.sync).toHaveBeenCalledWith(sub);
    expect(mocks.rpc.mock.calls.some(([name, args]) => name === "record_sms_billing_operation" && args.p_details?.state === "expired")).toBe(false);
  });
  it("acknowledges a purged operation only for its scrubbed tombstone without resurrecting billing", async () => {
    current = null; op = null;
    businessRow = { ...businessRow, owner_id: null, deleted_at: "2026-08-01", cleanup_pii_scrubbed_at: "2026-09-01" };
    sub.metadata.sms_billing_operation_id = operationId;
    expect(await synchronizeSmsBillingOperation(sub)).toBe(true);
    expect(mocks.rpc).not.toHaveBeenCalled(); expect(mocks.retrieve).not.toHaveBeenCalled();
  });
  it("does not acknowledge missing operation authority for a live account", async () => {
    sub.metadata.sms_billing_operation_id = operationId;
    await expect(synchronizeSmsBillingOperation(sub)).rejects.toThrow("sms_billing_not_found");
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("does not blindly replay uncertain requests past provider idempotency retention", async () => {
    op = fixtureOperation({ state: "confirming", created_at: new Date((now - 24 * 3600) * 1000).toISOString() });
    await expect(confirmSmsPlanChange(business, ownerId, operationId)).rejects.toThrow("sms_billing_recovery_required");
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("rejects a paid invoice for another subscription", async () => {
    op = fixtureOperation({ state: "pending", confirmed_at: new Date(now * 1000).toISOString() });
    sub.metadata.sms_billing_operation_id = operationId; sub.items.data[0].price = approvedPrice() as Stripe.Price;
    mocks.invoice.mockResolvedValue(invoice({ parent: { subscription_details: { subscription: "sub_foreign" } } }));
    await expect(synchronizeSmsBillingOperation(sub)).rejects.toThrow("sms_billing_invoice_source_mismatch");
    expect(mocks.rpc.mock.calls.some(([name]) => name === "finalize_paid_sms_billing_operation")).toBe(false);
  });
  it("schedules a downgrade at renewal without updating or charging the current plan", async () => {
    sub.items.data[0].price = approvedPrice() as Stripe.Price; current!.plan = "full";
    op = fixtureOperation({ kind: "downgrade", target_plan: "sms_and_chat", target_price_id: "price_sms_and_chat", source_plan: "full" });
    mocks.createSchedule.mockResolvedValue({ id: "sub_sched_1", phases: [{ start_date: start, end_date: end, items: [{ price: "price_full", quantity: 1 }], discounts: [] }] });
    mocks.updateSchedule.mockResolvedValue({});
    const result = await confirmSmsPlanChange(business, ownerId, operationId);
    expect(result).toMatchObject({ state: "scheduled", effectiveAt: new Date(end * 1000).toISOString() });
    expect(mocks.updateSchedule).toHaveBeenCalledWith("sub_sched_1", expect.objectContaining({ phases: expect.arrayContaining([expect.objectContaining({ start_date: end, items: [{ price: "price_sms_and_chat", quantity: 1 }] })]) }), expect.anything());
    expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.createCheckout).not.toHaveBeenCalled();
  });
});
describe("SMS Checkout authority", () => {
  const args = { businessId: business, plan: "full" as const, priceId: "price_full", setupFeePriceId: "price_setup", successUrl: "https://simplassist.com/billing?session_id={CHECKOUT_SESSION_ID}", cancelUrl: "https://simplassist.com/billing", mode: "billing" };
  it("refuses to create a second subscription for an active account", async () => {
    await expect(createSmsCheckout(args)).rejects.toThrow("sms_billing_existing_subscription");
    expect(mocks.createCheckout).not.toHaveBeenCalled(); expect(mocks.customer).not.toHaveBeenCalled();
  });
  it("resumes the recorded session without creating another customer or Checkout", async () => {
    current = null;
    op = fixtureOperation({ kind: "checkout", state: "pending", expected_subscription_id: null, expected_customer_id: null, checkout_session_id: "cs_saved" });
    mocks.retrieveCheckout.mockResolvedValue({ id: "cs_saved", livemode: false, customer: "cus_owner", metadata: { sms_billing_operation_id: operationId }, client_reference_id: business,
      mode: "subscription", status: "open", url: "https://checkout.stripe.com/saved" });
    expect(await createSmsCheckout(args)).toBe("https://checkout.stripe.com/saved");
    expect(mocks.createCheckout).not.toHaveBeenCalled(); expect(mocks.customer).not.toHaveBeenCalled();
  });
  it("omits a previously fulfilled setup fee on rejoin and uses the stored customer", async () => {
    current!.status = "canceled"; sub.status = "canceled";
    op = fixtureOperation({ kind: "checkout", setup_fee_price_id: null, stripe_customer_id: "cus_owner", proration_at: null, source_plan: "sms_and_chat" });
    mocks.createCheckout.mockResolvedValue({ id: "cs_new", livemode: false, customer: "cus_owner", metadata: { sms_billing_operation_id: operationId }, client_reference_id: business,
      mode: "subscription", status: "open", url: "https://checkout.stripe.com/new" });
    await createSmsCheckout(args);
    expect(mocks.createCheckout).toHaveBeenCalledWith(expect.objectContaining({ customer: "cus_owner", line_items: [{ price: "price_full", quantity: 1 }] }), { idempotencyKey: `sms-checkout:${operationId}` });
    expect(mocks.customer).not.toHaveBeenCalled();
  });
  it("recovers the same Checkout operation after the provider response was lost, even when sales close", async () => {
    current = null;
    op = fixtureOperation({ kind: "checkout", state: "confirming", expected_subscription_id: null, expected_customer_id: null,
      confirmed_at: new Date(now * 1000).toISOString(), quote: { successUrl: args.successUrl, cancelUrl: args.cancelUrl, mode: args.mode } });
    const session = { id: "cs_recovered", livemode: false, customer: "cus_owner", metadata: { sms_billing_operation_id: operationId }, client_reference_id: business,
      mode: "subscription", status: "open", url: "https://checkout.stripe.com/recovered" };
    mocks.available.mockReturnValue(false); mocks.createCheckout.mockRejectedValueOnce(new Error("response lost")).mockResolvedValueOnce(session);
    mocks.retrieveCheckout.mockResolvedValue(session);
    await expect(confirmSmsPlanChange(business, ownerId, operationId)).rejects.toThrow("response lost");
    expect(await confirmSmsPlanChange(business, ownerId, operationId)).toMatchObject({ state: "pending", paymentUrl: session.url });
    expect(mocks.createCheckout.mock.calls[0]).toEqual(mocks.createCheckout.mock.calls[1]);
    expect(mocks.customer).not.toHaveBeenCalled();
  });
  it("binds a verified Checkout webhook across the response-before-record crash window", async () => {
    op = fixtureOperation({ kind: "checkout", state: "confirming", expected_subscription_id: null, expected_customer_id: null });
    const session = { id: "cs_event", customer: "cus_owner", subscription: "sub_new", livemode: false, expires_at: now + 600,
      mode: "subscription", status: "complete", client_reference_id: business,
      metadata: { sms_billing_operation_id: operationId, business_id: business, plan: "full" } } as unknown as Stripe.Checkout.Session;
    expect(await bindSmsCheckoutSession(session)).toMatchObject({ checkout_session_id: "cs_event", stripe_subscription_id: "sub_new", state: "pending" });
    expect(mocks.createCheckout).not.toHaveBeenCalled();
  });
});


// Existing billing cases represent subscribers with a saved current agreement.
// The agreement module and rejected-payment boundaries have dedicated tests.
const agreementChecks = vi.hoisted(() => ({ require: vi.fn(), link: vi.fn() }));
vi.mock("@/lib/agreements/service.server", () => ({
  requireServiceAgreement: async (...args: unknown[]) => (await agreementChecks.require(...args)) ?? "12100000-0000-4000-8000-000000000001",
  linkServiceAgreementReference: async (...args: unknown[]) => agreementChecks.link(...args),
  ServiceAgreementError: class extends Error {
    constructor(readonly code: string, readonly status = 503) { super(code); }
  },
}));

it("does not initiate a paid plan change if agreement saving fails", async () => {
  op = fixtureOperation();
  agreementChecks.require.mockRejectedValueOnce(new Error("agreement_save_failed"));
  await expect(confirmSmsPlanChange(business, ownerId, operationId)).rejects.toThrow("agreement_save_failed");
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.rpc.mock.calls.some(([name]) => name === "confirm_sms_billing_operation")).toBe(false);
});


// Gift codes: the promotion code id is stored in a NEW operation's quote and
// replayed from there, so one operation always sends Stripe the same request.
describe("SMS Checkout with a carried gift code", () => {
  const args = { businessId: business, plan: "full" as const, priceId: "price_full", setupFeePriceId: "price_setup", successUrl: "https://simplassist.com/onboarding?session_id={CHECKOUT_SESSION_ID}", cancelUrl: "https://simplassist.com/onboarding", mode: "onboarding" };
  const session = { id: "cs_gift", livemode: false, customer: "cus_owner", metadata: { sms_billing_operation_id: operationId }, client_reference_id: business,
    mode: "subscription", status: "open", url: "https://checkout.stripe.com/gift" };
  const feePrice = { id: "price_setup", active: true, currency: "usd", unit_amount: 2500, type: "one_time" };
  beforeEach(() => {
    current = null;
    mocks.price.mockImplementation(async (price: string) => price === "price_setup" ? feePrice : approvedPrice(price.replace("price_", "")));
    mocks.createCheckout.mockResolvedValue(session);
  });
  const acquireRequest = () => mocks.rpc.mock.calls.find(([name]) => name === "acquire_sms_billing_operation")![1].p_request;

  it("stores the code on the new operation and pre-applies it instead of the manual field", async () => {
    expect(await createSmsCheckout({ ...args, promotionCodeId: "promo_gift123" })).toBe(session.url);
    expect(acquireRequest().quote).toMatchObject({ promotionCodeId: "promo_gift123" });
    expect(mocks.createCheckout).toHaveBeenCalledTimes(1);
    const [params, options] = mocks.createCheckout.mock.calls[0];
    expect(params.discounts).toEqual([{ promotion_code: "promo_gift123" }]);
    expect(params).not.toHaveProperty("allow_promotion_codes");
    expect(params.line_items).toEqual([{ price: "price_full", quantity: 1 }, { price: "price_setup", quantity: 1 }]);
    expect(options).toEqual({ idempotencyKey: `sms-checkout:${operationId}` });
  });
  it("keeps the code out of the fingerprint, so carrying one never collides with an operation in progress", async () => {
    await createSmsCheckout({ ...args, promotionCodeId: "promo_gift123" });
    const withCode = acquireRequest().source_fingerprint;
    op = null; mocks.rpc.mockClear();
    await createSmsCheckout(args);
    expect(acquireRequest().source_fingerprint).toBe(withCode);
    expect(acquireRequest().quote).not.toHaveProperty("promotionCodeId");
  });
  it.each([undefined, null, "FREEMONTH"])("keeps the ordinary Session and key without a usable code id (%j)", async (promotionCodeId) => {
    await createSmsCheckout({ ...args, promotionCodeId });
    expect(acquireRequest().quote).not.toHaveProperty("promotionCodeId");
    const [params, options] = mocks.createCheckout.mock.calls[0];
    expect(params.allow_promotion_codes).toBe(true);
    expect(params).not.toHaveProperty("discounts");
    expect(options).toEqual({ idempotencyKey: `sms-checkout:${operationId}` });
  });
  it("replays the stored code, not the caller's, when an operation is resumed", async () => {
    op = fixtureOperation({ kind: "checkout", state: "confirming", expected_subscription_id: null, expected_customer_id: null, source_plan: null,
      confirmed_at: new Date(now * 1000).toISOString(), quote: { successUrl: args.successUrl, cancelUrl: args.cancelUrl, mode: args.mode, promotionCodeId: "promo_original" } });
    await createSmsCheckout({ ...args, promotionCodeId: "promo_different" });
    expect(mocks.createCheckout.mock.calls[0][0].discounts).toEqual([{ promotion_code: "promo_original" }]);
  });
  it("falls back to the ordinary Session, under its own key, when Stripe turns the stored code down", async () => {
    mocks.createCheckout.mockReset();
    mocks.createCheckout.mockRejectedValueOnce(Object.assign(new Error("This promotion code is expired."), { type: "StripeInvalidRequestError", code: "promotion_code_expired" }))
      .mockResolvedValueOnce(session);
    expect(await createSmsCheckout({ ...args, promotionCodeId: "promo_stale999" })).toBe(session.url);
    expect(mocks.createCheckout).toHaveBeenCalledTimes(2);
    const [params, options] = mocks.createCheckout.mock.calls[1];
    expect(params.allow_promotion_codes).toBe(true);
    expect(params).not.toHaveProperty("discounts");
    expect(options).toEqual({ idempotencyKey: `sms-checkout-without-gift:${operationId}` });
  });
  it("does not retry without the code after an ambiguous provider failure", async () => {
    mocks.createCheckout.mockReset();
    mocks.createCheckout.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(createSmsCheckout({ ...args, promotionCodeId: "promo_gift123" })).rejects.toThrow("socket hang up");
    expect(mocks.createCheckout).toHaveBeenCalledTimes(1);
  });
});


// A customer who backs out of Checkout and then picks a different plan must not
// be held behind the abandoned Session until it times out (up to 23 hours).
describe("replacing an abandoned SMS Checkout", () => {
  const OPEN = ["prepared", "confirming", "pending", "scheduled"];
  const oldId = "40000000-0000-4000-8000-000000000004", newId = "50000000-0000-4000-8000-000000000005";
  const args = { businessId: business, plan: "full" as const, priceId: "price_full", setupFeePriceId: null, successUrl: "https://simplassist.com/onboarding?session_id={CHECKOUT_SESSION_ID}", cancelUrl: "https://simplassist.com/onboarding", mode: "onboarding" };
  const expiresAt = new Date((now + 3600) * 1000).toISOString();
  let ledger: SmsBillingOperation[];
  let sessions: Record<string, Record<string, unknown>>;
  const abandoned = (overrides: Partial<SmsBillingOperation> = {}) => fixtureOperation({ id: oldId, kind: "checkout", state: "pending", target_plan: "sms_only", target_price_id: "price_sms_only",
    expected_subscription_id: null, expected_customer_id: null, stripe_item_id: null, source_plan: null, source_fingerprint: "a".repeat(64), proration_at: null,
    checkout_session_id: "cs_old", confirmed_at: new Date(now * 1000).toISOString(), expires_at: expiresAt,
    quote: { successUrl: "https://simplassist.com/onboarding?old={CHECKOUT_SESSION_ID}", cancelUrl: args.cancelUrl, mode: "onboarding" }, ...overrides });
  const oldSession = (overrides = {}) => ({ id: "cs_old", livemode: false, customer: "cus_owner", client_reference_id: business, mode: "subscription", status: "open",
    url: "https://checkout.stripe.com/old", expires_at: Date.parse(expiresAt) / 1000, metadata: { sms_billing_operation_id: oldId, business_id: business, plan: "sms_only" }, ...overrides });
  const find = (id: unknown) => ledger.find((entry) => entry.id === id)!;
  beforeEach(() => {
    current = null; ledger = []; sessions = {};
    mocks.from.mockImplementation((table: string) => {
      const filters: Record<string, unknown> = {}; let states: string[] | null = null; let patch: Record<string, unknown> | null = null;
      const chain = { select: vi.fn(() => chain), order: vi.fn(() => chain), limit: vi.fn(() => chain),
        eq: vi.fn((column: string, value: unknown) => { filters[column] = value; return chain; }),
        in: vi.fn((_column: string, values: string[]) => { states = values; return chain; }),
        update: vi.fn((values: Record<string, unknown>) => { patch = values; return chain; }),
        maybeSingle: vi.fn(async () => {
          if (table === "businesses") return { error: null, data: businessRow };
          if (table === "subscriptions") return { error: null, data: current };
          const row = ledger.find((entry) => (!filters.id || entry.id === filters.id) && (!filters.state || entry.state === filters.state) &&
            (!states || states.includes(entry.state))) ?? null;
          if (row && patch) { Object.assign(row, patch); return { error: null, data: { id: row.id } }; }
          return { error: null, data: row };
        }) };
      return chain;
    });
    // Mirrors the database rule under test: one open operation per business, and
    // a different request is refused while it is open.
    mocks.rpc.mockImplementation(async (name: string, input: { p_request?: Partial<SmsBillingOperation>; p_operation_id?: string; p_details?: Partial<SmsBillingOperation>; p_payment?: { paid_at: string } }) => {
      if (name === "acquire_sms_billing_operation") {
        const request = input.p_request!, open = ledger.find((entry) => OPEN.includes(entry.state));
        if (open) {
          if (open.kind !== request.kind || open.target_plan !== request.target_plan || open.target_price_id !== request.target_price_id ||
            open.source_fingerprint !== request.source_fingerprint) return { data: null, error: { message: "sms_billing_operation_in_progress" } };
          return { data: open, error: null };
        }
        const created = fixtureOperation({ id: newId, kind: "checkout", state: "prepared", target_plan: request.target_plan, target_price_id: request.target_price_id,
          expected_subscription_id: null, expected_customer_id: null, stripe_item_id: null, source_plan: null, source_fingerprint: request.source_fingerprint,
          proration_at: null, quote: request.quote, expires_at: expiresAt, created_at: new Date().toISOString() });
        ledger.push(created);
        return { data: created, error: null };
      }
      const entry = find(input.p_operation_id);
      if (name === "confirm_sms_billing_operation" && entry.state === "prepared") Object.assign(entry, { state: "confirming", confirmed_at: new Date().toISOString() });
      else if (name === "record_sms_billing_operation" && !["applied", "expired"].includes(entry.state)) Object.assign(entry, input.p_details);
      else if (name === "finalize_paid_sms_billing_operation") {
        Object.assign(entry, { state: "applied", payment_effective_at: input.p_payment!.paid_at, applied_at: new Date().toISOString() });
        return { data: true, error: null };
      }
      return { data: entry, error: null };
    });
    mocks.retrieveCheckout.mockImplementation(async (sessionId: string) => sessions[sessionId]);
    mocks.expireCheckout.mockImplementation(async (sessionId: string) => { sessions[sessionId].status = "expired"; return sessions[sessionId]; });
    mocks.createCheckout.mockImplementation(async (params: { customer: string; client_reference_id: string; metadata: Record<string, string>; expires_at: number }) => {
      sessions.cs_new = { id: "cs_new", livemode: false, customer: params.customer, client_reference_id: params.client_reference_id, mode: "subscription",
        status: "open", url: "https://checkout.stripe.com/new", expires_at: params.expires_at, metadata: params.metadata };
      return sessions.cs_new;
    });
  });

  it("closes the abandoned Session at Stripe before opening one for the newly chosen plan", async () => {
    ledger.push(abandoned()); sessions.cs_old = oldSession();
    expect(await createSmsCheckout(args)).toBe("https://checkout.stripe.com/new");
    expect(mocks.expireCheckout).toHaveBeenCalledWith("cs_old", {}, { idempotencyKey: `sms-expire:${oldId}` });
    expect(find(oldId).state).toBe("expired");
    expect(find(newId)).toMatchObject({ state: "pending", target_plan: "full", checkout_session_id: "cs_new" });
    expect(mocks.createCheckout).toHaveBeenCalledTimes(1);
    expect(mocks.createCheckout.mock.calls[0][0].line_items).toEqual([{ price: "price_full", quantity: 1 }]);
    // Never two payable Sessions: the old one is expired before the new one exists.
    expect(mocks.expireCheckout.mock.invocationCallOrder[0]).toBeLessThan(mocks.createCheckout.mock.invocationCallOrder[0]);
  });

  it("releases a plan choice that never reached Stripe without any provider call", async () => {
    ledger.push(abandoned({ state: "prepared", checkout_session_id: null, confirmed_at: null }));
    expect(await createSmsCheckout(args)).toBe("https://checkout.stripe.com/new");
    expect(find(oldId).state).toBe("expired");
    expect(mocks.expireCheckout).not.toHaveBeenCalled();
    expect(mocks.createCheckout).toHaveBeenCalledTimes(1);
  });

  it("creates nothing new while Stripe still reports the earlier Session open", async () => {
    ledger.push(abandoned()); sessions.cs_old = oldSession();
    mocks.expireCheckout.mockRejectedValue(new Error("provider unavailable"));
    await expect(createSmsCheckout(args)).rejects.toThrow("sms_billing_recovery_required");
    expect(find(oldId).state).toBe("pending");
    expect(ledger).toHaveLength(1);
    expect(mocks.createCheckout).not.toHaveBeenCalled();
  });

  it("returns to the earlier purchase instead of selling a second plan when that Session was paid", async () => {
    ledger.push(abandoned());
    sessions.cs_old = oldSession({ status: "complete", payment_status: "paid", subscription: "sub_new" });
    mocks.expireCheckout.mockRejectedValue(new Error("only open sessions can be expired"));
    sub = { ...sub, id: "sub_new", metadata: { business_id: business, sms_billing_operation_id: oldId },
      items: { has_more: false, data: [{ id: "si_new", quantity: 1, price: approvedPrice("sms_only"), current_period_start: start, current_period_end: end }] } } as unknown as Stripe.Subscription;
    mocks.invoice.mockImplementation(async () => invoice({ billing_reason: "subscription_create", parent: { subscription_details: { subscription: "sub_new" } } }));
    expect(await createSmsCheckout(args)).toBe("https://simplassist.com/onboarding?old=cs_old");
    expect(find(oldId).state).toBe("applied");
    expect(ledger).toHaveLength(1);
    expect(mocks.createCheckout).not.toHaveBeenCalled();
  });

  it("leaves a plan change on a live subscription alone", async () => {
    ledger.push(abandoned({ kind: "upgrade", checkout_session_id: null }));
    await expect(createSmsCheckout(args)).rejects.toThrow("sms_billing_operation_in_progress");
    expect(find(oldId).state).toBe("pending");
    expect(mocks.expireCheckout).not.toHaveBeenCalled(); expect(mocks.createCheckout).not.toHaveBeenCalled();
  });

  it("still resumes the same Checkout when the customer picks the same plan again", async () => {
    await createSmsCheckout(args);
    expect(await createSmsCheckout(args)).toBe("https://checkout.stripe.com/new");
    expect(ledger).toHaveLength(1);
    expect(mocks.expireCheckout).not.toHaveBeenCalled(); expect(mocks.createCheckout).toHaveBeenCalledTimes(1);
  });

  // The price lookup failed on the first try, so the operation was opened but
  // never confirmed. Past its window the same request used to be handed that
  // dead row forever ("sms_billing_recovery_required" on every attempt).
  describe("a Checkout that was opened but never confirmed", () => {
    const HOUR_MS = 3600_000;
    async function leaveUnconfirmedOperation() {
      mocks.price.mockRejectedValueOnce(new Error("stripe unavailable"));
      await expect(createSmsCheckout(args)).rejects.toThrow("stripe unavailable");
      expect(ledger).toHaveLength(1);
      // Give the stranded row its own id so the replacement is distinguishable.
      Object.assign(ledger[0], { id: oldId, expires_at: new Date(now * 1000 + 23 * HOUR_MS).toISOString() });
      expect(find(oldId)).toMatchObject({ state: "prepared", checkout_session_id: null });
    }

    it("retries the same row while its window is still open", async () => {
      await leaveUnconfirmedOperation();
      vi.setSystemTime(now * 1000 + 22 * HOUR_MS);
      expect(await createSmsCheckout(args)).toBe("https://checkout.stripe.com/new");
      expect(ledger).toHaveLength(1);
      expect(find(oldId)).toMatchObject({ state: "pending", checkout_session_id: "cs_new" });
    });

    it("closes the dead row and opens a fresh Checkout once the window has passed", async () => {
      await leaveUnconfirmedOperation();
      vi.setSystemTime(now * 1000 + 23 * HOUR_MS);
      expect(await createSmsCheckout(args)).toBe("https://checkout.stripe.com/new");
      expect(find(oldId)).toMatchObject({ state: "expired", checkout_session_id: null });
      expect(find(newId)).toMatchObject({ state: "pending", target_plan: "full", checkout_session_id: "cs_new" });
      expect(mocks.createCheckout).toHaveBeenCalledTimes(1);
      expect(mocks.createCheckout.mock.calls[0][1]).toEqual({ idempotencyKey: `sms-checkout:${newId}` });
      // Nothing was ever sent to Stripe for the dead row, so nothing is expired there.
      expect(mocks.expireCheckout).not.toHaveBeenCalled();
      expect(mocks.retrieveCheckout).not.toHaveBeenCalled();
    });

    it("reports the dead row as expired when the owner tries to confirm it, instead of opening a Checkout under it", async () => {
      await leaveUnconfirmedOperation();
      vi.setSystemTime(now * 1000 + 23 * HOUR_MS);
      const result = await confirmSmsPlanChange(business, ownerId, oldId);
      expect(result).toMatchObject({ state: "expired" });
      expect(result).not.toHaveProperty("paymentUrl");
      expect(find(oldId)).toMatchObject({ state: "expired", checkout_session_id: null });
      // No replacement row and nothing sent to Stripe: the owner starts over.
      expect(ledger).toHaveLength(1);
      expect(mocks.createCheckout).not.toHaveBeenCalled();
    });

    it("closes it when its creation time is unreadable, because an unreadable time never extends the window", async () => {
      await leaveUnconfirmedOperation();
      Object.assign(find(oldId), { created_at: "not-a-date" });
      expect(await createSmsCheckout(args)).toBe("https://checkout.stripe.com/new");
      expect(find(oldId).state).toBe("expired");
      expect(find(newId).state).toBe("pending");
    });

    it.each(["confirming", "pending"] as const)("never closes a row that reached the %s step, where Stripe may hold a Session", async (state) => {
      await leaveUnconfirmedOperation();
      Object.assign(find(oldId), { state, confirmed_at: new Date(now * 1000).toISOString() });
      vi.setSystemTime(now * 1000 + 23 * HOUR_MS);
      await expect(createSmsCheckout(args)).rejects.toThrow("sms_billing_recovery_required");
      expect(find(oldId).state).toBe(state);
      expect(ledger).toHaveLength(1);
      expect(mocks.createCheckout).not.toHaveBeenCalled();
    });

    it("does not open a second row when another request confirmed the dead one first", async () => {
      await leaveUnconfirmedOperation();
      vi.setSystemTime(now * 1000 + 23 * HOUR_MS);
      // The close is a compare-and-set on `prepared`; make it lose the race.
      const from = mocks.from.getMockImplementation()!;
      mocks.from.mockImplementation((table: string) => {
        const chain = from(table);
        const update = chain.update;
        chain.update = vi.fn((values: Record<string, unknown>) => {
          if (values.state === "expired") Object.assign(find(oldId), { state: "confirming", confirmed_at: new Date().toISOString() });
          return update(values);
        });
        return chain;
      });
      await expect(createSmsCheckout(args)).rejects.toThrow("sms_billing_recovery_required");
      expect(find(oldId).state).toBe("confirming");
      expect(ledger).toHaveLength(1);
      expect(mocks.createCheckout).not.toHaveBeenCalled();
    });
  });
});

describe("releasing the schedule of a downgrade that already took effect", () => {
  const scheduleId = "sub_sched_done";
  // The downgrade from Pro to Text + Chat renewed at `start`; Stripe keeps the
  // two-phase schedule attached for the month of its second phase.
  const finishedSchedule = (overrides: Record<string, unknown> = {}) => ({ id: scheduleId, status: "active", subscription: "sub_owner",
    metadata: { business_id: business, sms_billing_operation_id: operationId },
    current_phase: { start_date: start, end_date: end },
    phases: [{ start_date: start - 30 * 86400, end_date: start, items: [{ price: "price_full", quantity: 1 }] },
      { start_date: start, end_date: end, items: [{ price: "price_sms_and_chat", quantity: 1 }] }], ...overrides });
  const downgrade = (overrides: Partial<SmsBillingOperation> = {}) => fixtureOperation({ kind: "downgrade", state: "scheduled", target_plan: "sms_and_chat",
    target_price_id: "price_sms_and_chat", source_plan: "full", schedule_id: scheduleId, source_period_end: new Date(start * 1000).toISOString(), ...overrides });
  beforeEach(() => {
    sub.schedule = scheduleId; sub.metadata.sms_billing_operation_id = operationId;
    op = downgrade();
    mocks.retrieveSchedule.mockImplementation(async () => finishedSchedule());
    mocks.releaseSchedule.mockImplementation(async () => { sub.schedule = null; return {}; });
  });
  const completed = () => mocks.rpc.mock.calls.filter(([name]) => name === "complete_sms_billing_downgrade");

  it("completes the downgrade and then detaches its finished schedule exactly once", async () => {
    await finishSmsDowngrade(sub);
    expect(completed()).toHaveLength(1);
    expect(mocks.releaseSchedule).toHaveBeenCalledTimes(1);
    expect(mocks.releaseSchedule).toHaveBeenCalledWith(scheduleId, {}, { idempotencyKey: `sms-release-applied:${operationId}` });
    await finishSmsDowngrade(sub);
    expect(mocks.releaseSchedule).toHaveBeenCalledTimes(1);
  });
  it("heals a downgrade that was already recorded as applied without completing it twice", async () => {
    op = downgrade({ state: "applied" });
    await finishSmsDowngrade(sub);
    expect(completed()).toHaveLength(0);
    expect(mocks.releaseSchedule).toHaveBeenCalledTimes(1);
  });
  it("never touches the schedule while the lower price is not live yet", async () => {
    sub.items.data[0].price = approvedPrice() as Stripe.Price;
    await finishSmsDowngrade(sub);
    expect(completed()).toHaveLength(0);
    expect(mocks.retrieveSchedule).not.toHaveBeenCalled(); expect(mocks.releaseSchedule).not.toHaveBeenCalled();
  });
  it.each([
    ["Stripe still shows the schedule in its first phase", () => mocks.retrieveSchedule.mockImplementation(async () => finishedSchedule({ current_phase: { start_date: start - 30 * 86400, end_date: start } }))],
    ["the schedule is no longer active", () => mocks.retrieveSchedule.mockImplementation(async () => finishedSchedule({ status: "released", current_phase: null }))],
    ["the schedule belongs to another subscription", () => mocks.retrieveSchedule.mockImplementation(async () => finishedSchedule({ subscription: "sub_other" }))],
    ["the schedule was not created by this operation", () => mocks.retrieveSchedule.mockImplementation(async () => finishedSchedule({ metadata: { business_id: business } }))],
    ["the final phase is not the downgraded price", () => mocks.retrieveSchedule.mockImplementation(async () => finishedSchedule({ phases: [finishedSchedule().phases[0], { start_date: start, end_date: end, items: [{ price: "price_sms_only", quantity: 1 }] }] }))],
    ["a later phase is still to come", () => mocks.retrieveSchedule.mockImplementation(async () => finishedSchedule({ phases: [...finishedSchedule().phases, { start_date: end, end_date: end + 30 * 86400, items: [{ price: "price_sms_and_chat", quantity: 1 }] }] }))],
  ])("leaves the schedule alone when %s", async (_label, arrange) => {
    arrange();
    expect(await releaseFinishedSmsDowngradeSchedule(sub)).toBe(sub);
    expect(mocks.releaseSchedule).not.toHaveBeenCalled();
  });
  it.each([
    ["a different schedule is attached", () => { sub.schedule = "sub_sched_other"; }],
    ["the operation is not a downgrade", () => { op = downgrade({ kind: "upgrade" }); }],
    ["the downgrade was cancelled", () => { op = downgrade({ state: "expired" }); }],
    ["the operation belongs to another business", () => { op = downgrade({ business_id: "10000000-0000-4000-8000-000000000009" }); }],
    ["the operation was for another subscription", () => { op = downgrade({ expected_subscription_id: "sub_other" }); }],
    ["the subscription carries no operation marker", () => { delete sub.metadata.sms_billing_operation_id; }],
  ])("does not even read the schedule when %s", async (_label, arrange) => {
    arrange();
    expect(await releaseFinishedSmsDowngradeSchedule(sub)).toBe(sub);
    expect(mocks.retrieveSchedule).not.toHaveBeenCalled(); expect(mocks.releaseSchedule).not.toHaveBeenCalled();
  });
  it("logs and carries on when Stripe refuses the release, so the subscription sync never fails", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.releaseSchedule.mockRejectedValue(new Error("schedule already released"));
    await expect(finishSmsDowngrade(sub)).resolves.toBeUndefined();
    expect(completed()).toHaveLength(1);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("finished downgrade schedule was not released"), expect.objectContaining({ scheduleId, operationId }));
    logged.mockRestore();
  });
  it("lets the owner change plans again straight after a downgrade took effect", async () => {
    op = downgrade({ state: "applied" });
    await previewSmsPlanChange(business, ownerId, "full");
    expect(mocks.releaseSchedule).toHaveBeenCalledTimes(1);
    expect(mocks.rpc.mock.calls.some(([name, args]) => name === "acquire_sms_billing_operation" && args.p_request?.kind === "upgrade")).toBe(true);
  });
  it("still refuses a plan change while a schedule that is not a finished downgrade is attached", async () => {
    mocks.retrieveSchedule.mockImplementation(async () => finishedSchedule({ current_phase: { start_date: start - 30 * 86400, end_date: start } }));
    await expect(previewSmsPlanChange(business, ownerId, "full")).rejects.toThrow("sms_billing_existing_subscription");
    expect(mocks.releaseSchedule).not.toHaveBeenCalled();
    expect(mocks.rpc.mock.calls.some(([name]) => name === "acquire_sms_billing_operation")).toBe(false);
  });
});
