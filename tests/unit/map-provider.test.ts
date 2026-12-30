import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  __resetMapProviderCache,
  cityListProvider,
  decideMapProvider,
  getMapAdapter,
  isMainlandChina,
  isMapProviderId,
  type CountryLookup,
} from '../../server/maps';
import { ToolContext } from '../../server/tools';
import { mapProvidersUsed } from '../eval/trajectory';

// What Geoapify returned for these on 2026-12-30 (country_code, timezone.name, iso3166_2).
const GEOAPIFY: Record<string, CountryLookup> = {
  洛阳: { countryCode: 'cn', timezone: 'Asia/Shanghai', iso3166_2: 'CN-HA', city: 'Luoyang' },
  北京: { countryCode: 'cn', timezone: 'Asia/Shanghai' },
  香港: { countryCode: 'cn', timezone: 'Asia/Hong_Kong', city: 'Hong Kong' },
  Kowloon: { countryCode: 'cn', timezone: 'Asia/Hong_Kong', city: 'Hong Kong' },
  澳门: { countryCode: 'cn', timezone: 'Asia/Macau', iso3166_2: 'CN-MO' },
  台北: { countryCode: 'tw', timezone: 'Asia/Taipei', iso3166_2: 'TW-TPE' },
  东京: { countryCode: 'jp', timezone: 'Asia/Tokyo', iso3166_2: 'JP-13' },
};
const lookup = async (d: string) => GEOAPIFY[d] ?? null;

beforeEach(() => __resetMapProviderCache());

describe('which map provider a trip uses (item 41)', () => {
  it('mainland China → amap; Hong Kong, Macau, Taiwan and abroad → free', async () => {
    const got = Object.fromEntries(await Promise.all(Object.keys(GEOAPIFY).map(async d => [d, (await decideMapProvider(d, lookup)).provider])));
    expect(got).toEqual({ 洛阳: 'amap', 北京: 'amap', 香港: 'free', Kowloon: 'free', 澳门: 'free', 台北: 'free', 东京: 'free' });
  });

  it('Geoapify says "cn" for Hong Kong and Macau: only the time zone / ISO code / city tell them apart', () => {
    expect(isMainlandChina({ countryCode: 'cn' })).toBe(true);
    expect(isMainlandChina({ countryCode: 'cn', timezone: 'Asia/Hong_Kong' })).toBe(false);
    expect(isMainlandChina({ countryCode: 'cn', iso3166_2: 'cn-mo' })).toBe(false);
    expect(isMainlandChina({ countryCode: 'cn', city: 'Macao' })).toBe(false);
    expect(isMainlandChina({ countryCode: 'tw' })).toBe(false);
  });

  it('when the lookup fails the old city list decides, and the failure is not remembered', async () => {
    const failing = vi.fn(async () => {
      throw new Error('HTTP 503');
    });
    expect(await decideMapProvider('北京', failing)).toMatchObject({ provider: 'amap', method: 'city-list' });
    expect(await decideMapProvider('洛阳', failing)).toMatchObject({ provider: 'free', method: 'city-list' }); // not in the list
    expect(await decideMapProvider('洛阳', lookup)).toMatchObject({ provider: 'amap', method: 'country-code' });
    const counted = vi.fn(lookup);
    await decideMapProvider('东京', counted);
    await decideMapProvider('东京', counted);
    expect(counted).toHaveBeenCalledTimes(1); // successes are cached
  });

  it('no country (empty result) also falls back', async () => {
    expect(await decideMapProvider('Nowhere-ville', async () => null)).toMatchObject({ method: 'city-list', provider: 'free' });
    expect(cityListProvider('Shanghai')).toBe('amap');
  });
});

describe('map adapters', () => {
  it('the run context uses the provider it is given, not the destination', () => {
    expect(new ToolContext('洛阳', 'demo', 'amap')).toMatchObject({ mapProvider: 'amap', provider: 'amap' });
    expect(new ToolContext('北京', 'demo', 'free')).toMatchObject({ mapProvider: 'free', provider: 'mapbox' });
    expect(new ToolContext('北京', 'demo')).toMatchObject({ mapProvider: 'amap' }); // old rule without one
  });

  it('cache labels stay what the recordings use; Google is not connected yet', () => {
    expect(getMapAdapter('amap').cacheLabel).toBe('amap');
    expect(getMapAdapter('free').cacheLabel).toBe('mapbox');
    expect(() => getMapAdapter('google')).toThrow(/not connected yet/);
    expect(isMapProviderId('free')).toBe(true);
    expect(isMapProviderId('mapbox')).toBe(false);
  });

  it('a trip whose results came from two providers is detected', () => {
    expect(mapProvidersUsed({ amap: 23, wikivoyage: 1 })).toEqual(['amap']);
    expect(mapProvidersUsed({ 'geoapify+osm': 3, routing: 4, wikivoyage: 1 })).toEqual(['free']);
    expect(mapProvidersUsed({ amap: 2, geoapify: 1 })).toEqual(['amap', 'free']);
  });
});
