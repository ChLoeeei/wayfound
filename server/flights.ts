/**
 * Flight search when nothing is booked (plan item 12). The data source is
 * still to be decided (plan: Amadeus self-service closed in July 2026;
 * Duffel, Parallel and others are candidates; nobody confirmed domestic
 * China coverage), so this is the interface plus the selection logic, with
 * no provider plugged in: GET /api/flights answers 501
 * `flight_search_unavailable` until FLIGHT_SEARCH_PROVIDER names one.
 *
 * Per direction three options are shown: the cheapest, the fastest, and the
 * one whose time suits the trip best (outbound: landing closest to 10:00;
 * return: leaving closest to 18:00). Never books; links out only, with the
 * time the price was looked up.
 */
export interface FlightOption {
  carrier: string;
  flightNumber: string;
  from: string;
  to: string;
  /** Local times "YYYY-MM-DDTHH:MM" at departure and arrival airports. */
  departs: string;
  arrives: string;
  stops: number;
  durationMinutes: number;
  price: number;
  currency: string;
  /** Airline or comparison site; never a booking we make. */
  bookingUrl: string;
  queriedAt: string;
}

export interface FlightSearchProvider {
  readonly name: string;
  search(q: { origin: string; destination: string; date: string }): Promise<FlightOption[]>;
}

export class FlightSearchUnavailableError extends Error {
  constructor() {
    super('No flight data source is configured yet.');
    this.name = 'FlightSearchUnavailableError';
  }
}

/** The configured provider; none until the data source is chosen. */
export function flightProviderFromEnv(_env: NodeJS.ProcessEnv = process.env): FlightSearchProvider | null {
  return null;
}

const minutesOf = (localDateTime: string) => {
  const m = /T(\d{2}):(\d{2})/.exec(localDateTime);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

export type FlightPickReason = 'cheapest' | 'fastest' | 'best_time';

/** Up to three distinct options: cheapest, fastest, best-timed for the direction. */
export function pickThree(options: FlightOption[], direction: 'outbound' | 'return'): Array<FlightOption & { reason: FlightPickReason }> {
  if (options.length === 0) return [];
  const target = direction === 'outbound' ? 10 * 60 : 18 * 60;
  const timeOf = (o: FlightOption) => minutesOf(direction === 'outbound' ? o.arrives : o.departs);
  const by = (f: (o: FlightOption) => number) => [...options].sort((a, b) => f(a) - f(b))[0];
  const picks: Array<[FlightPickReason, FlightOption]> = [
    ['cheapest', by(o => o.price)],
    ['fastest', by(o => o.durationMinutes)],
    ['best_time', by(o => Math.abs(timeOf(o) - target))],
  ];
  const seen = new Set<string>();
  const out: Array<FlightOption & { reason: FlightPickReason }> = [];
  for (const [reason, o] of picks) {
    const key = `${o.carrier}${o.flightNumber}${o.departs}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...o, reason });
  }
  return out;
}

export async function searchFlights(q: { origin: string; destination: string; date: string; direction: 'outbound' | 'return' }, provider = flightProviderFromEnv()) {
  if (!provider) throw new FlightSearchUnavailableError();
  return pickThree(await provider.search(q), q.direction);
}
