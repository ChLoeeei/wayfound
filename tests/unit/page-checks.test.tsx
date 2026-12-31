import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ItineraryPane from '../../src/components/ItineraryPane';
import { pageIssues } from '../../src/lib/planCheck';
import type { Itinerary, Place } from '../../src/types';

const p = (id: string, name: string, lat: number, lng: number, cost = 0): Place => ({ id, name, type: 'attraction', coordinates: { lat, lng }, estimatedCost: cost, duration: 60 });

// Day 1: seven stops, the last one far away; day 2 repeats a day-1 place.
const trip: Itinerary = {
  title: 'Singapore',
  destination: 'Singapore',
  startDate: '2027-03-01',
  endDate: '2027-03-02',
  logistics: {},
  days: [
    {
      dayNumber: 1,
      slots: [
        { period: 'morning', places: [p('a', 'Gardens by the Bay', 1.2816, 103.8636), p('b', 'Marina Bay Sands', 1.2834, 103.8607), p('c', 'Merlion Park', 1.2868, 103.8545)] },
        { period: 'afternoon', places: [p('d', 'Chinatown', 1.2836, 103.8443), p('e', 'Lau Pa Sat', 1.2806, 103.8504), p('f', 'Clarke Quay', 1.2906, 103.8465)] },
        { period: 'evening', places: [p('g', 'Desaru Beach', 1.55, 104.25)] },
      ],
    },
    { dayNumber: 2, slots: [{ period: 'morning', places: [p('h', 'Merlion Park (Esplanade)', 1.2868, 103.8545)] }] },
  ],
};

const renderPane = (it: Itinerary = trip) =>
  render(
    <ItineraryPane itinerary={it} activeDay={1} onChangeDay={() => {}} selectedPlaceId={null} onSelectPlace={() => {}} onUpdateItinerary={() => {}} onRequestDelete={() => {}} onAddPlaceToSlot={() => {}} budgetCap={500} />,
  );

afterEach(() => vi.unstubAllGlobals());

describe('plan-check results on the page (follow-up C)', () => {
  it('browser runs the same rules: overpacked, long travel, repeated', () => {
    const kinds = pageIssues(trip, 500).map(i => `${i.kind}:${i.place ?? i.day}`);
    expect(kinds).toContain('overpacked:1');
    expect(kinds).toContain('long_travel:Desaru Beach');
    expect(kinds).toContain('repeated:Merlion Park (Esplanade)');
    expect(kinds.some(k => k.startsWith('unverified'))).toBe(false);
  });

  it('day note, stop note and a dot on the day tab', () => {
    renderPane();
    expect(screen.getByTestId('day-check-1')).toHaveTextContent('7 stops this day');
    expect(screen.getByTestId('place-check-g')).toHaveTextContent('from “Clarke Quay”');
    expect(screen.getByTestId('day-tab-check-2')).toBeInTheDocument();
  });

  it('"AI check" shows the rule check first, then the AI suggestions', async () => {
    let answer: (v: unknown) => void = () => {};
    vi.stubGlobal('fetch', vi.fn(() => new Promise(r => (answer = r))));
    renderPane();
    fireEvent.click(screen.getByTestId('ai-check'));
    expect(screen.getByTestId('rule-check')).toHaveTextContent('Day 1: 7 stops');
    answer({ ok: true, json: async () => [{ severity: 'low', message: 'Lunch is late', suggestion: 'Eat at Lau Pa Sat first' }] });
    await waitFor(() => expect(screen.getByTestId('ai-suggestions')).toHaveTextContent('Lunch is late'));
  });
});
