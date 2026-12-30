/**
 * Structured itinerary state (v2 feature C), added after generation and
 * after every replanning, never inside the agent loop:
 *
 *  - every place gets a stable `slotId`;
 *  - `start` / `end` are packed from the period window and the stays, with
 *    the estimated travel in between (the UI shows them as approximate);
 *  - `travelFromPrev` is a straight-line estimate with a speed heuristic,
 *    no routing call (so it costs nothing and is labelled `estimated`);
 *  - `poiId` is attached when the name matches a POI the run searched.
 *
 * Pure and deterministic apart from new slot ids. The eval harness never
 * calls it, so eval itineraries are unchanged.
 */
import type { Itinerary } from '../src/types';
import { repackTimes } from '../src/lib/schedule';
import { nameMatches } from './agent';

export interface PoiLike {
  id: string;
  name: string;
}

// The time / travel estimates live in src/lib/schedule.ts (also used by the browser after a reorder).
export { PERIOD_WINDOWS, DEFAULT_STAY_MINUTES, WALK_MAX_METERS, TRANSIT_MAX_METERS, haversineMeters, estimateTravel, newSlotId, fmtHM, parseHM } from '../src/lib/schedule';

/**
 * Fills slot ids, estimated times, travel estimates and poi ids on a copy
 * of the itinerary. Existing slot ids, locks and poi ids are kept, so
 * running it again after an edit only re-packs the times.
 */
export function structureItinerary<T extends Itinerary>(itinerary: T, pois: PoiLike[] = []): T {
  const out = repackTimes(itinerary);
  out.version = out.version ?? 1;
  if (pois.length > 0) {
    for (const day of out.days ?? []) {
      for (const slot of day.slots ?? []) {
        for (const place of slot.places ?? []) {
          if (place.poiId) continue;
          const hit = pois.find(p => nameMatches(p.name, place.name));
          if (hit) place.poiId = hit.id;
        }
      }
    }
  }
  return out;
}
