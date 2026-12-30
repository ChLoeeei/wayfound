/**
 * Tool registry (optimization plan item 2): one entry per tool with
 * everything the tool pipeline (pipeline.ts) needs — the schema the model
 * sees, timeout, retries, in-run cache lifetime, cost, its provider chain, the hosts it may contact, whether its
 * output carries third-party prose, and how large a result may get before
 * it is compressed.
 *
 * `toolDefinitions` (what the model is sent) is derived from this list, in
 * the same order and with the same schemas as before, so the prompt is
 * unchanged.
 */
import type OpenAI from 'openai';

export type ToolName = 'search_places' | 'get_poi_details' | 'calculate_distance' | 'get_destination_context';

export interface ToolSpec {
  name: ToolName;
  definition: OpenAI.Chat.Completions.ChatCompletionTool;
  /** Whole-call budget, on top of each HTTP request's own timeout (http.ts). */
  timeoutMs: number;
  /**
   * Pipeline-level retries after a thrown error or timeout. 0 for the map
   * tools: their HTTP layer already retries per request and falls through a
   * provider chain, so another retry here would only multiply quota use.
   */
  retries: number;
  /** Identical calls within one run reuse the result for this long; null = no in-run reuse. */
  memoTtlMs: number | null;
  /** Cost units per call, for the per-request / per-user / site budgets (item 9). */
  costUnits: number;
  /** Provider chain, first to last fallback (informational; the clients implement it). */
  providers: string[];
  /** Hosts this tool's clients may contact; http.ts refuses any other. */
  hosts: string[];
  /** Output contains third-party text: cleaned and marked as external data (item 26). */
  externalText: boolean;
  /** Results larger than this (JSON characters) are compressed before the model sees them (item 25). */
  maxResultChars: number;
}

const INTERNATIONAL_HOSTS = [
  'api.geoapify.com',
  'overpass-api.de',
  'overpass.kumi.systems',
  'nominatim.openstreetmap.org',
  'api.openrouteservice.org',
  'api.mapbox.com',
  // Google Maps Platform (plan item 41)
  'places.googleapis.com',
  'routes.googleapis.com',
];

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'search_places',
    definition: {
      type: 'function',
      function: {
        name: 'search_places',
        description:
          'Search for POIs (attractions, restaurants, hotels, shops) by keywords. Automatically routes to the right map provider for the destination — Amap for mainland China, Mapbox internationally — so this works globally. Use Chinese names for places inside mainland China, local/English names elsewhere. Returns up to 10 candidates.',
        parameters: {
          type: 'object',
          properties: {
            keywords: {
              type: 'string',
              description: 'Free-form keywords, e.g. "外滩" or "Eiffel Tower". Required. Do not append the city name here — pass it via `region` instead.',
            },
            region: {
              type: 'string',
              description: 'City name to scope the search, e.g. "上海" or "Paris".',
            },
            limit: {
              type: 'number',
              description: 'Max results, 1-25 (mainland China) or 1-10 (international). Defaults to 10.',
            },
          },
          required: ['keywords'],
        },
      },
    },
    timeoutMs: 60_000,
    retries: 0,
    memoTtlMs: 10 * 60_000,
    costUnits: 1,
    providers: ['amap (mainland China)', 'geoapify', 'overpass', 'overpass mirror', 'nominatim', 'mapbox'],
    hosts: ['restapi.amap.com', ...INTERNATIONAL_HOSTS],
    externalText: false,
    maxResultChars: 12_000,
  },
  {
    name: 'get_poi_details',
    definition: {
      type: 'function',
      function: {
        name: 'get_poi_details',
        description:
          'Fetch richer detail for a single POI by id (as returned by search_places). Rating and photos are only reliably available for mainland-China (Amap) POIs — international (Mapbox) POIs will have those fields empty.',
        parameters: {
          type: 'object',
          properties: {
            poiId: { type: 'string', description: 'POI id, as returned by search_places' },
          },
          required: ['poiId'],
        },
      },
    },
    timeoutMs: 30_000,
    retries: 0,
    memoTtlMs: 10 * 60_000,
    costUnits: 1,
    providers: ['amap (mainland China)', 'geoapify', 'overpass', 'mapbox'],
    hosts: ['restapi.amap.com', ...INTERNATIONAL_HOSTS],
    externalText: false,
    maxResultChars: 4_000,
  },
  {
    name: 'calculate_distance',
    definition: {
      type: 'function',
      function: {
        name: 'calculate_distance',
        description: 'Compute driving distance and time between two POIs. Use to validate route logic and avoid back-and-forth.',
        parameters: {
          type: 'object',
          properties: {
            originPoiId: { type: 'string', description: 'POI id of the starting point' },
            destinationPoiId: { type: 'string', description: 'POI id of the destination' },
          },
          required: ['originPoiId', 'destinationPoiId'],
        },
      },
    },
    timeoutMs: 45_000,
    retries: 0,
    memoTtlMs: 10 * 60_000,
    costUnits: 1,
    providers: ['amap (mainland China)', 'geoapify', 'openrouteservice', 'mapbox', 'straight-line estimate'],
    hosts: ['restapi.amap.com', ...INTERNATIONAL_HOSTS],
    externalText: false,
    maxResultChars: 2_000,
  },
  {
    name: 'get_destination_context',
    definition: {
      type: 'function',
      function: {
        name: 'get_destination_context',
        description:
          'Fetch a short Wikivoyage travel-guide extract for a destination. Use this to ground aiNote / "why visit" / practical-tips text in real content instead of relying purely on general knowledge — not for finding specific POI coordinates, use search_places for that. Optional but recommended once per destination. Returns null if no matching article exists (not an error — just fall back to general knowledge for that destination).',
        parameters: {
          type: 'object',
          properties: {
            destination: { type: 'string', description: 'City or region name, e.g. "Kyoto" or "Paris". Required.' },
            topic: {
              type: 'string',
              description: 'Optional topic to bias the lookup toward, e.g. "food" or "history". Best-effort — Wikivoyage may not have a dedicated section for every topic.',
            },
          },
          required: ['destination'],
        },
      },
    },
    timeoutMs: 30_000,
    retries: 1,
    memoTtlMs: 60 * 60_000,
    costUnits: 1,
    providers: ['wikivoyage'],
    hosts: ['en.wikivoyage.org'],
    externalText: true,
    maxResultChars: 3_000,
  },
];

/**
 * Sources whose content may not be cached or stored beyond the place id
 * (Google Maps Platform terms, plan item 41). The pipeline never memoizes
 * their results; the Google client (Sprint 3) must not use the disk cache.
 */
export const NO_STORE_SOURCES = ['google'];

export function mayStoreSource(source: string | null): boolean {
  return !source || !NO_STORE_SOURCES.some(s => source.split('+').includes(s));
}

export const toolDefinitions: OpenAI.Chat.Completions.ChatCompletionTool[] = TOOL_SPECS.map(s => s.definition);

export function toolSpec(name: string): ToolSpec | undefined {
  return TOOL_SPECS.find(s => s.name === name);
}

/** Which configurations a tool is on in is decided by the plugins (server/config.ts). */

/** Hosts the server's other outside calls may contact (place photos, plan item 46). */
export const OTHER_ALLOWED_HOSTS = ['en.wikipedia.org', 'zh.wikipedia.org', 'commons.wikimedia.org'];

/** Every host any registered tool, or the place-photo lookup, may contact. */
export function allowedToolHosts(): Set<string> {
  return new Set([...TOOL_SPECS.flatMap(s => s.hosts), ...OTHER_ALLOWED_HOSTS]);
}
