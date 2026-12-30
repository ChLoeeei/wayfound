/**
 * Derives the trace view (AgentStepRecord[], what the Agent panel's Trace tab
 * shows) from a run's events, so the event log is the only stored trace.
 * tests/unit/event-log.test.ts pins that this equals the stepTrace the agent
 * builds in memory for the same run.
 */
import type { AgentStepRecord } from '../agent';
import type { AgentEvent, StepMeta } from './types';

export function stepsFromEvents(events: AgentEvent[]): AgentStepRecord[] {
  const steps: AgentStepRecord[] = [];
  /** Latest record per step number (a step number is used once per run). */
  const byStep = new Map<number, AgentStepRecord>();
  const calls = new Map<string, { step: number; name: string; args: Record<string, any> }>();

  const open = (meta: StepMeta, at: string, reasoning: string): AgentStepRecord => {
    const rec: AgentStepRecord = { step: meta.step, timestamp: at, reasoning, toolCalls: [], isFinal: false, ...(meta.segment ? { segment: meta.segment } : {}) };
    steps.push(rec);
    byStep.set(meta.step, rec);
    return rec;
  };

  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    switch (e.type) {
      case 'user_input': {
        const ids: string[] = Array.isArray(e.payload.lessonIds) ? e.payload.lessonIds : [];
        if (ids.length) {
          steps.push({
            step: -1,
            timestamp: e.at,
            reasoning: `Lessons injected from the experience library: ${ids.join(', ')}`,
            toolCalls: [],
            isFinal: false,
            segment: 'lessons',
            lessonIds: [...ids],
          });
        }
        break;
      }
      case 'model_response': {
        const meta = e.payload.meta as StepMeta | undefined;
        if (!meta || meta.hidden) break;
        open(meta, e.at, meta.label ?? String(e.payload.message?.content ?? '').trim());
        break;
      }
      case 'tool_call': {
        const meta = e.payload.meta as StepMeta | undefined;
        if (!meta || !e.toolCallId) break;
        if (!byStep.has(meta.step)) open(meta, e.at, meta.label ?? '');
        // argsJson keeps the argument order the model used (jsonb re-orders the `args` object).
        calls.set(e.toolCallId, { step: meta.step, name: e.payload.name, args: e.payload.argsJson ? JSON.parse(e.payload.argsJson) : (e.payload.args ?? {}) });
        break;
      }
      case 'tool_result': {
        const call = e.toolCallId ? calls.get(e.toolCallId) : undefined;
        const rec = call ? byStep.get(call.step) : undefined;
        if (call && rec) rec.toolCalls.push({ name: call.name, args: call.args, ok: !!e.payload.ok, resultSummary: String(e.payload.summary ?? '') });
        break;
      }
      case 'final_output': {
        const finals: unknown[] = [e.payload.finalStep, ...(Array.isArray(e.payload.finalSteps) ? e.payload.finalSteps : [])];
        for (const s of finals) {
          const rec = typeof s === 'number' ? byStep.get(s) : undefined;
          if (rec) rec.isFinal = true;
        }
        break;
      }
      default:
        break;
    }
  }
  return steps;
}
