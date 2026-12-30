/**
 * Rebuilds what the model was sent, from the event log alone.
 *
 * requestsFromEvents() returns every completion request of a run, exactly as
 * it was passed to chat.completions.create (messages, tools and params), in
 * order. That is the property that makes a run replayable and resumable;
 * driving a full replay against recorded tool results is the eval-replay
 * configuration's job (plan item 21), which builds on this.
 */
import type { AgentEvent } from './types';

export interface RebuiltRequest {
  seq: number;
  meta: Record<string, any>;
  body: Record<string, any>;
}

/** Values written as JSON strings (recorder.ts) are parsed back; older plain values pass through. */
const fromStored = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);

export function requestsFromEvents(events: AgentEvent[]): RebuiltRequest[] {
  const store = new Map<string, unknown>();
  const out: RebuiltRequest[] = [];
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    if (e.type !== 'model_request') continue;
    const p = e.payload;
    for (const [h, m] of Object.entries(p.newMessages ?? {})) store.set(h, m);
    if (p.toolsRef && p.newTools) store.set(p.toolsRef, p.newTools);
    const messages = (p.messageRefs as string[]).map(h => {
      if (!store.has(h)) throw new Error(`event log is missing message ${h} (request seq ${e.seq})`);
      return fromStored(store.get(h));
    });
    let tools: unknown;
    if (p.toolsRef) {
      if (!store.has(p.toolsRef)) throw new Error(`event log is missing tools ${p.toolsRef} (request seq ${e.seq})`);
      tools = fromStored(store.get(p.toolsRef));
    }
    const params = p.paramsJson ? JSON.parse(p.paramsJson) : p.params;
    const fields: Record<string, unknown> = { ...params, messages, ...(tools ? { tools } : {}) };
    // Same key order as the original request body (bodyKeys), so the JSON is byte-identical.
    const order: string[] = Array.isArray(p.bodyKeys) ? p.bodyKeys : Object.keys(fields);
    const body = Object.fromEntries([...order.filter(k => k in fields), ...Object.keys(fields).filter(k => !order.includes(k))].map(k => [k, fields[k]]));
    out.push({ seq: e.seq, meta: p.meta ?? {}, body });
  }
  return out;
}

/** Tool calls and their outcome, in call order (result content, or cancelled). */
export function toolExchangesFromEvents(events: AgentEvent[]) {
  const out: Array<{ id: string; name: string; args: Record<string, any>; outcome: 'result' | 'cancelled' | 'missing'; content?: unknown }> = [];
  const byId = new Map<string, (typeof out)[number]>();
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    if (!e.toolCallId) continue;
    if (e.type === 'tool_call') {
      const x = { id: e.toolCallId, name: e.payload.name, args: e.payload.argsJson ? JSON.parse(e.payload.argsJson) : (e.payload.args ?? {}), outcome: 'missing' as const };
      out.push(x);
      byId.set(e.toolCallId, x);
    } else if (e.type === 'tool_result') {
      const x = byId.get(e.toolCallId);
      if (x) Object.assign(x, { outcome: 'result', content: e.payload.content });
    } else if (e.type === 'tool_cancelled') {
      const x = byId.get(e.toolCallId);
      if (x) x.outcome = 'cancelled';
    }
  }
  return out;
}
