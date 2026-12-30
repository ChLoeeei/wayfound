/**
 * The GET /api/trace/:requestId response, built from a stored run. Same shape
 * the per-request trace files had (src/components/TraceViewer.tsx reads it):
 * { requestId, destination, createdAt, durationMs, error, steps }.
 */
import type { AgentEvent, StoredRun } from './types';
import { stepsFromEvents } from './steps';

export function traceFromRun(run: StoredRun, events: AgentEvent[]) {
  const last = events.length ? events[events.length - 1].at : run.createdAt;
  const end = run.finishedAt ?? last;
  const errors = events.filter(e => e.type === 'error');
  const failure = events.filter(e => e.type === 'final_output' && e.payload.failure).pop()?.payload.failure;
  let error: string | null = null;
  if (run.status === 'cancelled') error = 'cancelled';
  else if (run.status === 'error') error = errors.length ? String(errors[errors.length - 1].payload.message ?? 'error') : String(failure?.reason ?? 'error');
  else if (run.status === 'running') error = null;
  return {
    requestId: run.id,
    kind: run.kind,
    status: run.status,
    destination: run.destination ?? '',
    createdAt: run.createdAt,
    durationMs: Math.max(0, new Date(end).getTime() - new Date(run.createdAt).getTime()),
    error,
    steps: stepsFromEvents(events),
  };
}
