/**
 * Checks the event-log sink without any model call: writes a tiny run
 * (expires immediately), reads it back, confirms the database refuses a
 * second outcome for one tool call and any update, that the anon key sees
 * nothing, and that the purge removes it.
 *
 *   npm run check:event-log
 */
import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { RunRecorder, requestsFromEvents, sinkFromEnv, stepsFromEvents } from '../../server/events';

async function main() {
  const sink = sinkFromEnv();
  console.log('sink:', sink?.name);
  if (!sink || sink.name !== 'supabase') { console.error('Supabase sink not configured'); process.exit(1); }
  const rec = new RunRecorder(sink, { kind: 'generate', config: 'eval', destination: 'write-check', retentionDays: 0 });
  rec.input({ check: true });
  // A completion through a fake client: the request must come back byte-for-byte (jsonb re-orders object keys).
  const sent = { model: 'deepseek-chat', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u', name: 'zz' }], tools: [{ type: 'function', function: { name: 'search_places', parameters: { type: 'object', properties: { keywords: { type: 'string' } } } } }], tool_choice: 'auto', temperature: 0.6, max_tokens: 8192 };
  const fake: any = { chat: { completions: { create: async () => ({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) } } };
  await rec.complete(fake, sent as any, { step: 0 });
  const id = rec.toolCall('t1', 'search_places', { keywords: 'x', region: 'Kyoto', limit: 5 }, { step: 0 });
  rec.toolResult(id, { count: 0, results: [] }, { ok: true, summary: '0 result(s)' });
  rec.final({ finalStep: 0 });
  await rec.finish('ok');
  const back = await sink.readRun(rec.runId);
  console.log('request rebuilt byte-for-byte:', JSON.stringify(requestsFromEvents(back!.events)[0]?.body) === JSON.stringify(sent));
  console.log('tool args keep their order:', JSON.stringify(stepsFromEvents(back!.events)[0]?.toolCalls[0]?.args) === JSON.stringify({ keywords: 'x', region: 'Kyoto', limit: 5 }));
  console.log('read back:', back?.run.status, back?.events.map(e => e.type).join(','), 'steps', stepsFromEvents(back!.events).length);
  // pairing constraint: a second outcome for the same call must be refused
  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const dup = await db.from('agent_events').insert({ run_id: rec.runId, seq: 99, type: 'tool_cancelled', payload: {}, tool_call_id: 't1' });
  console.log('second outcome refused:', !!dup.error, dup.error?.message?.slice(0, 80));
  const upd = await db.from('agent_events').update({ payload: { x: 1 } }).eq('run_id', rec.runId).eq('seq', 0);
  console.log('update refused:', !!upd.error, upd.error?.message?.slice(0, 60));
  const anon = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, { auth: { persistSession: false } });
  const peek = await anon.from('agent_events').select('seq').eq('run_id', rec.runId);
  console.log('anon sees rows:', peek.data?.length ?? 0, peek.error?.message ?? '');
  const purged = await sink.purgeExpired();
  console.log('purged expired runs:', purged, '| still there:', !!(await sink.readRun(rec.runId)));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
