import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { __resetPhotoCache, googlePhoto, stripHtml, titleMatches, wikiPhoto } from '../../server/placePhotos';
import { __resetGoogleState, setGoogleUsageGate } from '../../server/maps/google';
import { __clearPhotoCache, usePlacePhoto } from '../../src/lib/placePhotos';
import type { Place } from '../../src/types';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as any;

beforeEach(() => {
  __resetPhotoCache();
  __clearPhotoCache();
  __resetGoogleState();
  vi.stubEnv('GOOGLE_MAPS_SERVER_KEY', 'server-key');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('server: Wikimedia first, same name near the same place', () => {
  it('title matching ignores accents, brackets and case; credits are plain text', () => {
    expect(titleMatches('Sensō-ji', 'Senso-ji')).toBe(true);
    expect(titleMatches('Tokyo National Museum', 'Tokyo national museum')).toBe(true);
    expect(titleMatches('Meiji Shrine', 'Meiji Jingu')).toBe(false); // a different name is not used
    expect(stripHtml('<a href="//commons.wikimedia.org/wiki/User:X">Jane &amp; Doe</a>')).toBe('Jane & Doe');
  });

  it('uses the lead image of a nearby article with the same name, with author and licence', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ query: { pages: { 1: { title: 'Kaminarimon', pageimage: 'Gate.jpg' }, 2: { title: 'Sensō-ji', pageimage: 'Sensoji.jpg' } } } }))
      .mockResolvedValueOnce(
        json({
          query: {
            pages: {
              '-1': {
                imageinfo: [
                  {
                    thumburl: 'https://upload.wikimedia.org/x/800px-Sensoji.jpg',
                    thumbwidth: 800,
                    thumbheight: 571,
                    descriptionurl: 'https://commons.wikimedia.org/wiki/File:Sensoji.jpg',
                    extmetadata: { Artist: { value: '<a>Akonnchiroll</a>' }, LicenseShortName: { value: 'CC0' } },
                  },
                ],
              },
            },
          },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const p = await wikiPhoto('Senso-ji', 35.7148, 139.7967);
    expect(p).toMatchObject({ source: 'wikimedia', url: 'https://upload.wikimedia.org/x/800px-Sensoji.jpg', author: 'Akonnchiroll', license: 'CC0' });
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/ggscoord=35\.7148%7C139\.7967.*ggsradius=600/);
    expect(String(fetchMock.mock.calls[1][0])).toContain('File%3ASensoji.jpg');
    await wikiPhoto('Senso-ji', 35.7148, 139.7967);
    expect(fetchMock).toHaveBeenCalledTimes(2); // cached
  });

  it('no matching article, or an image without licence information → no photo', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json({ query: { pages: { 1: { title: 'Somewhere else', pageimage: 'x.jpg' } } } })));
    expect(await wikiPhoto('Kayaba Coffee', 35.71, 139.76)).toBeNull();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(json({ query: { pages: { 1: { title: 'Ueno Park', pageimage: 'u.jpg' } } } }))
        .mockResolvedValueOnce(json({ query: { pages: { '-1': { imageinfo: [{ thumburl: 'https://upload.wikimedia.org/u.jpg', extmetadata: {} }] } } } })),
    );
    expect(await wikiPhoto('Ueno Park', 35.71, 139.77)).toBeNull();
  });
});

describe('server: Google photo', () => {
  it('lists photos (IDs only), then asks for a key-free URL; counted as its own item', async () => {
    const counted: string[] = [];
    setGoogleUsageGate(async sku => {
      counted.push(sku);
      return true;
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ photos: [{ name: 'places/abc/photos/p1', widthPx: 4800, heightPx: 3600, authorAttributions: [{ displayName: 'Michael H', uri: 'https://maps.google.com/u/1' }], googleMapsUri: 'https://maps.google.com/p1' }] }))
      .mockResolvedValueOnce(json({ photoUri: 'https://lh3.googleusercontent.com/place-photo' }));
    vi.stubGlobal('fetch', fetchMock);
    const g = await googlePhoto('google:abc');
    expect(g).toMatchObject({ source: 'google', url: 'https://lh3.googleusercontent.com/place-photo', attributions: [{ displayName: 'Michael H' }], googleMapsUri: 'https://maps.google.com/p1' });
    expect((fetchMock.mock.calls[0][1] as any).headers['X-Goog-FieldMask']).toBe('photos');
    expect(String(fetchMock.mock.calls[1][0])).toBe('https://places.googleapis.com/v1/places/abc/photos/p1/media?maxWidthPx=800&skipHttpRedirect=true');
    expect(String(fetchMock.mock.calls[1][0])).not.toMatch(/key=/); // the key travels in a header, never in a URL
    expect(counted).toEqual(['place_details_photos']);
  });

  it('at 90% of the 1,000 free photos it stops before fetching the image', async () => {
    setGoogleUsageGate(async (_sku, cap) => {
      expect(cap).toBe(900);
      return false;
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ photos: [{ name: 'places/abc/photos/p1' }] }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(googlePhoto('google:abc')).rejects.toThrow(/90%/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

function Probe({ place, provider, opened }: { place: Place; provider: 'amap' | 'free' | 'google'; opened: boolean }) {
  const p = usePlacePhoto(place, { mapProvider: provider }, opened);
  return <div data-testid="photo">{p ? `${p.source} ${p.url}` : 'none'}</div>;
}
const place = (over: Partial<Place> = {}): Place => ({ id: 'a', name: 'Kayaba Coffee', type: 'cafe', coordinates: { lat: 35.71, lng: 139.76 }, estimatedCost: 0, duration: 30, poiId: 'google:k1', ...over }) as Place;

describe('browser: which photo a card shows', () => {
  it('amap trips keep the photo Amap returned, with no lookups', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<Probe place={place({ imageUrl: '/api/image-proxy?url=x' })} provider="amap" opened={true} />);
    expect(screen.getByTestId('photo').textContent).toBe('amap /api/image-proxy?url=x');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a Google trip asks Google only after the card is opened and Wikimedia has nothing', async () => {
    const fetchMock = vi.fn(async (url: string) => (String(url).includes('/wiki') ? json({ photo: null }) : json({ photo: { url: 'https://lh3.googleusercontent.com/k', attributions: [], googleMapsUri: null } })));
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(<Probe place={place()} provider="google" opened={false} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('photo').textContent).toBe('none');
    rerender(<Probe place={place()} provider="google" opened={true} />);
    await waitFor(() => expect(screen.getByTestId('photo').textContent).toBe('google https://lh3.googleusercontent.com/k'));
    expect(String((fetchMock.mock.calls as any)[1][0])).toContain('/api/place-photo/google?poiId=google%3Ak1');
  });

  it('a free trip never shows a Google photo, even opened', async () => {
    const fetchMock = vi.fn(async () => json({ photo: null }));
    vi.stubGlobal('fetch', fetchMock);
    render(<Probe place={place()} provider="free" opened={true} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise(r => setTimeout(r, 20));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock.mock.calls as any)[0][0])).toContain('/api/place-photo/wiki');
    expect(screen.getByTestId('photo').textContent).toBe('none');
  });
});
