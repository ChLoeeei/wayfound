import React, { useState } from 'react';
import { Loader2, Plane, Hotel } from 'lucide-react';
import type { TripLeg, TripLogistics } from '../types';
import { useT } from '../i18n';
import { apiErrorFrom, describeApiError } from '../lib/apiError';
import FlightOptions from './FlightOptions';

interface Props {
  destination: string;
  startDate: string;
  endDate: string;
  value: TripLogistics;
  onChange: (next: TripLogistics) => void;
}

const FIELD = 'w-full bg-surface border border-border-strong rounded-lg py-2 px-3 text-sm focus:outline-none focus:border-accent';
const LABEL = 'text-[13px] text-text-muted mb-2 block';
const SMALL = 'text-[12px] text-text-muted';

function Chip({ active, onClick, testId, children }: { active: boolean; onClick: () => void; testId: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      data-testid={testId}
      className={`min-h-[32px] px-3 rounded-full border text-[13px] transition-colors ${active ? 'border-accent bg-accent-tint text-accent-deep font-medium' : 'border-border-strong bg-surface text-text-main hover:bg-bg-base'}`}
    >
      {children}
    </button>
  );
}

/**
 * Transport and hotel (plan item 10), both optional, asked together with the
 * trip preferences. Times are local time at the destination. Kept with this
 * trip only (never in the long-term preferences).
 */
export default function LogisticsFields({ destination, startDate, endDate, value, onChange }: Props) {
  const t = useT();
  const set = (patch: Partial<TripLogistics>) => onChange({ ...value, ...patch });
  const setLeg = (which: 'arrival' | 'departure', patch: Partial<TripLeg>) => {
    const mode = value.transportStatus === 'no_flight' ? 'train' : 'flight';
    const prev: TripLeg = value[which] ?? { mode, time: '', international: true };
    set({ [which]: { ...prev, mode: prev.mode ?? mode, ...patch } } as Partial<TripLogistics>);
  };
  const [hotelQuery, setHotelQuery] = useState('');
  const [hotelResults, setHotelResults] = useState<Array<{ id: string; name: string; address: string; lat: number; lng: number }> | null>(null);
  const [hotelBusy, setHotelBusy] = useState(false);
  const [hotelError, setHotelError] = useState('');

  const findHotel = async () => {
    if (!hotelQuery.trim()) return;
    setHotelBusy(true);
    setHotelError('');
    try {
      const q = new URLSearchParams({ q: hotelQuery.trim(), region: destination, limit: '5' });
      const res = await fetch(`${process.env.API_BASE_URL ?? ''}/api/search-places?${q}`);
      const data = await res.json().catch(() => null);
      if (!res.ok) throw apiErrorFrom(res, data, t('logistics.hotelSearchFailed'));
      setHotelResults(data?.results ?? []);
    } catch (e) {
      setHotelError(describeApiError(e, t));
    } finally {
      setHotelBusy(false);
    }
  };

  const status = value.transportStatus;
  const lodging = value.lodging;
  return (
    <div className="flex flex-col gap-4" data-testid="logistics-fields">
      {/* Transport */}
      <div>
        <span className={LABEL}>
          <Plane size={13} className="inline -mt-0.5 mr-1" />
          {t('logistics.transport')} <span className="text-text-muted/70">{t('form.optional')}</span>
        </span>
        <div className="flex flex-wrap gap-1.5">
          {(['booked', 'not_booked', 'no_flight'] as const).map(s => (
            <Chip
              key={s}
              active={status === s}
              testId={`transport-${s}`}
              onClick={() => set(status === s ? { transportStatus: undefined, arrival: undefined, departure: undefined } : { transportStatus: s, arrival: undefined, departure: undefined })}
            >
              {t(`logistics.transportStatus.${s}`)}
            </Chip>
          ))}
        </div>

        {(status === 'booked' || status === 'no_flight') && (
          <div className="mt-2.5 flex flex-col gap-2">
            {(['arrival', 'departure'] as const).map(which => (
              <div key={which} className="grid grid-cols-[auto_6.5rem_1fr] items-center gap-2">
                <span className="text-[13px] w-14">{t(`logistics.${which}`)}</span>
                <input
                  type="time"
                  value={value[which]?.time ?? ''}
                  onChange={e => setLeg(which, { time: e.target.value })}
                  aria-label={t(`logistics.${which}Time`)}
                  data-testid={`${which}-time`}
                  className={FIELD}
                />
                <input
                  type="text"
                  value={value[which]?.place ?? ''}
                  onChange={e => setLeg(which, { place: e.target.value })}
                  placeholder={t(status === 'booked' ? 'logistics.airport' : 'logistics.station')}
                  data-testid={`${which}-place`}
                  className={FIELD}
                />
              </div>
            ))}
            {status === 'booked' && (
              <label className="flex items-center gap-2 text-[13px]">
                <input
                  type="checkbox"
                  checked={value.arrival?.international !== false}
                  onChange={e => {
                    const international = e.target.checked;
                    set({
                      arrival: { ...(value.arrival ?? { mode: 'flight', time: '' }), international },
                      departure: { ...(value.departure ?? { mode: 'flight', time: '' }), international },
                    });
                  }}
                  data-testid="flight-international"
                />
                {t('logistics.international')}
              </label>
            )}
            <p className={`m-0 ${SMALL}`}>{t('logistics.localTime')}</p>
          </div>
        )}

        {status === 'not_booked' && (
          <FlightOptions
            origin={value.origin ?? ''}
            onOrigin={origin => set({ origin })}
            destination={destination}
            startDate={startDate}
            endDate={endDate}
            onPick={(arrival, departure) => set({ transportStatus: 'booked', arrival, departure })}
          />
        )}
      </div>

      {/* Hotel */}
      <div>
        <span className={LABEL}>
          <Hotel size={13} className="inline -mt-0.5 mr-1" />
          {t('logistics.lodging')} <span className="text-text-muted/70">{t('form.optional')}</span>
        </span>
        <div className="flex flex-wrap gap-1.5">
          {(['booked', 'not_booked'] as const).map(s => (
            <Chip
              key={s}
              active={value.lodgingStatus === s}
              testId={`lodging-${s}`}
              onClick={() => set(value.lodgingStatus === s ? { lodgingStatus: undefined, lodging: undefined } : { lodgingStatus: s, lodging: s === 'booked' ? lodging : undefined })}
            >
              {t(`logistics.lodgingStatus.${s}`)}
            </Chip>
          ))}
        </div>

        {value.lodgingStatus === 'booked' && (
          <div className="mt-2.5 flex flex-col gap-2">
            {lodging?.coordinates ? (
              <div className="flex items-center justify-between gap-2 border border-border rounded-lg px-3 py-2 text-[13px]" data-testid="hotel-picked">
                <span className="min-w-0">
                  <span className="font-medium">{lodging.name}</span>
                  {lodging.address && <span className="block text-text-muted truncate">{lodging.address}</span>}
                </span>
                <button type="button" className="text-accent text-[12px] shrink-0" onClick={() => set({ lodging: undefined })}>
                  {t('logistics.changeHotel')}
                </button>
              </div>
            ) : (
              <div className="flex gap-2">
                <input
                  type="text"
                  value={hotelQuery}
                  onChange={e => setHotelQuery(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void findHotel();
                    }
                  }}
                  placeholder={t('logistics.hotelPlaceholder')}
                  data-testid="hotel-query"
                  className={FIELD}
                />
                <button type="button" onClick={() => void findHotel()} disabled={hotelBusy || !hotelQuery.trim()} data-testid="hotel-search" className="shrink-0 px-3 rounded-lg border border-border-strong text-[13px] hover:bg-bg-base disabled:opacity-50">
                  {hotelBusy ? <Loader2 size={14} className="animate-spin" /> : t('logistics.find')}
                </button>
              </div>
            )}
            {hotelError && <p className="m-0 text-[12px] text-delete">{hotelError}</p>}
            {!lodging?.coordinates && hotelResults && (
              <ul className="m-0 p-0 list-none flex flex-col gap-1" data-testid="hotel-results">
                {hotelResults.length === 0 && <li className={SMALL}>{t('logistics.noHotel')}</li>}
                {hotelResults.map(r => (
                  <li key={r.id}>
                    <button
                      type="button"
                      onClick={() => {
                        set({ lodging: { name: r.name, address: r.address, coordinates: { lat: r.lat, lng: r.lng }, checkIn: lodging?.checkIn ?? '15:00', checkOut: lodging?.checkOut ?? '12:00' } });
                        setHotelResults(null);
                      }}
                      className="w-full text-left px-3 py-2 rounded-lg border border-border hover:border-accent text-[13px]"
                    >
                      <span className="font-medium">{r.name}</span>
                      <span className="block text-text-muted truncate">{r.address}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {lodging?.coordinates && (
              <div className="grid grid-cols-2 gap-2">
                {(['checkIn', 'checkOut'] as const).map(k => (
                  <label key={k} className="flex flex-col gap-1 text-[12px] text-text-muted">
                    {t(`logistics.${k}`)}
                    <input type="time" value={lodging[k]} onChange={e => set({ lodging: { ...lodging, [k]: e.target.value || (k === 'checkIn' ? '15:00' : '12:00') } })} data-testid={`hotel-${k}`} className={FIELD} />
                  </label>
                ))}
              </div>
            )}
          </div>
        )}
        {value.lodgingStatus === 'not_booked' && <p className={`m-0 mt-2 ${SMALL}`}>{t('logistics.lodgingAreaHint')}</p>}
      </div>
    </div>
  );
}
