import { describe, it, expect, vi, afterEach } from 'vitest';
import { googlePlaceIds, stripGoogleContent, toShareable } from '../../src/lib/shareable';
import { GoogleContentUnavailableError, __setShareDb, hydrateGoogleTrip, loadSharedTrip } from '../../server/shares';
import type { Itinerary } from '../../src/types';

const trip = (mapProvider: 'google' | 'free' | 'amap'): Itinerary =>
  ({
    title: 'Tokyo',
    destination: 'Tokyo',
    startDate: '2027-01-02',
    endDate: '2027-01-03',
    mapProvider,
    requestId: 'run-1',
    usedLessonIds: ['L1'],
    lodging: { hotel: 'Hotel X', checkIn: '15:00' }, // booked hotel (plan item 10) must never be shared
    transport: { flight: 'NH 110' },
    days: [
      {
        dayNumber: 1,
        slots: [
          {
            period: 'morning',
            places: [
              { id: 'a', slotId: 's1', poiId: 'google:ChIJA', name: 'Sensō-ji', type: 'attraction', coordinates: { lat: 35.71, lng: 139.79 }, rating: 4.6, duration: 90, estimatedCost: 0, aiNote: 'Go early.', externalUrl: 'https://invented.example', searchQuery: 'Senso-ji' },
              { id: 'b', slotId: 's2', poiId: 'google:ChIJB', name: 'Kappabashi', type: 'shopping', coordinates: { lat: 35.71, lng: 139.78 }, duration: 60, estimatedCost: 0 },
            ],
          },
        ],
      },
    ],
  }) as any;

afterEach(() => __setShareDb(undefined as any));

describe('what a shared trip may contain', () => {
  it('keeps allow-listed fields only: no booked hotel or flight, no request ids, no model-written links', () => {
    const s: any = toShareable(trip('free'));
    expect(Object.keys(s).sort()).toEqual(['days', 'destination', 'endDate', 'mapProvider', 'startDate', 'title']);
    const p = s.days[0].slots[0].places[0];
    expect(p).toMatchObject({ name: 'Sensō-ji', coordinates: { lat: 35.71, lng: 139.79 }, aiNote: 'Go early.' });
    expect(p.externalUrl).toBeUndefined();
    expect(p.searchQuery).toBeUndefined();
  });

  it('a Google trip keeps place ids and its own data, not Google names, coordinates or ratings', () => {
    const s: any = toShareable(trip('google'));
    expect(s.googleContent).toBe('ids-only');
    const p = s.days[0].slots[0].places[0];
    expect(p).toEqual({ id: 'a', slotId: 's1', poiId: 'google:ChIJA', type: 'attraction', duration: 90, estimatedCost: 0, aiNote: 'Go early.' });
    expect(JSON.stringify(s)).not.toMatch(/Sensō-ji|Kappabashi|35\.71/);
    expect(googlePlaceIds(s)).toEqual(['google:ChIJA', 'google:ChIJB']);
  });

  it('saving (browser) strips Google content the same way; other trips are untouched', () => {
    expect(JSON.stringify(stripGoogleContent(trip('google')))).not.toMatch(/Sensō-ji/);
    expect(stripGoogleContent(trip('amap'))).toEqual(trip('amap'));
  });
});

describe('opening a Google trip', () => {
  it('fills names and coordinates back in from Place Details; drops a stop Google no longer knows', async () => {
    const stored = toShareable(trip('google'));
    const getPoi = vi.fn(async (id: string) => (id === 'google:ChIJA' ? { name: 'Sensō-ji', location: '139.79,35.71' } : null));
    const open: any = await hydrateGoogleTrip(stored, getPoi);
    expect(open.googleContent).toBeUndefined();
    expect(open.days[0].slots[0].places).toEqual([
      { id: 'a', slotId: 's1', poiId: 'google:ChIJA', type: 'attraction', duration: 90, estimatedCost: 0, aiNote: 'Go early.', name: 'Sensō-ji', coordinates: { lat: 35.71, lng: 139.79 } },
    ]);
    expect(getPoi).toHaveBeenCalledTimes(2);
  });

  it('when Google cannot answer (quota, network) the reader is told to try later', async () => {
    const stored = toShareable(trip('google'));
    await expect(hydrateGoogleTrip(stored, async () => Promise.reject(new Error('Google place_details_pro: 90% of the monthly free amount used')))).rejects.toBeInstanceOf(GoogleContentUnavailableError);
  });

  it('a non-Google trip is returned as stored, without Google calls', async () => {
    const getPoi = vi.fn();
    const stored = toShareable(trip('amap'));
    expect(await hydrateGoogleTrip(stored, getPoi)).toEqual(stored);
    expect(getPoi).not.toHaveBeenCalled();
  });
});

describe('reading a shared trip', () => {
  it('reads exactly one public row by id; a malformed id never reaches the database', async () => {
    const eq = vi.fn().mockReturnThis();
    const maybeSingle = vi.fn(async () => ({ data: { payload: toShareable(trip('free')) }, error: null }));
    const from = vi.fn(() => ({ select: () => ({ eq, maybeSingle }) }));
    __setShareDb({ from } as any);
    const got: any = await loadSharedTrip('0a1b2c3d-0000-4000-8000-000000000001');
    expect(got.title).toBe('Tokyo');
    expect(eq.mock.calls).toEqual([
      ['id', '0a1b2c3d-0000-4000-8000-000000000001'],
      ['is_public', true],
    ]);
    expect(await loadSharedTrip("' or 1=1 --")).toBeNull();
    expect(from).toHaveBeenCalledTimes(1);
  });
});
