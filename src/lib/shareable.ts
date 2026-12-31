/**
 * What a stored trip may contain (plan Sprint 4).
 *
 * toShareable — a shared link carries only the fields a reader needs, by an
 * allow-list: anything else on the trip (booked flights and hotel from plan
 * item 10, request ids, lesson ids, debug data, …) is dropped, including
 * fields added later that nobody thought to exclude.
 *
 * stripGoogleContent — Google's terms allow storing place ids only, so a
 * Google trip (mapProvider "google") keeps each stop's Google place id and
 * the trip's own data (time slot, order, duration, cost, the model's note)
 * but not Google's name, address, coordinates, rating or photo. The server
 * fills those back in when the trip is opened (server/shares.ts).
 *
 * Pure functions, used by the server (sharing) and the browser (saving).
 */
import type { Itinerary, Place } from '../types';

const TRIP_FIELDS = ['title', 'summary', 'destination', 'startDate', 'endDate', 'days', 'mapProvider', 'sourceAttributions', 'version'] as const;
const DAY_FIELDS = ['dayNumber', 'theme', 'date', 'slots'] as const;
const SLOT_FIELDS = ['period', 'places'] as const;
const PLACE_FIELDS = [
  'id',
  'slotId',
  'poiId',
  'name',
  'type',
  'coordinates',
  'rating',
  'ratingSource',
  'estimatedCost',
  'duration',
  'imageUrl',
  'aiNote',
  'start',
  'end',
  'travelFromPrev',
  'unverified',
] as const;

/** Fields of a Google trip's stop that are Google content (filled back in when opened). */
const GOOGLE_CONTENT_FIELDS = ['name', 'coordinates', 'rating', 'imageUrl', 'address', 'searchQuery', 'externalUrl', 'travelFromPrev'] as const;

const pick = (o: any, keys: readonly string[]) => Object.fromEntries(keys.filter(k => o?.[k] !== undefined).map(k => [k, o[k]]));

export const isGooglePlaceId = (id: unknown): id is string => typeof id === 'string' && /^google:[A-Za-z0-9_-]+$/.test(id);

export function stripGoogleContent<T extends Itinerary>(it: T): T {
  if (it.mapProvider !== 'google') return it;
  return {
    ...it,
    googleContent: 'ids-only',
    days: (it.days ?? []).map(d => ({
      ...d,
      slots: (d.slots ?? []).map(s => ({
        ...s,
        places: (s.places ?? []).map(p => {
          const out: any = { ...p };
          for (const k of GOOGLE_CONTENT_FIELDS) delete out[k];
          return out as Place;
        }),
      })),
    })),
  } as T;
}

export function toShareable(it: Itinerary): Itinerary {
  const trip: any = pick(it, TRIP_FIELDS);
  trip.days = (it.days ?? []).map(d => {
    const day: any = pick(d, DAY_FIELDS);
    day.slots = (d.slots ?? []).map(s => {
      const slot: any = pick(s, SLOT_FIELDS);
      slot.places = (s.places ?? []).map(p => pick(p, PLACE_FIELDS));
      return slot;
    });
    return day;
  });
  return stripGoogleContent(trip as Itinerary);
}

/** Google place ids of a trip's stops, in order (for filling the content back in). */
export function googlePlaceIds(it: Itinerary): string[] {
  return (it.days ?? []).flatMap(d => (d.slots ?? []).flatMap(s => (s.places ?? []).map(p => p.poiId).filter(isGooglePlaceId)));
}
