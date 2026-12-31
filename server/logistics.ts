/**
 * Arrival, departure and hotel → the usable time of the first and last day
 * (plan items 10 and 11). Pure; used for the prompt, the plan check and
 * re-packing times (server and browser via Itinerary.dayWindows).
 *
 * First day: starts at arrival + immigration / baggage (international
 * flight 60 min, domestic 30, train 15) + the transfer to the hotel
 * (estimated: flight 50 min, train 25, unless measured). Starting before
 * check-in: light stops near the hotel or on the way until check-in
 * ("drop the luggage first"). From 18:00: dinner near the hotel only. From
 * 22:00: no stops. Last day: ends at departure − transfer − time at the
 * airport / station (international 3 h, domestic 2 h, train 30 min).
 * Nothing given: day 1 from 10:00, the last day until 18:00 (defaulted).
 * All times are local time at the destination.
 */
import type { DayWindow, TripLeg, TripLogistics } from '../src/types';
import { fmtHM, parseHM } from '../src/lib/schedule';

export const DAY_START = 9 * 60;
export const DAY_END = 22 * 60;
export const DEFAULT_FIRST_START = 10 * 60;
export const DEFAULT_LAST_END = 18 * 60;

const arrivalHandling = (l: TripLeg) => (l.mode === 'flight' ? (l.international === false ? 30 : 60) : l.mode === 'train' ? 15 : 0);
const defaultTransfer = (l: TripLeg) => (l.mode === 'flight' ? 50 : l.mode === 'train' ? 25 : 0);
const departureBuffer = (l: TripLeg) => (l.mode === 'flight' ? (l.international === false ? 120 : 180) : l.mode === 'train' ? 30 : 0);

export interface TripWindows {
  windows: Record<number, DayWindow>;
  /** No arrival / departure time given: defaults were used. */
  defaulted: boolean;
  /** One line per rule, for the prompt (English; the model writes in the trip's language). */
  promptLines: string[];
}

export function computeTripWindows(log: TripLogistics | undefined, totalDays: number, transfer: { arrival?: number; departure?: number } = {}): TripWindows {
  const windows: Record<number, DayWindow> = {};
  const lines: string[] = [];
  const checkIn = log?.lodging ? parseHM(log.lodging.checkIn || '15:00') : NaN;
  const checkOut = log?.lodging ? parseHM(log.lodging.checkOut || '12:00') : NaN;
  const arrival = log?.arrival && Number.isFinite(parseHM(log.arrival.time)) ? log.arrival : undefined;
  const departure = log?.departure && Number.isFinite(parseHM(log.departure.time)) ? log.departure : undefined;
  const last = Math.max(1, totalDays);

  // First day
  let start = DEFAULT_FIRST_START;
  if (arrival) {
    const tr = transfer.arrival ?? defaultTransfer(arrival);
    start = parseHM(arrival.time) + arrivalHandling(arrival) + tr;
    lines.push(
      `Arrival: ${arrival.mode === 'flight' ? 'flight lands' : arrival.mode === 'train' ? 'train arrives' : 'arrives'} at ${arrival.time} local time${arrival.place ? ` at ${arrival.place}` : ''}; with ${arrivalHandling(arrival)} min to get out and about ${tr} min to the hotel, day 1 can start at ${fmtHM(Math.min(start, 24 * 60 - 1))}.`,
    );
  }
  const first: DayWindow = { start: Math.max(DAY_START, start), end: DAY_END, mode: 'full' };
  if (start >= 22 * 60) {
    first.mode = 'none';
    lines.push('Day 1: arriving late at night, plan NO stops on day 1 (leave its slots empty).');
  } else if (start >= 18 * 60) {
    first.mode = 'dinner';
    lines.push('Day 1: arriving in the evening, plan only ONE stop on day 1: dinner near the hotel.');
  } else if (Number.isFinite(checkIn) && first.start < checkIn) {
    first.mode = 'light';
    first.lightUntil = checkIn;
    lines.push(`Day 1: before check-in at ${fmtHM(checkIn)}, go to the hotel first to drop the luggage, then only light stops near the hotel or on the way from the ${arrival?.mode === 'train' ? 'station' : 'airport'}; main sights after check-in.`);
  }
  windows[1] = first;

  // Last day (the same day for a one-day trip)
  let end = DEFAULT_LAST_END;
  if (departure) {
    const tr = transfer.departure ?? defaultTransfer(departure);
    end = parseHM(departure.time) - tr - departureBuffer(departure);
    lines.push(
      `Departure: ${departure.mode === 'flight' ? 'flight leaves' : departure.mode === 'train' ? 'train leaves' : 'leaves'} at ${departure.time} local time${departure.place ? ` from ${departure.place}` : ''}; with about ${tr} min to get there and ${departureBuffer(departure)} min ${departure.mode === 'flight' ? 'at the airport' : 'before it leaves'}, the last day must end by ${fmtHM(Math.max(0, end))}.`,
    );
  }
  const lastWindow: DayWindow = last === 1 ? windows[1] : { start: DAY_START, end: DAY_END, mode: 'full' };
  lastWindow.end = Math.min(lastWindow.end, Math.max(0, end));
  if (lastWindow.end <= lastWindow.start) lastWindow.mode = 'none';
  windows[last] = lastWindow;
  if (lastWindow.mode === 'none' && last > 1) lines.push(`Day ${last}: no time for stops before leaving; leave its slots empty.`);
  else lines.push(`Day ${last}: finish the last stop by ${fmtHM(lastWindow.end)}${Number.isFinite(checkOut) && checkOut < lastWindow.end ? `; check-out is ${fmtHM(checkOut)}, so mention storing the luggage at the hotel and keep the stops towards the hotel or the ${departure?.mode === 'train' ? 'station' : 'airport'}` : ''}.`);

  if (log?.lodging) lines.push(`Hotel: ${log.lodging.name}${log.lodging.coordinates ? ` (${log.lodging.coordinates.lat.toFixed(5)},${log.lodging.coordinates.lng.toFixed(5)})` : ''}, check-in ${log.lodging.checkIn || '15:00'}, check-out ${log.lodging.checkOut || '12:00'}. Keep the stops reachable from it. This is the traveller's only hotel: never add another hotel to the plan.`);
  else if (log?.lodgingStatus === 'not_booked') {
    lines.push('Hotel not booked yet: put NO hotel in the plan (no stop of type "hotel", no hotel cost). Instead add a top-level field "stayArea": one short sentence suggesting which area to stay in and why.');
  } else lines.push('No hotel was given: put NO hotel in the plan (no stop of type "hotel", no hotel cost).');
  const defaulted = !arrival && !departure;
  if (defaulted) lines.push('No flight or train times were given: day 1 starts at 10:00 and the last day ends at 18:00.');
  lines.push('All times are local time at the destination.');
  return { windows, defaulted, promptLines: lines };
}
