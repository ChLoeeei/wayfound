/**
 * Budgets and rate limits (optimization plan item 9), three levels:
 *
 *   per request   in the agent: at most RUN_MAX_TOOL_CALLS tool calls (a
 *                 before-hook answers "budget used up, finish now") and
 *                 RUN_MAX_PROMPT_TOKENS prompt tokens (the loop stops and
 *                 writes the final answer), on top of the existing 8 steps
 *   per visitor   per UTC day — RATE_LIMIT_PER_IP_DAILY units
 *   site-wide     per UTC day — RATE_LIMIT_GLOBAL_DAILY, per UTC month — RATE_LIMIT_GLOBAL_MONTHLY
 *
 * Routes are weighted by cost: generation 3 units, replan 2, everything else 1.
 * Counters are stored in Supabase (usage_counters, consume_usage(); migration
 * 0005) when the service-role key is set, so a restart or a second instance
 * keeps counting; otherwise in this process's memory. If the database call
 * fails, that request is counted in memory instead (logged), never refused
 * for it.
 *
 * A visitor is identified by a keyed hash of their IP that changes every
 * day: no IP is stored, and two days of one visitor cannot be linked.
 *
 * Only one generation per visitor runs at a time (run_locks): a second one
 * waits up to LOCK_WAIT_MS for the first to finish or be cancelled (the
 * client aborts a superseded request), then gets 409 { code: 'busy' }.
 *
 * A rejected request gets 429 with `{ error, code: 'rate_limited', scope:
 * 'ip' | 'global', limit, resetAt }` and a `Retry-After` header; nothing is
 * counted for it. Counting happens before the work.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { publicKeyProblem } from './events/sinks';
export { toolCallBudgetHook } from './tools/pipeline';

export interface RateLimitConfig {
  perIpDaily: number;
  globalDaily: number;
  globalMonthly: number;
  /** Per-request caps (0 = off). */
  runMaxToolCalls: number;
  runMaxPromptTokens: number;
  /** Injected clock for tests. */
  now?: () => number;
}

function readCap(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * Caps from the environment. `strict` (the online configuration, server/config.ts)
 * defaults to 60 per visitor / 900 site-wide per day / 15 000 site-wide per
 * month; otherwise (local demo) those are off unless set. The per-request caps
 * apply in every configuration: 60 tool calls, 600 000 prompt tokens (the
 * largest smoke run, 14 days, used about 350 000).
 */
export function rateLimitConfigFromEnv(strict = true, env: NodeJS.ProcessEnv = process.env): RateLimitConfig {
  return {
    perIpDaily: readCap(env, 'RATE_LIMIT_PER_IP_DAILY', strict ? 60 : 0),
    globalDaily: readCap(env, 'RATE_LIMIT_GLOBAL_DAILY', strict ? 900 : 0),
    globalMonthly: readCap(env, 'RATE_LIMIT_GLOBAL_MONTHLY', strict ? 15_000 : 0),
    runMaxToolCalls: readCap(env, 'RUN_MAX_TOOL_CALLS', 60),
    runMaxPromptTokens: readCap(env, 'RUN_MAX_PROMPT_TOKENS', 600_000),
  };
}

// ---- periods ----

const DAY_MS = 86_400_000;
export const dayPeriod = (t: number) => `day:${new Date(t).toISOString().slice(0, 10)}`;
export const monthPeriod = (t: number) => `month:${new Date(t).toISOString().slice(0, 7)}`;
export const nextUtcMidnight = (t: number) => new Date(Math.floor(t / DAY_MS) * DAY_MS + DAY_MS).toISOString();
export function nextUtcMonth(t: number): string {
  const d = new Date(t);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

// ---- storage ----

export type UsageScope = 'client' | 'user' | 'site' | 'provider';

export interface UsageItem {
  scope: UsageScope;
  subject: string;
  period: string;
  metric: string;
  amount: number;
  /** 0 = no cap. */
  cap: number;
}

export type ConsumeResult = { ok: true } | { ok: false; scope: UsageScope; period: string; metric: string; cap: number; count: number };

export interface UsageStore {
  readonly name: string;
  /** Applies every increment if all stay within their caps, else none. */
  consume(items: UsageItem[]): Promise<ConsumeResult>;
  read(scope: UsageScope, subject: string, period: string, metric: string): Promise<number>;
  acquireLock(subject: string, runId: string, ttlSeconds: number): Promise<boolean>;
  releaseLock(subject: string, runId: string): Promise<void>;
  purge(): Promise<number>;
}

const counterKey = (i: Pick<UsageItem, 'scope' | 'subject' | 'period' | 'metric'>) => `${i.scope}|${i.subject}|${i.period}|${i.metric}`;

export class MemoryUsageStore implements UsageStore {
  readonly name = 'memory';
  private counts = new Map<string, number>();
  private locks = new Map<string, { runId: string; expiresAt: number }>();
  constructor(private readonly now: () => number = Date.now) {}
  async consume(items: UsageItem[]): Promise<ConsumeResult> {
    for (const i of items) {
      const cur = this.counts.get(counterKey(i)) ?? 0;
      if (i.cap > 0 && cur + i.amount > i.cap) return { ok: false, scope: i.scope, period: i.period, metric: i.metric, cap: i.cap, count: cur };
    }
    for (const i of items) this.counts.set(counterKey(i), (this.counts.get(counterKey(i)) ?? 0) + i.amount);
    return { ok: true };
  }
  async read(scope: UsageScope, subject: string, period: string, metric: string) {
    return this.counts.get(counterKey({ scope, subject, period, metric })) ?? 0;
  }
  async acquireLock(subject: string, runId: string, ttlSeconds: number) {
    const held = this.locks.get(subject);
    if (held && held.runId !== runId && held.expiresAt > this.now()) return false;
    this.locks.set(subject, { runId, expiresAt: this.now() + ttlSeconds * 1000 });
    return true;
  }
  async releaseLock(subject: string, runId: string) {
    if (this.locks.get(subject)?.runId === runId) this.locks.delete(subject);
  }
  async purge() {
    const today = dayPeriod(this.now());
    const month = monthPeriod(this.now());
    let n = 0;
    for (const k of this.counts.keys()) {
      const period = k.split('|')[2];
      if (period !== today && period !== month) {
        this.counts.delete(k);
        n++;
      }
    }
    return n;
  }
}

export class SupabaseUsageStore implements UsageStore {
  readonly name = 'supabase';
  private db: SupabaseClient;
  constructor(url: string, serviceRoleKey: string) {
    this.db = createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  }
  async consume(items: UsageItem[]): Promise<ConsumeResult> {
    const { data, error } = await this.db.rpc('consume_usage', { p_items: items });
    if (error) throw new Error(`consume_usage: ${error.message}`);
    const r = data as any;
    return r?.ok ? { ok: true } : { ok: false, scope: r.scope, period: r.period, metric: r.metric, cap: Number(r.cap), count: Number(r.count) };
  }
  async read(scope: UsageScope, subject: string, period: string, metric: string) {
    const { data, error } = await this.db.from('usage_counters').select('count').match({ scope, subject, period, metric }).maybeSingle();
    if (error) throw new Error(`usage_counters select: ${error.message}`);
    return Number(data?.count ?? 0);
  }
  async acquireLock(subject: string, runId: string, ttlSeconds: number) {
    const { data, error } = await this.db.rpc('acquire_run_lock', { p_subject: subject, p_run_id: runId, p_ttl_seconds: ttlSeconds });
    if (error) throw new Error(`acquire_run_lock: ${error.message}`);
    return data === true;
  }
  async releaseLock(subject: string, runId: string) {
    const { error } = await this.db.rpc('release_run_lock', { p_subject: subject, p_run_id: runId });
    if (error) throw new Error(`release_run_lock: ${error.message}`);
  }
  async purge() {
    const { data, error } = await this.db.rpc('purge_old_usage');
    if (error) throw new Error(`purge_old_usage: ${error.message}`);
    return Number(data ?? 0);
  }
}

/** Database store when the secret key is set, else memory; any database error falls back to memory for that call. */
export class Budget {
  readonly memory: MemoryUsageStore;
  constructor(
    readonly cfg: RateLimitConfig,
    readonly store: UsageStore,
    private readonly secret: string,
  ) {
    this.memory = store instanceof MemoryUsageStore ? store : new MemoryUsageStore(cfg.now);
  }

  get now() {
    return (this.cfg.now ?? Date.now)();
  }

  /** Keyed hash of the IP, rotating daily: counts per visitor without storing the IP. */
  visitorKey(ip: string): string {
    return createHmac('sha256', this.secret).update(`${dayPeriod(this.now)}|${ip}`).digest('hex').slice(0, 32);
  }

  private async withFallback<T>(what: string, fn: (s: UsageStore) => Promise<T>): Promise<T> {
    if (this.store === this.memory) return fn(this.memory);
    try {
      return await fn(this.store);
    } catch (err: any) {
      console.error(`[budget] ${what} failed on ${this.store.name}, using memory for this call: ${err?.message ?? err}`);
      return fn(this.memory);
    }
  }

  /** Counts `weight` units for this visitor and the site, if every cap allows it. */
  consumeRequest(ip: string, weight: number): Promise<ConsumeResult> {
    const t = this.now;
    const items: UsageItem[] = [
      { scope: 'client', subject: this.visitorKey(ip), period: dayPeriod(t), metric: 'units', amount: weight, cap: this.cfg.perIpDaily },
      { scope: 'site', subject: 'all', period: dayPeriod(t), metric: 'units', amount: weight, cap: this.cfg.globalDaily },
      { scope: 'site', subject: 'all', period: monthPeriod(t), metric: 'units', amount: weight, cap: this.cfg.globalMonthly },
    ];
    return this.withFallback('consume', s => s.consume(items));
  }

  /**
   * Provider billing items (plan item 41: Google's monthly free calls per SKU).
   * Returns false when `amount` more would pass `monthlyCap` — time to switch
   * to the free providers. Nothing is counted then.
   */
  async consumeProvider(provider: string, sku: string, amount: number, monthlyCap: number): Promise<boolean> {
    const r = await this.withFallback('provider usage', s =>
      s.consume([{ scope: 'provider', subject: provider, period: monthPeriod(this.now), metric: sku, amount, cap: monthlyCap }]),
    );
    return r.ok;
  }

  /** This month's count of a provider billing item. */
  providerUsage(provider: string, sku: string): Promise<number> {
    return this.withFallback('provider read', s => s.read('provider', provider, monthPeriod(this.now), sku));
  }

  async status(ip?: string) {
    const t = this.now;
    const read = (scope: UsageScope, subject: string, period: string) => this.withFallback('read', s => s.read(scope, subject, period, 'units'));
    return {
      store: this.store.name,
      day: dayPeriod(t),
      siteToday: await read('site', 'all', dayPeriod(t)),
      siteThisMonth: await read('site', 'all', monthPeriod(t)),
      ...(ip ? { visitorToday: await read('client', this.visitorKey(ip), dayPeriod(t)) } : {}),
      caps: { perVisitorDaily: this.cfg.perIpDaily, siteDaily: this.cfg.globalDaily, siteMonthly: this.cfg.globalMonthly },
      resetAt: nextUtcMidnight(t),
    };
  }

  /**
   * One generation per visitor: waits up to `waitMs` for a previous one to
   * end. Returns the release function, or null when still busy.
   */
  async lockRun(ip: string, runId: string, opts: { ttlSeconds?: number; waitMs?: number; pollMs?: number } = {}): Promise<(() => Promise<void>) | null> {
    const subject = `generate:${this.visitorKey(ip)}`;
    const ttl = opts.ttlSeconds ?? 300;
    const deadline = Date.now() + (opts.waitMs ?? 5_000);
    for (;;) {
      if (await this.withFallback('lock', s => s.acquireLock(subject, runId, ttl))) {
        return () => this.withFallback('unlock', s => s.releaseLock(subject, runId)).catch(() => {});
      }
      if (Date.now() >= deadline) return null;
      await new Promise(r => setTimeout(r, opts.pollMs ?? 250));
    }
  }

  purge(): Promise<number> {
    return this.withFallback('purge', s => s.purge());
  }
}

/** The visitor-key secret: VISITOR_KEY_SECRET, else derived from the service key (stable across restarts), else random per process. */
export function visitorSecretFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  if (env.VISITOR_KEY_SECRET?.trim()) return env.VISITOR_KEY_SECRET.trim();
  if (env.SUPABASE_SERVICE_ROLE_KEY?.trim()) return createHash('sha256').update(`wayfound-visitor:${env.SUPABASE_SERVICE_ROLE_KEY.trim()}`).digest('hex');
  return randomBytes(32).toString('hex');
}

export function budgetFromEnv(strict: boolean, env: NodeJS.ProcessEnv = process.env): Budget {
  const cfg = rateLimitConfigFromEnv(strict, env);
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const useDb = env.USAGE_STORE !== 'memory' && !!url && !!key && !publicKeyProblem(key);
  return new Budget(cfg, useDb ? new SupabaseUsageStore(url!, key!) : new MemoryUsageStore(), visitorSecretFromEnv(env));
}

// ---- Express ----

/** The client's IP: Express's `req.ip` (honours `trust proxy`), else the socket. */
export function clientIp(req: Request): string {
  return (req.ip || req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

/** Express middleware: counts `weight` units for the request or answers 429. */
export function rateLimit(budget: Budget, weight = 1) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const result = await budget.consumeRequest(clientIp(req), weight);
    if (result.ok) return next();
    const decision = result as Exclude<ConsumeResult, { ok: true }>;
    const monthly = decision.period.startsWith('month:');
    const resetAt = monthly ? nextUtcMonth(budget.now) : nextUtcMidnight(budget.now);
    const scope = decision.scope === 'client' ? 'ip' : 'global';
    const secs = Math.max(1, Math.ceil((Date.parse(resetAt) - budget.now) / 1000));
    res.setHeader('Retry-After', String(secs));
    console.warn(`[rate-limit] ${scope}${monthly ? ' monthly' : ''} cap (${decision.cap}) reached for ${req.method} ${req.path}`);
    res.status(429).json({
      error: scope === 'ip' ? 'Daily limit for this network reached; try again tomorrow.' : `The site has reached its ${monthly ? 'monthly' : 'daily'} limit; try again later.`,
      code: 'rate_limited',
      scope,
      period: monthly ? 'month' : 'day',
      limit: decision.cap,
      resetAt,
    });
  };
}
