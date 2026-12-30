/**
 * Event sinks: where a run's events are stored.
 *
 *   SupabaseSink  agent_runs / agent_events (supabase/migrations/0004), written
 *                 with the service-role key; the online default once
 *                 SUPABASE_SERVICE_ROLE_KEY is set
 *   JsonlSink     server/logs/events/<runId>.jsonl, one JSON object per line
 *                 (first line the run, then events, last a status line); the
 *                 local default
 *   MemorySink    tests
 *
 * EVENT_LOG=supabase|jsonl|off overrides the choice.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AgentEvent, EventSink, RunInfo, RunStatus, StoredRun } from './types';

const RUN_ID_PATTERN = /^[a-f0-9-]{36}$/;

export class MemorySink implements EventSink {
  readonly name = 'memory';
  runs = new Map<string, StoredRun>();
  events = new Map<string, AgentEvent[]>();
  async startRun(run: RunInfo) {
    this.runs.set(run.id, { ...run, status: 'running' });
    this.events.set(run.id, []);
  }
  async append(runId: string, events: AgentEvent[]) {
    this.events.get(runId)?.push(...events);
  }
  async finishRun(runId: string, status: RunStatus, finishedAt: string) {
    const r = this.runs.get(runId);
    if (r) Object.assign(r, { status, finishedAt });
  }
  async readRun(runId: string) {
    const run = this.runs.get(runId);
    return run ? { run, events: [...(this.events.get(runId) ?? [])] } : null;
  }
  async purgeExpired(now = new Date()) {
    let n = 0;
    for (const [id, r] of this.runs) {
      if (r.expiresAt && new Date(r.expiresAt) < now) {
        this.runs.delete(id);
        this.events.delete(id);
        n++;
      }
    }
    return n;
  }
}

export class JsonlSink implements EventSink {
  readonly name = 'jsonl';
  constructor(readonly dir: string) {}
  private file(runId: string) {
    if (!RUN_ID_PATTERN.test(runId)) throw new Error('invalid run id');
    return path.join(this.dir, `${runId}.jsonl`);
  }
  private write(runId: string, lines: unknown[]) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.file(runId), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  }
  async startRun(run: RunInfo) {
    this.write(run.id, [{ run }]);
  }
  async append(runId: string, events: AgentEvent[]) {
    this.write(runId, events.map(event => ({ event })));
  }
  async finishRun(runId: string, status: RunStatus, finishedAt: string) {
    this.write(runId, [{ status, finishedAt }]);
  }
  async readRun(runId: string) {
    let text: string;
    try {
      text = fs.readFileSync(this.file(runId), 'utf8');
    } catch {
      return null;
    }
    let run: StoredRun | null = null;
    const events: AgentEvent[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const o = JSON.parse(line);
      if (o.run) run = { ...o.run, status: 'running' };
      else if (o.event) events.push(o.event);
      else if (o.status && run) Object.assign(run, { status: o.status, finishedAt: o.finishedAt });
    }
    return run ? { run, events: events.sort((a, b) => a.seq - b.seq) } : null;
  }
  async purgeExpired(now = new Date()) {
    if (!fs.existsSync(this.dir)) return 0;
    let n = 0;
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.jsonl')) continue;
      const full = path.join(this.dir, f);
      try {
        const first = fs.readFileSync(full, 'utf8').split('\n', 1)[0];
        const expiresAt = JSON.parse(first)?.run?.expiresAt;
        if (expiresAt && new Date(expiresAt) < now) {
          fs.unlinkSync(full);
          n++;
        }
      } catch {
        // unreadable file: leave it for a person to look at
      }
    }
    return n;
  }
}

const toRow = (runId: string, e: AgentEvent) => ({
  run_id: runId,
  seq: e.seq,
  type: e.type,
  at: e.at,
  payload: e.payload,
  tool_call_id: e.toolCallId ?? null,
  prompt_tokens: e.promptTokens ?? null,
  cached_prompt_tokens: e.cachedPromptTokens ?? null,
  completion_tokens: e.completionTokens ?? null,
  duration_ms: e.durationMs ?? null,
  cost_usd: e.costUsd ?? null,
});

const fromRow = (r: any): AgentEvent => ({
  seq: r.seq,
  type: r.type,
  at: r.at,
  payload: r.payload ?? {},
  ...(r.tool_call_id != null ? { toolCallId: r.tool_call_id } : {}),
  ...(r.prompt_tokens != null ? { promptTokens: r.prompt_tokens } : {}),
  ...(r.cached_prompt_tokens != null ? { cachedPromptTokens: r.cached_prompt_tokens } : {}),
  ...(r.completion_tokens != null ? { completionTokens: r.completion_tokens } : {}),
  ...(r.duration_ms != null ? { durationMs: r.duration_ms } : {}),
  ...(r.cost_usd != null ? { costUsd: Number(r.cost_usd) } : {}),
});

export class SupabaseSink implements EventSink {
  readonly name = 'supabase';
  private db: SupabaseClient;
  constructor(url: string, serviceRoleKey: string) {
    this.db = createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  }
  private static check(what: string, error: { message: string } | null) {
    if (error) throw new Error(`${what}: ${error.message}`);
  }
  async startRun(run: RunInfo) {
    const { error } = await this.db.from('agent_runs').insert({
      id: run.id,
      kind: run.kind,
      config: run.config,
      user_id: run.userId ?? null,
      destination: run.destination ?? null,
      parent_run_id: run.parentRunId ?? null,
      created_at: run.createdAt,
      expires_at: run.expiresAt,
    });
    SupabaseSink.check('agent_runs insert', error);
  }
  async append(runId: string, events: AgentEvent[]) {
    if (events.length === 0) return;
    const { error } = await this.db.from('agent_events').insert(events.map(e => toRow(runId, e)));
    SupabaseSink.check('agent_events insert', error);
  }
  async finishRun(runId: string, status: RunStatus, finishedAt: string) {
    const { error } = await this.db.from('agent_runs').update({ status, finished_at: finishedAt }).eq('id', runId);
    SupabaseSink.check('agent_runs update', error);
  }
  async readRun(runId: string) {
    if (!RUN_ID_PATTERN.test(runId)) return null;
    const { data: r, error } = await this.db.from('agent_runs').select('*').eq('id', runId).maybeSingle();
    SupabaseSink.check('agent_runs select', error);
    if (!r) return null;
    const events: AgentEvent[] = [];
    // PostgREST pages at 1000 rows by default.
    for (let from = 0; ; from += 1000) {
      const { data, error: e } = await this.db.from('agent_events').select('*').eq('run_id', runId).order('seq').range(from, from + 999);
      SupabaseSink.check('agent_events select', e);
      events.push(...(data ?? []).map(fromRow));
      if (!data || data.length < 1000) break;
    }
    const run: StoredRun = {
      id: r.id,
      kind: r.kind,
      config: r.config,
      userId: r.user_id,
      destination: r.destination,
      parentRunId: r.parent_run_id,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      status: r.status,
      finishedAt: r.finished_at,
    };
    return { run, events };
  }
  async purgeExpired() {
    const { data, error } = await this.db.rpc('purge_expired_agent_runs');
    SupabaseSink.check('purge_expired_agent_runs', error);
    return Number(data ?? 0);
  }
}

/** The sink for this process, from EVENT_LOG / SUPABASE_SERVICE_ROLE_KEY. null = event log off. */
export function sinkFromEnv(env: NodeJS.ProcessEnv = process.env, root = process.cwd()): EventSink | null {
  const choice = (env.EVENT_LOG ?? '').trim().toLowerCase();
  if (choice === 'off') return null;
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (choice === 'supabase' || (!choice && url && key)) {
    if (!url || !key) throw new Error('EVENT_LOG=supabase needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
    const problem = publicKeyProblem(key);
    if (problem) {
      if (choice === 'supabase') throw new Error(problem);
      console.error(`[events] ${problem} Writing the event log to server/logs/events/ instead.`);
    } else {
      return new SupabaseSink(url, key);
    }
  }
  return new JsonlSink(path.join(root, 'server', 'logs', 'events'));
}

/**
 * The event tables only accept writes from a secret key (RLS has no insert
 * policy). A publishable / anon key would be refused on every write, so say
 * so at startup instead.
 */
export function publicKeyProblem(key: string): string | null {
  if (key.startsWith('sb_publishable_')) return 'SUPABASE_SERVICE_ROLE_KEY is a publishable key (sb_publishable_…); the event log needs the secret key (sb_secret_…) or the legacy service_role key.';
  const parts = key.split('.');
  if (parts.length === 3) {
    try {
      const role = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))?.role;
      if (role && role !== 'service_role') return `SUPABASE_SERVICE_ROLE_KEY is a "${role}" key; the event log needs the secret key (sb_secret_…) or the legacy service_role key.`;
    } catch {
      // not a JWT we can read; let Supabase decide
    }
  }
  return null;
}
