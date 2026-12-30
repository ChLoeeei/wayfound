/**
 * Which photo a stop card shows (plan item 46).
 *
 *   amap trips      the photo Amap's search returned (place.imageUrl), as before
 *   free / google   Wikimedia (same name near the same coordinates, with author
 *                   and licence), looked up when the card renders; cached for
 *                   the session
 *   google trips    no Wikimedia photo → Google's photo, fetched only when the
 *                   card is opened; kept in the card's own state only (never
 *                   cached or stored), shown with its author credits and the
 *                   link to the photo on Google Maps
 *   otherwise       no photo at all
 */
import { useEffect, useState } from 'react';
import type { Itinerary, Place } from '../types';
import { isGooglePlaceId } from './shareable';

export interface CardPhoto {
  url: string;
  source: 'amap' | 'wikimedia' | 'google';
  /** Credit line pieces, with links where there are any. */
  credits: Array<{ text: string; href?: string | null }>;
}

const wikiCache = new Map<string, Promise<CardPhoto | null>>();

function wikiLookup(place: Place, lang: string): Promise<CardPhoto | null> {
  const c = place.coordinates;
  const key = `${place.name}|${c.lat}|${c.lng}|${lang}`;
  let p = wikiCache.get(key);
  if (!p) {
    const q = new URLSearchParams({ name: place.name, lat: String(c.lat), lng: String(c.lng), lang });
    p = fetch(`${process.env.API_BASE_URL ?? ''}/api/place-photo/wiki?${q}`)
      .then(r => (r.ok ? r.json() : null))
      .then((body): CardPhoto | null => {
        const w = body?.photo;
        if (!w?.url) return null;
        return {
          url: w.url,
          source: 'wikimedia',
          credits: [
            { text: w.author, href: w.filePage },
            { text: w.license, href: w.licenseUrl },
            { text: 'Wikimedia Commons', href: w.filePage },
          ],
        };
      })
      .catch(() => null);
    wikiCache.set(key, p);
  }
  return p;
}

async function googleLookup(poiId: string): Promise<CardPhoto | null> {
  try {
    const r = await fetch(`${process.env.API_BASE_URL ?? ''}/api/place-photo/google?${new URLSearchParams({ poiId })}`, { cache: 'no-store' });
    const g = r.ok ? (await r.json())?.photo : null;
    if (!g?.url) return null;
    return {
      url: g.url,
      source: 'google',
      credits: [
        ...g.attributions.map((a: { displayName: string; uri: string | null }) => ({ text: a.displayName, href: a.uri })),
        { text: 'Google Maps', href: g.googleMapsUri },
      ],
    };
  } catch {
    return null;
  }
}

const hasCoords = (p: Place) => !!p.coordinates && Number.isFinite(p.coordinates.lat) && Number.isFinite(p.coordinates.lng) && !(p.coordinates.lat === 0 && p.coordinates.lng === 0);

/** The photo for a card; `opened` lets a Google trip fetch Google's photo. */
export function usePlacePhoto(place: Place, trip: Pick<Itinerary, 'mapProvider'> | undefined, opened: boolean, lang = 'en'): CardPhoto | null {
  const provider = trip?.mapProvider;
  const own: CardPhoto | null = place.imageUrl ? { url: place.imageUrl, source: 'amap', credits: [] } : null;
  const [wiki, setWiki] = useState<CardPhoto | null>(null);
  const [wikiDone, setWikiDone] = useState(false);
  const [google, setGoogle] = useState<CardPhoto | null>(null);
  const lookWiki = !own && (provider === 'free' || provider === 'google') && hasCoords(place) && !!place.name;

  useEffect(() => {
    let live = true;
    setWiki(null);
    setWikiDone(!lookWiki);
    if (lookWiki) {
      wikiLookup(place, lang).then(p => {
        if (!live) return;
        setWiki(p);
        setWikiDone(true);
      });
    }
    return () => {
      live = false;
    };
  }, [lookWiki, place.name, place.coordinates?.lat, place.coordinates?.lng, lang]);

  useEffect(() => {
    let live = true;
    if (opened && wikiDone && !wiki && !own && provider === 'google' && isGooglePlaceId(place.poiId) && !google) {
      googleLookup(place.poiId).then(p => live && setGoogle(p));
    }
    return () => {
      live = false;
    };
  }, [opened, wikiDone, wiki, provider, place.poiId]);

  return own ?? wiki ?? google;
}

/** Test hook. */
export function __clearPhotoCache() {
  wikiCache.clear();
}
