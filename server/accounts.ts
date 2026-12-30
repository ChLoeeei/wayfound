/**
 * Accounts, ratings and product events on the server (plan Sprint 6, items
 * 17, 18, 19, 39). Everything here uses the secret key; the browser never
 * writes these tables directly (migration 0007 gives them no write policy).
 *
 *   userFromRequest   the signed-in user from the request's Bearer token
 *                     (verified by Supabase Auth), or null; used to tag the
 *                     run in the event log so account deletion removes it
 *   deleteAccount     deletes the auth user; trips, preferences, ratings and
 *                     event-log runs go with it (on delete cascade)
 *   saveRating        one rating per trip per rater (user id, or a random
 *                     browser id), changeable; the trip is kept only when the
 *                     user ticked consent, and a ≤ 2-star rating with consent
 *                     goes to the review queue (item 17)
 *   recordProductEvent event name + random session id + time (item 18)
 *
 * Without the secret key, ratings and events are kept in memory (local demo).
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { publicKeyProblem } from './events/sinks';
import { toShareable } from '../src/lib/shareable';
import type { Itinerary } from '../src/types';

let admin: SupabaseClient | null | undefined;
export function adminDb(): SupabaseClient | null {
  if (admin === undefined) {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    admin = url && key && !publicKeyProblem(key) ? createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }) : null;
  }
  return admin;
}
/** Test hook. */
export function __setAdminDb(db: SupabaseClient | null | undefined) {
  admin = db;
}

export async function userFromRequest(authHeader: string | undefined): Promise<{ id: string; email?: string } | null> {
  const token = /^Bearer\s+(.+)$/i.exec(authHeader ?? '')?.[1];
  const db = adminDb();
  if (!token || !db) return null;
  try {
    const { data, error } = await db.auth.getUser(token);
    if (error || !data.user) return null;
    return { id: data.user.id, email: data.user.email ?? undefined };
  } catch {
    return null;
  }
}

export class AccountUnavailableError extends Error {
  constructor() {
    super('Accounts need SUPABASE_URL and the secret SUPABASE_SERVICE_ROLE_KEY on the server.');
    this.name = 'AccountUnavailableError';
  }
}

export async function deleteAccount(userId: string): Promise<void> {
  const db = adminDb();
  if (!db) throw new AccountUnavailableError();
  // Event-log runs reference the user with on delete cascade, ratings and
  // trips too; delete explicitly first anyway so a failed auth deletion
  // still leaves no data behind.
  for (const table of ['trip_ratings', 'itineraries', 'user_memory', 'agent_runs']) {
    const { error } = await db.from(table).delete().eq('user_id', userId);
    if (error && !/does not exist/.test(error.message)) throw new Error(`delete ${table}: ${error.message}`);
  }
  const { error } = await db.auth.admin.deleteUser(userId);
  if (error) throw new Error(`delete user: ${error.message}`);
}

export const RATING_REASONS = ['too_rushed', 'wrong_places', 'bad_route', 'not_my_taste', 'other'] as const;
export type RatingReason = (typeof RATING_REASONS)[number];

export interface RatingInput {
  tripKey: string;
  rater: string;
  userId?: string | null;
  stars: number;
  reasons?: string[];
  comment?: string;
  consent?: boolean;
  trip?: Itinerary;
}

export interface StoredRating {
  tripKey: string;
  rater: string;
  userId: string | null;
  stars: number;
  reasons: RatingReason[];
  comment: string | null;
  consent: boolean;
  tripSnapshot: unknown | null;
  reviewStatus: 'none' | 'pending';
}

export class RatingInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RatingInputError';
  }
}

/** Validates and shapes a rating; pure (tested without a database). */
export function shapeRating(r: RatingInput): StoredRating {
  if (typeof r.tripKey !== 'string' || !/^[\w:.-]{4,80}$/.test(r.tripKey)) throw new RatingInputError('tripKey is required.');
  if (typeof r.rater !== 'string' || !/^[\w-]{8,64}$/.test(r.rater)) throw new RatingInputError('rater is required.');
  const stars = Math.round(Number(r.stars));
  if (!(stars >= 1 && stars <= 5)) throw new RatingInputError('stars must be 1 to 5.');
  const reasons = [...new Set((r.reasons ?? []).filter((x): x is RatingReason => (RATING_REASONS as readonly string[]).includes(x)))];
  const comment = typeof r.comment === 'string' && r.comment.trim() ? r.comment.trim().slice(0, 500) : null;
  const consent = r.consent === true;
  return {
    tripKey: r.tripKey,
    rater: r.userId ?? r.rater,
    userId: r.userId ?? null,
    stars,
    reasons,
    comment,
    consent,
    // Only with consent, and only the allow-listed trip fields (no booked hotel/flight, no ids of the user).
    tripSnapshot: consent && r.trip ? toShareable(r.trip) : null,
    reviewStatus: consent && stars <= 2 ? 'pending' : 'none',
  };
}

const memoryRatings = new Map<string, StoredRating>();
const memoryEvents: Array<{ name: string; session: string; at: string }> = [];

export async function saveRating(input: RatingInput): Promise<StoredRating> {
  const r = shapeRating(input);
  const db = adminDb();
  if (!db) {
    memoryRatings.set(`${r.tripKey}|${r.rater}`, r);
    return r;
  }
  const { error } = await db.from('trip_ratings').upsert(
    {
      trip_key: r.tripKey,
      rater: r.rater,
      user_id: r.userId,
      stars: r.stars,
      reasons: r.reasons,
      comment: r.comment,
      consent: r.consent,
      trip_snapshot: r.tripSnapshot,
      review_status: r.reviewStatus,
    },
    { onConflict: 'trip_key,rater' },
  );
  if (error) throw new Error(`rating upsert: ${error.message}`);
  return r;
}

export async function loadRating(tripKey: string, rater: string): Promise<Pick<StoredRating, 'stars' | 'reasons' | 'comment' | 'consent'> | null> {
  const db = adminDb();
  if (!db) {
    const r = memoryRatings.get(`${tripKey}|${rater}`);
    return r ? { stars: r.stars, reasons: r.reasons, comment: r.comment, consent: r.consent } : null;
  }
  const { data, error } = await db.from('trip_ratings').select('stars, reasons, comment, consent').eq('trip_key', tripKey).eq('rater', rater).maybeSingle();
  if (error) throw new Error(`rating read: ${error.message}`);
  return data ? { stars: data.stars, reasons: data.reasons ?? [], comment: data.comment, consent: data.consent } : null;
}

export const PRODUCT_EVENTS = ['generate_start', 'generate_done', 'generate_failed', 'edit', 'export', 'share', 'rate', 'return_visit'] as const;
export type ProductEvent = (typeof PRODUCT_EVENTS)[number];

/** false only for a malformed event (unknown name, bad session id). */
export async function recordProductEvent(name: string, session: string): Promise<boolean> {
  if (!(PRODUCT_EVENTS as readonly string[]).includes(name) || !/^[\w-]{8,64}$/.test(session)) return false;
  const db = adminDb();
  if (!db) {
    memoryEvents.push({ name, session, at: new Date().toISOString() });
    if (memoryEvents.length > 5000) memoryEvents.shift();
    return true;
  }
  const { error } = await db.from('product_events').insert({ name, session });
  // Fire and forget: a storage failure is logged, never shown to the visitor.
  if (error) console.warn('[product-events] insert failed:', error.message);
  return true;
}

/** Test hook. */
export function __memoryStores() {
  return { memoryRatings, memoryEvents };
}
