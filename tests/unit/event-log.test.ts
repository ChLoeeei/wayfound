import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Map search is mocked like agent-segmented.test.ts; `slowSearch` lets a test hold a call open.
const searchResults: Record<string, Array<{ id: string; name: string; location: string; type: string; address: string }>> = {};
let slowSearch: { started: () => void; release: Promise<void> } | null = null;
vi.mock('../../server/tools', async importOriginal => {
  const real = await importOriginal<typeof import('../../server/tools')>();
  return {
    ...real,
    runTool: async (ctx: any, name: string, args: any) => {
      if (slowSearch) {
        slowSearch.started();
        await slowSearch.release;
      }
      if (name !== 'search_places') return { error: 'not mocked' };
      const pois = searchResults[args.keywords] ?? [];
      ctx.rememberPois(pois);
      return { count: pois.length, results: pois };
    },
  };
});

import { generateItinerary, stepNote, type AgentStepRecord, type ToolCallRecord } from '../../server/agent';
import { trajectoryFromEvents } from '../eval/trajectory';
import {
  JsonlSink,
  MemorySink,
  RunCancelledError,
  RunRecorder,
  requestsFromEvents,
  sinkFromEnv,
  stepsFromEvents,
  toolExchangesFromEvents,
  traceFromRun,
  replayGeneration,
  type AgentEvent,
  type EventSink,
} from '../../server/events';

type Reply = string | { tool_calls: Array<{ name: string; args: any; id?: string }> };

function fakeClient(replies: Reply[]) {
  const requests: any[] = [];
  let n = 0;
  const create = async (body: any) => {
    requests.push(JSON.parse(JSON.stringify(body)));
    const r = replies.shift();
    if (r === undefined) throw new Error('fake client: no more scripted replies');
    const message =
      typeof r === 'string'
        ? { role: 'assistant', content: r }
        : { role: 'assistant', content: '', tool_calls: r.tool_calls.map(t => ({ id: t.id ?? `c${n++}`, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } })) };
    return { choices: [{ message, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3 } };
  };
  return { client: { chat: { completions: { create } } } as any, requests };
}

const poi = (name: string) => ({ id: `id-${name}`, name, location: '87.6,43.8', type: 'attraction', address: '' });
const place = (name: string) => ({ id: name, name, type: 'attraction', coordinates: { lat: 1, lng: 1 }, rating: 4.5, estimatedCost: 0, duration: 60, imageUrl: '', aiNote: '', externalUrl: '', searchQuery: name });
const day = (n: number, name = `P${n}`) => ({ dayNumber: n, theme: `t${n}`, slots: [{ period: 'morning', places: [place(name)] }] });
const itinerary = (days: number) => JSON.stringify({ title: 'T', summary: 'S', destination: 'X', startDate: '', endDate: '', days: Array.from({ length: days }, (_, i) => day(i + 1)) });
const outline = (days: number) => JSON.stringify({ title: 'T', summary: 'S', destination: 'X', startDate: '', endDate: '', dayThemes: Array.from({ length: days }, (_, i) => ({ dayNumber: i + 1, theme: `theme${i + 1}`, area: 'a' })) });
const req = (days: number) => ({ destination: '乌鲁木齐', days, people: 2, preferences: ['nature'] });
const noTime = (steps: AgentStepRecord[]) => steps.map(({ timestamp: _t, ...rest }) => rest);

/** Postgres jsonb stores object keys sorted by length, then bytes; this sink does the same on the way in. */
function jsonbOrder(v: any): any {
  if (Array.isArray(v)) return v.map(jsonbOrder);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(keys.map(k => [k, jsonbOrder(v[k])]));
  }
  return v;
}
class JsonbLikeSink extends MemorySink {
  async append(runId: string, events: AgentEvent[]) {
    return super.append(runId, events.map(e => ({ ...e, payload: jsonbOrder(JSON.parse(JSON.stringify(e.payload))) })));
  }
}

async function run(days: number, replies: Reply[], extra: Record<string, any> = {}) {
  const sink = new JsonbLikeSink();
  const recorder = new RunRecorder(sink, { kind: 'generate', config: 'eval', destination: '乌鲁木齐' });
  const { client, requests } = fakeClient(replies);
  const stepTrace: AgentStepRecord[] = [];
  const trace: ToolCallRecord[] = [];
  let error: unknown;
  let result: any;
  try {
    result = await generateItinerary(req(days), { planCheck: false, client, stepTrace, trace, recorder, ...extra });
  } catch (err) {
    error = err;
  }
  await recorder.finish('ok'); // no-op if already finished; waits for the sink
  const stored = await sink.readRun(recorder.runId);
  return { sink, recorder, requests, stepTrace, trace, result, error, stored: stored! };
}

function expectPaired(events: AgentEvent[]) {
  const calls = events.filter(e => e.type === 'tool_call').map(e => e.toolCallId);
  expect(new Set(calls).size).toBe(calls.length);
  for (const id of calls) {
    const outcomes = events.filter(e => e.toolCallId === id && (e.type === 'tool_result' || e.type === 'tool_cancelled'));
    expect(outcomes).toHaveLength(1);
  }
}

beforeEach(() => {
  for (const k of Object.keys(searchResults)) delete searchResults[k];
  slowSearch = null;
});

describe('event log: the trace view is derived from events', () => {
  it('short trip with tool calls and lessons: same steps as the in-memory stepTrace', async () => {
    searchResults['museum'] = [poi('Museum')];
    const r = await run(
      3,
      [{ tool_calls: [{ name: 'search_places', args: { keywords: 'museum' } }, { name: 'get_poi_details', args: { poiId: 'x' } }] }, itinerary(3)],
      { lessons: { block: '## Lessons\n- L1', ids: ['L1', 'L2'] } },
    );
    expect(r.error).toBeUndefined();
    expect(r.stored.run.status).toBe('ok');
    expect(noTime(stepsFromEvents(r.stored.events))).toEqual(noTime(r.stepTrace));
    expect(r.stepTrace.some(s => s.isFinal)).toBe(true);
    expectPaired(r.stored.events);
  });

  it('segmented trip with re-search: same steps, and every request rebuilds byte-for-byte', async () => {
    searchResults['lake'] = [poi('Lake')];
    searchResults['Unknown Place'] = [];
    const segment = (from: number, to: number) => JSON.stringify({ days: Array.from({ length: to - from + 1 }, (_, i) => day(from + i, from + i === 4 ? 'Unknown Place' : 'Lake')) });
    const r = await run(6, [{ tool_calls: [{ name: 'search_places', args: { keywords: 'lake' } }] }, outline(6), segment(1, 3), segment(4, 6)]);
    expect(r.error).toBeUndefined();
    expect(r.stepTrace.some(s => s.segment === 'reground')).toBe(true);
    expect(noTime(stepsFromEvents(r.stored.events))).toEqual(noTime(r.stepTrace));
    // Byte-for-byte, key order included (what the model and its prefix cache saw).
    expect(JSON.stringify(requestsFromEvents(r.stored.events).map(x => x.body))).toBe(JSON.stringify(r.requests));
    expectPaired(r.stored.events);
    // Messages are stored once: the long shared prefix is not copied into every request.
    const stored = r.stored.events.filter(e => e.type === 'model_request').reduce((n, e) => n + Object.keys(e.payload.newMessages).length, 0);
    const sent = r.requests.reduce((n, q) => n + q.messages.length, 0);
    expect(stored).toBeLessThan(sent);
  });

  it('step cap and non-JSON repair: same steps, the repair retry is not its own step', async () => {
    const capped = await run(2, [
      ...Array.from({ length: 8 }, () => ({ tool_calls: [{ name: 'search_places', args: { keywords: 'none' } }] })),
      itinerary(2),
    ]);
    expect(noTime(stepsFromEvents(capped.stored.events))).toEqual(noTime(capped.stepTrace));
    expect(capped.stepTrace[capped.stepTrace.length - 1]).toMatchObject({ step: 8, isFinal: true });

    const repaired = await run(2, ['not json at all', itinerary(2)]);
    expect(repaired.error).toBeUndefined();
    expect(repaired.requests).toHaveLength(2);
    expect(noTime(stepsFromEvents(repaired.stored.events))).toEqual(noTime(repaired.stepTrace));
    expect(repaired.stored.events.filter(e => e.type === 'model_response')).toHaveLength(2);
  });

  it('a model that reuses a tool call id still gets one logged outcome per call', async () => {
    const r = await run(2, [
      { tool_calls: [{ id: 'same', name: 'search_places', args: { keywords: 'a' } }] },
      { tool_calls: [{ id: 'same', name: 'search_places', args: { keywords: 'b' } }] },
      itinerary(2),
    ]);
    expect(r.error).toBeUndefined();
    expect(r.stored.events.filter(e => e.type === 'tool_call').map(e => e.toolCallId)).toEqual(['same', 'same~2']);
    expectPaired(r.stored.events);
  });

  it('the trace route payload keeps the old file shape', async () => {
    const r = await run(2, [itinerary(2)]);
    const t = traceFromRun(r.stored.run, r.stored.events);
    expect(t).toMatchObject({ requestId: r.recorder.runId, destination: '乌鲁木齐', error: null, status: 'ok' });
    expect(t.durationMs).toBeGreaterThanOrEqual(0);
    expect(noTime(t.steps)).toEqual(noTime(r.stepTrace));
  });
});

describe('replay from the event log (item 21)', () => {
  it('a segmented run with re-search replays exactly from a jsonb-stored log, with no model or tool calls', async () => {
    searchResults['lake'] = [{ ...poi('Lake'), location: '87.600,43.800' }]; // trailing zeros must survive
    searchResults['Unknown Place'] = [];
    const segment = (from: number, to: number) => JSON.stringify({ days: Array.from({ length: to - from + 1 }, (_, i) => day(from + i, from + i === 4 ? 'Unknown Place' : 'Lake')) });
    const r = await run(6, [{ tool_calls: [{ name: 'search_places', args: { keywords: 'lake' } }] }, outline(6), segment(1, 3), segment(4, 6)], {
      lessons: { block: '## Lessons\n- L1', ids: ['L1'] },
    });
    expect(r.error).toBeUndefined();
    const report = await replayGeneration(r.stored.events);
    expect(report).toEqual({ ok: true, modelCalls: { recorded: 4, replayed: 4 }, toolCalls: { recorded: 2, replayed: 2 }, finalMatches: true });
  });

  it('a POI updated by a later call (new rating) replays with the update', async () => {
    searchResults['lake'] = [{ ...poi('Lake'), rating: 4.5 } as any];
    searchResults['lake again'] = [{ ...poi('Lake'), rating: 4.6 } as any]; // same id, new rating
    const segment = (from: number, to: number) => JSON.stringify({ days: Array.from({ length: to - from + 1 }, (_, i) => day(from + i, 'Lake')) });
    const r = await run(6, [
      { tool_calls: [{ name: 'search_places', args: { keywords: 'lake' } }] },
      { tool_calls: [{ name: 'search_places', args: { keywords: 'lake again' } }] },
      outline(6),
      segment(1, 3),
      segment(4, 6),
    ]);
    expect(r.error).toBeUndefined();
    expect(r.requests[3].messages.at(-1).content).toContain('★4.6');
    expect(await replayGeneration(r.stored.events)).toMatchObject({ ok: true, finalMatches: true });
  });

  it('reports the first difference when the log and the code disagree', async () => {
    const r = await run(2, [{ tool_calls: [{ name: 'search_places', args: { keywords: 'a' } }] }, itinerary(2)]);
    const tampered = r.stored.events.map(e =>
      e.type === 'tool_call' ? { ...e, payload: { ...e.payload, args: { keywords: 'zzz' }, argsJson: JSON.stringify({ keywords: 'zzz' }) } } : e,
    );
    const report = await replayGeneration(tampered);
    expect(report.ok).toBe(false);
    expect(report.difference).toMatch(/tool call 1: replay search_places\(\{"keywords":"a"\}\) vs logged search_places\(\{"keywords":"zzz"\}\)/);
  });
});

describe('step dashboard (Sprint 2.5)', () => {
  const searching = (n: number) => Array.from({ length: n }, (_, i) => ({ tool_calls: [{ name: 'search_places', args: { keywords: `k${i}` } }] }));

  it('tells the model the steps left, turns tools off on the last step, and the model answers there itself', async () => {
    const r = await run(2, [...searching(7), itinerary(2)]);
    expect(r.error).toBeUndefined();
    expect(r.requests).toHaveLength(8); // no extra forced completion after the loop
    expect(r.requests[0].messages.at(-1).role).toBe('user'); // step 1: no note, just the trip
    expect(r.requests[0].messages[0].content).toMatch(/go out together in the same step/);
    expect(r.requests[1].messages.at(-1)).toEqual({ role: 'user', content: stepNote(1, 8, false) });
    expect(r.requests[1].messages.at(-1).content).toMatch(/^Step 2 of 8: 7 steps left/);
    expect(r.requests[7].tools).toBeUndefined();
    expect(r.requests[7].messages.at(-1).content).toMatch(/the last one: tools are off/);
    expect(r.stepTrace.at(-1)).toMatchObject({ step: 7, isFinal: true });
    expect(trajectoryFromEvents(r.stored.events)).toMatchObject({ forcedFinal: true, steps: 8 });
    expect(noTime(stepsFromEvents(r.stored.events))).toEqual(noTime(r.stepTrace));
    expect(await replayGeneration(r.stored.events)).toMatchObject({ ok: true });
  });

  it('a run that answers early is not counted as hitting the cap', async () => {
    const r = await run(2, [...searching(2), itinerary(2)]);
    expect(trajectoryFromEvents(r.stored.events)).toMatchObject({ forcedFinal: false, steps: 3 });
  });

  it('segmented trips get the outline request on the last step', () => {
    expect(stepNote(7, 8, true)).toMatch(/ONLY the trip outline JSON/);
  });

  it('AGENT_STEP_DASHBOARD=off is the previous loop: no notes, no prompt line, forced answer after 8 tool steps', async () => {
    vi.stubEnv('AGENT_STEP_DASHBOARD', 'off');
    try {
      const r = await run(2, [...searching(8), itinerary(2)]);
      expect(r.requests).toHaveLength(9);
      expect(r.requests[0].messages[0].content).not.toMatch(/same step/);
      expect(r.requests.slice(0, 8).every(q => q.tools && q.messages.every((m: any) => !/^Step \d+ of/.test(String(m.content ?? ''))))).toBe(true);
      expect(trajectoryFromEvents(r.stored.events)).toMatchObject({ forcedFinal: true, steps: 8 });
      expect(await replayGeneration(r.stored.events)).toMatchObject({ ok: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('per-request prompt-token budget (item 9)', () => {
  it('stops the tool loop once the cap is spent and writes the final answer, logged as a validation event', async () => {
    // Every fake completion reports 7 prompt tokens: the cap of 10 is passed after 2 steps.
    const r = await run(
      2,
      [
        { tool_calls: [{ name: 'search_places', args: { keywords: 'a' } }] },
        { tool_calls: [{ name: 'search_places', args: { keywords: 'b' } }] },
        itinerary(2),
      ],
      { runBudget: { maxPromptTokens: 10 } },
    );
    expect(r.error).toBeUndefined();
    expect(r.requests).toHaveLength(3);
    expect(r.requests[2].tools).toBeUndefined(); // the forced final answer, no tools
    expect(r.stepTrace[r.stepTrace.length - 1]).toMatchObject({ step: 8, isFinal: true });
    expect(r.stored.events.find(e => e.type === 'validation')?.payload).toMatchObject({ check: 'run_budget', limit: 'prompt_tokens', spent: 14, cap: 10 });
    expect(noTime(stepsFromEvents(r.stored.events))).toEqual(noTime(r.stepTrace));
  });
});

describe('event log: cancellation (item 8)', () => {
  it('a result that arrives after cancellation is logged as cancelled, never reaches the model', async () => {
    const controller = new AbortController();
    let release!: () => void;
    let started!: () => void;
    const startedP = new Promise<void>(r => (started = r));
    slowSearch = { started, release: new Promise<void>(r => (release = r)) };
    const pending = run(2, [{ tool_calls: [{ name: 'search_places', args: { keywords: 'slow' } }] }, itinerary(2)], { signal: controller.signal });
    await startedP;
    controller.abort();
    release();
    const r = await pending;
    expect(r.error).toBeInstanceOf(RunCancelledError);
    expect(r.requests).toHaveLength(1); // no model call after the cancellation
    const types = r.stored.events.map(e => e.type);
    expect(types).toContain('tool_cancelled');
    expect(types).not.toContain('tool_result');
    expect(types).not.toContain('final_output');
    expect(r.stored.run.status).toBe('cancelled');
    expectPaired(r.stored.events);
    expect(toolExchangesFromEvents(r.stored.events)).toEqual([{ id: 'c0', name: 'search_places', args: { keywords: 'slow' }, outcome: 'cancelled' }]);
  });

  it('a run aborted before it starts makes no model call', async () => {
    const controller = new AbortController();
    controller.abort();
    const r = await run(2, [itinerary(2)], { signal: controller.signal });
    expect(r.error).toBeInstanceOf(RunCancelledError);
    expect(r.requests).toHaveLength(0);
  });
});

describe('event sinks', () => {
  it('a failing sink never breaks the plan', async () => {
    const broken: EventSink = {
      name: 'broken',
      startRun: async () => {
        throw new Error('db down');
      },
      append: async () => {
        throw new Error('db down');
      },
      finishRun: async () => {
        throw new Error('db down');
      },
      readRun: async () => null,
      purgeExpired: async () => 0,
    };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const recorder = new RunRecorder(broken, { kind: 'generate' });
    const { client } = fakeClient([itinerary(2)]);
    const it = await generateItinerary(req(2), { planCheck: false, client, recorder });
    await recorder.finish('ok');
    expect((it as any).days).toHaveLength(2);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('JSONL: round trip, status line, expiry purge, kept runs survive', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayfound-events-'));
    const sink = new JsonlSink(dir);
    const a = new RunRecorder(sink, { kind: 'generate', destination: 'A' });
    a.input({ x: 1 });
    a.toolCall('t1', 'search_places', { keywords: 'k' }, { step: 0 });
    a.toolResult('t1', { count: 0 }, { ok: true, summary: '0' });
    await a.finish('ok');
    const kept = new RunRecorder(sink, { kind: 'generate', retentionDays: null });
    await kept.finish('ok');
    const got = await sink.readRun(a.runId);
    expect(got?.run.status).toBe('ok');
    expect(got?.events.map(e => e.type)).toEqual(['user_input', 'tool_call', 'tool_result']);
    expect(await sink.purgeExpired(new Date(Date.now() + 31 * 86_400_000))).toBe(1);
    expect(await sink.readRun(a.runId)).toBeNull();
    expect(await sink.readRun(kept.runId)).not.toBeNull();
    expect(await sink.readRun('../etc/passwd')).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('picks the sink from the environment', () => {
    expect(sinkFromEnv({ EVENT_LOG: 'off' } as any)).toBeNull();
    expect(sinkFromEnv({} as any, '/tmp/x')?.name).toBe('jsonl');
    expect(sinkFromEnv({ SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' } as any)?.name).toBe('supabase');
    expect(() => sinkFromEnv({ EVENT_LOG: 'supabase' } as any)).toThrow(/SERVICE_ROLE_KEY/);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const anonJwt = `x.${Buffer.from(JSON.stringify({ role: 'anon' })).toString('base64url')}.y`;
    expect(sinkFromEnv({ SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'sb_publishable_abc' } as any, '/tmp/x')?.name).toBe('jsonl');
    expect(sinkFromEnv({ SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: anonJwt } as any, '/tmp/x')?.name).toBe('jsonl');
    expect(() => sinkFromEnv({ EVENT_LOG: 'supabase', SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'sb_publishable_abc' } as any)).toThrow(/publishable/);
    spy.mockRestore();
  });
});
