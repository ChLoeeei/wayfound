import React, { useState } from 'react';
import { Loader2, ExternalLink } from 'lucide-react';
import type { TripLeg } from '../types';
import { useT } from '../i18n';
import { ApiError, apiErrorFrom, describeApiError } from '../lib/apiError';

interface Option {
  carrier: string;
  flightNumber: string;
  from: string;
  to: string;
  departs: string;
  arrives: string;
  stops: number;
  durationMinutes: number;
  price: number;
  currency: string;
  bookingUrl: string;
  queriedAt: string;
  reason: 'cheapest' | 'fastest' | 'best_time';
}

interface Props {
  origin: string;
  onOrigin: (origin: string) => void;
  destination: string;
  startDate: string;
  endDate: string;
  /** A chosen pair fills the booked-flight times (item 10) and the plan follows them (item 11). */
  onPick: (arrival: TripLeg, departure: TripLeg) => void;
}

const hhmm = (s: string) => /T(\d{2}:\d{2})/.exec(s)?.[1] ?? '';

/**
 * "Not booked yet" (plan item 12): asks the departure city, searches
 * outbound and return flights for the trip dates, shows three of each, and a
 * choice fills the flight times. Never books; links out with the time the
 * price was looked up. While no flight data source is configured, says so.
 */
export default function FlightOptions({ origin, onOrigin, destination, startDate, endDate, onPick }: Props) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState<{ outbound: Option[]; return: Option[] } | null>(null);
  const [chosen, setChosen] = useState<{ outbound?: Option; return?: Option }>({});

  const search = async () => {
    setBusy(true);
    setError('');
    setResults(null);
    try {
      const get = async (direction: 'outbound' | 'return') => {
        const q = new URLSearchParams(direction === 'outbound' ? { origin, destination, date: startDate, direction } : { origin: destination, destination: origin, date: endDate, direction });
        const res = await fetch(`${process.env.API_BASE_URL ?? ''}/api/flights?${q}`);
        const data = await res.json().catch(() => null);
        if (!res.ok) throw apiErrorFrom(res, data, t('flights.failed'));
        return (data?.options ?? []) as Option[];
      };
      setResults({ outbound: await get('outbound'), return: await get('return') });
    } catch (e) {
      setError(e instanceof ApiError && e.code === 'flight_search_unavailable' ? t('flights.unavailable') : describeApiError(e, t));
    } finally {
      setBusy(false);
    }
  };

  const choose = (dir: 'outbound' | 'return', o: Option) => {
    const next = { ...chosen, [dir]: o };
    setChosen(next);
    if (next.outbound && next.return) {
      onPick(
        { mode: 'flight', time: hhmm(next.outbound.arrives), place: next.outbound.to, flightNumber: `${next.outbound.carrier}${next.outbound.flightNumber}` },
        { mode: 'flight', time: hhmm(next.return.departs), place: next.return.from, flightNumber: `${next.return.carrier}${next.return.flightNumber}` },
      );
    }
  };

  return (
    <div className="mt-2.5 flex flex-col gap-2" data-testid="flight-search">
      <div className="flex gap-2">
        <input
          type="text"
          value={origin}
          onChange={e => onOrigin(e.target.value)}
          placeholder={t('flights.origin')}
          data-testid="flight-origin"
          className="w-full bg-surface border border-border-strong rounded-lg py-2 px-3 text-sm focus:outline-none focus:border-accent"
        />
        <button type="button" onClick={() => void search()} disabled={busy || !origin.trim()} data-testid="flight-search-btn" className="shrink-0 px-3 rounded-lg border border-border-strong text-[13px] hover:bg-bg-base disabled:opacity-50">
          {busy ? <Loader2 size={14} className="animate-spin" /> : t('flights.search')}
        </button>
      </div>
      {error && (
        <p className="m-0 text-[12px] text-text-muted" data-testid="flight-error">
          {error}
        </p>
      )}
      {results &&
        (['outbound', 'return'] as const).map(dir => (
          <div key={dir} className="flex flex-col gap-1.5" data-testid={`flights-${dir}`}>
            <span className="text-[12px] text-text-muted">{t(`flights.${dir}`)}</span>
            {results[dir].length === 0 && <span className="text-[12px] text-text-muted">{t('flights.none')}</span>}
            {results[dir].map(o => (
              <div key={`${o.carrier}${o.flightNumber}${o.departs}`} className={`border rounded-lg px-3 py-2 text-[13px] flex items-center justify-between gap-2 ${chosen[dir] === o ? 'border-accent bg-accent-tint' : 'border-border'}`}>
                <div className="min-w-0">
                  <div className="font-medium">
                    {t(`flights.reason.${o.reason}`)} · {o.currency} {o.price}
                  </div>
                  <div className="text-text-muted">
                    {o.carrier}
                    {o.flightNumber} · {hhmm(o.departs)}–{hhmm(o.arrives)} · {o.stops === 0 ? t('flights.direct') : t('flights.stops', { count: o.stops })}
                  </div>
                  <div className="text-[11px] text-text-muted">
                    {t('flights.priceAt', { time: new Date(o.queriedAt).toLocaleString() })}{' '}
                    <a href={o.bookingUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5">
                      {t('flights.view')} <ExternalLink size={10} />
                    </a>
                  </div>
                </div>
                <button type="button" onClick={() => choose(dir, o)} className="shrink-0 px-2.5 py-1 rounded-lg border border-border-strong text-[12px] hover:bg-bg-base">
                  {t('flights.choose')}
                </button>
              </div>
            ))}
          </div>
        ))}
    </div>
  );
}
