/**
 * Replays logged generations from the event log, with no model or network
 * calls (server/events/replayRun.ts), and reports whether each reproduces
 * exactly.
 *
 *   npm run replay:run -- <runId> [<runId> …]
 *   npm run replay:run -- --latest-eval     the runs of the latest eval report
 */
import 'dotenv/config';
import fs from 'node:fs';
import { replayGeneration, sinkFromEnv } from '../../server/events';

async function main() {
  let ids = process.argv.slice(2).filter(a => !a.startsWith('--'));
  if (process.argv.includes('--latest-eval')) {
    const latest = JSON.parse(fs.readFileSync('tests/eval/reports/latest.json', 'utf8'));
    ids = latest.results.map((r: any) => r.eventLog?.runId).filter(Boolean);
  }
  if (ids.length === 0) throw new Error('Usage: npm run replay:run -- <runId> [...] | --latest-eval');
  const sink = sinkFromEnv();
  if (!sink) throw new Error('event log is off (EVENT_LOG=off)');
  let failed = 0;
  for (const id of ids) {
    const stored = await sink.readRun(id);
    if (!stored) {
      console.log(`MISSING ${id}`);
      failed++;
      continue;
    }
    const r = await replayGeneration(stored.events);
    if (!r.ok) failed++;
    console.log(
      `${r.ok ? 'SAME   ' : 'DIFFERS'} ${id} ${stored.run.destination ?? ''}: model ${r.modelCalls.replayed}/${r.modelCalls.recorded}, tools ${r.toolCalls.replayed}/${r.toolCalls.recorded}, final ${r.finalMatches === null ? 'n/a' : r.finalMatches ? 'same' : 'differs'}${r.difference ? `\n        ${r.difference}` : ''}`,
    );
  }
  process.exit(failed ? 1 : 0);
}

main().catch(err => {
  console.error(err?.message ?? err);
  process.exit(1);
});
