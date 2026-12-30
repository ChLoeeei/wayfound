/**
 * Map providers (optimization plan item 41, Sprint 3).
 *
 * One itinerary uses exactly one map provider, decided by code before
 * generation and stored on the itinerary as `mapProvider`; search, details,
 * routes, the base map and later edits all read it and it never changes.
 *
 *   amap  mainland China (Amap / 高德)
 *   free  everywhere else, incl. Hong Kong, Macau and Taiwan: the existing
 *         Geoapify → Overpass → ORS → Mapbox chain (server/tools/mapbox.ts)
 *   google  outside mainland China when Google is enabled and has free-tier
 *         room (chooseTripProvider; server/maps/google.ts)
 *
 * The decision (decideMapProvider) looks up the destination's country with
 * Geoapify. Geoapify reports Hong Kong and Macau as country "cn", so a "cn"
 * result only counts as mainland when its time zone and ISO 3166-2 code are
 * not Hong Kong's or Macau's. If the lookup fails, the existing city list
 * decides (isLikelyMainlandChina). The model never chooses.
 */
import * as amap from '../tools/amap';
import * as free from '../tools/mapbox';
import { cachedToolCall } from '../tools/cache';
import { isLikelyMainlandChina, type DistanceResult, type Poi, type PoiSearchResult } from '../tools/provider';
import { assertAllowedHost } from '../tools/http';
import * as google from './google';

export type MapProviderId = 'amap' | 'google' | 'free';
export const MAP_PROVIDERS: MapProviderId[] = ['amap', 'google', 'free'];

export function isMapProviderId(v: unknown): v is MapProviderId {
  return v === 'amap' || v === 'google' || v === 'free';
}

/** What every map provider offers the tools; the base map is chosen on the client from the same id. */
export interface MapAdapter {
  readonly id: MapProviderId;
  /**
   * First part of tool-cache keys and the in-run memo. Kept as the labels the
   * recordings already use ("amap", "mapbox" for the free chain), so the
   * existing recordings stay valid.
   */
  readonly cacheLabel: string;
  searchPlaces(keywords: string, region?: string, limit?: number): Promise<PoiSearchResult>;
  getPoiDetails(id: string): Promise<Poi | null>;
  calculateDistance(origin: { lat: number; lng: number }, destination: { lat: number; lng: number }): Promise<DistanceResult>;
}

export const amapAdapter: MapAdapter = {
  id: 'amap',
  cacheLabel: 'amap',
  searchPlaces: (k, r, l) => amap.searchPlaces(k, r, l),
  getPoiDetails: id => amap.getPoiDetails(id),
  calculateDistance: (o, d) => amap.calculateDistance(o, d),
};

export const freeAdapter: MapAdapter = {
  id: 'free',
  cacheLabel: 'mapbox',
  searchPlaces: (k, r, l) => free.searchPlaces(k, r, l),
  getPoiDetails: id => free.getPoiDetails(id),
  calculateDistance: (o, d) => free.calculateDistance(o, d),
};

export const googleAdapter: MapAdapter = {
  id: 'google',
  // In NO_STORE_SOURCES: never cached, never memoized (Google terms).
  cacheLabel: 'google',
  searchPlaces: (k, r, l) => google.searchPlaces(k, r, l),
  getPoiDetails: id => google.getPoiDetails(id),
  calculateDistance: (o, d) => google.calculateDistance(o, d),
};

export function getMapAdapter(id: MapProviderId): MapAdapter {
  if (id === 'amap') return amapAdapter;
  if (id === 'free') return freeAdapter;
  return googleAdapter;
}

/** How much of each Google billing item is used this month (the server reads its budget table). */
export type GoogleUsagePeek = (sku: google.GoogleSku) => Promise<number>;

/**
 * The provider for a new trip: amap in mainland China; elsewhere Google when
 * it is allowed in this configuration, available (keys set, not switched off,
 * no quota error) and every billing item it uses is under its cap; else free.
 * A trip keeps its provider afterwards; this is only for new trips.
 */
export async function chooseTripProvider(
  destination: string,
  opts: { googleAllowed: boolean; peek?: GoogleUsagePeek; lookup?: (d: string) => Promise<CountryLookup | null> },
): Promise<MapProviderDecision> {
  const d = await decideMapProvider(destination, opts.lookup);
  if (d.provider !== 'free' || !opts.googleAllowed || !google.googleAvailable() || !process.env.GOOGLE_MAPS_BROWSER_KEY?.trim()) return d;
  if (opts.peek) {
    for (const sku of Object.keys(google.GOOGLE_SKUS) as google.GoogleSku[]) {
      const used = await opts.peek(sku);
      if (used >= google.capFor(sku)) return { ...d, reason: `${d.reason}; Google ${sku} at ${used}/${google.capFor(sku)} this month, using free` };
    }
  }
  return { ...d, provider: 'google', reason: `${d.reason}; Google has free-tier room` };
}

/** The previous rule, kept as the fallback: city list / "China" keywords. */
export function cityListProvider(destination: string): MapProviderId {
  return isLikelyMainlandChina(destination) ? 'amap' : 'free';
}

export interface CountryLookup {
  countryCode: string | null;
  timezone?: string | null;
  iso3166_2?: string | null;
  city?: string | null;
}

export interface MapProviderDecision {
  provider: MapProviderId;
  method: 'country-code' | 'city-list';
  countryCode: string | null;
  /** Why: e.g. "cn, Asia/Shanghai" or "lookup failed: …". */
  reason: string;
}

const SAR_TIMEZONES = new Set(['Asia/Hong_Kong', 'Asia/Macau', 'Asia/Macao']);
const SAR_ISO = new Set(['CN-HK', 'CN-MO', 'CN-91', 'CN-92']);

/** Mainland China = country "cn" that is not Hong Kong or Macau. */
export function isMainlandChina(c: CountryLookup): boolean {
  if (c.countryCode !== 'cn') return false;
  if (c.timezone && SAR_TIMEZONES.has(c.timezone)) return false;
  if (c.iso3166_2 && SAR_ISO.has(c.iso3166_2.toUpperCase())) return false;
  if (c.city && /^(hong kong|macau|macao)$/i.test(c.city)) return false;
  return true;
}

const GEOCODE_URL = 'https://api.geoapify.com/v1/geocode/search';

/** Geoapify forward geocode of the destination, first result's country fields. Null when there is none. */
async function geoapifyCountry(destination: string): Promise<CountryLookup | null> {
  const key = process.env.GEOAPIFY_PLACES_API_KEY;
  if (!key) throw new Error('GEOAPIFY_PLACES_API_KEY is not set');
  const url = `${GEOCODE_URL}?${new URLSearchParams({ text: destination, limit: '1', format: 'json', lang: 'en', apiKey: key })}`;
  assertAllowedHost(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`Geoapify geocode HTTP ${res.status}`);
    const r = ((await res.json()) as any)?.results?.[0];
    if (!r?.country_code) return null;
    return { countryCode: String(r.country_code).toLowerCase(), timezone: r.timezone?.name ?? null, iso3166_2: r.iso3166_2 ?? null, city: r.city ?? null };
  } finally {
    clearTimeout(timer);
  }
}

const decided = new Map<string, MapProviderDecision>();

/**
 * Picks the map provider for a destination. Cached per process and, with
 * TOOL_CACHE_DIR, on disk (so evals and replays decide the same way).
 * `lookup` is injectable for tests.
 */
export async function decideMapProvider(
  destination: string,
  lookup: (d: string) => Promise<CountryLookup | null> = d =>
    cachedToolCall(['geoapify-http', 'country', d], () => geoapifyCountry(d), v => !!v?.countryCode),
): Promise<MapProviderDecision> {
  const dest = (destination ?? '').trim();
  const hit = decided.get(dest);
  if (hit) return hit;
  let d: MapProviderDecision;
  try {
    const c = await lookup(dest);
    if (!c?.countryCode) throw new Error('no country for this destination');
    const mainland = isMainlandChina(c);
    d = {
      provider: mainland ? 'amap' : 'free',
      method: 'country-code',
      countryCode: c.countryCode,
      reason: [c.countryCode, c.timezone, c.iso3166_2].filter(Boolean).join(', '),
    };
  } catch (err: any) {
    // Not cached: the next plan for this destination tries the lookup again.
    return { provider: cityListProvider(dest), method: 'city-list', countryCode: null, reason: `lookup failed: ${err?.message ?? err}` };
  }
  decided.set(dest, d);
  return d;
}

/** Test hook. */
export function __resetMapProviderCache() {
  decided.clear();
}
