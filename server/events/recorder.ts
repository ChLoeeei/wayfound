/**
 * RunRecorder — writes one run's event log (optimization plan items 1 and 8).
 *
 * The agent loops call it at each point the model or a tool is involved:
 *
 *   complete()      wraps client.chat.completions.create: model_request
 *                   (exact messages + params) then model_response (message,
 *                   finish reason, tokens, duration)
 *   toolCall()      before a tool runs
 *   toolResult()    the result the model will be shown; returns false when
 *                   the call was cancelled meanwhile, and the caller must then
 *                   drop the result instead of feeding it to the model
 *   cancelPending() marks every call still waiting as tool_cancelled
 *
 * model_request stores each distinct message once: the payload lists message
 * hashes in order and carries only the messages this run has not logged yet,
 * so a long tool transcript is not copied into every request. replay.ts
 * rebuilds the exact request bodies from that.
 *
 * Anything that must come back byte-for-byte (messages, tool schemas,
 * request params, tool arguments) is stored as a JSON *string*: Postgres
 * jsonb re-orders object keys (shorter keys first), which would change the
 * bytes the model was sent and break replay and DeepSeek's prefix cache.
 *
 * Events are buffered and handed to the sink in order on a promise chain;
 * a sink failure is logged and never reaches the agent.
 */
import { createHash, randomUUID } from 'node:crypto';
import type OpenAI from 'openai';
import type { AgentEvent, EventSink, EventType, RunConfig, RunInfo, RunKind, RunStatus, StepMeta } from './types';

export const DEFAULT_RETENTION_DAYS = 30;

type ChatParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;
type ChatResponse = OpenAI.Chat.Completions.ChatCompletion;

export function hashJson(v: unknown): string {
  return createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 24);
}

/** Thrown when a run is cancelled (opts.signal aborted) between steps or while a tool ran. */
export class RunCancelledError extends Error {
  constructor(message = 'run cancelled') {
    super(message);
    this.name = 'RunCancelledError';
  }
}

/** Tool results that are not map-provider content (kept in full even in a redacted run). */
const NOT_MAP_CONTENT = new Set(['get_destination_context']);

/**
 * What a redacted run keeps of a map result: Google's terms allow storing
 * place ids only. A hash lets two runs be compared without the content.
 */
export function redactMapContent(content: unknown): { redacted: 'map-provider-content'; placeIds: string[]; sha256: string } {
  const ids = new Set<string>();
  const walk = (v: any) => {
    if (typeof v === 'string' && /^google:[A-Za-z0-9_-]+$/.test(v)) ids.add(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(content);
  return { redacted: 'map-provider-content', placeIds: [...ids], sha256: createHash('sha256').update(JSON.stringify(content ?? null)).digest('hex') };
}

export interface RecorderInit {
  /**
   * Keep only place ids (and a hash) of map-provider results — tool
   * results, the tool messages sent back to the model, and the final
   * itinerary. Set for Google trips (plan item 41: Google content may not
   * be stored). Such runs cannot be replayed.
   */
  redactMapContent?: boolean;
  kind: RunKind;
  config?: RunConfig;
  runId?: string;
  userId?: string | null;
  destination?: string | null;
  parentRunId?: string | null;
  /** null keeps the run (eval material); default DEFAULT_RETENTION_DAYS. */
  retentionDays?: number | null;
}

export class RunRecorder {
  readonly runId: string;
  readonly info: RunInfo;
  private seq = 0;
  private buffer: AgentEvent[] = [];
  private chain: Promise<void> = Promise.resolve();
  private flushScheduled = false;
  private loggedHashes = new Set<string>();
  private pending = new Map<string, { name: string }>();
  private cancelled = new Set<string>();
  private usedCallIds = new Set<string>();
  /** Tool name per logged id and per the model's own call id (to tell map results from others when redacting). */
  private callNames = new Map<string, string>();
  private readonly redact: boolean;
  private finished = false;
  /** In-memory copy of everything emitted, in order (tests, the eval, trace derivation without a read-back). */
  readonly events: AgentEvent[] = [];

  constructor(private readonly sink: EventSink, init: RecorderInit) {
    this.runId = init.runId ?? randomUUID();
    this.redact = !!init.redactMapContent;
    const now = new Date();
    const days = init.retentionDays === undefined ? DEFAULT_RETENTION_DAYS : init.retentionDays;
    this.info = {
      id: this.runId,
      kind: init.kind,
      config: init.config ?? 'online',
      userId: init.userId ?? null,
      destination: init.destination ?? null,
      parentRunId: init.parentRunId ?? null,
      createdAt: now.toISOString(),
      expiresAt: days === null ? null : new Date(now.getTime() + days * 86_400_000).toISOString(),
    };
    this.enqueue(() => this.sink.startRun(this.info));
  }

  /** Tool calls that have neither a result nor a cancellation yet. */
  pendingCallIds(): string[] {
    return [...this.pending.keys()];
  }

  emit(type: EventType, payload: Record<string, any>, extra: Partial<Omit<AgentEvent, 'seq' | 'type' | 'payload'>> = {}): AgentEvent {
    const ev: AgentEvent = { seq: this.seq++, type, at: extra.at ?? new Date().toISOString(), payload, ...extra };
    this.events.push(ev);
    this.buffer.push(ev);
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      setTimeout(() => this.flushBuffer(), 0);
    }
    return ev;
  }

  input(payload: Record<string, any>) {
    this.emit('user_input', payload);
  }

  /** One model completion, logged as model_request + model_response. */
  async complete(client: OpenAI, params: ChatParams, meta: StepMeta, signal?: AbortSignal): Promise<ChatResponse> {
    if (signal?.aborted) throw new RunCancelledError();
    const { messages, tools, ...rest } = params;
    const messageRefs: string[] = [];
    const newMessages: Record<string, unknown> = {};
    for (const m of messages) {
      const h = hashJson(m);
      messageRefs.push(h);
      if (!this.loggedHashes.has(h)) {
        this.loggedHashes.add(h);
        newMessages[h] = JSON.stringify(this.redactMessage(m));
      }
    }
    let toolsRef: string | undefined;
    let newTools: unknown;
    if (tools) {
      toolsRef = hashJson(tools);
      if (!this.loggedHashes.has(toolsRef)) {
        this.loggedHashes.add(toolsRef);
        newTools = JSON.stringify(tools);
      }
    }
    this.emit('model_request', { meta, params: rest, paramsJson: JSON.stringify(rest), bodyKeys: Object.keys(params), messageRefs, newMessages, ...(toolsRef ? { toolsRef } : {}), ...(newTools ? { newTools } : {}) });
    const started = Date.now();
    let response: ChatResponse;
    try {
      response = (await (client.chat.completions.create as any)(params, signal ? { signal } : undefined)) as ChatResponse;
    } catch (err: any) {
      this.emit('error', { where: 'model', meta, message: err?.message ?? String(err) }, { durationMs: Date.now() - started });
      if (signal?.aborted) throw new RunCancelledError();
      throw err;
    }
    const choice = response.choices?.[0];
    const message = this.redact ? this.redactAssistant(choice?.message ?? null) : (choice?.message ?? null);
    this.emit(
      'model_response',
      // messageJson: exact bytes (the model's message is sent back in the next request; jsonb would re-order it).
      { meta, message, messageJson: JSON.stringify(message), finishReason: choice?.finish_reason ?? null, model: (response as any).model ?? params.model },
      {
        promptTokens: response.usage?.prompt_tokens,
        cachedPromptTokens: (response.usage as any)?.prompt_cache_hit_tokens,
        completionTokens: response.usage?.completion_tokens,
        durationMs: Date.now() - started,
      },
    );
    return response;
  }

  /**
   * Logs a tool call and returns the id it is logged under — the model's own
   * call id, or `<id>~2`, `~3`… when that id was already used in this run
   * (models do reuse ids across steps; the log needs them unique). Pass the
   * returned id to toolResult.
   */
  toolCall(id: string, name: string, args: Record<string, any>, meta: StepMeta, rawArguments?: string): string {
    let key = id;
    for (let n = 2; this.usedCallIds.has(key); n++) key = `${id}~${n}`;
    this.usedCallIds.add(key);
    this.pending.set(key, { name });
    this.callNames.set(key, name);
    this.callNames.set(id, name);
    this.emit('tool_call', { meta, name, args, argsJson: JSON.stringify(args), ...(key !== id ? { modelCallId: id } : {}), ...(rawArguments !== undefined ? { rawArguments } : {}) }, { toolCallId: key });
    return key;
  }

  /**
   * Logs the result the model is about to see. Returns false — and logs
   * nothing — when the call was cancelled first: the caller must discard
   * the result (item 8, a late result never reaches a newer plan).
   */
  toolResult(id: string, result: unknown, info: { ok: boolean; summary: string; durationMs?: number; meta?: Record<string, any> | null; pois?: unknown[] }): boolean {
    if (this.cancelled.has(id)) return false;
    if (!this.pending.has(id)) throw new Error(`tool result for unknown call id ${id}`);
    const name = this.pending.get(id)!.name;
    this.pending.delete(id);
    if (this.redact && !NOT_MAP_CONTENT.has(name)) {
      const r = redactMapContent(result);
      this.emit(
        'tool_result',
        { ok: info.ok, summary: info.ok ? `${r.placeIds.length} place id(s); content not stored (map provider terms)` : info.summary, content: r, ...(info.meta ? { meta: info.meta } : {}) },
        { toolCallId: id, durationMs: info.durationMs },
      );
      return true;
    }
    this.emit(
      'tool_result',
      { ok: info.ok, summary: info.summary, content: result, contentJson: JSON.stringify(result), ...(info.meta ? { meta: info.meta } : {}), ...(info.pois?.length ? { pois: info.pois } : {}) },
      { toolCallId: id, durationMs: info.durationMs },
    );
    return true;
  }

  cancelPending(reason: string) {
    for (const [id, { name }] of this.pending) {
      this.pending.delete(id);
      this.cancelled.add(id);
      this.emit('tool_cancelled', { name, reason }, { toolCallId: id });
    }
  }

  validation(payload: Record<string, any>) {
    this.emit('validation', payload);
  }

  itineraryChange(payload: Record<string, any>) {
    this.emit('itinerary_change', payload);
  }

  final(payload: Record<string, any>) {
    this.emit('final_output', this.redact && payload.itinerary !== undefined ? { ...payload, itinerary: redactMapContent(payload.itinerary) } : payload);
  }

  /**
   * In a redacted run the model's own text (its plan, outline and final
   * itinerary repeat Google's names and coordinates) keeps only its length
   * and hash; its tool calls (the searches it chose) are kept.
   */
  private redactAssistant(m: any): any {
    if (!m || typeof m.content !== 'string' || !m.content) return m;
    return { ...m, content: JSON.stringify({ ...redactMapContent(m.content), chars: m.content.length }) };
  }

  /** In a redacted run, a tool message carrying map-provider content keeps only ids and a hash. */
  private redactMessage(m: any): any {
    if (!this.redact) return m;
    if (m?.role === 'assistant') return this.redactAssistant(m);
    if (m?.role !== 'tool' || typeof m.content !== 'string') return m;
    const name = this.callNames.get(m.tool_call_id);
    if (name && NOT_MAP_CONTENT.has(name)) return m;
    let parsed: unknown = m.content;
    try {
      parsed = JSON.parse(m.content);
    } catch {
      // not JSON: hash the text itself
    }
    return { ...m, content: JSON.stringify(redactMapContent(parsed)) };
  }

  error(err: unknown, where = 'run') {
    const e = err as any;
    this.emit('error', { where, name: e?.name ?? 'Error', message: e?.message ?? String(err) });
  }

  /** Closes the run: cancels dangling calls, writes the status, waits for the sink. */
  async finish(status: RunStatus): Promise<void> {
    if (this.finished) return this.chain;
    this.finished = true;
    if (this.pending.size) this.cancelPending(status === 'ok' ? 'run finished' : `run ${status}`);
    this.flushBuffer();
    const at = new Date().toISOString();
    this.enqueue(() => this.sink.finishRun(this.runId, status, at));
    return this.chain;
  }

  /** Resolves once everything emitted so far has reached the sink. */
  flush(): Promise<void> {
    this.flushBuffer();
    return this.chain;
  }

  private flushBuffer() {
    this.flushScheduled = false;
    if (this.buffer.length === 0) return;
    const batch = this.buffer;
    this.buffer = [];
    this.enqueue(() => this.sink.append(this.runId, batch));
  }

  private enqueue(job: () => Promise<void>) {
    this.chain = this.chain.then(job).catch(err => {
      console.error(`[events] ${this.sink.name} write failed for run ${this.runId}:`, err?.message ?? err);
    });
  }
}

/**
 * Hooks a recorder to an AbortSignal: on abort, calls still running are
 * marked cancelled at once (their results will be refused). Returns the
 * detach function.
 */
export function cancelOnAbort(recorder: RunRecorder | undefined, signal: AbortSignal | undefined): () => void {
  if (!recorder || !signal) return () => {};
  const onAbort = () => recorder.cancelPending('cancelled by the user');
  if (signal.aborted) onAbort();
  signal.addEventListener('abort', onAbort);
  return () => signal.removeEventListener('abort', onAbort);
}
