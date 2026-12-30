import { describe, it, expect, vi } from 'vitest';
import {
  Budget,
  MemoryUsageStore,
  budgetFromEnv,
  clientIp,
  rateLimit,
  rateLimitConfigFromEnv,
  type RateLimitConfig,
  type UsageStore,
} from '../../server/rateLimit';
import { runToolPipeline, toolCallBudgetHook } from '../../server/tools/pipeline';

const T = Date.UTC(2026, 10, 17, 23, 0, 0); // 2026-11-17 23:00 UTC
const cfg = (over: Partial<RateLimitConfig> = {}): RateLimitConfig => ({
  perIpDaily: 6,
  globalDaily: 100,
  globalMonthly: 1000,
  runMaxToolCalls: 60,
  runMaxPromptTokens: 600_000,
  now: () => T,
  ...over,
});
const budget = (over: Partial<RateLimitConfig> = {}, store?: UsageStore) => {
  const c = cfg(over);
  return new Budget(c, store ?? new MemoryUsageStore(c.now), 'test-secret');
};

const mockRes = () => {
  const res: any = { headers: {} as Record<string, string>, statusCode: 200, body: undefined as unknown };
  res.setHeader = (k: string, v: string) => (res.headers[k] = v);
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (b: unknown) => {
    res.body = b;
    return res;
  };
  return res;
};
const req = (ip = '::ffff:203.0.113.9') => ({ ip, method: 'POST', path: '/api/generate-itinerary', socket: {} }) as any;

describe('caps per visitor, per site per day and per month', () => {
  it('counts weighted units and refuses the request that would pass a cap, counting nothing for it', async () => {
    const b = budget();
    expect((await b.consumeRequest('1.1.1.1', 3)).ok).toBe(true);
    expect((await b.consumeRequest('1.1.1.1', 3)).ok).toBe(true);
    expect(await b.consumeRequest('1.1.1.1', 3)).toMatchObject({ ok: false, scope: 'client', cap: 6, count: 6 });
    expect((await b.consumeRequest('2.2.2.2', 3)).ok).toBe(true); // another visitor
    expect(await b.status('1.1.1.1')).toMatchObject({ visitorToday: 6, siteToday: 9, siteThisMonth: 9 });
  });

  it('site daily and monthly caps', async () => {
    const daily = budget({ perIpDaily: 0, globalDaily: 5 });
    await daily.consumeRequest('a', 3);
    expect(await daily.consumeRequest('b', 3)).toMatchObject({ ok: false, scope: 'site', period: 'day:2026-11-17' });
    const monthly = budget({ perIpDaily: 0, globalDaily: 0, globalMonthly: 4 });
    await monthly.consumeRequest('a', 3);
    expect(await monthly.consumeRequest('b', 3)).toMatchObject({ ok: false, scope: 'site', period: 'month:2026-11' });
  });

  it('a cap of 0 is off', async () => {
    const b = budget({ perIpDaily: 0, globalDaily: 0, globalMonthly: 0 });
    for (let i = 0; i < 50; i++) expect((await b.consumeRequest('x', 3)).ok).toBe(true);
  });

  it('never keeps the IP: the visitor key is a keyed hash that changes every day', () => {
    const today = budget();
    const tomorrow = budget({ now: () => T + 3_600_000 * 2 });
    const k = today.visitorKey('203.0.113.9');
    expect(k).toMatch(/^[0-9a-f]{32}$/);
    expect(k).not.toContain('203');
    expect(today.visitorKey('203.0.113.9')).toBe(k);
    expect(tomorrow.visitorKey('203.0.113.9')).not.toBe(k);
    expect(new Budget(cfg(), new MemoryUsageStore(), 'other-secret').visitorKey('203.0.113.9')).not.toBe(k);
  });

  it('provider billing items stop at the monthly cap (Google free tier, item 41)', async () => {
    const b = budget();
    expect(await b.consumeProvider('google', 'places_text_search', 9, 10)).toBe(true);
    expect(await b.consumeProvider('google', 'places_text_search', 2, 10)).toBe(false);
    expect(await b.consumeProvider('google', 'places_text_search', 1, 10)).toBe(true);
  });

  it('a failing database falls back to memory for that call instead of refusing the visitor', async () => {
    const broken: UsageStore = {
      name: 'supabase',
      consume: async () => {
        throw new Error('db down');
      },
      read: async () => {
        throw new Error('db down');
      },
      acquireLock: async () => {
        throw new Error('db down');
      },
      releaseLock: async () => {},
      purge: async () => 0,
    };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = budget({}, broken);
    expect((await b.consumeRequest('x', 3)).ok).toBe(true);
    expect((await b.consumeRequest('x', 3)).ok).toBe(true);
    expect((await b.consumeRequest('x', 3)).ok).toBe(false); // the memory fallback still enforces the cap
    expect(await b.lockRun('x', 'run-1', { waitMs: 0 })).toBeTypeOf('function');
    spy.mockRestore();
  });
});

describe('one generation per visitor', () => {
  it('a second run waits, then is refused; released or expired locks can be taken', async () => {
    let now = T;
    const c = cfg({ now: () => now });
    const store = new MemoryUsageStore(() => now);
    const b = new Budget(c, store, 's');
    const release = await b.lockRun('1.1.1.1', 'run-1');
    expect(release).toBeTypeOf('function');
    expect(await b.lockRun('1.1.1.1', 'run-2', { waitMs: 30, pollMs: 10 })).toBeNull();
    expect(await b.lockRun('2.2.2.2', 'run-3', { waitMs: 0 })).toBeTypeOf('function'); // other visitor
    await release!();
    expect(await b.lockRun('1.1.1.1', 'run-2', { waitMs: 0 })).toBeTypeOf('function');
    now += 301_000; // past the 300 s ttl: a crashed run's lock does not block forever
    expect(await b.lockRun('1.1.1.1', 'run-4', { waitMs: 0 })).toBeTypeOf('function');
  });

  it('waits for a run that finishes while it waits', async () => {
    const b = budget();
    const release = await b.lockRun('1.1.1.1', 'run-1');
    setTimeout(() => void release!(), 20);
    expect(await b.lockRun('1.1.1.1', 'run-2', { waitMs: 500, pollMs: 10 })).toBeTypeOf('function');
  });
});

describe('rateLimit middleware', () => {
  it('lets requests through until the cap, then answers 429 with the reason and reset time', async () => {
    const b = budget({ perIpDaily: 3 });
    const mw = rateLimit(b, 3);
    const next = vi.fn();
    await mw(req(), mockRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const blocked = mockRes();
    await mw(req(), blocked, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.body).toMatchObject({ code: 'rate_limited', scope: 'ip', limit: 3, resetAt: '2026-11-18T00:00:00.000Z' });
    expect(Number(blocked.headers['Retry-After'])).toBe(3600);
    warn.mockRestore();
  });

  it('a monthly site cap resets at the start of next month', async () => {
    const b = budget({ perIpDaily: 0, globalDaily: 0, globalMonthly: 2 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = mockRes();
    await rateLimit(b, 3)(req(), res, vi.fn());
    expect(res.body).toMatchObject({ scope: 'global', limit: 2, resetAt: '2026-12-01T00:00:00.000Z' });
    warn.mockRestore();
  });

  it('keys on req.ip (trust proxy) and falls back to the socket address', () => {
    expect(clientIp({ ip: '::ffff:10.0.0.1', socket: { remoteAddress: '1.1.1.1' } } as any)).toBe('10.0.0.1');
    expect(clientIp({ ip: undefined, socket: { remoteAddress: '1.1.1.1' } } as any)).toBe('1.1.1.1');
    expect(clientIp({ ip: undefined, socket: {} } as any)).toBe('unknown');
  });
});

describe('configuration from the environment', () => {
  it('strict (online) defaults, local defaults, overrides', () => {
    expect(rateLimitConfigFromEnv(true, {} as any)).toMatchObject({ perIpDaily: 60, globalDaily: 900, globalMonthly: 15000, runMaxToolCalls: 60, runMaxPromptTokens: 600000 });
    expect(rateLimitConfigFromEnv(false, {} as any)).toMatchObject({ perIpDaily: 0, globalDaily: 0, globalMonthly: 0, runMaxToolCalls: 60 });
    expect(rateLimitConfigFromEnv(true, { RATE_LIMIT_PER_IP_DAILY: '0', RUN_MAX_TOOL_CALLS: '10', RATE_LIMIT_GLOBAL_DAILY: 'x' } as any)).toMatchObject({ perIpDaily: 0, runMaxToolCalls: 10, globalDaily: 900 });
  });

  it('uses the database only with a secret key', () => {
    expect(budgetFromEnv(true, {} as any).store.name).toBe('memory');
    expect(budgetFromEnv(true, { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'sb_publishable_x' } as any).store.name).toBe('memory');
    expect(budgetFromEnv(true, { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_x' } as any).store.name).toBe('supabase');
    expect(budgetFromEnv(true, { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_x', USAGE_STORE: 'memory' } as any).store.name).toBe('memory');
  });
});

describe('per-request tool budget', () => {
  it('after N calls every tool answers "budget used up, finish now" without running', async () => {
    const ctx = { provider: 'mapbox', config: 'online' as const, beforeHooks: [toolCallBudgetHook(2)], memo: new Map(), lastToolMeta: null };
    const exec = vi.fn(async () => ({ count: 0, results: [] }));
    await runToolPipeline(ctx, 'search_places', { keywords: 'a' }, exec);
    await runToolPipeline(ctx, 'search_places', { keywords: 'b' }, exec);
    const third: any = await runToolPipeline(ctx, 'search_places', { keywords: 'c' }, exec);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(third).toMatchObject({ code: 'budget_exceeded', retryable: false });
    expect(third.hint).toMatch(/final itinerary now/);
  });
});

describe('client messages for limits', async () => {
  const { ApiError, apiErrorFrom, describeApiError } = await import('../../src/lib/apiError');
  const t = (key: string, p?: Record<string, string | number>) => `${key}${p ? ' ' + JSON.stringify(p) : ''}`;
  it('busy, daily and monthly limits each get their own text', () => {
    expect(describeApiError(apiErrorFrom({ status: 409 }, { code: 'busy' }, 'x'), t)).toBe('limits.busy');
    expect(describeApiError(apiErrorFrom({ status: 429 }, { code: 'rate_limited', scope: 'global', period: 'month', limit: 2, resetAt: '2026-12-01T00:00:00.000Z' }, 'x'), t)).toMatch(/^limits.globalMonthly/);
    expect(describeApiError(apiErrorFrom({ status: 429 }, { code: 'rate_limited', scope: 'global', period: 'day', limit: 9, resetAt: '2026-11-18T00:00:00.000Z' }, 'x'), t)).toMatch(/^limits.global /);
    expect(describeApiError(new ApiError('m', 429, 'rate_limited', 'ip', 3), t)).toMatch(/^limits.ip/);
  });
});
