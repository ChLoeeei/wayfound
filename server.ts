import 'dotenv/config';
import express from "express";
import path from "path";
import fs from "fs";
import { randomUUID } from "node:crypto";
import { createServer as createViteServer } from "vite";
import OpenAI from "openai";
import { createDeepSeekClient } from "./server/llm";
import { buildClarifications } from "./src/lib/clarifications";
import { generateItinerary, type PlanningRequest, type ToolCallRecord } from "./server/agent";
import type { TripLeg, TripLogistics } from "./src/types";
import { parseLngLat } from "./server/tools/provider";
import { chooseTripProvider, decideMapProvider, getMapAdapter, isMapProviderId, type MapProviderId } from "./server/maps";
import { setGoogleUsageGate } from "./server/maps/google";
import { GoogleContentUnavailableError, ShareUnavailableError, hydrateGoogleTrip, loadSharedTrip, shareTrip } from "./server/shares";
import { googlePhoto, wikiPhoto } from "./server/placePhotos";
import { FlightSearchUnavailableError, searchFlights } from "./server/flights";
import { MAX_SCREENSHOTS, runXhsPipeline, type UserCandidate } from "./server/xhs";
import { AccountUnavailableError, RatingInputError, deleteAccount, loadRating, recordProductEvent, saveRating, userFromRequest } from "./server/accounts";
import { XhsLinkError, cacheNote, cachedNote, fetchNoteImages, fetchNotePage, findXhsUrl, parseNotePage, shareTitleOf } from "./server/xhsLink";
import { decodeImageDataUrl, stripMetadata as stripImageMetadata } from "./server/photo";
import { GoogleQuotaError } from "./server/maps/google";
import { computeSourceAttributions, computeGroundingWarning } from "./server/tools/attributions";
import { getLiveLibrary, lessonsForRequest } from "./server/experience/live";
import { ungroundedPlaceNames } from "./server/grounding";
import { extractPreferences } from "./server/preferences";
import { structureItinerary } from "./server/structure";
import type { Poi } from "./server/tools/provider";
import { parseEdit } from "./server/editParse";
import { replanItinerary, type ReplanRequest } from "./server/replan";
import { identifyPhoto, PhotoInputError } from "./server/photo";
import { RunCancelledError, RunRecorder, sinkFromEnv, traceFromRun, type EventSink, type RunConfig } from "./server/events";
import { activePlugins, featuresFor, runConfigFromEnv } from "./server/config";
import { budgetFromEnv, clientIp, rateLimit } from "./server/rateLimit";

// Event log (optimization plan item 1, server/events/): every generation and
// replan is a run whose events go to Supabase (agent_runs / agent_events,
// when SUPABASE_SERVICE_ROLE_KEY is set) or to server/logs/events/*.jsonl.
// The debug Trace tab is derived from those events. Runs expire after 30
// days; the purge runs at startup and daily. Pre-event-log trace files under
// server/logs/traces/ are still readable by the trace route.
const LEGACY_TRACE_DIR = path.join(process.cwd(), "server", "logs", "traces");
const REQUEST_ID_PATTERN = /^[a-f0-9-]{36}$/; // matches crypto.randomUUID()'s format — also the sanitization boundary for the :requestId route param below
// Plugins and configurations (server/config.ts): WAYFOUND_CONFIG = online | demo | eval.
const RUN_CONFIG: RunConfig = runConfigFromEnv();
const FEATURES = featuresFor(RUN_CONFIG);

function newRecorder(sink: EventSink | null, kind: "generate" | "replan", destination: string, mapProvider?: string, userId?: string | null): RunRecorder | undefined {
  // Google trips keep only place ids of map results in the log (Google terms).
  // The signed-in user's id tags the run, so deleting the account deletes its runs (plan item 19).
  return sink ? new RunRecorder(sink, { kind, config: RUN_CONFIG, destination, redactMapContent: mapProvider === "google", userId: userId ?? null }) : undefined;
}

/** Aborted when the client goes away before the response is sent (item 8: a stale run stops and its late results are dropped). */
function abortOnClientGone(res: express.Response): AbortSignal {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  return controller.signal;
}

// Same flag as server/agent.ts's recovery-layer gating (see its "5-layer
// error-recovery pipeline" comment) — this is layer 5, the route-level
// try/catch below. Not exercised by `npm run eval` (which calls
// generateItinerary() directly), only relevant when hitting this route.
const RECOVERY_DISABLED = process.env.DISABLE_ERROR_RECOVERY === 'true';

function proxyAmapImageUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  if (/(?:^|\.)(autonavi|amap)\.com/.test(url)) {
    return `/api/image-proxy?url=${encodeURIComponent(url)}`;
  }
  return url;
}

/** The user's Xiaohongshu places sent with a generation request: well-formed, verified ones only, at most 20. */
function sanitizeCandidates(raw: unknown): UserCandidate[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw
    .filter((c: any) => c && typeof c.name === "string" && typeof c.poiId === "string" && Number.isFinite(c.lat) && Number.isFinite(c.lng))
    .slice(0, 20)
    .map((c: any) => ({
      name: String(c.name).slice(0, 80),
      poiId: String(c.poiId).slice(0, 200),
      lat: Number(c.lat),
      lng: Number(c.lng),
      type: typeof c.type === "string" ? c.type.slice(0, 30) : undefined,
      hints: Array.isArray(c.hints) ? c.hints.filter((h: unknown) => typeof h === "string").map((h: string) => h.slice(0, 60)).slice(0, 5) : [],
      source: c.source === "link" ? ("link" as const) : ("screenshot" as const),
      mentions: Number.isFinite(c.mentions) ? Number(c.mentions) : 1,
    }));
  return out.length ? out : undefined;
}

/** Keeps only well-formed logistics fields from the request (times "HH:MM", known modes, short strings). */
function sanitizeLogistics(raw: any): TripLogistics | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const time = (t: unknown) => (typeof t === "string" && /^([01]?\d|2[0-3]):[0-5]\d$/.test(t.trim()) ? t.trim() : undefined);
  const str = (v: unknown, n = 120) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);
  const leg = (l: any): TripLeg | undefined => {
    const t = time(l?.time);
    if (!t) return undefined;
    const mode = l?.mode === "flight" || l?.mode === "train" ? l.mode : "other";
    return { mode, time: t, place: str(l?.place), international: typeof l?.international === "boolean" ? l.international : undefined, flightNumber: str(l?.flightNumber, 12) };
  };
  const c = raw.lodging?.coordinates;
  const coords = c && Number.isFinite(c.lat) && Number.isFinite(c.lng) ? { lat: Number(c.lat), lng: Number(c.lng) } : undefined;
  const lodgingName = str(raw.lodging?.name);
  const out: TripLogistics = {
    transportStatus: ["booked", "not_booked", "no_flight"].includes(raw.transportStatus) ? raw.transportStatus : undefined,
    arrival: leg(raw.arrival),
    departure: leg(raw.departure),
    origin: str(raw.origin, 60),
    lodgingStatus: raw.lodgingStatus === "booked" || raw.lodgingStatus === "not_booked" ? raw.lodgingStatus : undefined,
    lodging: lodgingName ? { name: lodgingName, address: str(raw.lodging?.address, 200), coordinates: coords, checkIn: time(raw.lodging?.checkIn) ?? "15:00", checkOut: time(raw.lodging?.checkOut) ?? "12:00" } : undefined,
  };
  return out;
}

async function startServer() {
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT) : 3000;

  // One proxy hop (Render / Railway) in front of us: req.ip is the client's address, which the rate limiter keys on.
  app.set('trust proxy', 1);
  // 1 MB for JSON bodies, except the image routes, which parse with their own larger limit
  // (a global parser runs first, so without the skip their limit never applied).
  const LARGE_BODY_ROUTES = new Set(["/api/identify-photo", "/api/xhs/screenshots"]);
  const smallJson = express.json({ limit: '1mb' });
  app.use((req, res, next) => (LARGE_BODY_ROUTES.has(req.path) ? next() : smallJson(req, res, next)));

  // Daily caps on everything that calls the model or a map provider (server/rateLimit.ts):
  // per IP and site-wide, weighted by cost (generation 3, replan 2, the rest 1).
  console.log(`[config] ${RUN_CONFIG}: plugins ${activePlugins(RUN_CONFIG).map(p => p.name).join(", ")}`);
  // Budgets and rate limits (server/rateLimit.ts, plan item 9): per request, per visitor per day,
  // site-wide per day and month; counters in Supabase when the secret key is set.
  const usage = budgetFromEnv(FEATURES.strictRateLimit);
  const caps = usage.cfg;
  console.log(
    `[rate-limit] ${usage.store.name} counters; per visitor ${caps.perIpDaily || 'off'}/day, site ${caps.globalDaily || 'off'}/day, ${caps.globalMonthly || 'off'}/month (generation 3, replan 2, other 1); per run ${caps.runMaxToolCalls || 'no'} tool calls, ${caps.runMaxPromptTokens || 'no'} prompt tokens`,
  );
  const limited = (weight: number) => rateLimit(usage, weight);
  const runBudget = { maxToolCalls: caps.runMaxToolCalls, maxPromptTokens: caps.runMaxPromptTokens };
  // Google billing items are counted in the same budget table, per month (plan item 41).
  setGoogleUsageGate((sku, cap) => usage.consumeProvider("google", sku, 1, cap));
  const googlePeek = (sku: string) => usage.providerUsage("google", sku);

  let eventSink: EventSink | null = null;
  try {
    eventSink = sinkFromEnv();
  } catch (err: any) {
    console.error(`[events] event log off: ${err?.message ?? err}`);
  }
  console.log(`[events] event log: ${eventSink?.name ?? "off"}, config ${RUN_CONFIG}`);
  const purgeEvents = () =>
    eventSink?.purgeExpired().then(
      n => n && console.log(`[events] purged ${n} expired run(s)`),
      err => console.error("[events] purge failed:", err?.message ?? err),
    );
  const purgeUsage = () =>
    usage.purge().then(
      n => n && console.log(`[budget] purged ${n} old counter(s)`),
      err => console.error("[budget] purge failed:", err?.message ?? err),
    );
  void purgeEvents();
  void purgeUsage();
  setInterval(() => {
    void purgeEvents();
    void purgeUsage();
  }, 24 * 3600 * 1000).unref();
  app.get('/api/rate-limit', async (req, res) => res.json({ ...(await usage.status(clientIp(req))), weights: { generate: 3, replan: 2, other: 1 } }));

  // Allow requests from Cloudflare Pages and local dev
  app.use((req, res, next) => {
    const allowed = [
      'https://wayfound-ezv.pages.dev',
      'http://localhost:3000',
      'http://localhost:5173',
    ];
    const origin = req.headers.origin || '';
    if (allowed.includes(origin) || origin.endsWith('.pages.dev')) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.use((req, _res, next) => {
    if (req.url.startsWith('/api/')) {
      console.log(`[api] ${req.method} ${req.url}`);
    }
    next();
  });

  const deepseek = createDeepSeekClient();

  app.post("/api/clarify-input", (req, res) => {
    try {
      const { input } = req.body;
      if (!input) {
        return res.status(400).json({ error: "input is required" });
      }
      const questions = buildClarifications(input);
      res.json({ questions });
    } catch (error: any) {
      console.error("Error building clarifications:", error);
      res.status(500).json({ error: "Failed to build clarifications" });
    }
  });

  // Image proxy — Amap POI photos lack CORS headers, so html-to-image
  // can't inline them when exporting. Route them through this endpoint.
  app.get("/api/image-proxy", async (req, res) => {
    try {
      let target = String(req.query.url ?? '');
      if (!target) return res.status(400).send('missing url');
      // html-to-image's cache-bust appends `&<ts>` directly to the request URL,
      // which contaminates the encoded `url` query param. Strip trailing
      // `&<digits>` if present.
      target = target.replace(/&\d+$/, '');
      // The agent's LLM occasionally double-encodes URLs when copying tool output
      // back into its JSON. Decode until we hit a real http(s) URL.
      while (/^https?%3A/i.test(target)) {
        try {
          target = decodeURIComponent(target);
        } catch {
          break;
        }
      }
      let u: URL;
      try {
        u = new URL(target);
      } catch {
        return res.status(400).send('invalid url');
      }
      if (!/(?:^|\.)(autonavi|amap)\.com$/.test(u.host)) {
        return res.status(400).send('host not allowed');
      }
      const upstream = await fetch(target, { signal: AbortSignal.timeout(10_000) });
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      if (!upstream.ok) {
        // LLM occasionally fabricates non-existent image URLs. Return a
        // transparent placeholder so html-to-image can keep going.
        const transparent = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=',
          'base64',
        );
        res.setHeader('Content-Type', 'image/png');
        return res.send(transparent);
      }
      const ct = upstream.headers.get('content-type');
      if (ct) res.setHeader('Content-Type', ct);
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.send(buf);
    } catch (error: any) {
      console.error('Image proxy error:', error);
      res.status(500).send('proxy error');
    }
  });

  app.get("/api/search-places", limited(1), async (req, res) => {
    try {
      const keywords = String(req.query.q || '').trim();
      const region = req.query.region ? String(req.query.region) : undefined;
      const limit = Math.min(Math.max(parseInt(String(req.query.limit || '10'), 10) || 10, 1), 20);
      if (!keywords) return res.json({ results: [] });
      // The trip's provider (one trip = one map service); without one, decide from the region.
      const provider: MapProviderId = isMapProviderId(req.query.provider) ? req.query.provider : (await decideMapProvider(region ?? keywords)).provider;
      const r = await getMapAdapter(provider).searchPlaces(keywords, region, limit);
      const results = r.pois
        .map(p => {
          const c = parseLngLat(p.location);
          if (!c) return null;
          return {
            id: p.id,
            name: p.name,
            address: p.address,
            lat: c.lat,
            lng: c.lng,
            type: p.type,
            ...(p.rating != null ? { rating: p.rating, ratingSource: provider } : {}),
            photoUrl: proxyAmapImageUrl(p.photoUrl),
          };
        })
        .filter(Boolean);
      res.json({ results, mapProvider: provider });
    } catch (error: any) {
      console.error('Error searching places:', error);
      res.status(500).json({ error: 'Failed to search places' });
    }
  });

  app.post("/api/generate-itinerary", limited(3), async (req, res) => {
    const signal = abortOnClientGone(res);
    let recorder: RunRecorder | undefined;
    let requestId: string = randomUUID();
    let release: (() => Promise<void>) | null = null;
    // Populated so we can tell whether get_destination_context (Wikivoyage,
    // CC BY-SA 4.0) / search_places-via-OSM actually contributed to this
    // itinerary — needed for honest, non-blanket UI attribution below.
    const trace: ToolCallRecord[] = [];
    // Every POI the tools returned, for poiId attachment (server/structure.ts).
    const pois: Poi[] = [];

    try {
      const { destination, days, people, preferences, groupType, budget, specialNeeds, startDate, endDate, clarifications, memoryContext, language, useLibrary, logistics } = req.body as PlanningRequest & { useLibrary?: unknown };

      if (!destination || !days) {
        return res.status(400).json({ error: "Destination and days are required." });
      }

      // Experience library (v2 Core 2): on unless the request says
      // `useLibrary: false`. Off, the prompt is byte-identical to a plan
      // without a library.
      // Without the toggle (online) the request cannot turn the library off; the client hides it.
      const lessons = FEATURES.libraryInPrompts ? lessonsForRequest(FEATURES.libraryToggle ? useLibrary : true, destination) : undefined;
      // Decided by code before generation, never by the model; fixed for the trip's lifetime.
      const route = await chooseTripProvider(destination, { googleAllowed: FEATURES.googleMaps, peek: googlePeek });
      console.log(`[maps] ${destination} -> ${route.provider} (${route.method}: ${route.reason})`);
      recorder = newRecorder(eventSink, "generate", destination, route.provider, (await userFromRequest(req.headers.authorization))?.id);
      if (recorder) requestId = recorder.runId;
      // One generation per visitor at a time; a superseded one is cancelled by the client and releases quickly.
      release = await usage.lockRun(clientIp(req), requestId);
      if (!release) {
        void recorder?.finish("cancelled");
        return res.status(409).json({ error: "Another plan is still being generated for you.", code: "busy" });
      }

      const itinerary = await generateItinerary(
        {
          destination,
          days,
          people: people ?? 1,
          preferences: preferences ?? [],
          groupType,
          budget,
          specialNeeds,
          startDate,
          endDate,
          clarifications,
          memoryContext,
          // Only 'en' / 'zh' reach the prompt; anything else is dropped.
          language: language === 'en' || language === 'zh' ? language : undefined,
          // Flights / trains and hotel (items 10–11); validated loosely, kept with this trip only.
          logistics: sanitizeLogistics(logistics),
          userCandidates: sanitizeCandidates((req.body as any).userCandidates),
        },
        { client: deepseek, trace, lessons, pois, recorder, signal, config: RUN_CONFIG, runBudget, mapProvider: route.provider },
      );

      // Shared with tests/eval/run-eval.ts so the eval harness's
      // scoreDestinationContextUsage checks the same attribution logic
      // production actually runs, not a hand-copied approximation of it.
      const sourceAttributions = computeSourceAttributions(trace, destination, route.provider);
      // Honesty disclaimer for the UI — true when search_places mostly/
      // entirely failed to find anything real this run, meaning a
      // meaningful share of these places likely came from the model's
      // general knowledge rather than a verified search hit. See
      // computeGroundingWarning's docstring; rendered in ItineraryPane.tsx.
      const groundingWarning = computeGroundingWarning(trace);
      // Places that matched no search_places result this run, by the same
      // rule as the eval's hallucination score (server/grounding.ts).
      const ungrounded = ungroundedPlaceNames(trace, itinerary as any);

      // Debug: count valid coordinates
      try {
        const it = itinerary as any;
        let total = 0;
        let valid = 0;
        const sample: any[] = [];
        for (const day of it.days ?? []) {
          for (const slot of day.slots ?? []) {
            for (const p of slot.places ?? []) {
              total++;
              const lat = Number(p?.coordinates?.lat);
              const lng = Number(p?.coordinates?.lng);
              if (Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0)) valid++;
              if (sample.length < 3) sample.push({ name: p?.name, coords: p?.coordinates });
            }
          }
        }
        console.log(`[agent] places: ${valid}/${total} have valid coords`);
        console.log('[agent] sample coords:', JSON.stringify(sample));
      } catch {}

      // v2 structured state: slot ids, estimated times and travel, version
      // (server/structure.ts). Outside the agent, so eval output is unchanged.
      const cleanLogistics = sanitizeLogistics(logistics);
      const structured = { ...structureItinerary(itinerary as any, pois), mapProvider: route.provider, ...(cleanLogistics ? { logistics: cleanLogistics } : {}) };

      res.json({
        ...(structured as object),
        ...(sourceAttributions.length > 0 ? { sourceAttributions } : {}),
        ...(groundingWarning ? { groundingWarning } : {}),
        usedLessonIds: lessons?.ids ?? [],
        ...(lessons ? { libraryVersion: lessons.libraryVersion } : {}),
        ungroundedPlaceNames: ungrounded,
        requestId,
      });
    } catch (error: any) {
      if (error instanceof RunCancelledError || signal.aborted) {
        console.log(`[agent] run ${requestId} cancelled: the client went away`);
        return;
      }
      console.error("Error generating itinerary:", error);
      // Recovery layer 5: still always respond (never leave an Express 4
      // async handler's rejection unhandled — that hangs the request
      // rather than usefully demonstrating "no recovery"). What toggles is
      // whether the client sees a friendly message or the raw error.
      if (RECOVERY_DISABLED) {
        res.status(500).json({ error: error.message ?? String(error) });
      } else {
        res.status(500).json({ error: "Failed to generate itinerary. Please try again." });
      }
    } finally {
      void release?.();
    }
  });

  // Partial replanning (v2 feature C), step 1: what does the user want to change?
  app.post("/api/parse-edit", limited(1), async (req, res) => {
    try {
      const { itinerary, message, language, activeDay } = req.body as { itinerary?: any; message?: unknown; language?: unknown; activeDay?: unknown };
      if (!itinerary?.days || typeof message !== "string" || !message.trim()) {
        return res.status(400).json({ error: "itinerary and message are required." });
      }
      const plan = await parseEdit(deepseek, itinerary, message.slice(0, 1000), language === "zh" ? "zh" : "en", Number(activeDay) || undefined);
      res.json({ plan });
    } catch (error: any) {
      console.error("Error parsing edit:", error);
      res.status(500).json({ error: "Failed to understand the edit." });
    }
  });

  // Partial replanning, step 2: replan only the target slots and validate
  // (server/replan.ts + replanValidate.ts). The user's avoid list comes from
  // their own memory in the browser; the experience library is not used here.
  app.post("/api/replan", limited(2), async (req, res) => {
    const signal = abortOnClientGone(res);
    const trace: ToolCallRecord[] = [];
    try {
      const body = req.body as Partial<ReplanRequest> & { language?: unknown };
      if (!body.itinerary?.days || !body.plan?.targetSlots) {
        return res.status(400).json({ error: "itinerary and plan are required." });
      }
      // Trips saved before mapProvider existed get one now, the same way generation decides it.
      if (!isMapProviderId(body.itinerary.mapProvider)) body.itinerary.mapProvider = (await decideMapProvider(body.itinerary.destination ?? "")).provider;
      const recorder = newRecorder(eventSink, "replan", body.itinerary.destination ?? "", body.itinerary.mapProvider, (await userFromRequest(req.headers.authorization))?.id);
      const requestId = recorder?.runId ?? randomUUID();
      const result = await replanItinerary(
        {
          itinerary: body.itinerary,
          plan: body.plan,
          language: body.language === "zh" ? "zh" : "en",
          avoid: Array.isArray(body.avoid) ? body.avoid.filter((a): a is string => typeof a === "string").slice(0, 20) : [],
          budgetCap: typeof body.budgetCap === "number" ? body.budgetCap : undefined,
          people: typeof body.people === "number" ? body.people : undefined,
          preferences: Array.isArray(body.preferences) ? body.preferences : undefined,
          specialNeeds: Array.isArray(body.specialNeeds) ? body.specialNeeds : undefined,
        },
        { client: deepseek, trace, recorder, signal, config: RUN_CONFIG },
      );
      if (signal.aborted) return;
      res.json({ ...result, requestId });
    } catch (error: any) {
      console.error("Error replanning:", error);
      res.status(500).json({ error: "Failed to replan." });
    }
  });

  // Photo / screenshot input (v2 feature D). The body carries one downscaled
  // JPEG data URL, so this route alone gets a larger JSON limit. The image
  // is checked by its bytes, stripped of metadata, shown to the vision
  // model, and the name is verified with search_places; only search results
  // come back as candidates. Nothing is written to disk.
  app.post("/api/identify-photo", limited(1), express.json({ limit: "9mb" }), async (req, res) => {
    try {
      const { image, destination, language, mapProvider } = req.body as { image?: unknown; destination?: unknown; language?: unknown; mapProvider?: unknown };
      if (typeof image !== "string" || typeof destination !== "string" || !destination.trim()) {
        return res.status(400).json({ error: "image and destination are required." });
      }
      const provider = isMapProviderId(mapProvider) ? mapProvider : (await decideMapProvider(destination.trim())).provider;
      const result = await identifyPhoto(deepseek, image, destination.trim(), language === "zh" ? "zh" : "en", provider);
      res.json(result);
    } catch (error: any) {
      if (error instanceof PhotoInputError) return res.status(400).json({ error: error.message, code: error.code });
      console.error("Error identifying photo:", error);
      res.status(500).json({ error: "Failed to identify the photo." });
    }
  });

  // Re-pack slot ids, estimated times and travel after a client-side edit
  // (adding a verified photo candidate). Pure; see server/structure.ts.
  app.post("/api/restructure", (req, res) => {
    const { itinerary } = req.body as { itinerary?: any };
    if (!itinerary?.days) return res.status(400).json({ error: "itinerary is required." });
    const structured = structureItinerary(itinerary);
    structured.version = (Number(itinerary.version) || 1) + 1;
    res.json(structured);
  });

  // Preference extraction (v2 feature A): the free text a user typed in a
  // session -> structured memory fields, each backed by a verbatim quote
  // (server/preferences.ts). The result goes to the user's own memory
  // (browser, or the account row when signed in), never to the experience library.
  app.post("/api/extract-preferences", limited(1), async (req, res) => {
    try {
      const { texts, language } = req.body as { texts?: unknown; language?: unknown };
      const clean = Array.isArray(texts) ? texts.filter((t): t is string => typeof t === "string").map(t => t.slice(0, 1000)).slice(0, 20) : [];
      if (clean.length === 0) return res.json({ preferences: {}, items: [], dropped: 0 });
      const result = await extractPreferences(deepseek, clean, language === "zh" ? "zh" : "en");
      res.json(result);
    } catch (error: any) {
      console.error("Error extracting preferences:", error);
      res.status(500).json({ error: "Failed to extract preferences." });
    }
  });

  // The experience library, read-only (v2 Core 2). Only the offline
  // learning loop writes it; the Lessons panel and compare page read it.
  app.get("/api/lessons", (_req, res) => {
    try {
      const lib = getLiveLibrary();
      res.json({
        libraryVersion: lib.libraryVersion,
        method: lib.method,
        epoch: lib.epoch,
        updatedAt: lib.updatedAt,
        lessons: lib.lessons,
      });
    } catch (error: any) {
      console.error("Error reading the experience library:", error);
      res.status(500).json({ error: "Failed to read the experience library." });
    }
  });

  // Debug trace viewer's data source (see src/components/TraceViewer.tsx).
  // Unauthenticated but keyed by an unguessable UUID — reasonable for a
  // demo project's debug aid, not something to rely on for anything
  // actually sensitive. REQUEST_ID_PATTERN both validates the param and
  // doubles as the path-traversal guard before touching the filesystem.
  // Sharing (plan Sprint 4, migration 0006): written and read by the server only, one row by id.
  app.post("/api/share", limited(1), async (req, res) => {
    try {
      const it = (req.body as { itinerary?: any })?.itinerary;
      if (!it?.days || !Array.isArray(it.days)) return res.status(400).json({ error: "itinerary is required." });
      res.json({ id: await shareTrip(it) });
    } catch (error: any) {
      if (error instanceof ShareUnavailableError) return res.status(503).json({ error: error.message, code: "share_unavailable" });
      console.error("Error sharing:", error);
      res.status(500).json({ error: "Failed to share." });
    }
  });

  app.get("/api/shared/:id", limited(1), async (req, res) => {
    try {
      const it = await loadSharedTrip(req.params.id);
      if (!it) return res.status(404).json({ error: "Not found.", code: "not_found" });
      res.json(it);
    } catch (error: any) {
      if (error instanceof GoogleContentUnavailableError) return res.status(503).json({ error: error.message, code: "google_unavailable" });
      if (error instanceof ShareUnavailableError) return res.status(503).json({ error: error.message, code: "share_unavailable" });
      console.error("Error loading a shared trip:", error);
      res.status(500).json({ error: "Failed to load." });
    }
  });

  // A saved Google trip (ids only, Google terms) gets its names and coordinates back.
  app.post("/api/hydrate", limited(1), async (req, res) => {
    try {
      const it = (req.body as { itinerary?: any })?.itinerary;
      if (!it?.days) return res.status(400).json({ error: "itinerary is required." });
      res.json(await hydrateGoogleTrip(it));
    } catch (error: any) {
      if (error instanceof GoogleContentUnavailableError) return res.status(503).json({ error: error.message, code: "google_unavailable" });
      console.error("Error filling in a trip:", error);
      res.status(500).json({ error: "Failed to load." });
    }
  });

  // Place photos (plan item 46). Wikimedia: free, cached, not counted against the visitor's units.
  app.get("/api/place-photo/wiki", async (req, res) => {
    try {
      const name = String(req.query.name ?? "").slice(0, 200);
      const lat = Number(req.query.lat);
      const lng = Number(req.query.lng);
      const lang = req.query.lang === "zh" ? "zh" : "en";
      res.json({ photo: await wikiPhoto(name, lat, lng, lang) });
    } catch (error: any) {
      console.error("[photos] wikimedia lookup failed:", error?.message ?? error);
      res.json({ photo: null });
    }
  });

  // Google: only when a card of a Google trip is opened; counted; never cached (no-store to browsers too).
  app.get("/api/place-photo/google", limited(1), async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const poiId = String(req.query.poiId ?? "");
      if (!/^google:[A-Za-z0-9_-]+$/.test(poiId)) return res.status(400).json({ error: "A Google place id is required." });
      res.json({ photo: await googlePhoto(poiId) });
    } catch (error: any) {
      if (error instanceof GoogleQuotaError) return res.json({ photo: null, reason: "quota" });
      console.error("[photos] google photo failed:", error?.message ?? error);
      res.json({ photo: null });
    }
  });

  // Ratings (plan item 39): no account needed; one per trip per rater, changeable.
  app.post("/api/rating", limited(1), async (req, res) => {
    try {
      const user = await userFromRequest(req.headers.authorization);
      const b = req.body ?? {};
      const saved = await saveRating({ tripKey: b.tripKey, rater: b.rater, userId: user?.id ?? null, stars: b.stars, reasons: b.reasons, comment: b.comment, consent: b.consent, trip: b.consent === true ? b.trip : undefined });
      void recordProductEvent("rate", String(b.session ?? ""));
      res.json({ stars: saved.stars, reasons: saved.reasons, comment: saved.comment, consent: saved.consent });
    } catch (error: any) {
      if (error instanceof RatingInputError) return res.status(400).json({ error: error.message });
      console.error("Error saving a rating:", error);
      res.status(500).json({ error: "Failed to save the rating." });
    }
  });
  app.get("/api/rating", async (req, res) => {
    try {
      const user = await userFromRequest(req.headers.authorization);
      const tripKey = String(req.query.tripKey ?? "");
      const rater = user?.id ?? String(req.query.rater ?? "");
      res.json({ rating: tripKey && rater ? await loadRating(tripKey, rater) : null });
    } catch (error: any) {
      console.error("Error reading a rating:", error);
      res.status(500).json({ error: "Failed to read the rating." });
    }
  });

  // Product data (plan item 18): event name + random session id, nothing else. Not rate limited by cost.
  app.post("/api/events", async (req, res) => {
    const { name, session } = req.body ?? {};
    res.status((await recordProductEvent(String(name ?? ""), String(session ?? ""))) ? 204 : 400).end();
  });

  // Delete account (plan item 19): trips, preferences, ratings and event-log runs go with it.
  app.delete("/api/account", limited(1), async (req, res) => {
    try {
      const user = await userFromRequest(req.headers.authorization);
      if (!user) return res.status(401).json({ error: "Sign in first." });
      await deleteAccount(user.id);
      res.status(204).end();
    } catch (error: any) {
      if (error instanceof AccountUnavailableError) return res.status(503).json({ error: error.message });
      console.error("Error deleting an account:", error);
      res.status(500).json({ error: "Failed to delete the account." });
    }
  });

  // Xiaohongshu (plan Sprint 5): screenshots and share links → verified candidate places.
  const tripProviderFor = async (destination: string, given: unknown): Promise<MapProviderId> =>
    isMapProviderId(given) ? given : (await chooseTripProvider(destination, { googleAllowed: FEATURES.googleMaps, peek: googlePeek })).provider;

  app.post("/api/xhs/screenshots", limited(3), express.json({ limit: "40mb" }), async (req, res) => {
    try {
      const { images, destination, mapProvider } = req.body as { images?: unknown; destination?: unknown; mapProvider?: unknown };
      if (!Array.isArray(images) || images.length === 0 || typeof destination !== "string" || !destination.trim()) {
        return res.status(400).json({ error: "images and destination are required." });
      }
      if (images.length > MAX_SCREENSHOTS) return res.status(400).json({ error: `At most ${MAX_SCREENSHOTS} screenshots at a time.`, code: "too_many" });
      // Decoded, checked and stripped in memory; never written anywhere.
      const decoded = images.map(i => {
        const { kind, bytes } = decodeImageDataUrl(String(i));
        return { kind, bytes: stripImageMetadata(kind, bytes) };
      });
      const provider = await tripProviderFor(destination.trim(), mapProvider);
      res.json({ ...(await runXhsPipeline(deepseek, { images: decoded, destination: destination.trim(), mapProvider: provider, source: "screenshot" })), mapProvider: provider });
    } catch (error: any) {
      if (error instanceof PhotoInputError) return res.status(400).json({ error: error.message, code: error.code });
      console.error("Error reading screenshots:", error);
      res.status(500).json({ error: "Failed to read the screenshots." });
    }
  });

  app.post("/api/xhs/link", limited(3), async (req, res) => {
    const { url, destination, mapProvider } = req.body as { url?: unknown; destination?: unknown; mapProvider?: unknown };
    if (typeof url !== "string" || typeof destination !== "string" || !destination.trim()) return res.status(400).json({ error: "url and destination are required." });
    // People paste the whole share text ("title… https://xhslink.com/o/… Copy and open rednote…").
    const pasted = url.slice(0, 2000);
    const link = findXhsUrl(pasted);
    const title = shareTitleOf(pasted);
    try {
      if (!link) throw new XhsLinkError("not_xhs", "No xhslink.com / xiaohongshu.com / rednote.com link in the text.");
      const provider = await tripProviderFor(destination.trim(), mapProvider);
      let note;
      try {
        const page = await fetchNotePage(link);
        note = parseNotePage(page.html, page.url);
      } catch (err) {
        // The note body needs a login (or is blocked): the share title often names the place, so use it.
        if (err instanceof XhsLinkError && err.code !== "redirect_elsewhere" && err.code !== "not_xhs" && title.length >= 2) {
          const result = await runXhsPipeline(deepseek, { images: [], noteText: title, destination: destination.trim(), mapProvider: provider, source: "link" });
          return res.json({ ...result, mapProvider: provider, titleOnly: true });
        }
        throw err;
      }
      const cacheKey = `${note.noteId}|${provider}|${destination.trim()}`;
      const hit = cachedNote(cacheKey);
      if (hit) return res.json({ ...hit, mapProvider: provider, cached: true });
      const images = await fetchNoteImages(note.imageUrls);
      const result = await runXhsPipeline(deepseek, { images, noteText: `${note.title}\n${note.desc}`, destination: destination.trim(), mapProvider: provider, source: "link" });
      cacheNote(cacheKey, result);
      res.json({ ...result, mapProvider: provider });
    } catch (error: any) {
      if (error instanceof XhsLinkError) return res.status(422).json({ error: error.message, code: `xhs_${error.code}` });
      console.error("Error reading a Xiaohongshu link:", error);
      res.status(500).json({ error: "Failed to read the link." });
    }
  });

  // Flight search when nothing is booked (plan item 12): 501 until a data source is chosen.
  app.get("/api/flights", limited(1), async (req, res) => {
    try {
      const origin = String(req.query.origin ?? "").trim().slice(0, 60);
      const destination = String(req.query.destination ?? "").trim().slice(0, 60);
      const date = String(req.query.date ?? "");
      const direction = req.query.direction === "return" ? "return" : "outbound";
      if (!origin || !destination || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "origin, destination and date are required." });
      res.json({ options: await searchFlights({ origin, destination, date, direction }) });
    } catch (error: any) {
      if (error instanceof FlightSearchUnavailableError) return res.status(501).json({ error: error.message, code: "flight_search_unavailable" });
      console.error("Error searching flights:", error);
      res.status(500).json({ error: "Failed to search flights." });
    }
  });

  // What this configuration shows (client buttons, panel tabs). No secrets here.
  app.get("/api/config", (_req, res) => {
    // The browser key is public by design (restricted by HTTP referrer in Google Cloud); the server key never leaves the server.
    const googleMapsBrowserKey = FEATURES.googleMaps ? process.env.GOOGLE_MAPS_BROWSER_KEY?.trim() || null : null;
    res.json({ config: RUN_CONFIG, features: { ...FEATURES, googleMapsBrowserKey } });
  });

  app.get("/api/trace/:requestId", async (req, res) => {
    // Full prompts and tool results: developer configurations only.
    if (!FEATURES.traceRoute) return res.status(404).json({ error: "Not available." });
    const { requestId } = req.params;
    if (!REQUEST_ID_PATTERN.test(requestId)) {
      return res.status(400).json({ error: "Invalid request id." });
    }
    try {
      const stored = eventSink ? await eventSink.readRun(requestId) : null;
      if (stored) return res.json(traceFromRun(stored.run, stored.events));
      const filePath = path.join(LEGACY_TRACE_DIR, `${requestId}.json`);
      if (!fs.existsSync(filePath)) {
        return res.status(404).json({ error: "No trace found for this request id." });
      }
      res.type("application/json").send(fs.readFileSync(filePath, "utf-8"));
    } catch (error: any) {
      console.error("[trace] failed to read trace file:", error);
      res.status(500).json({ error: "Failed to read trace." });
    }
  });

  app.post("/api/verify-itinerary", limited(1), async (req, res) => {
    try {
      const { itinerary } = req.body;
      const prompt = `You are an AI travel assistant. Analyze the given itinerary and find issues:
1. Too rushed (not enough time between places).
2. Geographically illogical (places jumping back and forth across a city).
3. Awkward meal times.

Respond with a JSON object of shape: { "issues": [ { "severity": "low" | "medium" | "high", "message": string, "suggestion": string } ] }
If perfect, return { "issues": [] }.

Itinerary:
${JSON.stringify(itinerary)}`;

      const response = await deepseek.chat.completions.create({
        model: "deepseek-chat",
        messages: [
          { role: "system", content: "You are a travel critic. Respond with valid JSON only." },
          { role: "user", content: prompt },
        ],
        response_format: { type: "json_object" },
        temperature: 0.3,
      });

      const text = response.choices[0]?.message?.content || '{"issues":[]}';
      const parsed = JSON.parse(text);
      res.json(parsed.issues || []);
    } catch (error: any) {
      console.error("Error verifying:", error);
      res.status(500).json({ error: "Failed to verify" });
    }
  });

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Wayfound server running on http://localhost:${PORT}`);
  });
}

startServer();
