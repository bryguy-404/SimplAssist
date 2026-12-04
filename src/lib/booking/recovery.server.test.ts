import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ from: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase/admin', () => ({ supabaseAdmin: { from: mocks.from } }));

import { reconcileBookingDrafts } from './recovery.server';

type Draft = { id: string; business_id: string; confirmation_message_id: string | null; status: string; snapshot: { mode: string }; updated_at: string };
let drafts: Draft[];
let linkedRows: Record<string, unknown>;
let updates: Array<{ table: string; values: Record<string, unknown> }>;

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const draft = (overrides: Partial<Draft> = {}): Draft => ({
  id: 'draft', business_id: 'business', confirmation_message_id: 'message', status: 'uncertain',
  snapshot: { mode: 'schedule_direct' }, updated_at: minutesAgo(30), ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks(); drafts = []; linkedRows = {}; updates = [];
  mocks.from.mockImplementation((table: string) => {
    let pendingUpdate: Record<string, unknown> | null = null;
    const result = () => {
      if (pendingUpdate) { updates.push({ table, values: pendingUpdate }); return { data: null, error: null }; }
      if (table === 'booking_drafts') return { data: drafts, error: null };
      return { data: linkedRows[table] ?? null, error: null };
    };
    const chain: Record<string, unknown> = { then: (resolve: (value: unknown) => unknown) => Promise.resolve(result()).then(resolve) };
    for (const method of ['select', 'in', 'lt', 'order', 'limit', 'eq']) chain[method] = () => chain;
    chain.maybeSingle = async () => result();
    chain.update = (values: Record<string, unknown>) => { pendingUpdate = values; return chain; };
    return chain;
  });
});

describe('booking draft reconciliation', () => {
  it('closes out an old unresolved direct booking that never reserved anything', async () => {
    drafts = [draft()];
    await reconcileBookingDrafts();
    expect(updates).toEqual([{ table: 'booking_drafts', values: expect.objectContaining({ status: 'failed', result: expect.objectContaining({ status: 'failed', summary: expect.stringContaining('No appointment was booked') }) }) }]);
  });

  it('closes out an old unresolved request that was never saved', async () => {
    drafts = [draft({ snapshot: { mode: 'collect_info' }, status: 'submitted' })];
    await reconcileBookingDrafts();
    expect(updates[0].values).toMatchObject({ status: 'failed', result: { status: 'failed' } });
  });

  it('leaves a recent unresolved booking alone while its request may still be running', async () => {
    drafts = [draft({ updated_at: minutesAgo(3) })];
    await reconcileBookingDrafts();
    expect(updates[0].values).toMatchObject({ status: 'uncertain' });
    expect(updates[0].values).not.toHaveProperty('result');
  });

  it('confirms a booking whose calendar row was confirmed', async () => {
    drafts = [draft()];
    linkedRows.calendar_bookings = { id: 'booking', status: 'confirmed', google_event_id: 'event', starts_at: 'start', ends_at: 'end' };
    await reconcileBookingDrafts();
    expect(updates[0].values).toMatchObject({ status: 'confirmed', result: { bookingId: 'booking', eventId: 'event' } });
  });

  it('keeps waiting on an old booking whose calendar row is still pending', async () => {
    drafts = [draft()];
    linkedRows.calendar_bookings = { id: 'booking', status: 'pending' };
    await reconcileBookingDrafts();
    expect(updates[0].values).toMatchObject({ status: 'uncertain' });
    expect(updates[0].values).not.toHaveProperty('result');
  });
});
