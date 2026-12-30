/**
 * Tool pipeline (optimization plan items 2, 25, 26). Every tool call goes
 * through the same steps:
 *
 *   before   known tool? → enabled in this run config? → arguments match the
 *            schema? → in-run memo hit? → before-hooks (budget / rate limits,
 *            item 9, plug in here) — any of these can answer with a
 *            structured error instead of running the tool
 *   execute  with the tool's whole-call timeout and pipeline-level retries
 *            (the HTTP layer keeps its own per-request retries and the
 *            clients their provider fallback chain; http.ts also refuses any
 *            host the registry does not list)
 *   after    clean third-party text, compress an oversized result, work out
 *            the source; the event log records these in the result's meta
 *
 * A failure is returned to the model as { error, code, retryable, hint },
 * never thrown — unless recovery is disabled (DISABLE_ERROR_RECOVERY=true),
 * which keeps the old "a tool exception aborts the run" behaviour for the
 * recovery ablation.
 */
import type { RunConfig } from '../events/types';
import { compressResult, sanitizeExternalText } from './sanitize';
import { mayStoreSource, toolSpec, type ToolSpec } from './registry';
import { enabledTools } from '../config';

export type ToolErrorCode = 'unknown_tool' | 'tool_disabled' | 'invalid_args' | 'timeout' | 'failed' | 'budget_exceeded';

export interface ToolError {
  error: string;
  code: ToolErrorCode;
  /** Whether calling again (same or adjusted arguments) can help. */
  retryable: boolean;
  /** What the model should do instead. */
  hint: string;
}

export interface ToolResultMeta {
  tool: string;
  /** Who answered: amap / geoapify / osm / mapbox / wikivoyage, or null for an error. */
  source: string | null;
  attempts: number;
  memoHit: boolean;
  compressed: null | { fromChars: number; toChars: number };
  /** Instruction-like sentences removed from third-party text. */
  injectionRemoved: number;
  errorCode?: ToolErrorCode;
  durationMs: number;
}

export interface ToolCall {
  name: string;
  args: Record<string, any>;
  spec: ToolSpec;
  config: RunConfig;
}

/** Runs before the tool; return a ToolError to stop the call (e.g. budget exhausted). */
export type BeforeHook = (call: ToolCall) => ToolError | null | undefined | Promise<ToolError | null | undefined>;

/** What the pipeline needs from the per-run context (ToolContext implements it). */
export interface PipelineContext {
  readonly provider: string;
  config: RunConfig;
  /** Tools this run may call; default: the plugins active in `config` (server/config.ts). */
  enabledTools?: Set<string>;
  beforeHooks: BeforeHook[];
  memo: Map<string, { at: number; value: unknown; source: string | null }>;
  /** Meta of the most recent call, for the event log (calls in a run are sequential). */
  lastToolMeta: ToolResultMeta | null;
}

export function toolError(code: ToolErrorCode, error: string, hint: string, retryable = false): ToolError {
  return { error, code, retryable, hint };
}

/** Checks `args` against the tool's JSON schema (required keys, primitive types). Numbers given as numeric strings pass. */
export function validateArgs(spec: ToolSpec, args: Record<string, any>): string | null {
  const params = (spec.definition as any).function?.parameters ?? {};
  const props: Record<string, { type?: string }> = params.properties ?? {};
  for (const key of params.required ?? []) {
    const v = args[key];
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) return `missing required argument "${key}"`;
  }
  for (const [key, v] of Object.entries(args)) {
    const type = props[key]?.type;
    if (v === undefined || v === null || !type) continue;
    if (type === 'string' && typeof v !== 'string' && typeof v !== 'number') return `"${key}" must be a string`;
    if (type === 'number' && !(typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))))) return `"${key}" must be a number`;
  }
  return null;
}

/** Which provider answered, from the result itself. */
export function sourceOf(name: string, result: unknown, provider: string): string | null {
  const r = result as any;
  if (!r || typeof r !== 'object' || 'error' in r) return null;
  if (name === 'get_destination_context') return r.source ?? 'wikivoyage';
  if (provider === 'amap') return 'amap';
  if (provider === 'google') return 'google';
  const ids: string[] = name === 'search_places' ? (r.results ?? []).map((p: any) => String(p?.id ?? '')) : name === 'get_poi_details' ? [String(r.id ?? '')] : [];
  if (name === 'calculate_distance') return r.estimated ? 'straight-line estimate' : 'routing';
  const kinds = new Set(ids.map(id => (id.startsWith('google:') ? 'google' : id.startsWith('geoapify:') ? 'geoapify' : id.startsWith('osm:') ? 'osm' : 'mapbox')));
  return kinds.size ? [...kinds].sort().join('+') : null;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`timed out after ${ms} ms`), { code: 'timeout' })), ms);
    }),
  ]);
}

const memoKey = (provider: string, name: string, args: Record<string, any>) =>
  JSON.stringify([provider, name, Object.keys(args).sort().map(k => [k, args[k]])]);

export async function runToolPipeline(
  ctx: PipelineContext,
  name: string,
  args: Record<string, any>,
  execute: () => Promise<unknown>,
  opts: { recoveryDisabled?: boolean; now?: () => number } = {},
): Promise<unknown> {
  const now = opts.now ?? Date.now;
  const started = now();
  const meta: ToolResultMeta = { tool: name, source: null, attempts: 0, memoHit: false, compressed: null, injectionRemoved: 0, durationMs: 0 };
  const done = (result: unknown) => {
    meta.durationMs = now() - started;
    if (result && typeof result === 'object' && 'code' in (result as any) && 'error' in (result as any)) meta.errorCode = (result as ToolError).code;
    ctx.lastToolMeta = meta;
    return result;
  };

  // ---- before ----
  const spec = toolSpec(name);
  if (!spec) return done(toolError('unknown_tool', `Unknown tool: ${name}`, 'Use only the tools listed in the request.'));
  if (!(ctx.enabledTools ?? enabledTools(ctx.config)).has(name)) {
    return done(toolError('tool_disabled', `${name} is not available in this configuration.`, 'Continue without this tool.'));
  }
  const invalid = validateArgs(spec, args);
  if (invalid) return done(toolError('invalid_args', `Invalid arguments for ${name}: ${invalid}.`, 'Call it again with arguments that match the tool schema.', true));

  const key = memoKey(ctx.provider, name, args);
  const memo = spec.memoTtlMs !== null ? ctx.memo.get(key) : undefined;
  if (memo && now() - memo.at <= (spec.memoTtlMs ?? 0)) {
    meta.memoHit = true;
    meta.source = memo.source;
    return done(memo.value);
  }

  for (const hook of ctx.beforeHooks) {
    const stop = await hook({ name, args, spec, config: ctx.config });
    if (stop) return done(stop);
  }

  // ---- execute ----
  let result: unknown;
  for (let attempt = 0; ; attempt++) {
    meta.attempts = attempt + 1;
    try {
      result = await withTimeout(execute(), spec.timeoutMs);
      break;
    } catch (err: any) {
      if (attempt < spec.retries) continue;
      if (opts.recoveryDisabled) throw err;
      const timedOut = err?.code === 'timeout';
      result = toolError(
        timedOut ? 'timeout' : 'failed',
        `${name} ${timedOut ? 'timed out' : 'failed'}: ${err?.message ?? String(err)}`,
        name === 'search_places'
          ? 'Try other keywords once; if it still fails, plan this stop from general knowledge and keep going.'
          : 'Continue planning without this result.',
        !timedOut,
      );
      return done(result);
    }
  }

  // ---- after ----
  if (spec.externalText) {
    const s = sanitizeExternalText(result);
    result = s.result;
    meta.injectionRemoved = s.removed;
  }
  const c = compressResult(result, spec.maxResultChars);
  result = c.result;
  meta.compressed = c.compressed;
  meta.source = sourceOf(name, result, ctx.provider);

  const ok = !(result && typeof result === 'object' && 'error' in (result as any));
  if (ok && spec.memoTtlMs !== null && mayStoreSource(meta.source)) ctx.memo.set(key, { at: now(), value: result, source: meta.source });
  return done(result);
}

/** Per-request tool-call budget, as a tool-pipeline before-hook. */
export function toolCallBudgetHook(maxCalls: number): BeforeHook {
  let used = 0;
  return () => {
    if (maxCalls <= 0) return null;
    if (used >= maxCalls) {
      return {
        error: `Tool budget for this plan used up (${maxCalls} calls).`,
        code: 'budget_exceeded',
        retryable: false,
        hint: 'Stop calling tools and write the final itinerary now with what you have.',
      };
    }
    used++;
    return null;
  };
}
