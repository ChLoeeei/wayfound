import React, { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import LogisticsFields from '../../src/components/LogisticsFields';
import { pickThree, searchFlights, FlightSearchUnavailableError } from '../../server/flights';
import type { TripLogistics } from '../../src/types';

afterEach(() => vi.unstubAllGlobals());

function Harness({ onValue }: { onValue: (v: TripLogistics) => void }) {
  const [v, setV] = useState<TripLogistics>({});
  return (
    <LogisticsFields
      destination="Tokyo"
      startDate="2027-04-01"
      endDate="2027-04-03"
      value={v}
      onChange={n => {
        setV(n);
        onValue(n);
      }}
    />
  );
}

describe('transport and hotel fields (item 10)', () => {
  it('a booked flight takes arrival and departure times, international by default', () => {
    let v: TripLogistics = {};
    render(<Harness onValue={n => (v = n)} />);
    fireEvent.click(screen.getByTestId('transport-booked'));
    fireEvent.change(screen.getByTestId('arrival-time'), { target: { value: '09:00' } });
    fireEvent.change(screen.getByTestId('departure-time'), { target: { value: '14:00' } });
    expect(v).toMatchObject({ transportStatus: 'booked', arrival: { mode: 'flight', time: '09:00', international: true }, departure: { mode: 'flight', time: '14:00' } });
  });

  it('the hotel is searched and picked (its position comes from the search), with default 15:00 / 12:00', async () => {
    let v: TripLogistics = {};
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ results: [{ id: 'h1', name: 'Hotel Gracery', address: 'Shinjuku', lat: 35.69, lng: 139.70 }] }) })));
    render(<Harness onValue={n => (v = n)} />);
    fireEvent.click(screen.getByTestId('lodging-booked'));
    fireEvent.change(screen.getByTestId('hotel-query'), { target: { value: 'Gracery' } });
    fireEvent.click(screen.getByTestId('hotel-search'));
    fireEvent.click(await screen.findByText('Hotel Gracery'));
    expect(v.lodging).toEqual({ name: 'Hotel Gracery', address: 'Shinjuku', coordinates: { lat: 35.69, lng: 139.7 }, checkIn: '15:00', checkOut: '12:00' });
    expect(screen.getByTestId('hotel-picked')).toBeTruthy();
  });

  it('"not booked": asks the departure city; without a flight data source it says so instead of failing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 501, json: async () => ({ error: 'x', code: 'flight_search_unavailable' }) })));
    render(<Harness onValue={() => {}} />);
    fireEvent.click(screen.getByTestId('transport-not_booked'));
    fireEvent.change(screen.getByTestId('flight-origin'), { target: { value: 'Shanghai' } });
    fireEvent.click(screen.getByTestId('flight-search-btn'));
    await waitFor(() => expect(screen.getByTestId('flight-error').textContent).toMatch(/not connected to a data source/));
  });
});

describe('flight choices (item 12)', () => {
  const f = (n: string, price: number, dur: number, departs: string, arrives: string) => ({ carrier: 'NH', flightNumber: n, from: 'PVG', to: 'HND', departs, arrives, stops: 0, durationMinutes: dur, price, currency: 'CNY', bookingUrl: 'https://example.com', queriedAt: '2026-12-31T00:00:00Z' });
  it('cheapest, fastest and best-timed, without repeats', () => {
    const opts = [f('1', 900, 200, '2027-04-01T06:00', '2027-04-01T09:20'), f('2', 1500, 160, '2027-04-01T13:00', '2027-04-01T16:40'), f('3', 1100, 190, '2027-04-01T07:00', '2027-04-01T10:10')];
    expect(pickThree(opts, 'outbound').map(o => [o.reason, o.flightNumber])).toEqual([
      ['cheapest', '1'],
      ['fastest', '2'],
      ['best_time', '3'],
    ]);
    expect(pickThree([opts[0]], 'outbound')).toHaveLength(1);
  });
  it('no provider configured: a clear error', async () => {
    await expect(searchFlights({ origin: 'Shanghai', destination: 'Tokyo', date: '2027-04-01', direction: 'outbound' }, null)).rejects.toBeInstanceOf(FlightSearchUnavailableError);
  });
});
