/**
 * Photos for stops outside mainland China (plan item 46).
 *
 * 1. Wikimedia first (free; CC licences): Wikipedia pages within
 *    WIKI_RADIUS_M of the stop's coordinates whose title matches the stop's
 *    name; the page's lead image from Commons, with its author and licence.
 *    Same name + same place, or nothing. Cached in memory (licensed content).
 * 2. Google Place Photo, only for Google trips and only when a card is
 *    opened: Place Details `photos` (Essentials, IDs only) → the first
 *    photo's media with skipHttpRedirect, which answers a short-lived image
 *    URL that carries no API key. Counted as its own billing item
 *    ("Place Details Photos", Enterprise, 1,000 free a month); refused at
 *    GOOGLE_SWITCH_SHARE (90 %). Never cached or stored; the author credits
 *    and the photo's Google Maps link go to the client with it.
 * 3. Neither: no photo (the card shows none, never a stand-in).
 */
import { nameMatches } from './agent';
import { GoogleQuotaError, googleSwitchShare, getGoogleUsageGate } from './maps/google';
import { assertAllowedHost } from './tools/http';

export interface WikiPhoto {
  source: 'wikimedia';
  url: string;
  width: number;
  height: number;
  author: string;
  license: string;
  licenseUrl: string | null;
  /** The Commons file page (credit link). */
  filePage: string;
  /** The Wikipedia article the image came from. */
  article: string;
}

export interface GooglePhoto {
  source: 'google';
  /** Short-lived image URL from Google, without any API key. */
  url: string;
  width: number;
  height: number;
  attributions: Array<{ displayName: string; uri: string | null }>;
  /** The photo on Google Maps (required link-back). */
  googleMapsUri: string | null;
  flagContentUri: string | null;
}

export const WIKI_RADIUS_M = 600;
const UA = 'Wayfound-TravelPlanner/1.0 (educational project)';
const PHOTO_SKU = 'place_details_photos';
export const GOOGLE_PHOTO_FREE_MONTHLY = 1_000;

const wikiCache = new Map<string, WikiPhoto | null>();
const WIKI_CACHE_MAX = 2_000;

async function getJson(url: string): Promise<any> {
  assertAllowedHost(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Plain text from Commons' HTML metadata ("<a …>Jane Doe</a>" → "Jane Doe"). */
export function stripHtml(s: string | undefined): string {
  return String(s ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Article titles that name this stop ("Sensō-ji" ~ "Senso-ji" ~ "Sensō-ji Temple"). */
export function titleMatches(title: string, name: string): boolean {
  const fold = (s: string) =>
    s
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/\(.*?\)/g, '')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()
      .toLowerCase();
  const a = fold(title);
  const b = fold(name);
  return !!a && !!b && (a === b || nameMatches(a, b));
}

/** Wikimedia photo for a stop, or null. `lang` picks the Wikipedia edition to search first. */
export async function wikiPhoto(name: string, lat: number, lng: number, lang: 'en' | 'zh' = 'en'): Promise<WikiPhoto | null> {
  if (!name || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const key = `${name}|${lat.toFixed(4)}|${lng.toFixed(4)}`;
  if (wikiCache.has(key)) return wikiCache.get(key)!;
  let found: WikiPhoto | null = null;
  for (const wiki of lang === 'zh' ? ['zh', 'en'] : ['en']) {
    const geo = await getJson(
      `https://${wiki}.wikipedia.org/w/api.php?${new URLSearchParams({
        action: 'query',
        format: 'json',
        generator: 'geosearch',
        ggscoord: `${lat}|${lng}`,
        ggsradius: String(WIKI_RADIUS_M),
        ggslimit: '20',
        prop: 'pageimages',
        piprop: 'name',
      })}`,
    );
    const pages: any[] = Object.values(geo?.query?.pages ?? {});
    const hit = pages.find(p => p.pageimage && titleMatches(String(p.title), name));
    if (!hit) continue;
    const info = await getJson(
      `https://commons.wikimedia.org/w/api.php?${new URLSearchParams({
        action: 'query',
        format: 'json',
        titles: `File:${hit.pageimage}`,
        prop: 'imageinfo',
        iiprop: 'url|extmetadata|size',
        iiurlwidth: '800',
      })}`,
    );
    const ii = (Object.values(info?.query?.pages ?? {})[0] as any)?.imageinfo?.[0];
    const md = ii?.extmetadata ?? {};
    const license = stripHtml(md.LicenseShortName?.value);
    if (!ii?.thumburl || !license) continue; // no licence information: not used
    found = {
      source: 'wikimedia',
      url: ii.thumburl,
      width: ii.thumbwidth,
      height: ii.thumbheight,
      author: stripHtml(md.Artist?.value) || stripHtml(md.Credit?.value) || 'Unknown author',
      license,
      licenseUrl: md.LicenseUrl?.value ?? null,
      filePage: ii.descriptionurl,
      article: `https://${wiki}.wikipedia.org/wiki/${encodeURIComponent(String(hit.title).replace(/ /g, '_'))}`,
    };
    break;
  }
  if (wikiCache.size >= WIKI_CACHE_MAX) wikiCache.delete(wikiCache.keys().next().value!);
  wikiCache.set(key, found);
  return found;
}

async function googleCall(url: string, fieldMask?: string): Promise<any> {
  assertAllowedHost(url);
  const key = process.env.GOOGLE_MAPS_SERVER_KEY;
  if (!key) throw new Error('GOOGLE_MAPS_SERVER_KEY is not set');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'X-Goog-Api-Key': key, ...(fieldMask ? { 'X-Goog-FieldMask': fieldMask } : {}) } });
    const body: any = await res.json().catch(() => ({}));
    if (res.status === 429 || body?.error?.status === 'RESOURCE_EXHAUSTED') throw new GoogleQuotaError(`Google photo quota: ${body?.error?.message ?? res.status}`);
    if (!res.ok) throw new Error(`Google HTTP ${res.status}: ${String(body?.error?.message ?? '').slice(0, 200)}`);
    return body;
  } finally {
    clearTimeout(timer);
  }
}

/** A Google photo for a Google place id ("google:…"), or null when the place has none. Throws GoogleQuotaError at the cap. */
export async function googlePhoto(poiId: string): Promise<GooglePhoto | null> {
  const raw = poiId.startsWith('google:') ? poiId.slice('google:'.length) : poiId;
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  // The photo list: Place Details Essentials (IDs only).
  const details = await googleCall(`https://places.googleapis.com/v1/places/${raw}`, 'photos');
  const photo = details?.photos?.[0];
  if (!photo?.name) return null;
  const cap = Math.floor(GOOGLE_PHOTO_FREE_MONTHLY * googleSwitchShare());
  if (!(await getGoogleUsageGate()(PHOTO_SKU as any, cap))) {
    throw new GoogleQuotaError(`Google photos: ${Math.round(googleSwitchShare() * 100)}% of the monthly free amount used`);
  }
  // skipHttpRedirect: answers { photoUri } — a temporary image URL without our key.
  const media = await googleCall(`https://places.googleapis.com/v1/${photo.name}/media?maxWidthPx=800&skipHttpRedirect=true`);
  if (!media?.photoUri) return null;
  return {
    source: 'google',
    url: media.photoUri,
    width: photo.widthPx ?? 0,
    height: photo.heightPx ?? 0,
    attributions: (photo.authorAttributions ?? []).map((a: any) => ({ displayName: String(a.displayName ?? ''), uri: a.uri ?? null })),
    googleMapsUri: photo.googleMapsUri ?? null,
    flagContentUri: photo.flagContentUri ?? null,
  };
}

/** Test hook. */
export function __resetPhotoCache() {
  wikiCache.clear();
}
