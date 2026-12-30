/**
 * Event log (optimization plan item 1) — shared types.
 *
 * One run = one generation / replan / … request. Its events are an ordered,
 * append-only list; everything the model was sent must be rebuildable from
 * them (see replay.ts), so a run can be replayed, resumed and evaluated.
 * Storage: supabase/migrations/0004_agent_events.sql (agent_runs/agent_events)
 * or JSONL files locally (sinks.ts).
 */

export type RunKind = 'generate' | 'replan' | 'parse_edit' | 'identify_photo' | 'extract_preferences' | 'clarify';
export type RunConfig = 'online' | 'demo' | 'eval';
export type RunStatus = 'running' | 'ok' | 'error' | 'cancelled';

export type EventType =
  | 'user_input'
  | 'model_request'
  | 'model_response'
  | 'tool_call'
  | 'tool_result'
  | 'tool_cancelled'
  | 'validation'
  | 'itinerary_change'
  | 'error'
  | 'final_output';

export interface AgentEvent {
  seq: number;
  type: EventType;
  /** ISO timestamp. */
  at: string;
  payload: Record<string, any>;
  /** Set on tool_call / tool_result / tool_cancelled, and only there. */
  toolCallId?: string;
  promptTokens?: number;
  cachedPromptTokens?: number;
  completionTokens?: number;
  durationMs?: number;
  costUsd?: number;
}

export interface RunInfo {
  id: string;
  kind: RunKind;
  config: RunConfig;
  userId?: string | null;
  destination?: string | null;
  parentRunId?: string | null;
  createdAt: string;
  /** null = keep (eval material); otherwise the run is purged after this time. */
  expiresAt: string | null;
}

export interface StoredRun extends RunInfo {
  status: RunStatus;
  finishedAt?: string | null;
}

/**
 * Where events go. Implementations must keep `append` calls in order per
 * run and must never throw into the agent: a failed write is logged, the
 * plan still completes (sinks.ts).
 */
export interface EventSink {
  readonly name: string;
  startRun(run: RunInfo): Promise<void>;
  append(runId: string, events: AgentEvent[]): Promise<void>;
  finishRun(runId: string, status: RunStatus, finishedAt: string): Promise<void>;
  readRun(runId: string): Promise<{ run: StoredRun; events: AgentEvent[] } | null>;
  /** Deletes expired runs; returns how many. */
  purgeExpired(now?: Date): Promise<number>;
}

/** Per-step view annotations a caller attaches to a model call or tool call (steps.ts). */
export interface StepMeta {
  step: number;
  /** Shown as the step's text instead of the model's message (segment completions, forced final). */
  label?: string;
  segment?: string;
  /** A completion that is not its own step in the trace view (the non-JSON repair retry). */
  hidden?: boolean;
}
