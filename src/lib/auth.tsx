/**
 * Sign-in state for the whole app (plan item 19): Google, or email and
 * password through Supabase Auth. Email confirmation is off for the first
 * version (plan, 12 月 30 日); with a custom SMTP it can be switched on in
 * Supabase without code changes (sign-up then answers "check your inbox").
 */
import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { User } from '@supabase/supabase-js';
import { hasValidSupabaseConfig, supabase } from '../supabase';

export interface AuthState {
  user: User | null;
  /** false until the stored session has been read. */
  ready: boolean;
  /** false without Supabase settings (sign-in hidden). */
  available: boolean;
  signInWithGoogle: () => Promise<void>;
  signInWithEmail: (email: string, password: string) => Promise<void>;
  /** Returns true when the account still has to be confirmed by email. */
  signUpWithEmail: (email: string, password: string) => Promise<boolean>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(!hasValidSupabaseConfig);

  useEffect(() => {
    if (!hasValidSupabaseConfig) return;
    let alive = true;
    supabase.auth.getSession().then(({ data }) => {
      if (!alive) return;
      setUser(data.session?.user ?? null);
      setReady(true);
    });
    const { data } = supabase.auth.onAuthStateChange((_event, session) => setUser(session?.user ?? null));
    return () => {
      alive = false;
      data.subscription.unsubscribe();
    };
  }, []);

  const value = useMemo<AuthState>(
    () => ({
      user,
      ready,
      available: hasValidSupabaseConfig,
      signInWithGoogle: async () => {
        const { error } = await supabase.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: window.location.origin + window.location.pathname } });
        if (error) throw error;
      },
      signInWithEmail: async (email, password) => {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
      },
      signUpWithEmail: async (email, password) => {
        const { data, error } = await supabase.auth.signUp({ email, password });
        if (error) throw error;
        return !data.session;
      },
      signOut: async () => {
        await supabase.auth.signOut();
      },
    }),
    [user, ready],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

const NO_AUTH: AuthState = {
  user: null,
  ready: true,
  available: false,
  signInWithGoogle: async () => {},
  signInWithEmail: async () => {},
  signUpWithEmail: async () => false,
  signOut: async () => {},
};

export function useAuth(): AuthState {
  return useContext(AuthContext) ?? NO_AUTH;
}

/** Headers for our API: the session token when signed in, so the server can tag runs and ratings. */
export async function authHeaders(): Promise<Record<string, string>> {
  if (!hasValidSupabaseConfig) return {};
  try {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}
