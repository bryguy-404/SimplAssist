import "server-only";

import type Stripe from "stripe";
import { stripe } from "@/lib/stripe/client";
import { syncStripeSubscription } from "@/lib/stripe/subscriptionSync";
import { supabaseAdmin } from "@/lib/supabase/admin";

/**
 * Self-heal for a lost Stripe "payment succeeded" message.
 *
 * AI call answering on Pro needs proof that the current month is paid. That
 * proof is written when Stripe tells us the renewal invoice was paid. If that
 * one message never arrives, the account looks unpaid for good: answering
 * carries on for the 6-hour renewal grace and then stops, although the
 * customer has paid, until someone re-syncs the subscription by hand.
 *
 * This pass does that re-sync automatically. It looks for Pro accounts whose
 * current month still has no payment proof a couple of hours after it began
 * (Stripe normally charges within about one hour), asks Stripe directly, and
 * only if Stripe disagrees with us runs the ordinary subscription sync, which
 * records the payment. If Stripe agrees the invoice is unpaid, nothing is
 * touched and the normal rules decide.
 *
 * The same check covers the neighbouring case: the month we hold has ended
 * and Stripe's "new month started" message never arrived.
 *
 * Bounded on purpose: one cheap database scan every ten minutes, at most a
 * few Stripe reads per pass, and each account is re-asked no more than hourly.
 * A healthy month costs no Stripe calls at all.
 *
 * Every Pro account that is due a look is found on every pass, however many
 * Pro accounts there are, and the ones that have waited longest are asked
 * first. (An earlier version looked only at the 100 newest renewals and then
 * filtered, so an older account could sit behind 100 newer ones for good.)
 */

/** How often the pass does real work, per server process. */
const PASS_INTERVAL_MS = 10 * 60 * 1000;
/** A month still unproven this long after it started is worth a look. */
const OVERDUE_AFTER_MS = 2 * 60 * 60 * 1000;
/** Stripe's renewal normally reaches us within seconds of a month ending. */
const ROLLOVER_OVERDUE_AFTER_MS = 30 * 60 * 1000;
/** Stripe reads per pass. */
export const MAX_RENEWAL_CHECKS_PER_PASS = 5;
/** Projection rows read per database page while scanning. */
const SCAN_PAGE_SIZE = 100;
/**
 * Safety stop for one scan: 100 pages is 10,000 Pro accounts. Reaching it is
 * logged, because accounts past that point were not looked at on that pass.
 */
const MAX_SCAN_PAGES = 100;
const LOOKUP_CHUNK = 50;
/** Re-ask Stripe about the same month hourly for a day, then twice a day. */
const RECHECK_AFTER_MS = 60 * 60 * 1000;
const SLOW_RECHECK_AFTER_MS = 12 * 60 * 60 * 1000;
const FAST_RECHECKS = 24;
/** Failed checks retried on the very next pass before falling back to hourly. */
const QUICK_ERROR_RETRIES = 3;

type ProjectionRow = {
  business_id: string;
  subscription_id: string | null;
  period_start: string | null;
  period_end: string | null;
};

type PaymentRow = {
  business_id: string | null;
  subscription_id: string;
  period_start: string;
  period_end: string;
};

type CheckState = { checks: number; errors: number; nextAt: number };

// The ten-minute throttle and the per-account schedule live in this process's
// memory. That assumes ONE web container handles the maintenance tick, which
// is how the web service runs today. With several containers each would keep
// its own copy: still correct and still safe to repeat, but Stripe would be
// asked once per container instead of once. Move this state to the database
// before scaling the web service out.
let lastPassAt = 0;
const checkStates = new Map<string, CheckState>();

function periodKey(row: {
  business_id: string | null;
  subscription_id: string | null;
  period_start: string | null;
  period_end: string | null;
}): string {
  return [
    row.business_id,
    row.subscription_id,
    row.period_start ? Date.parse(row.period_start) : "",
    row.period_end ? Date.parse(row.period_end) : "",
  ].join("|");
}

/**
 * Shaped for the frequent maintenance tick. Throws only when a database look
 * fails, so that tick logs it and the next one retries.
 */
export async function healUnrecordedVoiceRenewalPayments(): Promise<void> {
  const now = Date.now();
  if (now - lastPassAt < PASS_INTERVAL_MS) return;

  const behind = await findAccountsPossiblyBehindStripe(now);
  lastPassAt = now;

  // Forget months that have since been proven or rolled over.
  const live = new Set(behind.map(periodKey));
  for (const key of Array.from(checkStates.keys())) {
    if (!live.has(key)) checkStates.delete(key);
  }

  let checked = 0;
  for (const row of behind) {
    if (checked >= MAX_RENEWAL_CHECKS_PER_PASS) break;
    const key = periodKey(row);
    const state = checkStates.get(key);
    if (state && now < state.nextAt) continue;
    checked += 1;

    const checks = (state?.checks ?? 0) + 1;
    const scheduled =
      now + (checks < FAST_RECHECKS ? RECHECK_AFTER_MS : SLOW_RECHECK_AFTER_MS);
    try {
      const outcome = await healOne(row);
      if (outcome === "synced") {
        console.warn(
          `[voice:renewalHeal] Stripe was ahead of us for business ${row.business_id}; subscription re-synced`,
        );
      }
      checkStates.set(key, { checks, errors: 0, nextAt: scheduled });
    } catch (error) {
      // A failed sync can leave billing marked "pending", which blocks call
      // answering until a sync completes. Come straight back on the next few
      // passes rather than waiting out the hourly gap; a failure that keeps
      // repeating drops back to the normal schedule.
      const errors = (state?.errors ?? 0) + 1;
      console.error(
        `[voice:renewalHeal] Check failed for business ${row.business_id}; it will be retried`,
        error instanceof Error ? error.name : "unknown",
      );
      checkStates.set(key, {
        checks,
        errors,
        nextAt: errors <= QUICK_ERROR_RETRIES ? 0 : scheduled,
      });
    }
  }
}

const PROJECTION_COLUMNS = "business_id, subscription_id, period_start, period_end";

type OverdueKind =
  /** A. The current month has no payment proof well after it began. */
  | "month_unproven"
  /** B. The month we hold ended a while ago and no new one has arrived. */
  | "month_ended";

type Candidate = { row: ProjectionRow; neededSince: number };

/**
 * Every account that needs asking about, the one that has needed it longest
 * first. Nothing here is "the newest N": both scans walk all matching rows.
 */
async function findAccountsPossiblyBehindStripe(
  now: number,
): Promise<ProjectionRow[]> {
  const candidates = [
    ...(await scanOverdue("month_unproven", now)),
    ...(await scanOverdue("month_ended", now)),
  ];
  return candidates
    .sort(
      (a, b) =>
        a.neededSince - b.neededSince ||
        a.row.business_id.localeCompare(b.row.business_id),
    )
    .map((candidate) => candidate.row);
}

/**
 * Walks every matching projection row in pages (by business id, so no row can
 * be skipped or read twice) and keeps only the ones that really need a look.
 */
async function scanOverdue(kind: OverdueKind, now: number): Promise<Candidate[]> {
  const found: Candidate[] = [];
  let afterBusinessId: string | null = null;

  for (let page = 0; page < MAX_SCAN_PAGES; page++) {
    const rows = await readOverduePage(kind, now, afterBusinessId);
    // An empty page, not a short one, ends the scan: a short page could also
    // mean the database caps how many rows one read may return.
    if (rows.length === 0) return found;
    afterBusinessId = rows[rows.length - 1].business_id;

    const usable = rows.filter(
      (row) =>
        /^sub_[A-Za-z0-9]+$/.test(row.subscription_id ?? "") &&
        row.period_start !== null &&
        row.period_end !== null,
    );
    const needing =
      kind === "month_unproven" ? await withoutPaymentProof(usable) : usable;
    for (const row of await onlyLiveStripeBilled(needing)) {
      found.push({
        row,
        neededSince:
          kind === "month_unproven"
            ? Date.parse(row.period_start!) + OVERDUE_AFTER_MS
            : Date.parse(row.period_end!) + ROLLOVER_OVERDUE_AFTER_MS,
      });
    }
  }

  console.warn(
    `[voice:renewalHeal] The ${kind} scan stopped after ${MAX_SCAN_PAGES * SCAN_PAGE_SIZE} accounts; any beyond that were not looked at on this pass`,
  );
  return found;
}

async function readOverduePage(
  kind: OverdueKind,
  now: number,
  afterBusinessId: string | null,
): Promise<ProjectionRow[]> {
  let query = supabaseAdmin
    .from("voice_billing_projection")
    .select(PROJECTION_COLUMNS)
    .eq("plan", "full")
    .eq("status", "active")
    .not("verified_at", "is", null)
    .not("subscription_id", "is", null);
  query =
    kind === "month_unproven"
      ? query
          .lte("period_start", new Date(now - OVERDUE_AFTER_MS).toISOString())
          .gt("period_end", new Date(now).toISOString())
      : query.lte(
          "period_end",
          new Date(now - ROLLOVER_OVERDUE_AFTER_MS).toISOString(),
        );
  if (afterBusinessId !== null) query = query.gt("business_id", afterBusinessId);

  const { data, error } = await query
    .order("business_id", { ascending: true })
    .limit(SCAN_PAGE_SIZE);
  if (error) throw new Error("voice_renewal_heal_lookup_failed");
  return (data ?? []) as ProjectionRow[];
}

/** Drops the rows whose exact month already has a recorded paid invoice. */
async function withoutPaymentProof(
  rows: ProjectionRow[],
): Promise<ProjectionRow[]> {
  const proven = new Set<string>();
  for (const chunk of chunks(rows)) {
    const earliest = chunk.reduce(
      (min, row) => (row.period_start! < min ? row.period_start! : min),
      chunk[0].period_start!,
    );
    const { data: payments, error: paymentsError } = await supabaseAdmin
      .from("voice_billing_payments")
      .select(PROJECTION_COLUMNS)
      .in(
        "business_id",
        chunk.map((row) => row.business_id),
      )
      .gte("period_start", earliest);
    if (paymentsError) throw new Error("voice_renewal_heal_lookup_failed");
    for (const payment of (payments ?? []) as PaymentRow[]) {
      proven.add(periodKey(payment));
    }
  }
  return rows.filter((row) => !proven.has(periodKey(row)));
}

/**
 * Only live, Stripe-billed accounts. A deleted or partner-billed account can
 * keep an old row here for ever, and must not be re-asked for ever.
 */
async function onlyLiveStripeBilled(
  rows: ProjectionRow[],
): Promise<ProjectionRow[]> {
  const eligible = new Set<string>();
  for (const chunk of chunks(rows)) {
    const { data: businesses, error: businessesError } = await supabaseAdmin
      .from("businesses")
      .select("id")
      .in(
        "id",
        chunk.map((row) => row.business_id),
      )
      .is("deleted_at", null)
      .not("owner_id", "is", null)
      .eq("billing_mode", "stripe");
    if (businessesError) throw new Error("voice_renewal_heal_lookup_failed");
    for (const business of (businesses ?? []) as Array<{ id: string }>) {
      eligible.add(business.id);
    }
  }
  return rows.filter((row) => eligible.has(row.business_id));
}

function chunks<T>(rows: T[]): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < rows.length; index += LOOKUP_CHUNK) {
    result.push(rows.slice(index, index + LOOKUP_CHUNK));
  }
  return result;
}

async function healOne(row: ProjectionRow): Promise<"synced" | "unchanged"> {
  const live = await stripe.subscriptions.retrieve(row.subscription_id!, {
    expand: ["latest_invoice"],
  });

  // Never act on a subscription that is not this business's own.
  if (live.metadata?.business_id !== row.business_id) return "unchanged";

  if (!stripeDisagrees(live, row)) {
    // Stripe also says this month is not paid yet. Leave everything alone:
    // a sync here would only make billing look "pending" for a moment.
    return "unchanged";
  }

  // The ordinary sync re-reads Stripe itself, records the paid invoice when
  // there is one, and applies any status change. It is safe to repeat.
  // Hand it the subscription in the plain shape Stripe's webhooks deliver
  // (invoice as an id), which is what every step of the sync is written for.
  const invoice = live.latest_invoice;
  const asDelivered: Stripe.Subscription = {
    ...live,
    latest_invoice:
      typeof invoice === "object" && invoice !== null ? invoice.id : invoice,
  };
  const synced = await syncStripeSubscription(asDelivered, {
    businessId: row.business_id,
  });
  return synced ? "synced" : "unchanged";
}

/**
 * True when what Stripe says would change what we hold: the month's invoice
 * is in fact paid, the subscription is no longer active, or Stripe is already
 * on a different month.
 */
function stripeDisagrees(
  live: Stripe.Subscription,
  row: ProjectionRow,
): boolean {
  if (live.status !== "active") return true;

  const item = live.items?.data?.[0];
  if (
    item &&
    (item.current_period_start * 1000 !== Date.parse(row.period_start!) ||
      item.current_period_end * 1000 !== Date.parse(row.period_end!))
  ) {
    return true;
  }

  const invoice = live.latest_invoice;
  return (
    typeof invoice === "object" && invoice !== null && invoice.status === "paid"
  );
}
