import OpenAI from 'openai';
import * as wikivoyage from './wikivoyage';
import { cachedToolCall } from './cache';
import { parseLngLat, type Poi } from './provider';
import { cityListProvider, getMapAdapter, type MapAdapter, type MapProviderId } from '../maps';
import { runToolPipeline, type BeforeHook, type PipelineContext, type ToolResultMeta } from './pipeline';
import type { RunConfig } from '../events/types';
import { runConfigFromEnv } from '../config';

/** Run configuration when the caller does not pass one: WAYFOUND_CONFIG (server/config.ts). */
export function defaultRunConfig(env: NodeJS.ProcessEnv = process.env): RunConfig {
  return runConfigFromEnv(env);
}

/**
 * Tool registry for the DeepSeek planning agent.
 * Each tool has:
 *   - definition: the OpenAI function-calling schema sent to the model
 *   - run: server-side handler that executes the call and returns a JSON-stringifiable result
 *
 * search_places / get_poi_details / calculate_distance are provider-routed:
 * ToolContext resolves mainland-China vs. international once per
 * generateItinerary() run (from the request's destination) and runTool()
 * branches on it. Both providers return the same normalized `Poi` shape
 * (see ./provider), so nothing downstream of runTool() needs to know or
 * care which one actually served a given call.
 *
 * get_destination_context is NOT provider-routed — Wikivoyage covers any
 * destination regardless of geography, so it's a single unconditional case
 * in runTool() below. Its content is CC BY-SA 4.0 — see wikivoyage.ts's
 * module docstring for the UI attribution wiring this depends on
 * (server.ts computes sourceAttributions from the trace of this call;
 * removing this tool without also removing that wiring would leave a dead
 * code path, not a licensing problem, but keep them in sync).
 */

export type { ToolName } from './registry';
// The schemas the model is sent come from the tool registry (registry.ts), unchanged.
export { toolDefinitions, TOOL_SPECS, toolSpec } from './registry';

export interface SerializablePoi {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  type: string;
  rating?: number;
  photoUrl?: string;
  /** Shown to the model so it can plan around closing days (plan item 16). */
  openingHours?: string;
  reservation?: 'required' | 'recommended';
}

function proxyAmapImageUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  if (/(?:^|\.)(autonavi|amap)\.com/.test(url)) {
    return `/api/image-proxy?url=${encodeURIComponent(url)}`;
  }
  return url;
}

function poiToSerializable(p: Poi): SerializablePoi | null {
  const coord = parseLngLat(p.location);
  if (!coord) return null;
  return {
    id: p.id,
    name: p.name,
    address: p.address,
    lat: coord.lat,
    lng: coord.lng,
    type: p.type,
    rating: p.rating,
    // No-op for Mapbox POIs (photoUrl is always undefined there) — only
    // rewrites Amap CDN URLs, which lack CORS headers.
    photoUrl: proxyAmapImageUrl(p.photoUrl),
    ...(p.openingHours ? { openingHours: p.openingHours.slice(0, 160) } : {}),
    ...(p.reservation ? { reservation: p.reservation } : {}),
  };
}

/**
 * Per-run state for the planning agent's tool calls:
 *   - `provider` is resolved once, from the request's destination, and
 *     reused for every search_places / get_poi_details / calculate_distance
 *     call in this run — a single itinerary is always one destination, so
 *     there's no per-call provider ambiguity to resolve.
 *   - `poiCache` lets get_poi_details / calculate_distance resolve a POI by
 *     id without re-searching. Keyed on POI id (Amap or Mapbox — the two
 *     id formats never collide in practice).
 */
export class ToolContext implements PipelineContext {
  /** The run's map provider (server/maps): decided before the run, never changed during it. */
  readonly mapProvider: MapProviderId;
  readonly adapter: MapAdapter;
  /** Cache / memo label of the provider ("amap", "mapbox" for the free chain). */
  readonly provider: string;
  config: RunConfig;
  /** Budget / rate-limit checks run before every tool call (item 9). */
  beforeHooks: BeforeHook[] = [];
  /** In-run reuse of identical calls (registry memoTtlMs). */
  memo = new Map<string, { at: number; value: unknown; source: string | null }>();
  lastToolMeta: ToolResultMeta | null = null;
  private poiCache = new Map<string, Poi>();
  /**
   * Every photoUrl actually returned to the model this run (in the same
   * serialized/proxied form the model saw). The agent uses this to strip
   * any `Place.imageUrl` the model invented rather than copied — see
   * sanitizeImageUrls in ../agent.ts.
   */
  readonly servedPhotoUrls = new Set<string>();
  /** Every web link a tool returned this run; a place's `externalUrl` must be one of them (plan item 45). */
  readonly servedLinks = new Set<string>();

  /**
   * `mapProvider` should come from decideMapProvider (server/maps) or the
   * itinerary's stored `mapProvider`; without it the old city-list rule is
   * used (callers that have not been given one yet).
   */
  constructor(destination: string, config: RunConfig = defaultRunConfig(), mapProvider?: MapProviderId) {
    this.mapProvider = mapProvider ?? cityListProvider(destination);
    this.adapter = getMapAdapter(this.mapProvider);
    this.provider = this.adapter.cacheLabel;
    this.config = config;
  }

  /** When set, every POI remembered (new or updated) is also pushed here (the event log records it per call). */
  rememberLog: Poi[] | null = null;

  rememberPois(pois: Poi[]) {
    for (const p of pois) this.poiCache.set(p.id, p);
    this.rememberLog?.push(...pois);
  }

  getPoi(id: string): Poi | undefined {
    return this.poiCache.get(id);
  }

  /** Every POI a tool returned this run, in first-seen order (the grounding set for segmented writing). */
  allPois(): Poi[] {
    return [...this.poiCache.values()];
  }

  /** Serializes POIs for the model and records any photoUrl it is shown. */
  serialize(pois: Poi[]): SerializablePoi[] {
    const out: SerializablePoi[] = [];
    for (const p of pois) {
      const s = poiToSerializable(p);
      if (!s) continue;
      if (s.photoUrl) this.servedPhotoUrls.add(s.photoUrl);
      out.push(s);
    }
    return out;
  }
}

/** Env flags that change search_places output; folded into its cache key. */
export function searchBehaviorFingerprint(): string {
  return process.env.DISABLE_GEOAPIFY_SIMPLIFIED_RETRY === 'true' ? 'geoapify-retry:off' : 'geoapify-retry:on';
}

/**
 * Runs one tool call through the tool pipeline (pipeline.ts): schema check,
 * config check, in-run memo, before-hooks, timeout/retries, third-party text
 * cleaning, compression, source. `ctx.lastToolMeta` holds what it did.
 */
export async function runTool(ctx: ToolContext, name: string, args: Record<string, any>): Promise<unknown> {
  return runToolPipeline(ctx, name, args, () => executeTool(ctx, name, args), {
    recoveryDisabled: process.env.DISABLE_ERROR_RECOVERY === 'true',
  });
}

/** The tool itself, without the pipeline. */
async function executeTool(ctx: ToolContext, name: string, args: Record<string, any>): Promise<unknown> {
  const client = ctx.adapter;
  switch (name) {
    case 'search_places': {
      const { keywords, region, limit } = args;
      const kw = String(keywords ?? '');
      const lim = Number(limit) || 10;
      const result = await cachedToolCall(
        // The retry flag changes what searchPlaces returns, so it must be part of the key, or
        // the retry-on and retry-off ablation rows would read each other's cached results.
        [ctx.provider, 'search_places', kw, region ?? null, lim, searchBehaviorFingerprint()],
        () => client.searchPlaces(kw, region, lim),
        r => r.pois.length > 0,
      );
      ctx.rememberPois(result.pois);
      return {
        count: result.count,
        results: ctx.serialize(result.pois),
      };
    }
    case 'get_poi_details': {
      const { poiId } = args;
      const cached = ctx.getPoi(String(poiId));
      const poi =
        cached ??
        (await cachedToolCall(
          [ctx.provider, 'get_poi_details', String(poiId)],
          () => client.getPoiDetails(String(poiId)),
          p => !!p,
        ));
      if (poi) ctx.rememberPois([poi]);
      return poi ? (ctx.serialize([poi])[0] ?? null) : null;
    }
    case 'calculate_distance': {
      const origin = ctx.getPoi(String(args.originPoiId));
      const dest = ctx.getPoi(String(args.destinationPoiId));
      if (!origin || !dest) {
        return { error: 'Unknown POI id. Call search_places first.' };
      }
      const oc = parseLngLat(origin.location);
      const dc = parseLngLat(dest.location);
      if (!oc || !dc) return { error: 'Invalid coordinates on cached POI.' };
      return cachedToolCall(
        [ctx.provider, 'calculate_distance', oc, dc],
        () => client.calculateDistance(oc, dc),
        // Never cache the straight-line fallback: it means every routing provider was down.
        r => !!r && !(r as { estimated?: boolean }).estimated,
      );
    }
    case 'get_destination_context': {
      const { destination, topic } = args;
      const dest = String(destination ?? '');
      const t = topic ? String(topic) : undefined;
      const result = await cachedToolCall(
        ['wikivoyage', 'get_destination_context', dest, t ?? null],
        () => wikivoyage.getDestinationContext(dest, t),
        r => !!r,
      );
      if (result?.url) ctx.servedLinks.add(result.url);
      return result ?? { error: 'No Wikivoyage article found for this destination.' };
    }
    default:
      return { error: `Unknown tool: ${name}` };
  }
}
