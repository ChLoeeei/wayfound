/**
 * Which features this deployment shows (optimization plan item 3). The
 * server decides from WAYFOUND_CONFIG (server/config.ts) and serves it at
 * GET /api/config; nothing here is a secret or a security boundary — the
 * server also refuses the developer routes itself.
 *
 * Until the answer arrives (and if the request fails) the app shows only the
 * user-facing set, so developer buttons never flash on the public site.
 * Without a provider (component tests) every feature is on, as before.
 */
import React, { createContext, useContext, useEffect, useState } from 'react';

export type PanelTab = 'lessons' | 'preferences' | 'trace';

export interface AppFeatures {
  libraryToggle: boolean;
  compareMode: boolean;
  agentPanelTabs: PanelTab[];
  /** Maps JavaScript API key for Google trips (public, referrer-restricted); null = no Google base map. */
  googleMapsBrowserKey?: string | null;
}

export const ALL_FEATURES: AppFeatures = { libraryToggle: true, compareMode: true, agentPanelTabs: ['lessons', 'preferences', 'trace'] };
/** Shown while loading or when /api/config fails: user-facing features only. */
export const SAFE_FEATURES: AppFeatures = { libraryToggle: false, compareMode: false, agentPanelTabs: ['preferences'] };

const AppConfigContext = createContext<AppFeatures>(ALL_FEATURES);

export function parseFeatures(body: unknown): AppFeatures | null {
  const f = (body as any)?.features;
  if (!f || typeof f !== 'object') return null;
  const tabs = Array.isArray(f.agentPanelTabs) ? f.agentPanelTabs.filter((t: unknown): t is PanelTab => t === 'lessons' || t === 'preferences' || t === 'trace') : [];
  return {
    libraryToggle: f.libraryToggle === true,
    compareMode: f.compareMode === true,
    agentPanelTabs: tabs,
    googleMapsBrowserKey: typeof f.googleMapsBrowserKey === 'string' && f.googleMapsBrowserKey ? f.googleMapsBrowserKey : null,
  };
}

export function AppConfigProvider({ children, initial }: { children: React.ReactNode; initial?: AppFeatures }) {
  const [features, setFeatures] = useState<AppFeatures>(initial ?? SAFE_FEATURES);
  useEffect(() => {
    if (initial) return;
    let cancelled = false;
    fetch(`${process.env.API_BASE_URL ?? ''}/api/config`)
      .then(r => (r.ok ? r.json() : null))
      .then(body => {
        const parsed = parseFeatures(body);
        if (!cancelled && parsed) setFeatures(parsed);
      })
      .catch(() => {
        // keep the safe set
      });
    return () => {
      cancelled = true;
    };
  }, [initial]);
  return <AppConfigContext.Provider value={features}>{children}</AppConfigContext.Provider>;
}

export function useFeatures(): AppFeatures {
  return useContext(AppConfigContext);
}
