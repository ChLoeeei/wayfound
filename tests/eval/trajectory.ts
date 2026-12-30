/**
 * Trajectory-level metrics (optimization plan item 22): how a run got to its
 * itinerary, computed from its event log (server/events/). Pure function of
 * the events, so it works the same on a live eval run, a stored run read back
 * from Supabase, or a replay.
 *
 * Not part of the frozen reward (scoring.ts computeReward): these describe
 * behaviour — wasted calls, error recovery, budget stops, cost and latency —
 * for comparing setups side by side.
 */
import type { AgentEvent } from '../../server/events';

export interface TrajectoryMetrics {
  /** Model completions, including segment writing and repair retries. */
  modelCalls: number;
  toolCalls: number;
  toolErrors: number;
  /** Calls whose tool and arguments repeat an earlier call in the run (wasted unless the first failed). */
  duplicateCalls: number;
  /** Tool errors followed later by a successful call of the same tool. */
  recoveredErrors: number;
  /** Errors because a POI id was not one search returned. */
  invalidPoiRefs: number;
  /** Calls answered from the in-run memo (tool pipeline). */
  memoHits: number;
  /** Results trimmed to fit the size budget. */
  compressedResults: number;
  /** Instruction-like sentences removed from third-party text. */
  injectionRemoved: number;
  /** Per-request budget stops: prompt-token cap reached, or tool calls refused for budget. */
  budgetStops: number;
  /** Completions cut off at the output limit (finish_reason = length). */
  truncatedReplies: number;
  /** The non-JSON repair retry ran. */
  repairRetry: boolean;
  /**
   * The tool loop did not end on its own: it reached the step cap (answer
   * forced after the loop, or — with the step dashboard — given on the last,
   * tool-less step) or the token budget. Older logs without the step_cap
   * marker count when every main-loop step called tools.
   */
  forcedFinal: boolean;
  /** Main-loop model steps (not segment writing, not repair retries). */
  steps: number;
  /** Tool calls per model step that called tools. */
  toolsPerStep: number;
  promptTokens: number;
  cachedPromptTokens: number;
  /** cachedPromptTokens / promptTokens. */
  cacheHitRate: number;
  completionTokens: number;
  /** Time spent waiting for the model / for tools, and first-to-last event. */
  modelMs: number;
  toolMs: number;
  wallMs: number;
  /** Who answered the tool calls (amap, geoapify, osm, wikivoyage, …), with counts. */
  sources: Record<string, number>;
}

/** Which map provider each tool-result source belongs to (Wikivoyage belongs to none). */
const SOURCE_PROVIDER: Record<string, string> = {
  amap: 'amap',
  geoapify: 'free',
  osm: 'free',
  mapbox: 'free',
  routing: '', // calculate_distance: the provider is the run's own
  'straight-line estimate': '',
  google: 'google',
};

/**
 * The map providers whose results a run used (from tool-result sources;
 * "geoapify+osm" counts for each part). One trip should use one provider.
 */
export function mapProvidersUsed(sources: Record<string, number>): string[] {
  const out = new Set<string>();
  for (const key of Object.keys(sources)) {
    for (const part of key.split('+')) {
      const p = SOURCE_PROVIDER[part];
      if (p) out.add(p);
    }
  }
  return [...out].sort();
}

const canonical = (v: any): any =>
  Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;

export function trajectoryFromEvents(events: AgentEvent[]): TrajectoryMetrics {
  const ev = [...events].sort((a, b) => a.seq - b.seq);
  const responses = ev.filter(e => e.type === 'model_response');
  const calls = ev.filter(e => e.type === 'tool_call');
  const results = new Map(ev.filter(e => e.type === 'tool_result' && e.toolCallId).map(e => [e.toolCallId!, e]));

  const seen = new Map<string, boolean>(); // call signature -> an earlier call with it succeeded
  let duplicateCalls = 0;
  let toolErrors = 0;
  let recoveredErrors = 0;
  let invalidPoiRefs = 0;
  let memoHits = 0;
  let compressedResults = 0;
  let injectionRemoved = 0;
  let budgetRefusals = 0;
  let toolMs = 0;
  const failedTools = new Map<string, number>(); // tool -> errors not yet recovered
  const sources: Record<string, number> = {};
  const perStep = new Map<number, number>();

  for (const c of calls) {
    const name = String(c.payload.name);
    const args = c.payload.argsJson ? JSON.parse(c.payload.argsJson) : c.payload.args;
    const sig = JSON.stringify([name, canonical(args)]);
    if (seen.get(sig)) duplicateCalls++;
    const step = c.payload.meta?.step;
    if (typeof step === 'number') perStep.set(step, (perStep.get(step) ?? 0) + 1);

    const r = c.toolCallId ? results.get(c.toolCallId) : undefined;
    if (!r) continue;
    toolMs += r.durationMs ?? 0;
    const meta = r.payload.meta ?? {};
    if (meta.memoHit) memoHits++;
    if (meta.compressed) compressedResults++;
    injectionRemoved += Number(meta.injectionRemoved ?? 0);
    if (meta.source) sources[meta.source] = (sources[meta.source] ?? 0) + 1;
    const content = r.payload.contentJson !== undefined ? JSON.parse(r.payload.contentJson) : r.payload.content;
    if (r.payload.ok) {
      seen.set(sig, true);
      if (failedTools.get(name)) {
        recoveredErrors += failedTools.get(name)!;
        failedTools.set(name, 0);
      }
    } else {
      if (!seen.has(sig)) seen.set(sig, false);
      toolErrors++;
      failedTools.set(name, (failedTools.get(name) ?? 0) + 1);
      const msg = String(content?.error ?? '');
      if (/unknown poi id/i.test(msg)) invalidPoiRefs++;
      if (content?.code === 'budget_exceeded') budgetRefusals++;
    }
  }

  const promptTokens = responses.reduce((n, e) => n + (e.promptTokens ?? 0), 0);
  const cachedPromptTokens = responses.reduce((n, e) => n + (e.cachedPromptTokens ?? 0), 0);
  const tokenStops = ev.filter(e => e.type === 'validation' && e.payload.check === 'run_budget').length;
  const loopSteps = responses.filter(e => !e.payload.meta?.segment && !e.payload.meta?.hidden && !/forced final answer/.test(String(e.payload.meta?.label ?? '')));
  const maxSteps = Number(ev.find(e => e.type === 'user_input')?.payload.maxSteps ?? 8);
  const callsIn = (e: AgentEvent) => {
    const m = e.payload.messageJson ? JSON.parse(e.payload.messageJson) : e.payload.message;
    return m?.tool_calls?.length ?? 0;
  };
  const stepCap =
    ev.some(e => e.type === 'validation' && e.payload.check === 'step_cap') ||
    responses.some(e => /forced final answer/.test(String(e.payload.meta?.label ?? ''))) ||
    (loopSteps.length >= maxSteps && loopSteps.slice(0, maxSteps).every(e => callsIn(e) > 0));
  const steps = [...perStep.values()];
  const times = ev.map(e => Date.parse(e.at)).filter(Number.isFinite);

  return {
    modelCalls: responses.length,
    toolCalls: calls.length,
    toolErrors,
    duplicateCalls,
    recoveredErrors,
    invalidPoiRefs,
    memoHits,
    compressedResults,
    injectionRemoved,
    budgetStops: tokenStops + (budgetRefusals > 0 ? 1 : 0),
    truncatedReplies: responses.filter(e => e.payload.finishReason === 'length').length,
    repairRetry: responses.some(e => e.payload.meta?.hidden),
    forcedFinal: stepCap || tokenStops > 0,
    steps: loopSteps.length,
    toolsPerStep: steps.length ? steps.reduce((a, b) => a + b, 0) / steps.length : 0,
    promptTokens,
    cachedPromptTokens,
    cacheHitRate: promptTokens ? cachedPromptTokens / promptTokens : 0,
    completionTokens: responses.reduce((n, e) => n + (e.completionTokens ?? 0), 0),
    modelMs: responses.reduce((n, e) => n + (e.durationMs ?? 0), 0),
    toolMs,
    wallMs: times.length ? Math.max(...times) - Math.min(...times) : 0,
    sources,
  };
}

const NUMERIC: Array<keyof TrajectoryMetrics> = [
  'modelCalls',
  'toolCalls',
  'toolErrors',
  'duplicateCalls',
  'recoveredErrors',
  'invalidPoiRefs',
  'memoHits',
  'compressedResults',
  'injectionRemoved',
  'budgetStops',
  'steps',
  'truncatedReplies',
  'toolsPerStep',
  'promptTokens',
  'cacheHitRate',
  'completionTokens',
  'modelMs',
  'toolMs',
  'wallMs',
];

/** Means over runs, plus the share of runs with a repair retry / forced final answer. */
export function summarizeTrajectories(ts: TrajectoryMetrics[]) {
  if (ts.length === 0) return null;
  const mean = (k: keyof TrajectoryMetrics) => ts.reduce((n, t) => n + Number(t[k]), 0) / ts.length;
  return {
    runs: ts.length,
    ...Object.fromEntries(NUMERIC.map(k => [k, mean(k)])),
    repairRetryRate: ts.filter(t => t.repairRetry).length / ts.length,
    forcedFinalRate: ts.filter(t => t.forcedFinal).length / ts.length,
  } as Record<string, number>;
}
