/**
 * Xiaohongshu screenshots and links in the browser (plan Sprint 5). The
 * server does the work (server/xhs.ts); this file sends the material and
 * turns verified candidates into what the plan needs: `userCandidates` for a
 * generation, or a `Place` added to an existing trip.
 */
import type { Place } from '../types';
import { apiErrorFrom } from './apiError';
import { prepareImage, validatePhotoFile } from './photo';
import { normalizePlaceType } from './placeTypes';

export const MAX_SCREENSHOTS = 9;

export interface XhsCandidate {
  key: string;
  name: string;
  city?: string;
  type?: string;
  hints: string[];
  mentions: number;
  source: 'screenshot' | 'link';
  verified: boolean;
  poi?: { id: string; name: string; lat: number; lng: number; address: string; type: string; openingHours?: string };
}

export interface XhsResult {
  verified: XhsCandidate[];
  unverified: XhsCandidate[];
  injectionRemoved: number;
  mapProvider?: string;
  /** The note needed a login: places come from the share title only. */
  titleOnly?: boolean;
}

export type XhsState =
  | { status: 'reading'; source: 'screenshot' | 'link'; count?: number }
  | { status: 'ready'; source: 'screenshot' | 'link'; result: XhsResult; added?: number }
  | { status: 'failed'; source: 'screenshot' | 'link'; error: string };

/** A Xiaohongshu link in a message (xhslink.com or xiaohongshu.com), or null. */
export function findXhsUrl(text: string): string | null {
  const m = /https?:\/\/(?:www\.)?(?:xhslink\.com|xiaohongshu\.com|rednote\.com)\/[^\s，。、"'<>）)]+/i.exec(text);
  return m ? m[0] : null;
}

/** Up to 9 images, each checked and downscaled in the browser before upload (they are not kept anywhere). */
export async function readScreenshots(files: File[], destination: string, mapProvider?: string): Promise<XhsResult> {
  if (files.length > MAX_SCREENSHOTS) throw Object.assign(new Error('too_many'), { code: 'too_many' });
  const images: string[] = [];
  for (const f of files) {
    const bad = validatePhotoFile(f);
    if (bad) throw Object.assign(new Error(bad), { code: bad });
    images.push(await prepareImage(f));
  }
  const res = await fetch(`${process.env.API_BASE_URL ?? ''}/api/xhs/screenshots`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ images, destination, ...(mapProvider ? { mapProvider } : {}) }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw apiErrorFrom(res, data, `HTTP ${res.status}`);
  return data as XhsResult;
}

export async function readLink(url: string, destination: string, mapProvider?: string): Promise<XhsResult> {
  const res = await fetch(`${process.env.API_BASE_URL ?? ''}/api/xhs/link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, destination, ...(mapProvider ? { mapProvider } : {}) }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw apiErrorFrom(res, data, `HTTP ${res.status}`);
  return data as XhsResult;
}

/** What a generation request carries for a kept candidate. */
export function toUserCandidate(c: XhsCandidate) {
  return { name: c.poi!.name, poiId: c.poi!.id, lat: c.poi!.lat, lng: c.poi!.lng, type: c.type, hints: c.hints, source: c.source, mentions: c.mentions };
}

/** A stop for an existing trip, from a verified candidate (position and id from the search). */
export function candidateToPlace(c: XhsCandidate): Place {
  const p = c.poi!;
  return {
    id: `xhs-${Math.random().toString(36).slice(2, 8)}`,
    name: p.name,
    type: normalizePlaceType(c.type ?? p.type),
    coordinates: { lat: p.lat, lng: p.lng },
    estimatedCost: 0,
    duration: 60,
    aiNote: c.hints.join(' · '),
    poiId: p.id,
    fromUser: c.source,
    ...(p.openingHours ? { openingHours: p.openingHours } : {}),
  };
}

/** Error text for the failures the server names (link unreadable → send screenshots). */
export function xhsErrorKey(err: unknown): string | null {
  const code = (err as { code?: string })?.code ?? '';
  if (code === 'xhs_redirect_elsewhere') return 'xhs.errors.elsewhere';
  if (code === 'xhs_login_required') return 'xhs.errors.login';
  if (code === 'xhs_not_xhs') return 'xhs.errors.notXhs';
  if (code.startsWith('xhs_')) return 'xhs.errors.unreadable';
  if (code === 'too_many') return 'xhs.errors.tooMany';
  return null;
}
