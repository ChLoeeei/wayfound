/**
 * Shared trips (plan Sprint 4). The browser no longer reads or writes the
 * itineraries table for sharing (migration 0006 removed the public
 * policies); the server does, with the secret key:
 *
 *   shareTrip(it)        stores toShareable(it) — allow-listed fields, Google
 *                        content reduced to place ids — and returns its id
 *   loadSharedTrip(id)   reads exactly that row; a Google trip gets its
 *                        names and coordinates back from Place Details
 *                        (counted like every Google call; at the 90 % cap
 *                        or on any failure the reader is told to try later,
 *                        never shown another map's data)
 *   hydrateGoogleTrip(it) the same filling-in for a saved trip
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Itinerary } from '../src/types';
import { googlePlaceIds, isGooglePlaceId, toShareable } from '../src/lib/shareable';
import { publicKeyProblem } from './events/sinks';
import { getMapAdapter } from './maps';
import { parseLngLat } from './tools/provider';

const ID_PATTERN = /^[0-9a-f-]{36}$/;

export class ShareUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShareUnavailableError';
  }
}

/** A Google trip could not be filled in (quota, network): ask the reader to come back later. */
export class GoogleContentUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleContentUnavailableError';
  }
}

let admin: SupabaseClient | null | undefined;
function db(): SupabaseClient {
  if (admin === undefined) {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    admin = url && key && !publicKeyProblem(key) ? createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }) : null;
  }
  if (!admin) throw new ShareUnavailableError('Sharing needs SUPABASE_URL and the secret SUPABASE_SERVICE_ROLE_KEY on the server.');
  return admin;
}

export async function shareTrip(it: Itinerary): Promise<string> {
  const now = new Date().toISOString();
  const { data, error } = await db()
    .from('itineraries')
    .insert({ user_id: null, payload: toShareable(it), is_public: true, created_at: now, updated_at: now })
    .select('id')
    .single();
  if (error) throw new Error(`share insert: ${error.message}`);
  return data.id as string;
}

export async function loadSharedTrip(id: string, getPoi = defaultGetPoi): Promise<Itinerary | null> {
  if (!ID_PATTERN.test(id)) return null;
  const { data, error } = await db().from('itineraries').select('payload').eq('id', id).eq('is_public', true).maybeSingle();
  if (error) throw new Error(`share select: ${error.message}`);
  if (!data) return null;
  return hydrateGoogleTrip(data.payload as Itinerary, getPoi);
}

type GetPoi = (poiId: string) => Promise<{ name: string; location: string } | null>;
const defaultGetPoi: GetPoi = id => getMapAdapter('google').getPoiDetails(id);

/** Fills Google names and coordinates back into an ids-only Google trip. Other trips come back unchanged. */
export async function hydrateGoogleTrip(it: Itinerary, getPoi: GetPoi = defaultGetPoi): Promise<Itinerary> {
  if (it.mapProvider !== 'google' || it.googleContent !== 'ids-only') return it;
  const ids = [...new Set(googlePlaceIds(it))];
  const found = new Map<string, { name: string; coordinates: { lat: number; lng: number } }>();
  for (const id of ids) {
    let poi: Awaited<ReturnType<GetPoi>>;
    try {
      poi = await getPoi(id);
    } catch (err: any) {
      throw new GoogleContentUnavailableError(`Google place details unavailable: ${err?.message ?? err}`);
    }
    const c = poi ? parseLngLat(poi.location) : null;
    if (poi && c) found.set(id, { name: poi.name, coordinates: c });
  }
  const out: Itinerary = JSON.parse(JSON.stringify(it));
  delete out.googleContent;
  for (const d of out.days ?? []) {
    for (const s of d.slots ?? []) {
      // A stop Google no longer knows is dropped rather than shown without a name or position.
      s.places = (s.places ?? []).filter(p => !isGooglePlaceId(p.poiId) || found.has(p.poiId!));
      for (const p of s.places) {
        const g = isGooglePlaceId(p.poiId) ? found.get(p.poiId) : undefined;
        if (g) Object.assign(p, g);
      }
    }
  }
  return out;
}

/** Test hook. */
export function __setShareDb(client: SupabaseClient | null) {
  admin = client;
}
