import { describe, it, expect } from 'vitest';
import { MemorySink, RunRecorder } from '../../server/events';
import { summarizeTrajectories, trajectoryFromEvents } from '../../tests/eval/trajectory';

const fake = (reply: any, usage = { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 40 }, finish = 'stop') =>
  ({ chat: { completions: { create: async () => ({ choices: [{ message: reply, finish_reason: finish }], usage }) } } }) as any;

async function build() {
  const rec = new RunRecorder(new MemorySink(), { kind: 'generate' });
  rec.input({ request: {}, lessonIds: [] });
  await rec.complete(fake({ role: 'assistant', content: '' }), { model: 'm', messages: [] } as any, { step: 0 });
  const call = (id: string, name: string, args: any, ok: boolean, content: any, meta: any = {}) => {
    const k = rec.toolCall(id, name, args, { step: 0 });
    rec.toolResult(k, content, { ok, summary: '', durationMs: 50, meta });
  };
  call('a', 'search_places', { keywords: 'x', region: 'R' }, true, { count: 1 }, { source: 'geoapify' });
  call('b', 'search_places', { region: 'R', keywords: 'x' }, true, { count: 1 }, { source: 'geoapify', memoHit: true }); // duplicate
  call('c', 'calculate_distance', { originPoiId: 'p', destinationPoiId: 'q' }, false, { error: 'Unknown POI id. Call search_places first.' });
  call('d', 'calculate_distance', { originPoiId: 'p', destinationPoiId: 'q' }, true, { distanceMeters: 1 }, { source: 'routing' }); // retry after a failure: not a duplicate
  await rec.complete(fake({ role: 'assistant', content: '{}' }, undefined, 'length'), { model: 'm', messages: [] } as any, { step: 8, label: '(forced final answer after hitting the step cap)' });
  rec.validation({ check: 'run_budget', limit: 'prompt_tokens' });
  return rec.events;
}

describe('trajectory metrics (item 22)', () => {
  it('counts calls, errors, recovery, duplicates, memo hits, budget stops and cost from the events', async () => {
    const t = trajectoryFromEvents(await build());
    expect(t).toMatchObject({
      modelCalls: 2,
      toolCalls: 4,
      toolErrors: 1,
      recoveredErrors: 1,
      duplicateCalls: 1,
      invalidPoiRefs: 1,
      memoHits: 1,
      budgetStops: 1,
      truncatedReplies: 1,
      forcedFinal: true,
      repairRetry: false,
      toolsPerStep: 4,
      promptTokens: 200,
      cachedPromptTokens: 80,
      cacheHitRate: 0.4,
      completionTokens: 20,
      toolMs: 200,
      sources: { geoapify: 2, routing: 1 },
    });
  });

  it('summarizes means across runs', async () => {
    const t = trajectoryFromEvents(await build());
    const s = summarizeTrajectories([t, { ...t, toolCalls: 6, forcedFinal: false }])!;
    expect(s.runs).toBe(2);
    expect(s.toolCalls).toBe(5);
    expect(s.forcedFinalRate).toBe(0.5);
    expect(summarizeTrajectories([])).toBeNull();
  });
});
