import { apiErrorFrom } from './lib/apiError';
import { createClient } from '@supabase/supabase-js';
import type { Itinerary } from './types';

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';

export const hasValidSupabaseConfig = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

export const supabase = createClient(
  SUPABASE_URL || 'https://placeholder.supabase.co',
  SUPABASE_ANON_KEY || 'placeholder-anon-key'
);

/**
 * Share a trip: the server stores an allow-listed copy (Google trips as place
 * ids only) and returns its id for the link (plan Sprint 4, migration 0006).
 */
export const shareItinerary = async (itinerary: Itinerary): Promise<string | null> => {
  const res = await fetch(`${process.env.API_BASE_URL}/api/share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itinerary }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw apiErrorFrom(res, data, `HTTP ${res.status}`);
  return data?.id ?? null;
};

/** Read-only fetch of a shared trip by id, through the server (Google trips are filled back in there). */
export const loadPublicItinerary = async (id: string): Promise<Itinerary | null> => {
  const res = await fetch(`${process.env.API_BASE_URL}/api/shared/${encodeURIComponent(id)}`);
  if (res.status === 404) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw apiErrorFrom(res, data, `HTTP ${res.status}`);
  return data as Itinerary;
};
