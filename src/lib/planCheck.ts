/**
 * Plan check (plan item 24): rules run on the itinerary inside the agent's
 * run, before it is returned, so the agent can repair what fails
 * (server/agent.ts checkAndRepair). Pure: the caller provides the searched
 * POIs, the day windows (server/logistics.ts) and the dates.
 *
 *   unverified     a stop no search returned this run (after a re-search by name)
 *   closed         the provider's opening hours say it is closed that weekday
 *   outside_hours  the planned visit runs outside its opening hours
 *   day_window     a stop ends after the day's last usable minute (departure),
 *                  or the day should have no stops / only dinner (late arrival)
 *   far_from_hotel before check-in, a stop more than 2.5 km from the hotel
 *   overpacked     more than MAX_STOPS_PER_DAY stops in a day
 *   long_travel    over MAX_TRAVEL_MINUTES between two consecutive stops (estimate)
 *   over_budget    a day's per-person cost above the cap + 10 %
 *   repeated       the same place or chain again (branch in brackets ignored),
 *                  e.g. "方砖厂69号炸酱面" on all three days (seen in a real run)
 *   hotel_not_given a hotel stop the traveller did not give: none when no hotel
 *                  was filled in or "not booked yet"; only theirs when they gave one
 *                  (rule on only when the request carried logistics, never in the eval)
 */
import type { DayWindow, Itinerary, Place } from '../types';
import { checkHours } from './openingHours';
import { estimateTravel, haversineMeters, parseHM } from './schedule';
import { nameMatches } from './nameMatch';
import type { Poi } from '../../server/tools/provider';

export const MAX_STOPS_PER_DAY = 6;
export const MAX_TRAVEL_MINUTES = 60;
export const FAR_FROM_HOTEL_M = 2_500;
export const BUDGET_TOLERANCE = 0.1;

export type PlanIssueKind = 'unverified' | 'closed' | 'outside_hours' | 'day_window' | 'far_from_hotel' | 'overpacked' | 'long_travel' | 'over_budget' | 'repeated' | 'hotel_not_given';

/** "方砖厂69号炸酱面(南锣鼓巷店)" and "方砖厂69号炸酱面（前门店）" are the same place for this rule. */
export function baseName(name: string): string {
  return name
    .replace(/[(（][^)）]*[)）]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export interface PlanIssue {
  kind: PlanIssueKind;
  day: number;
  /** The stop concerned (absent for whole-day issues). */
  place?: string;
  placeId?: string;
  /** One line for the repair prompt, in English. */
  detail: string;
  /** Numbers / names for the text shown on the page (locale `check.*`). */
  params?: Record<string, string | number>;
}

export interface PlanCheckInput {
  /** The run's searched POIs. Without them (the browser) the unverified rule is skipped; the card shows `unverified` itself. */
  pois?: Poi[];
  windows?: Record<number, DayWindow>;
  startDate?: string;
  budgetCap?: number;
  hotel?: { lat: number; lng: number };
  /** The traveller's hotel: null = none given (no hotel stops allowed); undefined = rule off. */
  lodging?: { name: string } | null;
}

/** A hotel stop that is not the traveller's own (every hotel stop when they gave none). */
export function isUngivenHotel(place: Pick<Place, 'type' | 'name'>, lodging: { name: string } | null | undefined): boolean {
  if (lodging === undefined || place.type !== 'hotel') return false;
  return !lodging || !nameMatches(lodging.name, String(place.name ?? ''));
}

/** The traveller's own hotel, kept even when no search returned it. */
export function isGivenHotel(place: Pick<Place, 'type' | 'name'>, lodging: { name: string } | null | undefined): boolean {
  return !!lodging && place.type === 'hotel' && nameMatches(lodging.name, String(place.name ?? ''));
}

/** Code-side guarantee after the repair rounds: drops hotel stops the traveller did not give. Returns how many. */
export function removeUngivenHotels(it: { days?: any[] }, lodging: { name: string } | null | undefined): number {
  if (lodging === undefined) return 0;
  let removed = 0;
  for (const d of it.days ?? []) {
    for (const s of d.slots ?? []) {
      const before = (s.places ?? []).length;
      s.places = (s.places ?? []).filter((p: Place) => !isUngivenHotel(p, lodging));
      removed += before - s.places.length;
    }
  }
  return removed;
}

/** Date of day N (YYYY-MM-DD) from the trip's start date. */
export function dayDate(startDate: string | undefined, dayNumber: number): string | undefined {
  if (!startDate) return undefined;
  const d = new Date(`${startDate}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return undefined;
  d.setUTCDate(d.getUTCDate() + dayNumber - 1);
  return d.toISOString().slice(0, 10);
}

/** The searched POI a stop corresponds to: its poiId, else the same name. */
export function poiFor(place: Place, pois: Poi[]): Poi | undefined {
  return (place.poiId && pois.find(p => p.id === place.poiId)) || pois.find(p => nameMatches(p.name, place.name));
}

const placesOf = (day: Itinerary['days'][number]) => (day.slots ?? []).flatMap(s => s.places ?? []);

export function checkPlan(it: Itinerary, input: PlanCheckInput): PlanIssue[] {
  const issues: PlanIssue[] = [];
  const firstSeen = new Map<string, number>(); // base name → day it first appears
  for (const day of it.days ?? []) {
    const n = day.dayNumber;
    const places = placesOf(day);
    const w = input.windows?.[n];
    const date = dayDate(input.startDate, n);

    if (w?.mode === 'none' && places.length > 0) {
      issues.push({ kind: 'day_window', day: n, params: { variant: 'none' }, detail: `Day ${n} must have no stops (arrival too late / no time before leaving); remove all ${places.length}.` });
    }
    if (w?.mode === 'dinner') {
      const extra = places.filter((p, i) => i > 0 || p.type !== 'restaurant');
      if (extra.length > 0) issues.push({ kind: 'day_window', day: n, params: { variant: 'dinner' }, detail: `Day ${n} is an evening arrival: keep only one dinner near the hotel; remove ${extra.map(p => `"${p.name}"`).join(', ')}.` });
    }
    if (places.length > MAX_STOPS_PER_DAY) {
      issues.push({ kind: 'overpacked', day: n, params: { count: places.length, max: MAX_STOPS_PER_DAY }, detail: `Day ${n} has ${places.length} stops; keep at most ${MAX_STOPS_PER_DAY}.` });
    }

    let total = 0;
    places.forEach((p, i) => {
      total += Number(p.estimatedCost) || 0;
      const base = baseName(p.name);
      // The hotel may come back (luggage, check-out); everything else appears once per trip.
      if (base && p.type !== 'hotel') {
        const seenOn = firstSeen.get(base);
        if (seenOn !== undefined) issues.push({ kind: 'repeated', day: n, place: p.name, placeId: p.id, params: { seenOn }, detail: `Day ${n}, "${p.name}" repeats a place already planned on day ${seenOn}; replace it with a different one from the searched list.` });
        else firstSeen.set(base, n);
      }
      if (isUngivenHotel(p, input.lodging)) {
        issues.push({
          kind: 'hotel_not_given',
          day: n,
          place: p.name,
          placeId: p.id,
          detail: input.lodging ? `Day ${n}, "${p.name}" is not the traveller's hotel (${input.lodging.name}); remove it.` : `Day ${n}, "${p.name}": the traveller has not given a hotel, so the plan must contain no hotel; remove it.`,
        });
        return;
      }
      const poi = input.pois ? poiFor(p, input.pois) : undefined;
      if (isGivenHotel(p, input.lodging) || !input.pois) {
        // their own hotel needs no search; without the search list (browser) this rule is skipped
      } else if (!poi && !p.unverified) {
        issues.push({ kind: 'unverified', day: n, place: p.name, placeId: p.id, detail: `Day ${n}, "${p.name}": no search returned this place; replace it with one from the searched list.` });
      } else if (p.unverified) {
        issues.push({ kind: 'unverified', day: n, place: p.name, placeId: p.id, detail: `Day ${n}, "${p.name}": not found even by a search for its name; replace it with one from the searched list.` });
      }
      const start = p.start ? parseHM(p.start) : NaN;
      const end = p.end ? parseHM(p.end) : NaN;
      const hours = p.openingHours ?? poi?.openingHours;
      const verdict = checkHours(hours, date, start, end);
      if (verdict === 'closed') issues.push({ kind: 'closed', day: n, place: p.name, placeId: p.id, detail: `Day ${n} (${date}), "${p.name}" is closed that day (hours: ${hours}); move it to another day or replace it.` });
      else if (verdict === 'outside_hours') issues.push({ kind: 'outside_hours', day: n, place: p.name, placeId: p.id, detail: `Day ${n}, "${p.name}" planned ${p.start}–${p.end} but open ${hours}; move it to a time it is open or replace it.` });
      if (w && Number.isFinite(end) && end > w.end && w.mode !== 'none') {
        issues.push({ kind: 'day_window', day: n, place: p.name, placeId: p.id, params: { variant: 'late', end: `${Math.floor(w.end / 60)}:${String(w.end % 60).padStart(2, '0')}` }, detail: `Day ${n}, "${p.name}" ends ${p.end}, after ${Math.floor(w.end / 60)}:${String(w.end % 60).padStart(2, '0')} (the time to leave); remove it or replace it with something shorter.` });
      }
      if (w?.mode === 'light' && w.lightUntil != null && input.hotel && Number.isFinite(start) && start < w.lightUntil && p.coordinates) {
        const d = haversineMeters(input.hotel, p.coordinates);
        if (d > FAR_FROM_HOTEL_M) issues.push({ kind: 'far_from_hotel', day: n, place: p.name, placeId: p.id, params: { km: (d / 1000).toFixed(1) }, detail: `Day ${n}, "${p.name}" is ${(d / 1000).toFixed(1)} km from the hotel before check-in; before check-in keep to light stops near the hotel.` });
      }
      if (i > 0) {
        const t = estimateTravel(places[i - 1].coordinates, p.coordinates);
        if (t && t.minutes > MAX_TRAVEL_MINUTES) issues.push({ kind: 'long_travel', day: n, place: p.name, placeId: p.id, params: { minutes: t.minutes, from: places[i - 1].name }, detail: `Day ${n}: about ${t.minutes} min from "${places[i - 1].name}" to "${p.name}"; pick something closer or reorder.` });
      }
    });
    if (input.budgetCap && total > input.budgetCap * (1 + BUDGET_TOLERANCE)) {
      issues.push({ kind: 'over_budget', day: n, params: { total, cap: input.budgetCap }, detail: `Day ${n} costs about ¥${total} per person, over the ¥${input.budgetCap} cap; swap something for a cheaper option.` });
    }
  }
  return issues;
}

/** Copies the matched POI's hours / reservation onto each stop and marks hours problems (for the card). */
export function annotateHours(it: Itinerary, pois: Poi[], startDate?: string): Itinerary {
  for (const day of it.days ?? []) {
    const date = dayDate(startDate, day.dayNumber);
    for (const p of placesOf(day)) {
      const poi = poiFor(p, pois);
      if (poi?.openingHours && !p.openingHours) p.openingHours = poi.openingHours;
      if (poi?.reservation && !p.reservation) p.reservation = poi.reservation;
      const v = checkHours(p.openingHours, date, p.start ? parseHM(p.start) : NaN, p.end ? parseHM(p.end) : NaN);
      if (v === 'closed' || v === 'outside_hours') p.hoursWarning = v;
      else delete p.hoursWarning;
    }
  }
  return it;
}

/**
 * What the page shows after the repair rounds (follow-up C): the same rules,
 * run in the browser on the current plan, so a note goes away once the user
 * fixes it. Unverified stops and opening hours keep their own chips on the
 * card; the day's budget has its own row, so over_budget is listed only in
 * the "AI check" panel.
 */
export const PAGE_KINDS: PlanIssueKind[] = ['overpacked', 'over_budget', 'long_travel', 'repeated', 'day_window', 'far_from_hotel', 'hotel_not_given'];

export function pageIssues(it: Itinerary, budgetCap?: number): PlanIssue[] {
  if (!Array.isArray(it?.days)) return [];
  const lodging = it.logistics ? (it.logistics.lodging?.name ? { name: it.logistics.lodging.name } : null) : undefined;
  return checkPlan(it, { windows: it.dayWindows, startDate: it.startDate, budgetCap, hotel: it.logistics?.lodging?.coordinates, lodging }).filter(i => PAGE_KINDS.includes(i.kind));
}

/** Locale key of an issue's text (`check.*`). */
export function issueTextKey(i: PlanIssue): string {
  return i.kind === 'day_window' ? `check.day_window_${i.params?.variant ?? 'late'}` : `check.${i.kind}`;
}
