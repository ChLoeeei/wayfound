import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cachedToolCall, ReplayMissError, toolCacheMode } from '../../server/tools/cache';
import { assertAllowedHost } from '../../server/tools/http';
import { sanitizeImageUrls } from '../../server/agent';

describe('cachedToolCall', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'wayfound-tool-cache-'));
  });
  afterEach(() => {
    delete process.env.TOOL_CACHE_DIR;
    delete process.env.TOOL_CACHE_MODE;
    rmSync(dir, { recursive: true, force: true });
  });

  it('is a pass-through when TOOL_CACHE_DIR is unset', async () => {
    const fn = vi.fn(async () => ({ pois: [1] }));
    await cachedToolCall(['a'], fn, () => true);
    await cachedToolCall(['a'], fn, () => true);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('serves a stored result on the second call with the same key', async () => {
    process.env.TOOL_CACHE_DIR = dir;
    const fn = vi.fn(async () => ({ pois: [1] }));
    const first = await cachedToolCall(['search_places', 'Eiffel', 'Paris'], fn, () => true);
    const second = await cachedToolCall(['search_places', 'Eiffel', 'Paris'], fn, () => true);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    // A different argument is a different key.
    await cachedToolCall(['search_places', 'Louvre', 'Paris'], fn, () => true);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('does not store results rejected by shouldStore (e.g. empty search during an outage)', async () => {
    process.env.TOOL_CACHE_DIR = dir;
    const fn = vi.fn(async () => ({ pois: [] as number[] }));
    await cachedToolCall(['x'], fn, r => r.pois.length > 0);
    await cachedToolCall(['x'], fn, r => r.pois.length > 0);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(readdirSync(dir)).toHaveLength(0);
  });
});

describe('sanitizeImageUrls', () => {
  const build = (urls: string[]) => ({
    days: [{ dayNumber: 1, slots: [{ period: 'morning', places: urls.map((imageUrl, i) => ({ id: `p${i}`, name: `P${i}`, imageUrl })) }] }],
  });

  it('keeps only photo URLs a tool actually returned, blanks invented ones', () => {
    const real = '/api/image-proxy?url=https%3A%2F%2Fstore.is.autonavi.com%2Fa.jpg';
    const itin = build([real, 'https://images.unsplash.com/photo-1583766395091-2eb9994ed094?w=800', '']);
    sanitizeImageUrls(itin, { servedPhotoUrls: new Set([real]) });
    expect(itin.days[0].slots[0].places.map(p => p.imageUrl)).toEqual([real, '', '']);
  });

  it('tolerates malformed itineraries without throwing', () => {
    expect(() => sanitizeImageUrls({} as any, { servedPhotoUrls: new Set() })).not.toThrow();
    expect(() => sanitizeImageUrls({ days: [{ slots: null }] } as any, { servedPhotoUrls: new Set() })).not.toThrow();
  });
});

describe('search_places cache key', () => {
  afterEach(() => {
    delete process.env.DISABLE_GEOAPIFY_SIMPLIFIED_RETRY;
  });

  it('differs between Geoapify-retry on and off, so ablation rows never share cached searches', async () => {
    const { searchBehaviorFingerprint } = await import('../../server/tools/index');
    const on = searchBehaviorFingerprint();
    process.env.DISABLE_GEOAPIFY_SIMPLIFIED_RETRY = 'true';
    expect(searchBehaviorFingerprint()).not.toBe(on);
  });
});

describe('record and replay modes (plan item 21)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'wayfound-tool-replay-'));
    process.env.TOOL_CACHE_DIR = dir;
  });
  afterEach(() => {
    delete process.env.TOOL_CACHE_DIR;
    delete process.env.TOOL_CACHE_MODE;
    rmSync(dir, { recursive: true, force: true });
  });

  it('record keeps every result, good or not; read-through still calls live for the bad ones', async () => {
    process.env.TOOL_CACHE_MODE = 'record';
    const empty = vi.fn(async () => ({ pois: [] as number[] }));
    await cachedToolCall(['empty'], empty, r => r.pois.length > 0);
    expect(readdirSync(dir)).toHaveLength(1);
    process.env.TOOL_CACHE_MODE = 'read-through';
    await cachedToolCall(['empty'], empty, r => r.pois.length > 0);
    expect(empty).toHaveBeenCalledTimes(2); // an outage is never frozen into read-through runs
  });

  it('replay serves recorded results, good or not, and never calls the tool', async () => {
    process.env.TOOL_CACHE_MODE = 'record';
    await cachedToolCall(['good'], async () => ({ pois: [1] }), () => true);
    await cachedToolCall(['bad'], async () => ({ pois: [] as number[] }), r => r.pois.length > 0);
    process.env.TOOL_CACHE_MODE = 'replay';
    const live = vi.fn(async () => ({ pois: [9] }));
    expect(await cachedToolCall(['good'], live, () => true)).toEqual({ pois: [1] });
    expect(await cachedToolCall(['bad'], live, () => true)).toEqual({ pois: [] });
    await expect(cachedToolCall(['never'], live, () => true)).rejects.toBeInstanceOf(ReplayMissError);
    expect(live).not.toHaveBeenCalled();
  });

  it('entries name their provider; Google results are never recorded or replayed', async () => {
    process.env.TOOL_CACHE_MODE = 'record';
    await cachedToolCall(['amap', 'search_places', '故宫'], async () => ({ pois: [1] }), () => true);
    const google = vi.fn(async () => ({ pois: [2] }));
    await cachedToolCall(['google', 'search_places', 'Tokyo Tower'], google, () => true);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(path.join(dir, files[0]), 'utf8')).provider).toBe('amap');
    process.env.TOOL_CACHE_MODE = 'read-through';
    await cachedToolCall(['google', 'search_places', 'Tokyo Tower'], google, () => true);
    expect(google).toHaveBeenCalledTimes(2);
    process.env.TOOL_CACHE_MODE = 'replay';
    await expect(cachedToolCall(['google', 'search_places', 'Tokyo Tower'], google, () => true)).rejects.toBeInstanceOf(ReplayMissError);
  });

  it('replay turns the network off for every tool client', () => {
    process.env.TOOL_CACHE_MODE = 'replay';
    expect(() => assertAllowedHost('https://api.geoapify.com/v1/geocode/search')).toThrow(/replay mode/);
  });

  it('modes need a cache directory and a known name', () => {
    expect(toolCacheMode()).toBe('read-through');
    delete process.env.TOOL_CACHE_DIR;
    expect(toolCacheMode()).toBe('off');
    process.env.TOOL_CACHE_MODE = 'replay';
    expect(() => toolCacheMode()).toThrow(/needs TOOL_CACHE_DIR/);
    process.env.TOOL_CACHE_DIR = dir;
    process.env.TOOL_CACHE_MODE = 'sometimes';
    expect(() => toolCacheMode()).toThrow(/must be/);
  });
});

describe('externalUrl (plan item 45)', () => {
  it('keeps a "View details" link only when a tool returned it', () => {
    const wiki = 'https://en.wikivoyage.org/wiki/Tokyo';
    const itin: any = { days: [{ slots: [{ places: [{ name: 'A', externalUrl: 'https://www.google.com/maps/search/?api=1&query=A' }, { name: 'B', externalUrl: wiki }] }] }] };
    sanitizeImageUrls(itin, { servedPhotoUrls: new Set(), servedLinks: new Set([wiki]) });
    expect(itin.days[0].slots[0].places[0].externalUrl).toBeUndefined();
    expect(itin.days[0].slots[0].places[1].externalUrl).toBe(wiki);
  });
});

describe('place types (only the seven the app knows)', () => {
  it('maps provider types onto the closest known type', async () => {
    const { normalizePlaceType } = await import('../../src/lib/placeTypes');
    expect(['ramen_restaurant', 'buddhist_temple', 'shopping_mall', 'coffee_shop', 'night_club', 'japanese_inn', 'city_park', 'restaurant'].map(normalizePlaceType)).toEqual([
      'restaurant',
      'attraction',
      'shopping',
      'cafe',
      'nightlife',
      'hotel',
      'leisure',
      'restaurant',
    ]);
    const itin: any = { days: [{ slots: [{ places: [{ name: 'Fuunji', type: 'ramen_restaurant' }] }] }] };
    sanitizeImageUrls(itin, { servedPhotoUrls: new Set() });
    expect(itin.days[0].slots[0].places[0].type).toBe('restaurant');
  });
});
