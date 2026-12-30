/**
 * Google Maps Platform adapter (plan item 41): Places API (New) Text Search
 * and Place Details, Routes API computeRoutes. Used for trips outside
 * mainland China when Google is enabled and has free-tier room left.
 *
 * Billing: only fields of the tier we need are requested — name, address,
 * location and type are Text Search / Place Details **Pro** (5,000 free per
 * month each); rating would be Enterprise (1,000), so it is not requested.
 * computeRoutes with distance and duration only, no traffic, is
 * **Essentials** (10,000). Every call is counted per billing item and month
 * through a usage gate (server/rateLimit.ts Budget.consumeProvider in the
 * server, a memory counter otherwise); at GOOGLE_SWITCH_SHARE (90 %) of the
 * free amount Google stops being chosen for new trips, and a call past it is
 * refused. A quota error from Google marks Google exhausted for this process.
 *
 * Terms: Google content may not be cached or stored except place ids, so
 * this adapter never goes through the tool cache (cache.ts refuses the
 * "google" provider) and the event log keeps only ids and a hash of its
 * results (server/events/recorder.ts redaction).
 */
import { assertAllowedHost } from '../tools/http';
import type { DistanceResult, Poi, PoiSearchResult } from '../tools/provider';

const PLACES = 'https://places.googleapis.com/v1';
const ROUTES = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const TIMEOUT_MS = 10_000;

/** Billing items we use, with Google's monthly free amount (Google pricing page, Dec 2026). */
export const GOOGLE_SKUS = {
  text_search_pro: { field: 'places.id,places.displayName,places.formattedAddress,places.location,places.primaryType', freeMonthly: 5_000 },
  place_details_pro: { field: 'id,displayName,formattedAddress,location,primaryType', freeMonthly: 5_000 },
  compute_routes_essentials: { field: 'routes.duration,routes.distanceMeters', freeMonthly: 10_000 },
} as const;
export type GoogleSku = keyof typeof GOOGLE_SKUS;

/** Share of the free amount after which Google is no longer used (plan: about 90 %). */
export function googleSwitchShare(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env.GOOGLE_SWITCH_SHARE);
  return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.9;
}

export const capFor = (sku: GoogleSku) => Math.floor(GOOGLE_SKUS[sku].freeMonthly * googleSwitchShare());

export class GoogleQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleQuotaError';
  }
}

/** Counts one call of `sku` against its monthly cap; false = over the cap, do not call. */
export type GoogleUsageGate = (sku: GoogleSku | 'place_details_photos', cap: number) => Promise<boolean>;

const memoryCounts = new Map<string, number>();
const memoryGate: GoogleUsageGate = async (sku, cap) => {
  const k = `${new Date().toISOString().slice(0, 7)}|${sku}`;
  const n = memoryCounts.get(k) ?? 0;
  if (cap > 0 && n + 1 > cap) return false;
  memoryCounts.set(k, n + 1);
  return true;
};

let gate: GoogleUsageGate = memoryGate;
let exhaustedUntil = 0;

/** The current gate (server/placePhotos.ts counts photos through it too). */
export function getGoogleUsageGate(): GoogleUsageGate {
  return gate;
}

/** The server plugs its database-backed budget in here. */
export function setGoogleUsageGate(g: GoogleUsageGate | null) {
  gate = g ?? memoryGate;
}

/** Google can be chosen for a new trip: key set, not switched off, no quota error this month. */
export function googleAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.GOOGLE_MAPS_SERVER_KEY?.trim() && env.GOOGLE_MAPS !== 'off' && Date.now() >= exhaustedUntil;
}

function markExhausted(reason: string) {
  const d = new Date();
  exhaustedUntil = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  console.warn(`[maps] Google marked exhausted until ${new Date(exhaustedUntil).toISOString()}: ${reason}`);
}

/** Test hooks. */
export function __resetGoogleState() {
  memoryCounts.clear();
  exhaustedUntil = 0;
  gate = memoryGate;
}

async function call(sku: GoogleSku, url: string, init: RequestInit): Promise<any> {
  if (!(await gate(sku, capFor(sku)))) {
    throw new GoogleQuotaError(`Google ${sku}: ${Math.round(googleSwitchShare() * 100)}% of the monthly free amount used`);
  }
  assertAllowedHost(url);
  const key = process.env.GOOGLE_MAPS_SERVER_KEY;
  if (!key) throw new Error('GOOGLE_MAPS_SERVER_KEY is not set');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': GOOGLE_SKUS[sku].field, ...(init.headers ?? {}) },
    });
    const body: any = await res.json().catch(() => ({}));
    if (res.status === 429 || body?.error?.status === 'RESOURCE_EXHAUSTED') {
      markExhausted(body?.error?.message ?? `HTTP ${res.status}`);
      throw new GoogleQuotaError(`Google ${sku} quota: ${body?.error?.message ?? res.status}`);
    }
    if (!res.ok) throw new Error(`Google ${sku} HTTP ${res.status}: ${String(body?.error?.message ?? '').slice(0, 200)}`);
    return body;
  } finally {
    clearTimeout(timer);
  }
}

function toPoi(p: any): Poi | null {
  const lat = p?.location?.latitude;
  const lng = p?.location?.longitude;
  if (!p?.id || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return {
    id: `google:${p.id}`,
    name: p.displayName?.text ?? '',
    address: p.formattedAddress ?? '',
    location: `${lng},${lat}`,
    type: p.primaryType ?? '',
  };
}

export async function searchPlaces(keywords: string, region?: string, limit = 10): Promise<PoiSearchResult> {
  const body = await call('text_search_pro', `${PLACES}/places:searchText`, {
    method: 'POST',
    body: JSON.stringify({ textQuery: region ? `${keywords} ${region}` : keywords, pageSize: Math.min(Math.max(limit, 1), 20) }),
  });
  const pois = (body.places ?? []).map(toPoi).filter((p: Poi | null): p is Poi => !!p);
  return { pois, count: pois.length };
}

export async function getPoiDetails(id: string): Promise<Poi | null> {
  const raw = id.startsWith('google:') ? id.slice('google:'.length) : id;
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  const body = await call('place_details_pro', `${PLACES}/places/${raw}`, { method: 'GET' });
  return toPoi(body);
}

export async function calculateDistance(origin: { lat: number; lng: number }, destination: { lat: number; lng: number }): Promise<DistanceResult> {
  const body = await call('compute_routes_essentials', ROUTES, {
    method: 'POST',
    body: JSON.stringify({
      origin: { location: { latLng: { latitude: origin.lat, longitude: origin.lng } } },
      destination: { location: { latLng: { latitude: destination.lat, longitude: destination.lng } } },
      travelMode: 'DRIVE',
    }),
  });
  const r = body.routes?.[0];
  if (!r) throw new Error('Google computeRoutes returned no route');
  return { distanceMeters: Number(r.distanceMeters ?? 0), durationSeconds: Number(String(r.duration ?? '0s').replace(/s$/, '')) };
}
