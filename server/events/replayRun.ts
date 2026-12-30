/**
 * Replays a logged generation from its event log alone (plan items 1 + 21):
 * the agent runs again with a fake model that returns the recorded replies
 * and a tool runner that returns the recorded tool results. Nothing touches
 * the network or the model API.
 *
 * It checks the run is reproducible: every request the agent builds must be
 * byte-identical to the logged one, the tool calls must come in the same
 * order with the same arguments, and the final itinerary must be the same.
 * The first difference is reported. A run that differs means the agent code
 * changed what it sends since the run was logged — or the log is incomplete.
 */
import type OpenAI from 'openai';
import { buildSystemPrompt, generateItinerary, type PlanningRequest } from '../agent';
import { ToolContext } from '../tools';
import type { Poi } from '../tools/provider';
import { requestsFromEvents } from './replay';
import type { AgentEvent } from './types';

export interface ReplayReport {
  ok: boolean;
  modelCalls: { recorded: number; replayed: number };
  toolCalls: { recorded: number; replayed: number };
  /** First difference found, if any. */
  difference?: string;
  finalMatches: boolean | null;
}

/** Order-insensitive JSON for comparing values that went through jsonb (final itinerary). */
const canonical = (v: any): any =>
  Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;

/** Restores the POIs a tool call added to the context: logged exactly when available, else rebuilt from the result. */
function rememberFromResult(ctx: ToolContext, result: any, logged: Poi[] | undefined) {
  if (logged?.length) {
    ctx.rememberPois(logged);
    ctx.serialize(logged);
    return;
  }
  const items = Array.isArray(result?.results) ? result.results : result && typeof result === 'object' && 'id' in result && 'lat' in result ? [result] : [];
  const pois: Poi[] = items
    .filter((p: any) => p?.id && Number.isFinite(p.lat) && Number.isFinite(p.lng))
    .map((p: any) => ({ id: p.id, name: p.name, address: p.address ?? '', location: `${p.lng},${p.lat}`, type: p.type ?? '', rating: p.rating }));
  ctx.rememberPois(pois);
  for (const p of items) if (p?.photoUrl) ctx.servedPhotoUrls.add(p.photoUrl);
}

export async function replayGeneration(events: AgentEvent[]): Promise<ReplayReport> {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const input = sorted.find(e => e.type === 'user_input')?.payload;
  if (!input?.request) throw new Error('no user_input event with the request: not a generation run');
  if (input.mapProvider === 'google') {
    return {
      ok: false,
      modelCalls: { recorded: sorted.filter(e => e.type === 'model_request').length, replayed: 0 },
      toolCalls: { recorded: sorted.filter(e => e.type === 'tool_call').length, replayed: 0 },
      difference: 'Google trips are logged without Google content (map provider terms), so they cannot be replayed',
      finalMatches: null,
    };
  }
  const requests = requestsFromEvents(sorted);
  const responses = sorted.filter(e => e.type === 'model_response');
  const calls = sorted.filter(e => e.type === 'tool_call');
  const outcomes = new Map(sorted.filter(e => e.toolCallId && (e.type === 'tool_result' || e.type === 'tool_cancelled')).map(e => [e.toolCallId!, e]));
  const final = sorted.find(e => e.type === 'final_output')?.payload;

  // Runs logged before the step dashboard existed ran without it.
  const dashboard = input.stepDashboard === true;
  // Lessons are part of the logged system prompt: whatever follows the base prompt.
  const system = String((requests[0]?.body.messages?.[0] as any)?.content ?? '');
  const base = buildSystemPrompt(!!input.recoveryDisabled, dashboard);
  const lessonIds: string[] = Array.isArray(input.lessonIds) ? input.lessonIds : [];
  const lessons = system.startsWith(base) && system.length > base.length ? { block: system.slice(base.length).replace(/^\n\n/, ''), ids: lessonIds } : undefined;

  let difference: string | undefined;
  const differ = (msg: string) => {
    difference ??= msg;
    return new Error(`replay diverged: ${msg}`);
  };

  /**
   * The model's reply exactly as returned: messageJson, or — for runs logged
   * before it existed — the same message in a later request (stored as exact
   * JSON), else the jsonb copy.
   */
  const exactMessage = (i: number) => {
    const r = responses[i];
    if (r.payload.messageJson) return JSON.parse(r.payload.messageJson);
    const want = JSON.stringify(canonical(r.payload.message));
    for (const later of requests.slice(i + 1)) {
      for (const msg of later.body.messages ?? []) if (JSON.stringify(canonical(msg)) === want) return msg;
    }
    return r.payload.message;
  };

  let m = 0;
  const client = {
    chat: {
      completions: {
        create: async (params: any) => {
          const i = m++;
          const want = requests[i];
          if (!want) throw differ(`model call ${i + 1} was never made in the logged run`);
          if (JSON.stringify(params) !== JSON.stringify(want.body)) {
            const a = JSON.stringify(params);
            const b = JSON.stringify(want.body);
            let at = 0;
            while (at < a.length && a[at] === b[at]) at++;
            throw differ(`model request ${i + 1} differs at character ${at}: replay "…${a.slice(Math.max(0, at - 40), at + 40)}…" vs logged "…${b.slice(Math.max(0, at - 40), at + 40)}…"`);
          }
          const r = responses[i];
          return {
            choices: [{ message: exactMessage(i), finish_reason: r.payload.finishReason ?? 'stop' }],
            usage: { prompt_tokens: r.promptTokens ?? 0, completion_tokens: r.completionTokens ?? 0, prompt_cache_hit_tokens: r.cachedPromptTokens ?? 0 },
          };
        },
      },
    },
  } as unknown as OpenAI;

  /** A tool result exactly as the model saw it: contentJson, or the tool message in a later request, else the jsonb copy. */
  const exactToolContent = (call: AgentEvent, out: AgentEvent) => {
    if (out.payload.contentJson !== undefined) return JSON.parse(out.payload.contentJson);
    const modelId = call.payload.modelCallId ?? call.toolCallId;
    for (const r of requests) {
      const msg = (r.body.messages ?? []).find((x: any) => x.role === 'tool' && x.tool_call_id === modelId && typeof x.content === 'string');
      if (msg) return JSON.parse(msg.content);
    }
    return out.payload.content;
  };

  let t = 0;
  const toolRunner = async (ctx: ToolContext, name: string, args: Record<string, any>) => {
    const i = t++;
    const call = calls[i];
    if (!call) throw differ(`tool call ${i + 1} (${name}) was never made in the logged run`);
    const loggedArgs = call.payload.argsJson ? JSON.parse(call.payload.argsJson) : call.payload.args;
    if (call.payload.name !== name || JSON.stringify(canonical(loggedArgs)) !== JSON.stringify(canonical(args))) {
      throw differ(`tool call ${i + 1}: replay ${name}(${JSON.stringify(args)}) vs logged ${call.payload.name}(${JSON.stringify(loggedArgs)})`);
    }
    const out = outcomes.get(call.toolCallId!);
    if (!out || out.type !== 'tool_result') throw differ(`tool call ${i + 1} has no logged result (cancelled run)`);
    const content = exactToolContent(call, out);
    rememberFromResult(ctx, content, out.payload.pois);
    return content;
  };

  let itinerary: unknown;
  const savedDashboard = process.env.AGENT_STEP_DASHBOARD;
  process.env.AGENT_STEP_DASHBOARD = dashboard ? 'on' : 'off';
  try {
    itinerary = await generateItinerary(input.request as PlanningRequest, {
      client,
      model: input.model,
      maxSteps: input.maxSteps,
      temperature: input.temperature,
      config: input.config,
      // Runs logged before mapProvider existed used the city-list rule (the default).
      mapProvider: input.mapProvider ?? undefined,
      runBudget: input.runBudget ?? undefined,
      // Runs logged before the plan check existed ran without it.
      planCheck: input.planCheck === true,
      lessons,
      toolRunner,
    });
  } catch (err: any) {
    difference ??= `replay stopped: ${err?.message ?? err}`;
  } finally {
    if (savedDashboard === undefined) delete process.env.AGENT_STEP_DASHBOARD;
    else process.env.AGENT_STEP_DASHBOARD = savedDashboard;
  }
  if (!difference && m < requests.length) difference = `the logged run made ${requests.length} model calls, the replay ${m}`;
  if (!difference && t < calls.length) difference = `the logged run made ${calls.length} tool calls, the replay ${t}`;
  const finalMatches = final?.itinerary !== undefined && itinerary !== undefined ? JSON.stringify(canonical(final.itinerary)) === JSON.stringify(canonical(itinerary)) : null;
  if (!difference && finalMatches === false) difference = 'the final itinerary differs';
  return {
    ok: !difference,
    modelCalls: { recorded: requests.length, replayed: m },
    toolCalls: { recorded: calls.length, replayed: t },
    ...(difference ? { difference } : {}),
    finalMatches,
  };
}
