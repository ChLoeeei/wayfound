/**
 * Where trips are kept (plan items 15, 19).
 *
 *   browser   the last MAX_LOCAL trips, for everyone (a refresh keeps the
 *             trip; guests need nothing else)
 *   account   signed in: every trip is also a row in `itineraries` (owner-
 *             only row-level security, migration 0001), updated as it is
 *             edited; "my trips" lists them
 *
 * Google trips are kept as place ids only in both places (Google terms,
 * src/lib/shareable.ts) and filled back in through /api/hydrate on opening.
 */
import type { Itinerary } from '../types';
import { supabase } from '../supabase';
import { stripGoogleContent } from './shareable';
import { newTripKey } from './anon';

export const MAX_LOCAL = 5;
const LOCAL_KEY = 'wayfound.trips';

export interface LocalTrip {
  tripKey: string;
  savedAt: string;
  itinerary: Itinerary;
}

export function withTripKey(it: Itinerary): Itinerary {
  return it.tripKey ? it : { ...it, tripKey: newTripKey() };
}

export function localTrips(): LocalTrip[] {
  try {
    const raw = window.localStorage.getItem(LOCAL_KEY);
    const v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter(t => t && typeof t.tripKey === 'string' && t.itinerary?.days) : [];
  } catch {
    return [];
  }
}

function writeLocal(list: LocalTrip[]) {
  try {
    window.localStorage.setItem(LOCAL_KEY, JSON.stringify(list.slice(0, MAX_LOCAL)));
  } catch {
    // quota / private mode: the trip just isn't kept
  }
}

/** Newest first; the same trip replaces its older copy. */
export function saveLocalTrip(it: Itinerary, now = new Date().toISOString()): void {
  if (!it.tripKey) return;
  const rest = localTrips().filter(t => t.tripKey !== it.tripKey);
  writeLocal([{ tripKey: it.tripKey, savedAt: now, itinerary: stripGoogleContent(it) }, ...rest]);
}

export function removeLocalTrip(tripKey: string): void {
  writeLocal(localTrips().filter(t => t.tripKey !== tripKey));
}

/** Local trips not in the account yet (asked about on sign-in). */
export function localTripsNotInAccount(): LocalTrip[] {
  return localTrips().filter(t => !t.itinerary.id);
}

// ---- Account ("my trips") ----

export interface CloudTripRow {
  id: string;
  name: string | null;
  title: string;
  destination: string;
  startDate: string;
  endDate: string;
  days: number;
  updatedAt: string;
}

export async function listCloudTrips(): Promise<CloudTripRow[]> {
  const { data, error } = await supabase.from('itineraries').select('id, name, payload, updated_at').eq('is_public', false).order('updated_at', { ascending: false });
  if (error) throw error;
  return (data ?? []).map(r => {
    const p = (r.payload ?? {}) as Itinerary;
    return {
      id: r.id,
      name: r.name ?? null,
      title: p.title ?? '',
      destination: p.destination ?? '',
      startDate: p.startDate ?? '',
      endDate: p.endDate ?? '',
      days: Array.isArray(p.days) ? p.days.length : 0,
      updatedAt: r.updated_at,
    };
  });
}

export async function loadCloudTrip(id: string): Promise<Itinerary> {
  const { data, error } = await supabase.from('itineraries').select('id, name, payload').eq('id', id).single();
  if (error) throw error;
  return { ...(data.payload as Itinerary), id: data.id };
}

/** Insert the first time, update after; returns the row id. */
export async function upsertCloudTrip(it: Itinerary, userId: string): Promise<string> {
  const payload = stripGoogleContent({ ...it, id: undefined });
  if (it.id) {
    const { error } = await supabase.from('itineraries').update({ payload }).eq('id', it.id);
    if (error) throw error;
    return it.id;
  }
  const { data, error } = await supabase.from('itineraries').insert({ user_id: userId, payload, is_public: false }).select('id').single();
  if (error) throw error;
  return data.id as string;
}

export async function renameCloudTrip(id: string, name: string): Promise<void> {
  const { error } = await supabase.from('itineraries').update({ name: name.trim().slice(0, 120) || null }).eq('id', id);
  if (error) throw error;
}

export async function duplicateCloudTrip(id: string, userId: string, copySuffix: string): Promise<string> {
  const { data, error } = await supabase.from('itineraries').select('name, payload').eq('id', id).single();
  if (error) throw error;
  const p = data.payload as Itinerary;
  const name = `${data.name || p.title} ${copySuffix}`.slice(0, 120);
  const ins = await supabase.from('itineraries').insert({ user_id: userId, payload: { ...p, tripKey: newTripKey() }, name, is_public: false }).select('id').single();
  if (ins.error) throw ins.error;
  return ins.data.id as string;
}

export async function deleteCloudTrip(id: string): Promise<void> {
  const { error } = await supabase.from('itineraries').delete().eq('id', id);
  if (error) throw error;
}

/** Moves the browser's trips into the account; each local copy then carries its row id. */
export async function moveLocalTripsToAccount(userId: string): Promise<number> {
  let moved = 0;
  const list = localTrips();
  for (const t of list) {
    if (t.itinerary.id) continue;
    t.itinerary.id = await upsertCloudTrip(t.itinerary, userId);
    moved++;
  }
  writeLocal(list);
  return moved;
}

/** Fills a Google trip back in (names, coordinates) when it was kept as place ids. */
export async function hydrateIfNeeded(it: Itinerary): Promise<Itinerary> {
  if (it.googleContent !== 'ids-only') return it;
  const res = await fetch(`${process.env.API_BASE_URL ?? ''}/api/hydrate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ itinerary: it }) });
  if (!res.ok) throw Object.assign(new Error('google_unavailable'), { code: 'google_unavailable' });
  return { ...(await res.json()), id: it.id, tripKey: it.tripKey };
}

/** Everything of the user's, as one JSON file (settings → export). */
export async function exportAccountData(userId: string): Promise<Record<string, unknown>> {
  const [trips, memory, ratings] = await Promise.all([
    supabase.from('itineraries').select('id, name, payload, created_at, updated_at').eq('user_id', userId),
    supabase.from('user_memory').select('*').eq('user_id', userId),
    supabase.from('trip_ratings').select('trip_key, stars, reasons, comment, consent, created_at, updated_at').eq('user_id', userId),
  ]);
  return {
    exportedAt: new Date().toISOString(),
    trips: trips.data ?? [],
    preferences: memory.data?.[0] ?? null,
    ratings: ratings.data ?? [],
  };
}
