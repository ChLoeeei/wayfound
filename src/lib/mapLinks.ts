/**
 * "Open in …" link for a stop (plan item 44), by the trip's map provider:
 * amap trips open Amap; google and free trips open Google Maps — with the
 * Google place id when the stop has one, so the link opens that exact place.
 * Uses the public Google Maps URLs scheme (no API key).
 */
import type { Itinerary, Place } from '../types';
import { isGooglePlaceId } from './shareable';
import { getMapProvider } from '../../server/tools/provider';

export interface MapLink {
  href: string;
  /** Locale key of the link text. */
  labelKey: 'place.openInAmap' | 'place.openInGoogleMaps';
}

export function placeMapLink(place: Pick<Place, 'name' | 'coordinates' | 'poiId'>, trip: Pick<Itinerary, 'mapProvider' | 'destination'>): MapLink {
  // Trips saved before mapProvider existed: the destination rule, as MapPane does.
  const provider = trip.mapProvider ?? (getMapProvider(trip.destination ?? '') === 'amap' ? 'amap' : 'free');
  if (provider === 'amap') {
    return { href: `https://ditu.amap.com/search?query=${encodeURIComponent(place.name)}`, labelKey: 'place.openInAmap' };
  }
  const c = place.coordinates;
  const hasCoords = !!c && Number.isFinite(c.lat) && Number.isFinite(c.lng) && !(c.lat === 0 && c.lng === 0);
  const params = new URLSearchParams({ api: '1' });
  if (isGooglePlaceId(place.poiId)) {
    // Google requires `query` alongside `query_place_id`; the id decides which place opens.
    params.set('query', place.name || (hasCoords ? `${c!.lat},${c!.lng}` : trip.destination));
    params.set('query_place_id', place.poiId.slice('google:'.length));
  } else {
    params.set('query', hasCoords ? `${c!.lat},${c!.lng}` : [place.name, trip.destination].filter(Boolean).join(', '));
  }
  return { href: `https://www.google.com/maps/search/?${params.toString()}`, labelKey: 'place.openInGoogleMaps' };
}
