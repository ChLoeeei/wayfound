import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { readFileSync, readdirSync } from 'node:fs';
import { __memoryStores, __setAdminDb, deleteAccount, loadRating, recordProductEvent, saveRating, shapeRating, userFromRequest } from '../../server/accounts';
import { MAX_LOCAL, localTrips, localTripsNotInAccount, removeLocalTrip, saveLocalTrip, withTripKey } from '../../src/lib/trips';
import RatingBar from '../../src/components/RatingBar';
import type { Itinerary } from '../../src/types';

const trip = (over: Partial<Itinerary> = {}): Itinerary => ({ title: 'T', destination: 'Tokyo', startDate: '2027-01-04', endDate: '2027-01-05', days: [{ dayNumber: 1, theme: '', slots: [] }], ...over }) as Itinerary;

beforeEach(() => {
  __setAdminDb(null);
  __memoryStores().memoryRatings.clear();
  __memoryStores().memoryEvents.length = 0;
  window.localStorage.clear();
});

describe('ratings (item 39) and the review queue (item 17)', () => {
  it('a low rating goes to the queue only with consent; the trip is kept only with consent', () => {
    const base = { tripKey: 't-abcdef12', rater: 'anon-12345678', stars: 1, trip: trip({ logistics: { hotel: { name: 'Secret Hotel' } } as any }) };
    const no = shapeRating({ ...base, consent: false });
    expect(no).toMatchObject({ reviewStatus: 'none', tripSnapshot: null, consent: false });
    const yes = shapeRating({ ...base, consent: true });
    expect(yes.reviewStatus).toBe('pending');
    expect(JSON.stringify(yes.tripSnapshot)).not.toContain('Secret Hotel'); // allow-listed fields only
    expect(shapeRating({ ...base, stars: 3, consent: true }).reviewStatus).toBe('none');
  });

  it('checks its input: stars 1–5, known reasons only, comment trimmed and capped', () => {
    expect(() => shapeRating({ tripKey: 't-abcdef12', rater: 'anon-12345678', stars: 6 })).toThrow();
    expect(() => shapeRating({ tripKey: 'x', rater: 'anon-12345678', stars: 3 })).toThrow();
    const r = shapeRating({ tripKey: 't-abcdef12', rater: 'anon-12345678', stars: 4, reasons: ['too_rushed', 'hack', 'too_rushed'], comment: `  ${'a'.repeat(600)} ` });
    expect(r.reasons).toEqual(['too_rushed']);
    expect(r.comment).toHaveLength(500);
  });

  it('one rating per trip per rater, changeable; a signed-in user rates as their account', async () => {
    await saveRating({ tripKey: 't-abcdef12', rater: 'anon-12345678', stars: 2 });
    await saveRating({ tripKey: 't-abcdef12', rater: 'anon-12345678', stars: 5 });
    expect(__memoryStores().memoryRatings.size).toBe(1);
    expect((await loadRating('t-abcdef12', 'anon-12345678'))?.stars).toBe(5);
    const signedIn = await saveRating({ tripKey: 't-abcdef12', rater: 'anon-12345678', userId: 'user-uuid-1', stars: 3 });
    expect(signedIn.rater).toBe('user-uuid-1');
  });
});

describe('product data (item 18)', () => {
  it('only known event names and a random session id; nothing else is stored', async () => {
    expect(await recordProductEvent('generate_start', 'anon-12345678')).toBe(true);
    expect(await recordProductEvent('drop_table', 'anon-12345678')).toBe(false);
    expect(await recordProductEvent('export', '1.2.3.4')).toBe(false);
    expect(Object.keys(__memoryStores().memoryEvents[0]).sort()).toEqual(['at', 'name', 'session']);
  });
});

describe('accounts (item 19)', () => {
  it('no token or no server key: no user', async () => {
    expect(await userFromRequest(undefined)).toBeNull();
    expect(await userFromRequest('Bearer abc')).toBeNull();
  });

  it('deleting an account removes trips, preferences, ratings and runs, then the user', async () => {
    const deleted: string[] = [];
    const db: any = {
      from: (table: string) => ({ delete: () => ({ eq: async (col: string, id: string) => (deleted.push(`${table}.${col}=${id}`), { error: null }) }) }),
      auth: { admin: { deleteUser: async (id: string) => (deleted.push(`auth=${id}`), { error: null }) } },
    };
    __setAdminDb(db);
    await deleteAccount('u1');
    expect(deleted).toEqual(['trip_ratings.user_id=u1', 'itineraries.user_id=u1', 'user_memory.user_id=u1', 'agent_runs.user_id=u1', 'auth=u1']);
  });

  it('every table in migration 0007 has row-level security and no browser write policy', () => {
    const sql = readFileSync('supabase/migrations/0007_accounts_ratings.sql', 'utf8');
    for (const table of ['trip_ratings', 'product_events']) expect(sql).toContain(`alter table public.${table} enable row level security`);
    expect(sql).not.toMatch(/for (insert|update|delete)/);
    // and every table created in any migration has RLS
    const all = readdirSync('supabase/migrations').map(f => readFileSync(`supabase/migrations/${f}`, 'utf8')).join('\n');
    const tables = [...all.matchAll(/create table if not exists public\.(\w+)/g)].map(m => m[1]);
    for (const t of tables) expect(all, t).toContain(`alter table public.${t} enable row level security`);
  });
});

describe('trips kept in the browser (items 15, 19)', () => {
  it('newest first, at most 5, the same trip replaced; Google trips kept as place ids', () => {
    for (let i = 0; i < 7; i++) saveLocalTrip(withTripKey(trip({ title: `T${i}` })));
    expect(localTrips()).toHaveLength(MAX_LOCAL);
    expect(localTrips()[0].itinerary.title).toBe('T6');
    const first = localTrips()[0];
    saveLocalTrip({ ...first.itinerary, title: 'T6 edited' });
    expect(localTrips().filter(t => t.tripKey === first.tripKey)).toHaveLength(1);
    const g = withTripKey(trip({ mapProvider: 'google', days: [{ dayNumber: 1, theme: '', slots: [{ period: 'morning', places: [{ id: 'p', name: 'Kayaba', poiId: 'google:abc', type: 'cafe', coordinates: { lat: 1, lng: 2 }, estimatedCost: 0, duration: 30 } as any] }] }] as any }));
    saveLocalTrip(g);
    expect(localTrips()[0].itinerary.googleContent).toBe('ids-only');
    expect(JSON.stringify(localTrips()[0])).not.toContain('Kayaba');
    removeLocalTrip(g.tripKey!);
    expect(localTrips().some(t => t.tripKey === g.tripKey)).toBe(false);
  });

  it('trips already in the account are not offered again on sign-in', () => {
    saveLocalTrip(withTripKey(trip()));
    saveLocalTrip(withTripKey(trip({ id: 'row-1' })));
    expect(localTripsNotInAccount()).toHaveLength(1);
  });
});

describe('the rating row', () => {
  it('a star sends right away; reasons and consent are optional, consent unticked, the trip sent only with consent', async () => {
    const bodies: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
      if (init?.method === 'POST') {
        const b = JSON.parse(init.body);
        bodies.push(b);
        return { ok: true, json: async () => ({ stars: b.stars, reasons: b.reasons, comment: b.comment, consent: b.consent }) };
      }
      return { ok: true, json: async () => ({ rating: null }) };
    }));
    render(<RatingBar itinerary={withTripKey(trip())} />);
    fireEvent.click(screen.getByTestId('rate-2'));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ stars: 2, consent: false });
    expect(bodies[0].trip).toBeUndefined();
    expect((screen.getByTestId('rating-consent') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByTestId('reason-too_rushed'));
    fireEvent.click(screen.getByTestId('rating-consent'));
    fireEvent.click(screen.getByTestId('rating-submit'));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toMatchObject({ stars: 2, reasons: ['too_rushed'], consent: true });
    expect(bodies[1].trip.title).toBe('T');
    vi.unstubAllGlobals();
  });
});
