import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  GOOGLE_SKUS,
  GoogleQuotaError,
  __resetGoogleState,
  calculateDistance,
  capFor,
  getPoiDetails,
  googleAvailable,
  searchPlaces,
  setGoogleUsageGate,
} from '../../server/maps/google';
import { __resetMapProviderCache, chooseTripProvider } from '../../server/maps';
import { MemorySink, RunRecorder, replayGeneration } from '../../server/events';

const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as any;
const lookup = async (d: string) => ({ 洛阳: { countryCode: 'cn', timezone: 'Asia/Shanghai' }, 东京: { countryCode: 'jp', timezone: 'Asia/Tokyo' } } as any)[d] ?? null;

beforeEach(() => {
  __resetGoogleState();
  __resetMapProviderCache();
  vi.stubEnv('GOOGLE_MAPS_SERVER_KEY', 'server-key');
  vi.stubEnv('GOOGLE_MAPS_BROWSER_KEY', 'browser-key');
  vi.stubEnv('GOOGLE_MAPS', '');
  vi.stubEnv('TOOL_CACHE_MODE', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Google adapter (item 41)', () => {
  it('asks only for Pro-tier fields (no rating = no Enterprise), maps results to google: ids', async () => {
    const fetchMock = vi.fn(async () => json(200, { places: [{ id: 'ChIJ8T1', displayName: { text: 'Sensō-ji' }, formattedAddress: 'Asakusa', location: { latitude: 35.71, longitude: 139.79 }, primaryType: 'buddhist_temple' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await searchPlaces('Senso-ji', 'Tokyo', 5);
    expect(r.pois).toEqual([{ id: 'google:ChIJ8T1', name: 'Sensō-ji', address: 'Asakusa', location: '139.79,35.71', type: 'buddhist_temple' }]);
    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(url).toBe('https://places.googleapis.com/v1/places:searchText');
    expect(init.headers['X-Goog-FieldMask']).toBe(GOOGLE_SKUS.text_search_pro.field);
    expect(init.headers['X-Goog-FieldMask']).not.toMatch(/rating/);
    expect(JSON.parse(init.body)).toEqual({ textQuery: 'Senso-ji Tokyo', pageSize: 5 });
  });

  it('details and routes use their own billing items; route duration is parsed from "1178s"', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json(200, { id: 'ChIJ8T1', displayName: { text: 'Sensō-ji' }, location: { latitude: 1, longitude: 2 } }))
      .mockResolvedValueOnce(json(200, { routes: [{ distanceMeters: 12043, duration: '1178s' }] }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await getPoiDetails('google:ChIJ8T1')).toMatchObject({ id: 'google:ChIJ8T1', location: '2,1' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://places.googleapis.com/v1/places/ChIJ8T1');
    expect(await calculateDistance({ lat: 35.7, lng: 139.8 }, { lat: 35.6, lng: 139.7 })).toEqual({ distanceMeters: 12043, durationSeconds: 1178 });
    expect((fetchMock.mock.calls[1][1] as any).headers['X-Goog-FieldMask']).toBe('routes.duration,routes.distanceMeters');
    expect(await getPoiDetails('google:../../etc')).toBeNull(); // no path tricks
  });

  it('stops at 90% of the free tier: the call is refused before it reaches Google', async () => {
    expect(capFor('text_search_pro')).toBe(4500);
    expect(capFor('compute_routes_essentials')).toBe(9000);
    const fetchMock = vi.fn(async () => json(200, { places: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const counts: Record<string, number> = {};
    setGoogleUsageGate(async (sku, cap) => {
      counts[sku] = (counts[sku] ?? 0) + 1;
      return counts[sku] <= 2 && cap > 0;
    });
    await searchPlaces('a');
    await searchPlaces('b');
    await expect(searchPlaces('c')).rejects.toBeInstanceOf(GoogleQuotaError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a quota error from Google takes Google out of use until next month', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } })));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(googleAvailable()).toBe(true);
    await expect(searchPlaces('a')).rejects.toBeInstanceOf(GoogleQuotaError);
    expect(googleAvailable()).toBe(false);
  });

  it('Google results never go into the tool cache, even when recording', async () => {
    const { cachedToolCall } = await import('../../server/tools/cache');
    vi.stubEnv('TOOL_CACHE_DIR', '/nonexistent-dir-should-not-be-written');
    vi.stubEnv('TOOL_CACHE_MODE', 'record');
    const fn = vi.fn(async () => ({ pois: [1] }));
    await cachedToolCall(['google', 'search_places', 'x'], fn, () => true);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('which provider a new trip gets', () => {
  const room = async () => 0;
  it('mainland China stays on Amap; elsewhere Google while it is allowed, set up and has room', async () => {
    expect((await chooseTripProvider('洛阳', { googleAllowed: true, peek: room, lookup })).provider).toBe('amap');
    expect((await chooseTripProvider('东京', { googleAllowed: true, peek: room, lookup })).provider).toBe('google');
    expect((await chooseTripProvider('东京', { googleAllowed: false, peek: room, lookup })).provider).toBe('free');
  });

  it('falls back to free at the cap, without keys, or when switched off', async () => {
    const atCap = async (sku: string) => (sku === 'compute_routes_essentials' ? 9000 : 0);
    expect(await chooseTripProvider('东京', { googleAllowed: true, peek: atCap, lookup })).toMatchObject({ provider: 'free', reason: expect.stringMatching(/compute_routes_essentials at 9000\/9000/) });
    vi.stubEnv('GOOGLE_MAPS_BROWSER_KEY', '');
    expect((await chooseTripProvider('东京', { googleAllowed: true, peek: room, lookup })).provider).toBe('free');
    vi.stubEnv('GOOGLE_MAPS_BROWSER_KEY', 'browser-key');
    vi.stubEnv('GOOGLE_MAPS', 'off');
    expect((await chooseTripProvider('东京', { googleAllowed: true, peek: room, lookup })).provider).toBe('free');
  });
});

describe('Google content is not stored (event log)', () => {
  it('keeps place ids and a hash of map results, tool messages and the final trip; Wikivoyage stays', async () => {
    const sink = new MemorySink();
    const rec = new RunRecorder(sink, { kind: 'generate', redactMapContent: true });
    rec.input({ request: { destination: '东京' }, mapProvider: 'google' });
    const google = { count: 1, results: [{ id: 'google:ChIJ8T1', name: 'Sensō-ji', lat: 35.71, lng: 139.79 }] };
    const k = rec.toolCall('c1', 'search_places', { keywords: 'Senso-ji' }, { step: 0 });
    rec.toolResult(k, google, { ok: true, summary: '1 result(s): Sensō-ji', pois: [{ id: 'google:ChIJ8T1' }] });
    const w = rec.toolCall('c2', 'get_destination_context', { destination: 'Tokyo' }, { step: 0 });
    rec.toolResult(w, { title: 'Tokyo', extract: 'Big city.' }, { ok: true, summary: 'Tokyo' });
    const answer = JSON.stringify({ days: [{ slots: [{ places: [{ name: 'Sensō-ji', coordinates: { lat: 35.71, lng: 139.79 } }] }] }] });
    const fake: any = { chat: { completions: { create: async () => ({ choices: [{ message: { role: 'assistant', content: answer } }], usage: {} }) } } };
    await rec.complete(
      fake,
      {
        model: 'm',
        messages: [
          { role: 'assistant', content: 'Visit Sensō-ji first.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_places', arguments: '{"keywords":"Senso-ji"}' } }] },
          { role: 'tool', tool_call_id: 'c1', content: JSON.stringify(google) },
          { role: 'tool', tool_call_id: 'c2', content: '{"title":"Tokyo"}' },
        ],
      } as any,
      { step: 1 },
    );
    rec.final({ finalStep: 1, itinerary: { days: [{ slots: [{ places: [{ name: 'Sensō-ji', poiId: 'google:ChIJ8T1' }] }] }] } });
    await rec.finish('ok');

    const stored = JSON.stringify((await sink.readRun(rec.runId))!.events);
    expect(stored).not.toContain('Sensō-ji');
    expect(stored).not.toContain('35.71');
    expect(stored).toContain('google:ChIJ8T1');
    expect(stored).toContain('Big city.'); // not Google content
    expect(stored).toContain('Senso-ji'); // the model's own search keywords are kept
    const events = (await sink.readRun(rec.runId))!.events;
    expect(events.find(e => e.type === 'tool_result')!.payload).toMatchObject({ content: { redacted: 'map-provider-content', placeIds: ['google:ChIJ8T1'] } });
    expect(events.find(e => e.type === 'tool_result')!.payload.contentJson).toBeUndefined();
    expect(await replayGeneration(events)).toMatchObject({ ok: false, difference: expect.stringMatching(/cannot be replayed/) });
  });
});
