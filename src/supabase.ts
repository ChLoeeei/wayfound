import { stripGoogleContent } from './lib/shareable';
import { apiErrorFrom } from './lib/apiError';
import { createClient, Session, User } from '@supabase/supabase-js';
import { Itinerary } from './types';

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';

export const hasValidSupabaseConfig = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

export const supabase = createClient(
  SUPABASE_URL || 'https://placeholder.supabase.co',
  SUPABASE_ANON_KEY || 'placeholder-anon-key'
);

export const loginWithGoogle = async () => {
  try {
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: window.location.origin,
      },
    });
    if (error) throw error;
  } catch (err) {
    console.error('Login failed', err);
  }
};

export const logout = async () => {
  try {
    await supabase.auth.signOut();
  } catch (err) {
    console.error('Logout failed', err);
  }
};

export const onAuthStateChanged = (cb: (user: User | null) => void) => {
  supabase.auth.getSession().then(({ data: { session } }) => {
    cb(session?.user ?? null);
  });

  const { data } = supabase.auth.onAuthStateChange((_event, session: Session | null) => {
    cb(session?.user ?? null);
  });

  return () => data.subscription.unsubscribe();
};

export const saveItinerary = async (itinerary: Itinerary) => {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;

  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('itineraries')
    .insert({
      user_id: user.id,
      // Google trips are stored with place ids only (Google terms); /api/hydrate fills them in when opened.
      payload: stripGoogleContent(itinerary),
      created_at: now,
      updated_at: now,
      is_public: false,
    })
    .select('id')
    .single();

  if (error) {
    console.error('Supabase insert error:', error);
    throw error;
  }

  return data?.id ?? null;
};

export const loadUserItineraries = async () => {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return [];

  const { data, error } = await supabase
    .from('itineraries')
    .select('id, payload, created_at, updated_at, is_public')
    .eq('user_id', user.id)
    .order('updated_at', { ascending: false });

  if (error) {
    console.error('Supabase select error:', error);
    return [];
  }

  return (data ?? []).map(row => ({
    id: row.id,
    ...(row.payload as Itinerary),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    isPublic: row.is_public,
  }));
};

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
