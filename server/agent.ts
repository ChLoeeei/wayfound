import OpenAI from 'openai';
import { runTool, toolDefinitions, ToolContext } from './tools';
import { toolCallBudgetHook } from './tools/pipeline';
import { parseLngLat } from './tools/provider';
import type { MapProviderId } from './maps';
import type { TripLogistics } from '../src/types';
import { computeTripWindows } from './logistics';
import { candidatesAsPois, markFromUser, userCandidatesBlock, type UserCandidate } from './xhs';
import { annotateHours, checkPlan, dayDate, isGivenHotel, poiFor, removeUngivenHotels, type PlanIssue } from './planCheck';
import { repackTimes } from '../src/lib/schedule';
import { normalizePlaceType } from '../src/lib/placeTypes';
import type { Poi } from './tools/provider';
import { RunCancelledError, cancelOnAbort, type RunConfig, type RunRecorder, type StepMeta } from './events';

/**
 * Master on/off switch for the agent's 5-layer error-recovery pipeline (see
 * CLAUDE.md's "Error-recovery layers" section) — for measuring what
 * recovery actually buys us (Priority 2). Defaults to OFF (i.e. recovery
 * ON), so current production behavior is unchanged unless explicitly
 * opted out of:
 *
 *   DISABLE_ERROR_RECOVERY=true npm run eval
 *
 * The 5 layers, all gated by this one flag:
 *   1. Per-tool-call try/catch      (this file, tool-call loop — also
 *      gates the adjacent malformed-tool-arguments fallback)
 *   2. Non-JSON final-answer retry  (this file, final-answer branch)
 *   3. Step-cap forced-final-answer (this file, after the loop)
 *   4. Prompt-level "never give up" guidance (buildSystemPrompt below)
 *   5. Server route try/catch (server.ts `/api/generate-itinerary`,
 *      gated by the same env var) — NOT exercised by the eval harness,
 *      which calls generateItinerary() directly and bypasses the HTTP
 *      layer entirely; only matters if you hit the running server.
 */
const RECOVERY_DISABLED = process.env.DISABLE_ERROR_RECOVERY === 'true';

/**
 * Step dashboard (plan Sprint 2.5, the minimal version of item 4): the
 * prompt asks for independent searches in one step, each later step tells
 * the model how many steps are left, and the last step has no tools so the
 * model must answer itself instead of being cut off at the cap.
 * AGENT_STEP_DASHBOARD=off restores the previous loop (baseline for the
 * paired comparison).
 */
export function stepDashboardOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGENT_STEP_DASHBOARD !== 'off';
}

/** The note sent before step `step` (0-based, step ≥ 1) of `maxSteps`. */
export function stepNote(step: number, maxSteps: number, segmented: boolean): string {
  const left = maxSteps - step;
  if (left <= 1) {
    return segmented
      ? `Step ${step + 1} of ${maxSteps}, the last one: tools are off. Reply now with ONLY the trip outline JSON.`
      : `Step ${step + 1} of ${maxSteps}, the last one: tools are off. Reply now with ONLY the final itinerary JSON.`;
  }
  return `Step ${step + 1} of ${maxSteps}: ${left} steps left including this one; the last step has no tools. Send every search you still need in this step, together.`;
}

/**
 * Output cap for every completion. DeepSeek's default (4k tokens) truncated
 * long itineraries mid-string ("Unterminated string in JSON") — a 10-day
 * trip failed in all 6 baseline runs. 8k is deepseek-chat's maximum.
 */
export const MAX_OUTPUT_TOKENS = 8192;

/**
 * Trips longer than this are written in segments: the tool loop ends with a
 * short outline, then each batch of SEGMENT_DAYS days is its own completion
 * (see writeSegmentedItinerary). Keeps every single output well under
 * MAX_OUTPUT_TOKENS regardless of trip length.
 */
export const SEGMENT_THRESHOLD_DAYS = 5;
export const SEGMENT_DAYS = 3;

export function isSegmented(req: Pick<PlanningRequest, 'days'>): boolean {
  return req.days > SEGMENT_THRESHOLD_DAYS;
}

/** Day ranges [from, to] (1-indexed, inclusive) for a segmented trip. */
export function daySegments(totalDays: number, size = SEGMENT_DAYS): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let from = 1; from <= totalDays; from += size) out.push([from, Math.min(totalDays, from + size - 1)]);
  return out;
}

/**
 * Schema we instruct DeepSeek to emit. Aligned with PRD §3.2 / §5.3:
 * Itinerary -> Day -> TimeSlot(period: morning|afternoon|evening) -> Place.
 */
const ITINERARY_SCHEMA_HINT = `Return JSON in EXACTLY this shape:
{
  "title": string,
  "summary": string,
  "destination": string,
  "startDate": string,                 // YYYY-MM-DD
  "endDate": string,                   // YYYY-MM-DD
  "days": [
    {
      "dayNumber": number,             // 1-indexed
      "theme": string,
      "slots": [
        {
          "period": "morning" | "afternoon" | "evening",
          "places": [
            {
              "id": string,            // unique random short id
              "name": string,
              "type": "attraction" | "restaurant" | "hotel" | "shopping" | "cafe" | "nightlife" | "leisure",
              "coordinates": { "lat": number, "lng": number },
              "estimatedCost": number, // RMB per person
              "duration": number,      // minutes
              "imageUrl": string,      // copy the POI's photoUrl from search_places/get_poi_details verbatim; "" if it had none. Never invent a URL.
              "aiNote": string,
              "externalUrl": string,
              "searchQuery": string
            }
          ]
        }
      ]
    }
  ]
}`;

const OUTLINE_SCHEMA_HINT = `{
  "title": string,
  "summary": string,
  "destination": string,
  "startDate": string,                 // YYYY-MM-DD
  "endDate": string,                   // YYYY-MM-DD
  "dayThemes": [ { "dayNumber": number, "theme": string, "area": string } ]   // one entry per day, area = neighbourhood/zone that day covers
}`;

export interface PlanningRequest {
  destination: string;
  days: number;
  people: number;
  preferences: string[]; // vibes
  groupType?: string;
  budget?: { min: number; max: number };
  specialNeeds?: string[];
  startDate?: string;
  endDate?: string;
  clarifications?: Record<string, string>;
  /** Optional rendered summary of the user's cross-session memory (see src/lib/memory.ts). */
  memoryContext?: string;
  /**
   * UI language of the requesting client. When set, the user prompt gains
   * one line asking for the itinerary's prose in that language. Absent in
   * the eval harness and the learning loop, which keeps their prompts
   * byte-identical to the committed baselines.
   */
  language?: 'en' | 'zh';
  /**
   * Flights / trains and hotel (plan items 10–11). When present, the prompt
   * gains the first / last day rules and the plan check enforces them.
   * Absent in the eval harness, which keeps its prompts unchanged.
   */
  logistics?: TripLogistics;
  /** Places the user collected from Xiaohongshu screenshots / links, already verified (plan Sprint 5). */
  userCandidates?: UserCandidate[];
}

const LANGUAGE_LINE: Record<'en' | 'zh', string> = {
  en: 'Write the title, summary, day themes and every aiNote in English. Keep place names as the search tools returned them.',
  zh: 'Write the title, summary, day themes and every aiNote in Simplified Chinese (简体中文). Keep place names as the search tools returned them.',
};

/**
 * Recovery layer 4: the "never give up" guidance is conditionally
 * included so DISABLE_ERROR_RECOVERY=true measures what the model does
 * without this steering, not just what the code does — the rest of the
 * prompt (workflow steps, constraints) is unconditional and changes
 * whenever those get edited; only the recovery-gated lines are meant to
 * stay stable across that toggle.
 */
export function buildSystemPrompt(recoveryDisabled: boolean, dashboard = stepDashboardOn()): string {
  const workflowSteps = [
    "Use `search_places` to discover real candidate POIs that match the user's vibes — it works for ANY destination, automatically routing to the right map provider (mainland China vs. international) behind the scenes. Pass the destination city via `region`, not appended to `keywords`. Use Chinese names for mainland-China destinations, local/English names elsewhere.",
    'Optionally call `get_destination_context` once per destination for a short real travel-guide extract — use it to ground `aiNote`/summary text in actual context, not to find POI coordinates (use `search_places` for that). Skip it if it returns nothing; that just means fall back to general knowledge for that destination.',
    ...(recoveryDisabled
      ? []
      : [
          "If a specific search_places call genuinely returns no results (obscure place, transient error), don't abandon tools for the whole itinerary — fall back to general knowledge for that one place (pick a well-known POI, supply plausible coordinates yourself) and keep going.",
        ]),
    'Use `calculate_distance` between adjacent stops (only when both POIs came from search_places) to keep the daily route compact.',
    'Use `get_poi_details` only when you need rating or address detail not returned by search.',
    'After tool calls, emit the FINAL itinerary JSON in your last message.',
    ...(dashboard
      ? [
          'You have a limited number of steps. Searches that do not depend on each other go out together in the same step (several tool calls in one message), e.g. all landmark searches at once, then all restaurant searches. Each step after the first starts with how many steps are left; the last step has no tools, so answer by then.',
        ]
      : []),
  ];

  const constraints = [
    'Always prefer Chinese names for POIs inside mainland China.',
    'Each day must have AT LEAST one of each: morning, afternoon, evening slot when feasible.',
    'Keep places per day to 3-5 to avoid burnout.',
    "Respect the user's budget range when picking restaurants/hotels.",
    'Never include markdown fences. The final assistant message body must be ONLY the JSON object.',
    ...(recoveryDisabled
      ? []
      : ['If a tool returns an error or empty results, do NOT give up. Plan with general knowledge instead.']),
  ];

  return [
    'You are Wayfound, an elite travel planner.',
    'You always respond with valid JSON matching the requested schema.',
    '',
    'Workflow when planning:',
    ...workflowSteps.map((s, i) => `${i + 1}. ${s}`),
    '',
    'Constraints:',
    ...constraints.map(c => `- ${c}`),
  ].join('\n');
}

/** One tool invocation made during a `generateItinerary` run, for tracing/eval. */
export interface ToolCallRecord {
  step: number;
  name: string;
  args: Record<string, any>;
  ok: boolean;
  /** Compact, human-readable summary of the result — not the full payload. */
  resultSummary: string;
}

/**
 * One full loop iteration ("reasoning step -> tool call(s) -> result ->
 * next step"), for the persistent per-request trace/viewer. Deliberately a
 * SEPARATE side-channel from `trace` (ToolCallRecord[], flat, one entry per
 * tool call) rather than an extension of it — tests/eval/scoring.ts's
 * totalCalls/errorCalls math reads `trace` directly, and folding
 * reasoning-only steps into that same array would silently change those
 * numbers. `stepTrace` groups by step instead, and also captures the
 * model's own reasoning text (when present) alongside that step's tool
 * calls, which `trace` never did.
 */
export interface AgentStepRecord {
  step: number;
  timestamp: string;
  /** The assistant's own message content for this step — often empty; a step can be pure tool-calling with no accompanying text. */
  reasoning: string;
  toolCalls: Array<{ name: string; args: Record<string, any>; ok: boolean; resultSummary: string }>;
  /** True once this step produced the final itinerary JSON (no further tool calls). */
  isFinal: boolean;
  /** Set on long-trip writing completions (outline / a day batch), which are not agent reasoning steps. */
  segment?: string;
  /** On the `segment: 'lessons'` entry: ids of the experience-library lessons injected into the system prompt. */
  lessonIds?: string[];
}

export interface RunAgentOptions {
  client: OpenAI;
  model?: string;
  maxSteps?: number;
  /**
   * When provided, every tool call made during this run is pushed here in
   * order. Purely a side-channel for tracing/eval — does not affect
   * planning behavior. See tests/eval/ for a consumer.
   */
  trace?: ToolCallRecord[];
  /**
   * When provided, every loop iteration is pushed here — see
   * AgentStepRecord. Independent of `trace`; a caller can pass either,
   * both, or neither. See server.ts for the production consumer
   * (persists this to a per-request file for the debug trace viewer).
   */
  stepTrace?: AgentStepRecord[];
  /** Sampling temperature for the main tool-use loop (default 0.6). The JSON-repair retries keep their own lower temperature. */
  temperature?: number;
  /**
   * When provided, token usage of every completion this run made is added
   * here (side-channel for eval cost reporting; does not affect planning).
   */
  usage?: AgentUsage;
  /**
   * Experience-library lessons for this plan (v2 Core 1), already selected
   * and rendered by server/experience/retrieve.ts. Appended to the system
   * prompt; the injected ids are recorded as the first stepTrace entry.
   * Omitted or empty: the system prompt is byte-identical to a plan without
   * a library, so library-off runs stay comparable with the baselines.
   */
  lessons?: { block: string; ids: string[] };
  /**
   * When provided, every POI any tool returned this run is pushed here when
   * the run ends (first-seen order). Side-channel only, like `trace`:
   * server.ts uses it to attach `poiId`s to the itinerary (server/structure.ts).
   * The eval harness never passes it.
   */
  pois?: Poi[];
  /**
   * Event log for this run (optimization plan item 1, server/events/). Every
   * completion request/response and tool call/result goes through it; the
   * run is finished (ok / error / cancelled) when generateItinerary returns.
   * Planning behaviour is the same with or without it.
   */
  recorder?: RunRecorder;
  /**
   * Aborting cancels the run (item 8): calls still running are logged as
   * cancelled, their late results are dropped, and generateItinerary throws
   * RunCancelledError.
   */
  signal?: AbortSignal;
  /** Run configuration (server/config.ts): which tools are on. Default: WAYFOUND_CONFIG. */
  config?: RunConfig;
  /**
   * Per-request budget (plan item 9; server/rateLimit.ts reads the caps from
   * env). Past maxToolCalls every tool call answers "budget used up, finish
   * now"; past maxPromptTokens the tool loop stops and the final answer is
   * written as at the step cap. 0 or absent = no cap.
   */
  runBudget?: { maxToolCalls?: number; maxPromptTokens?: number };
  /**
   * The plan check (plan item 24) before the plan is returned. Default on;
   * unit tests of the loop mechanics turn it off, and replays of runs logged
   * before it existed run without it.
   */
  planCheck?: boolean;
  /** The trip's map provider (server/maps decideMapProvider). Default: the old city-list rule. */
  mapProvider?: MapProviderId;
  /** Replaces runTool (event-log replay feeds recorded results through it; server/events/replayRun.ts). */
  toolRunner?: (ctx: ToolContext, name: string, args: Record<string, any>) => Promise<unknown>;
}

export interface AgentUsage {
  promptTokens: number;
  /** Subset of promptTokens served from DeepSeek's context cache (billed lower). 0 if the API doesn't report it. */
  cachedPromptTokens?: number;
  completionTokens: number;
  completions: number;
}

export function addUsage(acc: AgentUsage | undefined, response: OpenAI.Chat.Completions.ChatCompletion) {
  if (!acc) return;
  acc.completions++;
  acc.promptTokens += response.usage?.prompt_tokens ?? 0;
  acc.cachedPromptTokens = (acc.cachedPromptTokens ?? 0) + ((response.usage as any)?.prompt_cache_hit_tokens ?? 0);
  acc.completionTokens += response.usage?.completion_tokens ?? 0;
}

function summariseToolResult(name: string, args: Record<string, any>, result: unknown): string {
  const r = result as any;
  if (r && typeof r === 'object' && 'error' in r) return `error: ${r.error}`;
  switch (name) {
    case 'search_places': {
      const names = Array.isArray(r?.results) ? r.results.map((p: any) => p?.name).filter(Boolean) : [];
      // Not truncated tightly — this summary is a side-channel for
      // tracing/eval only, never sent back to the model, so it's fine to
      // keep enough names here for a hallucination-rate check to cross-reference against.
      return `${r?.count ?? names.length} result(s): ${names.slice(0, 20).join(', ')}`;
    }
    case 'get_poi_details':
      return r?.name ? `found: ${r.name}` : 'not found';
    case 'calculate_distance':
      return `${r?.distanceMeters ?? '?'}m / ${r?.durationSeconds ?? '?'}s`;
    default:
      return JSON.stringify(r).slice(0, 200);
  }
}

type ChatParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;

/** One completion, through the event log when there is one. Adds usage. */
export async function complete(opts: Pick<RunAgentOptions, 'client' | 'recorder' | 'signal' | 'usage'>, params: ChatParams, meta: StepMeta): Promise<OpenAI.Chat.Completions.ChatCompletion> {
  if (opts.signal?.aborted) throw new RunCancelledError();
  const response = opts.recorder
    ? await opts.recorder.complete(opts.client, params, meta, opts.signal)
    : await opts.client.chat.completions.create(params);
  addUsage(opts.usage, response);
  return response;
}

/**
 * Runs one tool call, logged as tool_call + tool_result. A thrown tool error
 * becomes `{ error }` (recovery layer 1) unless recovery is disabled. Throws
 * RunCancelledError instead of returning a result that arrived after the run
 * was cancelled.
 */
export async function execTool(
  opts: Pick<RunAgentOptions, 'recorder' | 'signal' | 'toolRunner'>,
  ctx: ToolContext,
  call: { id: string; name: string; args: Record<string, any>; rawArguments?: string },
  meta: StepMeta,
  impl: { run?: typeof runTool; summarise?: (name: string, args: Record<string, any>, result: unknown) => string; recoveryDisabled?: boolean } = {},
): Promise<unknown> {
  const run = impl.run ?? opts.toolRunner ?? runTool;
  const summarise = impl.summarise ?? summariseToolResult;
  const recoveryDisabled = impl.recoveryDisabled ?? RECOVERY_DISABLED;
  if (opts.signal?.aborted) throw new RunCancelledError();
  const logId = opts.recorder?.toolCall(call.id, call.name, call.args, meta, call.rawArguments) ?? call.id;
  const started = Date.now();
  ctx.rememberLog = [];
  ctx.lastToolMeta = null;
  let result: unknown;
  try {
    result = await run(ctx, call.name, call.args);
  } catch (err: any) {
    result = { error: err?.message ?? String(err) };
    if (recoveryDisabled) {
      opts.recorder?.toolResult(logId, result, { ok: false, summary: `error: ${(result as any).error}`, durationMs: Date.now() - started });
      throw err;
    }
  }
  const ok = !(result && typeof result === 'object' && 'error' in (result as any));
  const accepted = opts.recorder
    ? opts.recorder.toolResult(logId, result, {
        ok,
        summary: summarise(call.name, call.args, result),
        durationMs: Date.now() - started,
        meta: ctx.lastToolMeta,
        // Every POI this call stored in the run's context, new or updated, exactly as the provider gave it (replay restores them).
        pois: ctx.rememberLog ?? [],
      })
    : true;
  ctx.rememberLog = null;
  if (!accepted || opts.signal?.aborted) throw new RunCancelledError();
  return result;
}

/** Which step ended up marked final (the event log's final_output records it for the trace view). */
interface RunMarks {
  finalStep?: number;
}

async function generateItineraryCore(req: PlanningRequest, opts: RunAgentOptions, marks: RunMarks, onContext?: (ctx: ToolContext) => void): Promise<unknown> {
  const { model = 'deepseek-chat', maxSteps = 8, temperature = 0.6 } = opts;

  const segmented = isSegmented(req);
  const userPrompt = buildUserPrompt(req);
  const ctx = new ToolContext(req.destination, opts.config, opts.mapProvider);
  // The user's verified places count as searched places of this run (grounding check, positions).
  if (req.userCandidates?.length) ctx.rememberPois(candidatesAsPois(req.userCandidates));
  if (opts.runBudget?.maxToolCalls) ctx.beforeHooks.push(toolCallBudgetHook(opts.runBudget.maxToolCalls));
  const maxPromptTokens = opts.runBudget?.maxPromptTokens ?? 0;
  let promptTokensSpent = 0;
  onContext?.(ctx);
  const lessonBlock = opts.lessons?.block?.trim() ? opts.lessons.block.trim() : '';
  const systemPrompt = buildSystemPrompt(RECOVERY_DISABLED) + (lessonBlock ? `\n\n${lessonBlock}` : '');
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
  opts.recorder?.input({
    request: req,
    model,
    maxSteps,
    temperature,
    config: ctx.config,
    mapProvider: ctx.mapProvider,
    runBudget: opts.runBudget ?? null,
    recoveryDisabled: RECOVERY_DISABLED,
    stepDashboard: stepDashboardOn(),
    planCheck: opts.planCheck !== false,
    lessonIds: lessonBlock ? [...opts.lessons!.ids] : [],
  });
  if (lessonBlock) {
    opts.stepTrace?.push({
      step: -1,
      timestamp: new Date().toISOString(),
      reasoning: `Lessons injected from the experience library: ${opts.lessons!.ids.join(', ')}`,
      toolCalls: [],
      isFinal: false,
      segment: 'lessons',
      lessonIds: [...opts.lessons!.ids],
    });
  }

  const dashboard = stepDashboardOn();
  for (let step = 0; step < maxSteps; step++) {
    const lastStep = dashboard && step === maxSteps - 1;
    if (dashboard && step > 0) messages.push({ role: 'user', content: stepNote(step, maxSteps, segmented) });
    if (maxPromptTokens > 0 && promptTokensSpent >= maxPromptTokens) {
      opts.recorder?.validation({ check: 'run_budget', limit: 'prompt_tokens', spent: promptTokensSpent, cap: maxPromptTokens, action: 'final answer now' });
      break;
    }
    const response = await complete(
      opts,
      lastStep
        ? { model, messages, temperature, max_tokens: MAX_OUTPUT_TOKENS }
        : {
            model,
            messages,
            tools: toolDefinitions,
            tool_choice: 'auto',
            temperature,
            max_tokens: MAX_OUTPUT_TOKENS,
          },
      { step },
    );
    if (lastStep) opts.recorder?.validation({ check: 'step_cap', mode: 'last_step_without_tools', step });
    promptTokensSpent += response.usage?.prompt_tokens ?? 0;

    const msg = response.choices[0]?.message;
    if (!msg) throw new Error('Empty response from DeepSeek');

    messages.push(msg);

    const stepRecord: AgentStepRecord = {
      step,
      timestamp: new Date().toISOString(),
      reasoning: (msg.content || '').trim(),
      toolCalls: [],
      isFinal: false,
    };

    const toolCalls = msg.tool_calls ?? [];
    if (toolCalls.length === 0) {
      // Final answer expected to be JSON. If the model emitted prose
      // (e.g. "no results found"), retry with an explicit JSON instruction.
      const text = (msg.content || '').trim();
      if (segmented) {
        opts.stepTrace?.push(stepRecord);
        return sanitizeImageUrls(await writeSegmentedItinerary(req, opts, ctx, messages, text, step + 1, marks), ctx);
      }
      stepRecord.isFinal = true;
      marks.finalStep = step;
      opts.stepTrace?.push(stepRecord);
      if (RECOVERY_DISABLED) {
        // Recovery layer 2 off: let a parse failure propagate as-is.
        return sanitizeImageUrls(JSON.parse(stripJsonFences(text || '{}')), ctx);
      }
      try {
        return sanitizeImageUrls(JSON.parse(stripJsonFences(text || '{}')), ctx);
      } catch {
        messages.push({
          role: 'user',
          content: `Your previous reply was not valid JSON. Even if some data was missing, you MUST emit a complete itinerary JSON now. Use general knowledge for any POI you could not search. ${ITINERARY_SCHEMA_HINT}`,
        });
        const retry = await complete(
          opts,
          {
            model,
            messages,
            response_format: { type: 'json_object' },
            temperature: 0.3,
            max_tokens: MAX_OUTPUT_TOKENS,
          },
          { step, hidden: true, label: '(non-JSON final answer, repair retry)' },
        );
        const retryText = retry.choices[0]?.message?.content || '{}';
        return sanitizeImageUrls(JSON.parse(stripJsonFences(retryText)), ctx);
      }
    }

    for (const call of toolCalls) {
      const fn = call.function;
      let args: Record<string, any> = {};
      if (RECOVERY_DISABLED) {
        // Recovery layer 1 off: malformed tool-call JSON propagates as-is.
        args = fn.arguments ? JSON.parse(fn.arguments) : {};
      } else {
        try {
          args = fn.arguments ? JSON.parse(fn.arguments) : {};
        } catch {
          args = {};
        }
      }
      // Recovery layer 1 (inside execTool): a tool exception becomes { error }
      // unless recovery is disabled, in which case it propagates and aborts the run.
      const result = await execTool(opts, ctx, { id: call.id, name: fn.name, args, rawArguments: fn.arguments }, { step });
      if (opts.trace || opts.stepTrace) {
        const isError = !!(result && typeof result === 'object' && 'error' in (result as any));
        const resultSummary = summariseToolResult(fn.name, args, result);
        opts.trace?.push({ step, name: fn.name, args, ok: !isError, resultSummary });
        stepRecord.toolCalls.push({ name: fn.name, args, ok: !isError, resultSummary });
      }
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(result),
      });
    }
    opts.stepTrace?.push(stepRecord);
  }

  // Hit the step cap.
  opts.recorder?.validation({ check: 'step_cap', mode: 'forced_after_loop', step: maxSteps });
  if (RECOVERY_DISABLED) {
    // Recovery layer 3 off: no forced-final-answer fallback.
    throw new Error(
      `Hit maxSteps (${maxSteps}) without a final answer, and error recovery is disabled (DISABLE_ERROR_RECOVERY=true).`,
    );
  }
  if (segmented) {
    return sanitizeImageUrls(await writeSegmentedItinerary(req, opts, ctx, messages, '', maxSteps, marks), ctx);
  }
  // Force a final answer.
  messages.push({
    role: 'user',
    content: `Stop calling tools and return the final itinerary JSON now. ${ITINERARY_SCHEMA_HINT}`,
  });
  const final = await complete(
    opts,
    {
      model,
      messages,
      response_format: { type: 'json_object' },
      temperature: 0.3,
      max_tokens: MAX_OUTPUT_TOKENS,
    },
    { step: maxSteps, label: '(forced final answer after hitting the step cap)' },
  );
  const text = final.choices[0]?.message?.content || '{}';
  marks.finalStep = maxSteps;
  opts.stepTrace?.push({
    step: maxSteps,
    timestamp: new Date().toISOString(),
    reasoning: '(forced final answer after hitting the step cap)',
    toolCalls: [],
    isFinal: true,
  });
  return sanitizeImageUrls(JSON.parse(stripJsonFences(text)), ctx);
}

function parseJsonObject(text: string): any | null {
  const v = parseJsonLoose(text);
  return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

/** JSON.parse after stripping fences; falls back to the outermost {...} or [...] span in the text. */
export function parseJsonLoose(text: string): unknown {
  const t = stripJsonFences(text || '');
  try {
    return JSON.parse(t);
  } catch {
    for (const [open, close] of [['{', '}'], ['[', ']']] as const) {
      const a = t.indexOf(open);
      const b = t.lastIndexOf(close);
      if (a >= 0 && b > a) {
        try {
          return JSON.parse(t.slice(a, b + 1));
        } catch {
          // try the next shape
        }
      }
    }
    return null;
  }
}

const looksLikeDay = (d: any) => !!d && typeof d === 'object' && !Array.isArray(d) && Array.isArray(d.slots);

/**
 * Pulls the day objects out of a segment reply, accepting the shapes the
 * model actually produces besides the requested {"days": [...]}: a bare
 * array, {"itinerary": {"days": [...]}}, {"days": {"4": {...}, "5": {...}}},
 * {"day4": {...}, "day_5": {...}}, or a single day object. Returns [] when
 * nothing day-like is found.
 */
export function extractSegmentDays(v: unknown): any[] {
  const keyNum = (k: string) => Number(k.match(/\d+/)?.[0] ?? NaN);
  const fromKeyed = (o: Record<string, any>) =>
    Object.entries(o)
      .filter(([k, d]) => Number.isFinite(keyNum(k)) && looksLikeDay(d))
      .sort(([a], [b]) => keyNum(a) - keyNum(b))
      .map(([, d]) => d);
  const walk = (x: any, depth: number): any[] => {
    if (!x || typeof x !== 'object' || depth > 3) return [];
    if (Array.isArray(x)) {
      if (x.some(looksLikeDay)) return x.filter(looksLikeDay);
      return x.length === 1 ? walk(x[0], depth + 1) : [];
    }
    if (Array.isArray(x.days)) return x.days.filter(looksLikeDay);
    if (x.days && typeof x.days === 'object') return fromKeyed(x.days);
    if (looksLikeDay(x)) return [x];
    const keyed = fromKeyed(x);
    if (keyed.length) return keyed;
    for (const k of ['itinerary', 'data', 'result', 'plan']) if (x[k]) return walk(x[k], depth + 1);
    return [];
  };
  return walk(v, 0);
}

/** Thrown when segmented writing fails; carries every raw model reply so the failure can be diagnosed. */
export class SegmentedGenerationError extends Error {
  constructor(message: string, readonly rawReplies: Array<{ label: string; content: string }>) {
    super(message);
    this.name = 'SegmentedGenerationError';
  }
}

/** Same matching rule as the eval's hallucination scorer: case-insensitive substring either way. */
export function nameMatches(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  return !!x && !!y && (x.includes(y) || y.includes(x));
}

/** Max re-searches for ungrounded places per run (bounds Geoapify/Amap cost). */
export const MAX_REGROUND_SEARCHES = 8;
/** Max searched places listed in each segment prompt. */
export const MAX_GROUNDING_LIST = 150;

function groundingList(pois: Poi[]): string {
  return pois
    .slice(0, MAX_GROUNDING_LIST)
    .map(p => {
      const [lng, lat] = (p.location || '').split(',');
      return `- ${p.name} | ${p.type || '?'} | ${lat ?? '?'},${lng ?? '?'}${p.rating ? ` | ★${p.rating}` : ''}`;
    })
    .join('\n');
}

/**
 * Long-trip writer. `messages` holds the whole research transcript (tool
 * calls + results); every segment request shares it as a common prefix, so
 * DeepSeek's context cache serves most of the prompt. Each segment is given
 * the list of places search actually returned (and told to pick from it)
 * plus the names earlier days already used. Each segment gets one repair
 * retry unless recovery is disabled; days are renumbered to their slot.
 *
 * After writing, every place is checked against the searched set; a place
 * that isn't in it is re-searched by name (up to MAX_REGROUND_SEARCHES per
 * run, recorded in the trace like any tool call). A match takes the real
 * coordinates; otherwise the place is kept but marked `unverified`.
 */
async function writeSegmentedItinerary(
  req: PlanningRequest,
  opts: RunAgentOptions,
  ctx: ToolContext,
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  outlineText: string,
  firstStep: number,
  marks: RunMarks,
): Promise<Record<string, any>> {
  const { model = 'deepseek-chat' } = opts;
  let step = firstStep;
  const rawReplies: Array<{ label: string; content: string }> = [];
  const fail = (message: string) => new SegmentedGenerationError(`Segmented generation: ${message}`, rawReplies);
  const jsonCall = async (msgs: OpenAI.Chat.Completions.ChatCompletionMessageParam[], label: string) => {
    const r = await complete(
      opts,
      {
        model,
        messages: msgs,
        response_format: { type: 'json_object' },
        temperature: 0.3,
        max_tokens: MAX_OUTPUT_TOKENS,
      },
      { step, label, segment: label },
    );
    opts.stepTrace?.push({ step: step++, timestamp: new Date().toISOString(), reasoning: label, toolCalls: [], isFinal: false, segment: label });
    const content = r.choices[0]?.message?.content || '';
    rawReplies.push({ label: `${label}${r.choices[0]?.finish_reason === 'length' ? ' [finish_reason=length]' : ''}`, content });
    return content;
  };

  // 1. Outline: use the model's own final message if it is one, else ask for it.
  if (outlineText) rawReplies.push({ label: '(final tool-loop message)', content: outlineText });
  let outline = parseJsonObject(outlineText);
  // The model sometimes writes the whole itinerary anyway; if it parsed and is complete, keep it.
  if (outline && extractSegmentDays(outline).length === req.days) {
    if (opts.stepTrace?.length) opts.stepTrace[opts.stepTrace.length - 1].isFinal = true;
    marks.finalStep = firstStep - 1;
    return regroundPlaces({ ...outline, days: extractSegmentDays(outline) }, req, opts, ctx, step++, '(segmented: re-search ungrounded places)');
  }
  if (!outline || !Array.isArray(outline.dayThemes)) {
    const ask = `Stop calling tools. Reply with ONLY the trip outline JSON (no places yet), one dayThemes entry per day for all ${req.days} days:\n${OUTLINE_SCHEMA_HINT}`;
    outline = parseJsonObject(await jsonCall([...messages, { role: 'user', content: ask }], '(segmented: trip outline)'));
    if (!outline) throw fail('model did not return a valid trip outline');
  }
  const themes: any[] = Array.isArray(outline.dayThemes) ? outline.dayThemes : [];
  const prefix: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    ...messages.filter(m => !(m.role === 'assistant' && !(m as any).tool_calls?.length)),
    { role: 'assistant', content: JSON.stringify(outline) },
  ];
  const searched = groundingList(ctx.allPois());

  // 2. Days, one segment at a time.
  const days: any[] = [];
  const usedNames: string[] = [];
  for (const [from, to] of daySegments(req.days)) {
    const want = to - from + 1;
    const ask = [
      // Constant across segments, so it extends the cached prompt prefix.
      searched
        ? `Places returned by search_places this run (name | type | lat,lng | rating):\n${searched}\nPick every place from this list and copy its name and coordinates exactly. Only if the list has nothing suitable for a slot may you add another place, and then use its real, well-known name.`
        : 'No search results are available; use well-known real places with accurate coordinates.',
      `Now write days ${from}–${to} of ${req.days} in full, following the outline themes for those days.`,
      usedNames.length ? `Earlier days already use these places — do not repeat them: ${usedNames.join(', ')}.` : '',
      `Reply with ONLY {"days": [ ...exactly ${want} day object(s), dayNumber ${from} to ${to}... ]}, each day in this shape:`,
      ITINERARY_SCHEMA_HINT,
    ].filter(Boolean).join('\n');
    let segDays = extractSegmentDays(parseJsonLoose(await jsonCall([...prefix, { role: 'user', content: ask }], `(segmented: days ${from}-${to})`)));
    if (!RECOVERY_DISABLED && segDays.length < want) {
      const retryAsk = `${ask}\nYour previous reply was not valid or was missing days. Return all ${want} day(s) as complete JSON.`;
      const retried = extractSegmentDays(parseJsonLoose(await jsonCall([...prefix, { role: 'user', content: retryAsk }], `(segmented: days ${from}-${to}, retry)`)));
      if (retried.length > segDays.length) segDays = retried;
    }
    if (segDays.length === 0) throw fail(`days ${from}-${to} were not returned as valid JSON`);
    segDays.slice(0, want).forEach((d: any, i: number) => {
      const dayNumber = from + i;
      const theme = themes.find(t => Number(t?.dayNumber) === dayNumber)?.theme;
      days.push({ ...d, dayNumber, theme: d?.theme || theme || '' });
      for (const slot of Array.isArray(d?.slots) ? d.slots : []) {
        for (const p of Array.isArray(slot?.places) ? slot.places : []) if (p?.name) usedNames.push(String(p.name));
      }
    });
  }
  if (opts.stepTrace?.length) opts.stepTrace[opts.stepTrace.length - 1].isFinal = true;
  marks.finalStep = step - 1;

  const { dayThemes: _themes, ...meta } = outline;
  return regroundPlaces({ ...meta, days }, req, opts, ctx, step++, '(segmented: re-search ungrounded places)');

}

export const MAX_HOURS_LOOKUPS = 20;

/** Place details for the final Geoapify stops, to get their opening hours (cached per id; a failure just leaves it unknown). */
async function fillOpeningHours(itinerary: Record<string, any>, ctx: ToolContext) {
  let lookups = 0;
  for (const d of itinerary.days ?? []) {
    for (const s of d.slots ?? []) {
      for (const p of s.places ?? []) {
        const poi = poiFor(p, ctx.allPois());
        if (!poi || poi.openingHours || !poi.id.startsWith('geoapify:') || lookups >= MAX_HOURS_LOOKUPS) continue;
        lookups++;
        try {
          const detail = await ctx.adapter.getPoiDetails(poi.id);
          if (detail?.openingHours) poi.openingHours = detail.openingHours;
          if (detail?.reservation) poi.reservation = detail.reservation;
        } catch {
          // unknown hours: no warning
        }
      }
    }
  }
}

export const MAX_REPAIR_ROUNDS = 2;

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const weekdayOf = (date: string | undefined) => (date ? WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()] : '');

/** The searched places for the repair prompt, with opening hours where the provider gave them. */
function repairCandidates(pois: Poi[]): string {
  return pois
    .slice(0, MAX_GROUNDING_LIST)
    .map(p => {
      const [lng, lat] = (p.location || '').split(',');
      return `- ${p.name} | ${p.type || '?'} | ${lat ?? '?'},${lng ?? '?'}${p.rating ? ` | ★${p.rating}` : ''}${p.openingHours ? ` | ${p.openingHours.slice(0, 120)}` : ''}`;
    })
    .join('\n');
}

/** Step numbers of the plan check (after the agent's own steps, which stay below 100). */
const CHECK_STEP = 100;
const REPAIR_SCHEMA = `{"changes": [
  {"day": number, "remove": "exact stop name"},
  {"day": number, "replace": "exact stop name", "with": PLACE},
  {"day": number, "period": "morning" | "afternoon" | "evening", "add": PLACE}
]}
PLACE = {"name": string, "type": "attraction"|"restaurant"|"hotel"|"shopping"|"cafe"|"nightlife"|"leisure", "estimatedCost": number, "duration": number, "aiNote": string}`;

interface RepairChange {
  day?: number;
  remove?: string;
  replace?: string;
  with?: Record<string, any>;
  add?: Record<string, any>;
  period?: string;
}

/**
 * Applies the model's patch. A replacement or an addition counts only when a
 * search this run returned it (its coordinates and id come from that
 * result, not the model); otherwise the change is skipped. Returns how many
 * changes were applied.
 */
function applyRepair(it: Record<string, any>, changes: RepairChange[], pois: Poi[]): number {
  let applied = 0;
  for (const c of Array.isArray(changes) ? changes : []) {
    const day = (it.days ?? []).find((d: any) => Number(d?.dayNumber) === Number(c?.day));
    if (!day) continue;
    const slots: any[] = day.slots ?? (day.slots = []);
    const find = (name: string) => {
      for (const s of slots) {
        const i = (s.places ?? []).findIndex((p: any) => nameMatches(String(p?.name ?? ''), name));
        if (i >= 0) return { slot: s, i };
      }
      return null;
    };
    const fromSearch = (pl: Record<string, any> | undefined) => {
      const poi = pl?.name ? pois.find(p => nameMatches(p.name, String(pl.name))) : undefined;
      const c2 = poi ? parseLngLat(poi.location) : null;
      if (!poi || !c2) return null;
      return {
        id: `fix-${Math.random().toString(36).slice(2, 8)}`,
        name: poi.name,
        type: normalizePlaceType(pl!.type ?? poi.type),
        coordinates: c2,
        estimatedCost: Number(pl!.estimatedCost) || 0,
        duration: Number(pl!.duration) || 60,
        aiNote: String(pl!.aiNote ?? ''),
        poiId: poi.id,
        ...(poi.openingHours ? { openingHours: poi.openingHours } : {}),
      };
    };
    if (c.remove) {
      const at = find(c.remove);
      if (at) {
        at.slot.places.splice(at.i, 1);
        applied++;
      }
    } else if (c.replace) {
      const at = find(c.replace);
      const next = fromSearch(c.with);
      if (at && next) {
        at.slot.places[at.i] = { ...next, ...(at.slot.places[at.i]?.slotId ? { slotId: at.slot.places[at.i].slotId } : {}) };
        applied++;
      }
    } else if (c.add) {
      const next = fromSearch(c.add);
      const period = ['morning', 'afternoon', 'evening'].includes(String(c.period)) ? String(c.period) : 'afternoon';
      if (next) {
        let slot = slots.find(s => s.period === period);
        if (!slot) slots.push((slot = { period, places: [] }));
        slot.places.push(next);
        applied++;
      }
    }
  }
  return applied;
}

/**
 * The plan check (plan item 24, with the first / last day rules of item 11
 * and the opening hours of item 16): re-search stops no search returned,
 * check every rule, ask the model once for a small patch for what fails,
 * apply it, check again. Stops that still match no search are removed (a
 * made-up place never stays in the plan). Each pass is a `validation`
 * event. With recovery disabled only the annotations happen.
 */
async function checkAndRepair(itinerary: Record<string, any>, req: PlanningRequest, opts: RunAgentOptions, ctx: ToolContext): Promise<Record<string, any>> {
  if (!Array.isArray(itinerary?.days)) return itinerary;
  const trip = req.logistics ? computeTripWindows(req.logistics, req.days) : undefined;
  if (trip) {
    itinerary.dayWindows = trip.windows;
    itinerary.defaultTimes = trip.defaulted;
  }
  if (!isSegmented(req)) await regroundPlaces(itinerary, req, opts, ctx, CHECK_STEP, '(plan check: re-search stops no search returned)');

  // Geoapify's search answers carry no opening hours; its place details do (item 16). Only with dates to check against.
  if (ctx.mapProvider === 'free' && req.startDate) await fillOpeningHours(itinerary, ctx);
  // Hotel rule (follow-up B) only when the request carried logistics (the online form always does; the eval never).
  const lodging = req.logistics ? (req.logistics.lodging?.name ? { name: req.logistics.lodging.name } : null) : undefined;
  const input = { pois: ctx.allPois(), windows: trip?.windows, startDate: req.startDate, budgetCap: req.budget?.max, hotel: req.logistics?.lodging?.coordinates, lodging };
  const check = () => checkPlan(repackTimes(itinerary as any) as any, input);
  let issues: PlanIssue[] = check();
  opts.recorder?.validation({ check: 'plan', issues });

  // Up to MAX_REPAIR_ROUNDS: a first repair can bring in a new problem (seen live: the closed Palace
  // Museum on a Monday was swapped for the National Museum, also closed on Mondays).
  for (let round = 1; round <= MAX_REPAIR_ROUNDS && issues.length > 0 && !RECOVERY_DISABLED; round++) {
    const ask = [
      'Fix these problems in the itinerary below with the smallest changes:',
      ...issues.map(i => `- ${i.detail}`),
      '',
      ...(req.startDate ? [`Dates: ${(itinerary.days ?? []).map((d: any) => `day ${d.dayNumber} = ${weekdayOf(dayDate(req.startDate, d.dayNumber))} ${dayDate(req.startDate, d.dayNumber)}`).join(', ')}.`, ''] : []),
      'Places returned by search_places this run (name | type | lat,lng | rating | opening hours) — use only these for "replace" and "add", and pick ones open on that day:',
      repairCandidates(ctx.allPois()) || '(none)',
      '',
      'Itinerary:',
      JSON.stringify({ days: (itinerary.days ?? []).map((d: any) => ({ dayNumber: d.dayNumber, slots: (d.slots ?? []).map((s: any) => ({ period: s.period, places: (s.places ?? []).map((p: any) => ({ name: p.name, type: p.type, estimatedCost: p.estimatedCost, duration: p.duration })) })) })) }),
      '',
      `Reply with ONLY ${REPAIR_SCHEMA}`,
    ].join('\n');
    const label = `(plan check: repair ${round})`;
    let applied = 0;
    try {
      const r = await complete(
        opts,
        { model: opts.model ?? 'deepseek-chat', messages: [{ role: 'system', content: 'You fix travel itineraries. Reply with JSON only.' }, { role: 'user', content: ask }], response_format: { type: 'json_object' }, temperature: 0.2, max_tokens: 2048 },
        { step: CHECK_STEP + round, label, segment: 'repair' },
      );
      opts.stepTrace?.push({ step: CHECK_STEP + round, timestamp: new Date().toISOString(), reasoning: label, toolCalls: [], isFinal: false, segment: 'repair' });
      const patch = parseJsonObject(r.choices[0]?.message?.content || '');
      applied = applyRepair(itinerary, patch?.changes, ctx.allPois());
    } catch (err) {
      if (err instanceof RunCancelledError) throw err;
      // A failed repair leaves the plan as it was; the remaining rules below still apply.
    }
    // A stop that still matches no search is removed, never kept as a made-up place.
    let removed = 0;
    for (const d of itinerary.days ?? []) {
      for (const s of d.slots ?? []) {
        const before = (s.places ?? []).length;
        s.places = (s.places ?? []).filter((p: any) => poiFor(p, ctx.allPois()) || isGivenHotel(p, lodging));
        removed += before - s.places.length;
      }
    }
    issues = check();
    opts.recorder?.validation({ check: 'plan_after_repair', round, changesApplied: applied, unverifiedRemoved: removed, issues });
  }
  // Whatever the repair did, no hotel the traveller did not give stays in the plan (and so no hotel cost).
  const hotelsRemoved = removeUngivenHotels(itinerary, lodging);
  if (hotelsRemoved) {
    opts.recorder?.validation({ check: 'hotel_not_given', removed: hotelsRemoved });
    issues = check();
  }
  const timed = repackTimes(itinerary as any) as any;
  annotateHours(timed, ctx.allPois(), req.startDate);
  // Keep the annotations; the server re-packs times again when structuring.
  for (const d of timed.days ?? []) {
    const orig = (itinerary.days ?? []).find((x: any) => x.dayNumber === d.dayNumber);
    if (!orig) continue;
    orig.slots = d.slots.map((s: any) => ({ ...s, places: s.places.map(({ start: _s, end: _e, travelFromPrev: _t, ...p }: any) => p) }));
  }
  return itinerary;
}

/**
 * Grounding check + re-search: every stop no search returned this run is
 * searched by name (up to MAX_REGROUND_SEARCHES per call, logged like any
 * tool call under its own step); a hit takes the real coordinates and poi
 * id, a miss is marked `unverified`. Used by the long-trip writer and by the
 * plan check for short trips. Mutates and returns `itinerary`.
 */
async function regroundPlaces(
  itinerary: Record<string, any>,
  req: PlanningRequest,
  opts: RunAgentOptions,
  ctx: ToolContext,
  stepNo: number,
  label: string,
): Promise<Record<string, any>> {
  const places: any[] = (itinerary.days ?? []).flatMap((d: any) => (d?.slots ?? []).flatMap((s: any) => s?.places ?? []));
  let searches = 0;
  const record: AgentStepRecord = { step: stepNo, timestamp: new Date().toISOString(), reasoning: label, toolCalls: [], isFinal: false, segment: 'reground' };
  const meta: StepMeta = { step: record.step, label: record.reasoning, segment: 'reground' };
  for (const p of places) {
    if (!p?.name) continue;
    const known = () => ctx.allPois().find(poi => nameMatches(poi.name, String(p.name)));
    const already = known();
    if (already) {
      if (!p.poiId) p.poiId = already.id;
      // The position comes from the search result, not from the model's copy of it.
      const [lng0, lat0] = (already.location || '').split(',').map(Number);
      if (Number.isFinite(lat0) && Number.isFinite(lng0)) p.coordinates = { lat: lat0, lng: lng0 };
      continue;
    }
    if (searches >= MAX_REGROUND_SEARCHES) {
      p.unverified = true;
      continue;
    }
    searches++;
    const args = { keywords: String(p.name), region: req.destination, limit: 5 };
    let result: unknown;
    try {
      result = await execTool(opts, ctx, { id: `reground-${stepNo}-${searches}`, name: 'search_places', args }, meta);
    } catch (err: any) {
      if (err instanceof RunCancelledError) throw err;
      result = { error: err?.message ?? String(err) };
    }
    const ok = !(result && typeof result === 'object' && 'error' in (result as any));
    const resultSummary = summariseToolResult('search_places', args, result);
    opts.trace?.push({ step: record.step, name: 'search_places', args, ok, resultSummary });
    record.toolCalls.push({ name: 'search_places', args, ok, resultSummary });
    const hit = known();
    const [lng, lat] = (hit?.location || '').split(',').map(Number);
    if (hit && Number.isFinite(lat) && Number.isFinite(lng)) {
      p.coordinates = { lat, lng };
      p.poiId = hit.id;
      delete p.unverified;
    } else {
      p.unverified = true;
    }
  }
  if (record.toolCalls.length) opts.stepTrace?.push(record);
  return itinerary;
}

/** `stayArea` (one sentence, follow-up B) only when the hotel is "not booked yet"; dropped otherwise. */
export function keepStayArea(itinerary: Record<string, any>, req: Pick<PlanningRequest, 'logistics'>) {
  if (!itinerary || typeof itinerary !== 'object') return;
  const want = req.logistics?.lodgingStatus === 'not_booked' && !req.logistics.lodging?.name;
  const text = typeof itinerary.stayArea === 'string' ? itinerary.stayArea.trim().slice(0, 200) : '';
  if (want && text) itinerary.stayArea = text;
  else delete itinerary.stayArea;
}

/**
 * Ratings come only from a map service (plan follow-up A): a stop keeps a
 * rating when the search result it matches (by poi id, else by name)
 * carried one, tagged with that provider; anything the model wrote is
 * dropped. Amap returns ratings; Geoapify / OSM do not, and Google's would
 * be the Enterprise tier, so international stops normally show none.
 * Mutates and returns `itinerary`.
 */
export function groundRatings<T>(itinerary: T, pois: Array<{ id: string; name: string; rating?: number }>, provider: 'amap' | 'google' | 'free'): T {
  for (const day of (itinerary as any)?.days ?? []) {
    for (const slot of day?.slots ?? []) {
      for (const place of slot?.places ?? []) {
        if (!place || typeof place !== 'object') continue;
        const poi = (place.poiId && pois.find(p => p.id === place.poiId)) || pois.find(p => nameMatches(p.name, String(place.name ?? '')));
        const r = Number(poi?.rating);
        if (poi && Number.isFinite(r) && r > 0) {
          place.rating = r;
          place.ratingSource = provider;
        } else {
          delete place.rating;
          delete place.ratingSource;
        }
      }
    }
  }
  return itinerary;
}

/**
 * Keeps a place's `imageUrl` only if it is a photoUrl a tool actually
 * returned this run; anything else is model-invented (confirmed live: a
 * Sensō-ji card got an unrelated Unsplash portrait) and is blanked so the
 * UI shows no image instead of a wrong one. Same for `externalUrl` (the
 * "View details" link, plan item 45): kept only when a tool returned that
 * exact link (the map tools return none today; the model used to make up
 * search links). Mutates and returns `itinerary`.
 */
export function sanitizeImageUrls<T>(itinerary: T, ctx: Pick<ToolContext, 'servedPhotoUrls'> & { servedLinks?: Set<string> }): T {
  const days = (itinerary as any)?.days;
  if (!Array.isArray(days)) return itinerary;
  const links = ctx.servedLinks ?? new Set<string>();
  for (const day of days) {
    for (const slot of Array.isArray(day?.slots) ? day.slots : []) {
      for (const place of Array.isArray(slot?.places) ? slot.places : []) {
        if (!place || typeof place !== 'object') continue;
        if (place.imageUrl && !ctx.servedPhotoUrls.has(place.imageUrl)) place.imageUrl = '';
        // Only the app's seven types (models sometimes copy a provider type such as "ramen_restaurant").
        place.type = normalizePlaceType(place.type);
        if (place.externalUrl && !links.has(place.externalUrl)) delete place.externalUrl;
      }
    }
  }
  return itinerary;
}

export function buildUserPrompt(req: PlanningRequest): string {
  const lines: string[] = [
    `Plan a trip with the following parameters:`,
    `- Destination: ${req.destination}`,
    `- Duration: ${req.days} days`,
    `- Group: ${req.people} people${req.groupType ? ` (${req.groupType})` : ''}`,
    `- Vibes / Preferences: ${(req.preferences ?? []).join(', ') || 'none specified'}`,
  ];
  if (req.language && LANGUAGE_LINE[req.language]) {
    lines.push(`- Language: ${LANGUAGE_LINE[req.language]}`);
  }
  if (req.budget) {
    lines.push(`- Budget: ¥${req.budget.min}–${req.budget.max} per person per day`);
  }
  if (req.specialNeeds && req.specialNeeds.length > 0) {
    lines.push(`- Special needs: ${req.specialNeeds.join(', ')}`);
  }
  if (req.startDate && req.endDate) {
    lines.push(`- Travel window: ${req.startDate} to ${req.endDate}`);
  }
  if (req.clarifications && Object.keys(req.clarifications).length > 0) {
    lines.push(`- User clarifications: ${JSON.stringify(req.clarifications)}`);
  }
  if (req.memoryContext) {
    lines.push('', req.memoryContext);
  }
  if (req.userCandidates?.length) {
    lines.push('', userCandidatesBlock(req.userCandidates));
  }
  if (req.logistics) {
    lines.push('', 'Arrival, departure and hotel (follow these when placing stops on the first and last day):');
    for (const l of computeTripWindows(req.logistics, req.days).promptLines) lines.push(`- ${l}`);
  }
  if (isSegmented(req)) {
    lines.push(
      '',
      `This is a long trip (${req.days} days), so the itinerary is written in parts. Use the tools to gather real POI data for ALL ${req.days} days first.`,
      'When you are done with tools, do NOT write the full itinerary. Reply with ONLY this outline JSON (no places yet):',
      OUTLINE_SCHEMA_HINT,
      `You will then be asked for the days in batches of ${SEGMENT_DAYS}, each using this place schema:`,
      ITINERARY_SCHEMA_HINT,
    );
    return lines.join('\n');
  }
  lines.push('', 'Use the tools to gather real POI data, then produce the final itinerary.');
  lines.push(ITINERARY_SCHEMA_HINT);
  return lines.join('\n');
}

function stripJsonFences(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('```')) {
    return trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();
  }
  return trimmed;
}

/**
 * Runs the planning agent. Identical to the core loop; the wrapper only
 * flushes the opt-in `opts.pois` side channel when the run ends.
 */
export async function generateItinerary(req: PlanningRequest, opts: RunAgentOptions): Promise<unknown> {
  let ctxRef: ToolContext | null = null;
  const rec = opts.recorder;
  const detach = cancelOnAbort(rec, opts.signal);
  const marks: RunMarks = {};
  try {
    let itinerary = await generateItineraryCore(req, opts, marks, ctx => {
      ctxRef = ctx;
    });
    // Plan check inside the run (plan item 24): re-search, check the rules, one repair, re-check.
    if (ctxRef && opts.planCheck !== false) itinerary = await checkAndRepair(itinerary as Record<string, any>, req, opts, ctxRef);
    if (req.userCandidates?.length) markFromUser(itinerary, req.userCandidates);
    keepStayArea(itinerary as Record<string, any>, req);
    if (ctxRef) groundRatings(itinerary, (ctxRef as ToolContext).allPois(), (ctxRef as ToolContext).mapProvider);
    rec?.final({ finalStep: marks.finalStep ?? null, itinerary });
    void rec?.finish('ok');
    return itinerary;
  } catch (err) {
    const cancelled = err instanceof RunCancelledError || !!opts.signal?.aborted;
    rec?.error(err);
    void rec?.finish(cancelled ? 'cancelled' : 'error');
    if (cancelled && !(err instanceof RunCancelledError)) throw new RunCancelledError();
    throw err;
  } finally {
    detach();
    if (opts.pois && ctxRef) {
      const seen = new Set(opts.pois.map(p => p.id));
      for (const p of (ctxRef as ToolContext).allPois()) if (!seen.has(p.id)) opts.pois.push(p);
    }
  }
}
