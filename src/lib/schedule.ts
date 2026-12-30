/**
 * Estimated times and travel between stops, shared by the server
 * (server/structure.ts, after generation and edits) and the browser (right
 * after a drag-and-drop reorder, so stop 4 never shows a later time than
 * stop 5). Pure; everything here is an estimate and marked as such.
 */
import type { Itinerary, Place, PlaceCoordinates, SlotPeriod, TravelEstimate } from '../types';
import { PERIOD_ORDER } from './itineraryOps';

/** Minutes after midnight for each period's window. */
export const PERIOD_WINDOWS: Record<SlotPeriod, [number, number]> = {
  morning: [9 * 60, 12 * 60],
  afternoon: [12 * 60, 18 * 60],
  evening: [18 * 60, 22 * 60],
};

export const DEFAULT_STAY_MINUTES = 90;
export const WALK_MAX_METERS = 1200;
export const TRANSIT_MAX_METERS = 15000;

export function haversineMeters(a: PlaceCoordinates, b: PlaceCoordinates): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

const validCoord = (c: PlaceCoordinates | undefined): c is PlaceCoordinates =>
  !!c && Number.isFinite(c.lat) && Number.isFinite(c.lng) && !(c.lat === 0 && c.lng === 0) && Math.abs(c.lat) <= 90 && Math.abs(c.lng) <= 180;

/** Straight-line distance → mode and minutes, rounded up to 5 minutes. Always `estimated`. */
export function estimateTravel(from: PlaceCoordinates | undefined, to: PlaceCoordinates | undefined): TravelEstimate | undefined {
  if (!validCoord(from) || !validCoord(to)) return undefined;
  const distanceM = Math.round(haversineMeters(from, to) * 1.3); // street detour factor
  let mode: TravelEstimate['mode'];
  let minutes: number;
  if (distanceM <= WALK_MAX_METERS) {
    mode = 'walk';
    minutes = distanceM / 75 + 2; // 4.5 km/h
  } else if (distanceM <= TRANSIT_MAX_METERS) {
    mode = 'transit';
    minutes = distanceM / 333 + 10; // 20 km/h plus waiting and walking at both ends
  } else {
    mode = 'drive';
    minutes = distanceM / 667 + 10; // 40 km/h plus overhead
  }
  return { mode, minutes: Math.max(5, Math.ceil(minutes / 5) * 5), distanceM, estimated: true };
}

/** A new slot id (Web Crypto: works in the browser and in Node). */
export function newSlotId(): string {
  const b = new Uint8Array(4);
  globalThis.crypto.getRandomValues(b);
  return `slot-${[...b].map(x => x.toString(16).padStart(2, '0')).join('')}`;
}

export const fmtHM = (mins: number) => `${String(Math.floor(mins / 60) % 24).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
export const parseHM = (hm: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

/**
 * Re-packs every stop's estimated start / end and the travel from the stop
 * before it, in the current order, day by day. Fills missing slot ids;
 * keeps everything else (ids, locks, poi ids). Returns a copy.
 */
export function repackTimes<T extends Itinerary>(itinerary: T): T {
  const out: T = JSON.parse(JSON.stringify(itinerary));
  for (const day of out.days ?? []) {
    let prev: Place | undefined;
    // The day's usable time from the flights / hotel (Itinerary.dayWindows): nothing before landing.
    const dayStart = out.dayWindows?.[day.dayNumber]?.start ?? 0;
    const slots = [...(day.slots ?? [])].sort((a, b) => PERIOD_ORDER.indexOf(a.period) - PERIOD_ORDER.indexOf(b.period));
    for (const slot of slots) {
      const window = PERIOD_WINDOWS[slot.period] ?? PERIOD_WINDOWS.afternoon;
      let cursor = Math.max(window[0], dayStart);
      for (const place of slot.places ?? []) {
        if (!place.slotId) place.slotId = newSlotId();
        const travel = prev ? estimateTravel(prev.coordinates, place.coordinates) : undefined;
        if (travel) place.travelFromPrev = travel;
        else delete place.travelFromPrev;
        const prevEnd = prev?.end ? parseHM(prev.end) : NaN;
        const earliest = Number.isFinite(prevEnd) ? prevEnd + (travel?.minutes ?? 0) : cursor;
        const start = Math.max(cursor, earliest);
        const stay = place.duration > 0 ? place.duration : DEFAULT_STAY_MINUTES;
        place.start = fmtHM(start);
        place.end = fmtHM(start + stay);
        cursor = start + stay;
        prev = place;
      }
    }
  }
  return out;
}
