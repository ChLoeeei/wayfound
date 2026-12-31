import React from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MAX_UPLOAD_BYTES, fitWithin, inferPlaceType, placeFromCandidate, validatePhotoFile } from '../../src/lib/photo';
import type { PhotoCandidate, PhotoState } from '../../src/lib/photoTypes';

describe('photo client helpers', () => {
  it('validates type and size before anything is read', () => {
    expect(validatePhotoFile({ type: 'image/jpeg', size: 1000 })).toBeNull();
    expect(validatePhotoFile({ type: 'image/gif', size: 1000 })).toBe('type');
    expect(validatePhotoFile({ type: 'image/heic', size: 1000 })).toBe('type');
    expect(validatePhotoFile({ type: 'image/png', size: MAX_UPLOAD_BYTES + 1 })).toBe('size');
  });

  it('downscales to the long edge only', () => {
    expect(fitWithin(4000, 3000)).toEqual({ width: 1600, height: 1200 });
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(1000, 5000)).toEqual({ width: 320, height: 1600 });
  });

  it('maps provider types and builds a grounded place from a candidate', () => {
    expect(inferPlaceType('餐饮服务;中餐厅')).toBe('restaurant');
    expect(inferPlaceType('catering.cafe')).toBe('cafe');
    expect(inferPlaceType('tourism.sights', 'leisure')).toBe('leisure');
    const c: PhotoCandidate = { id: 'geoapify:abc', name: 'Kinkaku-ji', address: 'Kyoto', lat: 35.04, lng: 135.73, type: 'tourism.sights', rating: 4.7, ratingSource: 'amap', exact: true };
    const p = placeFromCandidate(c, 'attraction');
    expect(p).toMatchObject({ name: 'Kinkaku-ji', type: 'attraction', coordinates: { lat: 35.04, lng: 135.73 }, rating: 4.7, ratingSource: 'amap', poiId: 'geoapify:abc', estimatedCost: 0, duration: 90 });
    expect(p.id).toMatch(/^photo-/);
    expect(p.unverified).toBeUndefined();
  });
});
