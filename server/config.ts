/**
 * Plugins and run configurations (optimization plan item 3).
 *
 * One environment variable, WAYFOUND_CONFIG = online | demo | eval, picks the
 * configuration at startup (default: online when NODE_ENV=production, else
 * demo). Each feature is a plugin that says which configurations it is on in,
 * which tools it brings, and which UI features it turns on. The server, the
 * tool pipeline and the client (GET /api/config) all read the result, so
 * changing configuration never needs a code change.
 *
 *   online  the public site: user-facing features only, strict rate limits;
 *           the library is used but its toggle, the compare page, the
 *           lessons/trace tabs and the trace route are off
 *   demo    local demo: everything on, rate limits off unless set in env
 *   eval    the eval harness: same tools as online; recorded external APIs
 *           arrive with plan item 21
 */
import type { RunConfig } from './events/types';
import type { ToolName } from './tools/registry';

export type PanelTab = 'lessons' | 'preferences' | 'trace';

/** What the client may show, and what the server allows, in a configuration. */
export interface FeatureFlags {
  /** Top-bar experience-library on/off switch. */
  libraryToggle: boolean;
  /** Plans inject experience-library lessons (when the request does not turn them off, and the toggle exists). */
  libraryInPrompts: boolean;
  /** #/compare page and its top-bar link. */
  compareMode: boolean;
  /** Tabs of the agent panel; empty = no panel button. */
  agentPanelTabs: PanelTab[];
  /** GET /api/trace/:id (full prompts and tool results of a run). */
  traceRoute: boolean;
  /** Daily per-IP / site-wide caps (server/rateLimit.ts) applied by default. */
  strictRateLimit: boolean;
  /** New trips outside mainland China may use Google Maps (plan item 41) when it has free-tier room. */
  googleMaps: boolean;
}

export interface Plugin {
  name: string;
  description: string;
  /** Configurations the plugin is on in. */
  configs: RunConfig[];
  tools?: ToolName[];
  /** UI / server features the plugin turns on (per configuration when it differs). */
  features?: Partial<FeatureFlags> | ((config: RunConfig) => Partial<FeatureFlags>);
}

export const RUN_CONFIGS: RunConfig[] = ['online', 'demo', 'eval'];

export const PLUGINS: Plugin[] = [
  {
    name: 'map-tools',
    description: 'search_places / get_poi_details / calculate_distance (Amap in mainland China, the international provider chain elsewhere).',
    configs: ['online', 'demo', 'eval'],
    tools: ['search_places', 'get_poi_details', 'calculate_distance'],
  },
  {
    name: 'destination-context',
    description: 'get_destination_context (Wikivoyage extracts, cleaned as external text).',
    configs: ['online', 'demo', 'eval'],
    tools: ['get_destination_context'],
  },
  {
    name: 'experience-library',
    description: 'Lessons learned offline are injected into plans; the toggle is a demo control.',
    configs: ['online', 'demo', 'eval'],
    features: config => ({ libraryInPrompts: true, libraryToggle: config === 'demo' }),
  },
  {
    name: 'user-preferences',
    description: 'The user’s own remembered preferences, viewable and deletable in the agent panel.',
    configs: ['online', 'demo'],
    features: { agentPanelTabs: ['preferences'] },
  },
  {
    name: 'developer-views',
    description: 'Lessons tab, trace tab and the trace route, the compare page.',
    configs: ['demo'],
    features: { agentPanelTabs: ['lessons', 'trace'], traceRoute: true, compareMode: true },
  },
  {
    name: 'google-maps',
    description: 'Google Places / Routes / Maps JavaScript for trips outside mainland China while the free tier lasts; the free chain otherwise. Off in eval (Google results may not be recorded).',
    configs: ['online', 'demo'],
    features: { googleMaps: true },
  },
  {
    name: 'strict-rate-limit',
    description: 'Daily per-IP and site-wide caps on model and map calls.',
    configs: ['online'],
    features: { strictRateLimit: true },
  },
];

const NO_FEATURES: FeatureFlags = {
  libraryToggle: false,
  libraryInPrompts: false,
  compareMode: false,
  agentPanelTabs: [],
  traceRoute: false,
  strictRateLimit: false,
  googleMaps: false,
};

const TAB_ORDER: PanelTab[] = ['lessons', 'preferences', 'trace'];

export function parseRunConfig(value: string | undefined): RunConfig | null {
  return value === 'online' || value === 'demo' || value === 'eval' ? value : null;
}

/** WAYFOUND_CONFIG, else online in production and demo locally. Throws on an unknown value. */
export function runConfigFromEnv(env: NodeJS.ProcessEnv = process.env): RunConfig {
  const raw = env.WAYFOUND_CONFIG?.trim();
  if (raw) {
    const c = parseRunConfig(raw);
    if (!c) throw new Error(`WAYFOUND_CONFIG must be online, demo or eval (got "${raw}")`);
    return c;
  }
  return env.NODE_ENV === 'production' ? 'online' : 'demo';
}

export function activePlugins(config: RunConfig, plugins: Plugin[] = PLUGINS): Plugin[] {
  return plugins.filter(p => p.configs.includes(config));
}

export function featuresFor(config: RunConfig, plugins: Plugin[] = PLUGINS): FeatureFlags {
  const out: FeatureFlags = { ...NO_FEATURES, agentPanelTabs: [] };
  for (const p of activePlugins(config, plugins)) {
    const f = typeof p.features === 'function' ? p.features(config) : p.features ?? {};
    for (const [k, v] of Object.entries(f) as Array<[keyof FeatureFlags, any]>) {
      if (k === 'agentPanelTabs') out.agentPanelTabs = [...new Set([...out.agentPanelTabs, ...(v as PanelTab[])])];
      else if (v) (out as any)[k] = true;
    }
  }
  out.agentPanelTabs = TAB_ORDER.filter(t => out.agentPanelTabs.includes(t));
  return out;
}

/** Tools the model may call in a configuration (the pipeline refuses the rest). */
export function enabledTools(config: RunConfig, plugins: Plugin[] = PLUGINS): Set<string> {
  return new Set(activePlugins(config, plugins).flatMap(p => p.tools ?? []));
}
