import React from 'react';
import { describe, expect, it } from 'vitest';
import { checkPlan, removeUngivenHotels } from '../../server/planCheck';
import { computeTripWindows } from '../../server/logistics';
import { keepStayArea } from '../../server/agent';
import { validateReplan } from '../../server/replanValidate';
import { nothingGiven } from '../../src/components/ItineraryPane';

const stop = (id: string, name: string, type: string) => ({ id, name, type, coordinates: { lat: 1.29, lng: 103.85 }, estimatedCost: 0, duration: 60 });
const plan = () => ({
  days: [
    {
      dayNumber: 1,
      slots: [
        { period: 'morning', places: [stop('a', 'Gardens by the Bay', 'attraction'), stop('h', 'Marina Bay Sands Hotel', 'hotel')] },
        { period: 'evening', places: [stop('r', 'Lau Pa Sat', 'restaurant'), stop('h2', 'Hotel 81 Chinatown', 'hotel')] },
      ],
    },
  ],
});
const pois = [
  { id: '1', name: 'Gardens by the Bay', location: '103.86,1.28' },
  { id: '2', name: 'Lau Pa Sat', location: '103.85,1.28' },
  { id: '3', name: 'Marina Bay Sands Hotel', location: '103.86,1.28' },
  { id: '4', name: 'Hotel 81 Chinatown', location: '103.84,1.28' },
] as any;

describe('hotel rule (follow-up B)', () => {
  it('no hotel given: every hotel stop is an issue and is removed', () => {
    const issues = checkPlan(plan() as any, { pois, lodging: null });
    expect(issues.filter(i => i.kind === 'hotel_not_given').map(i => i.place)).toEqual(['Marina Bay Sands Hotel', 'Hotel 81 Chinatown']);
    const it = plan();
    expect(removeUngivenHotels(it, null)).toBe(2);
    expect(it.days[0].slots.flatMap(s => s.places).map(p => p.type)).not.toContain('hotel');
  });

  it('a hotel given: only that one stays', () => {
    const issues = checkPlan(plan() as any, { pois, lodging: { name: 'Hotel 81 Chinatown' } });
    expect(issues.filter(i => i.kind === 'hotel_not_given').map(i => i.place)).toEqual(['Marina Bay Sands Hotel']);
    const it = plan();
    removeUngivenHotels(it, { name: 'Hotel 81 Chinatown' });
    expect(it.days[0].slots.flatMap(s => s.places).map(p => p.name)).toEqual(['Gardens by the Bay', 'Lau Pa Sat', 'Hotel 81 Chinatown']);
  });

  it('the traveller’s own hotel needs no search result', () => {
    const issues = checkPlan(plan() as any, { pois: pois.slice(0, 2), lodging: { name: 'Hotel 81 Chinatown' } });
    expect(issues.find(i => i.kind === 'unverified' && i.place === 'Hotel 81 Chinatown')).toBeUndefined();
  });

  it('rule off without logistics (the eval)', () => {
    expect(checkPlan(plan() as any, { pois }).some(i => i.kind === 'hotel_not_given')).toBe(false);
    const it = plan();
    expect(removeUngivenHotels(it, undefined)).toBe(0);
  });

  it('prompt lines: nothing given / not booked / booked', () => {
    expect(computeTripWindows({}, 5).promptLines.join('\n')).toMatch(/No hotel was given: put NO hotel/);
    const nb = computeTripWindows({ lodgingStatus: 'not_booked' }, 5).promptLines.join('\n');
    expect(nb).toMatch(/put NO hotel/);
    expect(nb).toMatch(/"stayArea"/);
    expect(computeTripWindows({ lodgingStatus: 'booked', lodging: { name: 'Hotel 81', checkIn: '15:00', checkOut: '12:00' } }, 5).promptLines.join('\n')).toMatch(/only hotel: never add another/);
  });

  it('stayArea kept only when not booked yet', () => {
    const a: any = { stayArea: '  住在牛车水一带，去哪都方便。 ' };
    keepStayArea(a, { logistics: { lodgingStatus: 'not_booked' } });
    expect(a.stayArea).toBe('住在牛车水一带，去哪都方便。');
    const b: any = { stayArea: 'x' };
    keepStayArea(b, { logistics: {} });
    expect(b.stayArea).toBeUndefined();
  });

  it('replan may not add a hotel the traveller did not give', () => {
    const before: any = { logistics: {}, days: [{ dayNumber: 1, slots: [{ period: 'morning', places: [{ ...stop('a', 'Gardens by the Bay', 'attraction'), slotId: 's1' }] }] }] };
    const after: any = { ...before, days: [{ dayNumber: 1, slots: [{ period: 'morning', places: [{ ...stop('a', 'Gardens by the Bay', 'attraction'), slotId: 's1' }, { ...stop('n', 'Raffles Hotel', 'hotel'), slotId: 's2', poiId: 'p9' }] }] }] };
    const r = validateReplan(before, after, [{ dayNumber: 1, period: 'morning' }], { poiIds: ['p9'], avoid: [] } as any);
    expect(r.issues.join(' ')).toMatch(/Raffles Hotel" is a hotel/);
  });

  it('default-times note: nothing given vs a hotel given', () => {
    expect(nothingGiven({ logistics: {} })).toBe(true);
    expect(nothingGiven({ logistics: { lodgingStatus: 'not_booked' } })).toBe(false);
    expect(nothingGiven({ logistics: { lodging: { name: 'x', checkIn: '15:00', checkOut: '12:00' } } })).toBe(false);
  });
});
void React;
