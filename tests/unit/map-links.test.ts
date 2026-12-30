import { describe, it, expect } from 'vitest';
import { placeMapLink } from '../../src/lib/mapLinks';

const senso = { name: 'Sensō-ji', coordinates: { lat: 35.7148, lng: 139.7967 } };

describe('"Open in …" link by the trip\'s map provider (item 44)', () => {
  it('amap trips open Amap', () => {
    expect(placeMapLink({ name: '故宫博物院', coordinates: { lat: 39.9, lng: 116.4 }, poiId: 'B000A8UIN8' }, { mapProvider: 'amap', destination: '北京' })).toEqual({
      href: 'https://ditu.amap.com/search?query=%E6%95%85%E5%AE%AB%E5%8D%9A%E7%89%A9%E9%99%A2',
      labelKey: 'place.openInAmap',
    });
  });

  it('google trips open Google Maps on that exact place (place id)', () => {
    const l = placeMapLink({ ...senso, poiId: 'google:ChIJ8T1GpMGOGGAR' }, { mapProvider: 'google', destination: 'Tokyo' });
    expect(l.labelKey).toBe('place.openInGoogleMaps');
    const u = new URL(l.href);
    expect(u.origin + u.pathname).toBe('https://www.google.com/maps/search/');
    expect(Object.fromEntries(u.searchParams)).toEqual({ api: '1', query: 'Sensō-ji', query_place_id: 'ChIJ8T1GpMGOGGAR' });
  });

  it('free trips open Google Maps at the stop\'s coordinates, or by name and city without them', () => {
    const withCoords = new URL(placeMapLink({ ...senso, poiId: 'geoapify:abc' }, { mapProvider: 'free', destination: 'Tokyo' }).href);
    expect(withCoords.searchParams.get('query')).toBe('35.7148,139.7967');
    expect(withCoords.searchParams.has('query_place_id')).toBe(false);
    const noCoords = new URL(placeMapLink({ name: 'Ichiran', coordinates: undefined as any }, { mapProvider: 'free', destination: 'Tokyo' }).href);
    expect(noCoords.searchParams.get('query')).toBe('Ichiran, Tokyo');
  });

  it('trips saved before mapProvider existed follow the destination, like the map does', () => {
    expect(placeMapLink(senso, { destination: 'Tokyo' }).labelKey).toBe('place.openInGoogleMaps');
    expect(placeMapLink({ name: '外滩', coordinates: { lat: 31.24, lng: 121.49 } }, { destination: '上海' }).labelKey).toBe('place.openInAmap');
  });
});
