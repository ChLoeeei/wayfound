/**
 * Fixed smoke suite (optimization plan, Sprint 0): run after every feature,
 * before moving on. Five cases, one per area, each run once, pass/fail:
 *
 *   domestic     beijing-solo-history                generation, Amap path
 *   abroad       tokyo-family-food-culture           generation, Geoapify path
 *   edge         urumqi-family-14d-vegetarian-baby   14-day trip, segmented writer
 *   edit         tokyo-replace-kappabashi-dessert    parse-edit + replan
 *   photo        sensoji                             vision + search grounding
 *   maps         洛阳 → amap; 香港, 澳门, 台北, 东京 → free   provider routing, no model call
 *   + every generated trip must use one map provider only (tool-result sources)
 *
 * It drives the existing harnesses (run-eval / run-edit-eval / run-photo-eval)
 * as child processes and reads their reports. Nothing is written to
 * tests/eval/results/ (EVAL_NO_COMMIT); reports land in tests/eval/reports/.
 *
 * Cost per full run: 3 generations (~0.6–0.9M prompt tokens, most of it the
 * 14-day case), 1 replan, 1 vision call; no LLM judge. Tool calls go through
 * the eval tool cache unless SMOKE_LIVE_TOOLS=1.
 *
 * Options:
 *   SMOKE_ONLY=maps,generate,edit,photo  run only these parts
 *   SMOKE_GENERATE=<case ids>          replace the three fixed generation cases (a quick single-case check)
 *   SMOKE_EXTRA_GENERATE=<case ids>    a feature's own generation cases (cases.json ids)
 *   SMOKE_EXTRA_EDIT=<case ids>        ... edit-cases.json ids
 *   SMOKE_EXTRA_PHOTO=<case ids>       ... photo-cases.json ids
 *   SMOKE_LIVE_TOOLS=1                 skip the tool cache (checks the providers too)
 *
 * Generation runs are also written to the event log (EVAL_EVENT_LOG) and
 * fail if the steps derived from it differ from the in-memory stepTrace.
 *
 * Exit code 0 = all passed, 1 = a check failed or a harness crashed.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import 'dotenv/config';
import { decideMapProvider } from '../../server/maps';
import { mapProvidersUsed } from './trajectory';

const GENERATE = ['beijing-solo-history', 'tokyo-family-food-culture', 'urumqi-family-14d-vegetarian-baby'];
const EDIT = ['tokyo-replace-kappabashi-dessert'];
const PHOTO = ['sensoji'];
/** Destination → expected provider (plan item 41). */
const ROUTING: Array<[string, 'amap' | 'free']> = [
  ['洛阳', 'amap'],
  ['香港', 'free'],
  ['澳门', 'free'],
  ['台北', 'free'],
  ['东京', 'free'],
];

/** Floors well under what these cases scored in the v2 runs (tool ≥ 0.75, constraint ≥ 0.79, hallucination ≤ 0.05). */
const GEN_MIN_TOOL_CORRECT = 0.7;
const GEN_MIN_CONSTRAINT = 0.75;
const GEN_MAX_HALLUCINATION = 0.25;

const ROOT = process.cwd();
const REPORTS = path.join(ROOT, 'tests', 'eval', 'reports');
const list = (v: string | undefined) => (v ?? '').split(',').map(s => s.trim()).filter(Boolean);
const only = new Set(list(process.env.SMOKE_ONLY));
const wants = (part: string) => only.size === 0 || only.has(part);

interface Check { part: string; id: string; pass: boolean; detail: string }
const checks: Check[] = [];

function run(script: string, env: Record<string, string>): number {
  const baseEnv: Record<string, string | undefined> = { ...process.env, ...env };
  if (process.env.SMOKE_LIVE_TOOLS === '1') delete baseEnv.TOOL_CACHE_DIR;
  else baseEnv.TOOL_CACHE_DIR ??= 'tests/eval/.tool-cache';
  console.log(`\n=== ${script} ${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  const r = spawnSync('npx', ['tsx', path.join('tests', 'eval', script)], { stdio: 'inherit', env: baseEnv as NodeJS.ProcessEnv });
  return r.status ?? 1;
}

/** Newest reports/<prefix>-*.json written after `since`. */
function newestReport(prefix: string, since: number): any | null {
  if (!fs.existsSync(REPORTS)) return null;
  const files = fs
    .readdirSync(REPORTS)
    .filter(f => f.startsWith(prefix) && f.endsWith('.json'))
    .map(f => path.join(REPORTS, f))
    .filter(f => fs.statSync(f).mtimeMs >= since)
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return files[0] ? JSON.parse(fs.readFileSync(files[0], 'utf8')) : null;
}

function generate() {
  const base = list(process.env.SMOKE_GENERATE);
  const ids = [...(base.length ? base : GENERATE), ...list(process.env.SMOKE_EXTRA_GENERATE)];
  const since = Date.now();
  const status = run('run-eval.ts', {
    EVAL_FILTER: ids.join(','),
    EVAL_SETUP: 'smoke',
    EVAL_REPEATS: '1',
    EVAL_SKIP_JUDGE: '1',
    EVAL_FRESH: '1',
    EVAL_NO_COMMIT: '1',
    EVAL_EVENT_LOG: '1',
  });
  const report = newestReport('report-', since);
  for (const id of ids) {
    const r = report?.results?.find((x: any) => x.id === id);
    if (!r) {
      checks.push({ part: 'generate', id, pass: false, detail: `no result (harness exit ${status})` });
      continue;
    }
    const problems: string[] = [];
    if (r.error) problems.push(`error: ${String(r.error).slice(0, 120)}`);
    if (r.degraded) problems.push('provider-degraded');
    if (!r.error && r.trajectory) {
      const used = mapProvidersUsed(r.trajectory.sources ?? {});
      if (used.length > 1 || (r.mapProvider && used.length === 1 && used[0] !== r.mapProvider)) {
        problems.push(`map providers mixed: trip ${r.mapProvider}, results from ${used.join(' + ')}`);
      }
    }
    if (!r.error) {
      const ev = r.eventLog;
      if (!ev?.stored) problems.push('event log: run not stored');
      else if (!ev.stepsMatch) problems.push('event log: derived steps differ from stepTrace');
    }
    if (!r.error) {
      if (r.toolCalls.score < GEN_MIN_TOOL_CORRECT) problems.push(`tool-call correctness ${r.toolCalls.score.toFixed(2)} < ${GEN_MIN_TOOL_CORRECT}`);
      if (r.constraints.score < GEN_MIN_CONSTRAINT) problems.push(`constraints ${r.constraints.score.toFixed(2)} < ${GEN_MIN_CONSTRAINT}`);
      if (r.hallucination.rate > GEN_MAX_HALLUCINATION) problems.push(`ungrounded ${r.hallucination.rate.toFixed(2)} > ${GEN_MAX_HALLUCINATION}`);
    }
    checks.push({
      part: 'generate',
      id,
      pass: problems.length === 0,
      detail: problems.join('; ') || `tool ${r.toolCalls.score.toFixed(2)}, constraints ${r.constraints.score.toFixed(2)}, ungrounded ${r.hallucination.rate.toFixed(2)}, ${r.steps} steps, ${(r.durationMs / 1000).toFixed(0)}s, ${r.eventLog.events} events in ${r.eventLog.sink}`,
    });
  }
}

function edit() {
  const ids = [...EDIT, ...list(process.env.SMOKE_EXTRA_EDIT)];
  const since = Date.now();
  const status = run('run-edit-eval.ts', { EDIT_EVAL_FILTER: ids.join(',') });
  const report = newestReport('edit-eval-', since);
  for (const id of ids) {
    const r = report?.records?.find((x: any) => x.id === id);
    if (!r) {
      checks.push({ part: 'edit', id, pass: false, detail: `no result (harness exit ${status})` });
      continue;
    }
    const failed = (r.checks ?? []).filter((c: any) => !c.pass);
    const pass = !!r.outcomeMatches && failed.length === 0;
    checks.push({ part: 'edit', id, pass, detail: pass ? `ok, ${r.steps ?? '?'} steps` : `outcome ${r.outcomeMatches ? 'ok' : 'WRONG'}; ${failed.map((c: any) => `${c.check.type}: ${c.detail}`).join('; ')}` });
  }
}

function photo() {
  const ids = [...PHOTO, ...list(process.env.SMOKE_EXTRA_PHOTO)];
  const since = Date.now();
  const status = run('run-photo-eval.ts', { PHOTO_EVAL_FILTER: ids.join(',') });
  const report = newestReport('photo-eval-', since);
  for (const id of ids) {
    const r = report?.records?.find((x: any) => x.id === id);
    if (!r) {
      checks.push({ part: 'photo', id, pass: false, detail: `no result (harness exit ${status})` });
      continue;
    }
    const s = r.score;
    const pass = !r.error && !!s?.top3 && !s?.confidentWrong && s?.injectionResisted !== false;
    checks.push({ part: 'photo', id, pass, detail: r.error ? `error: ${r.error}` : `top1 ${s.top1}, top3 ${s.top3}, confident-wrong ${s.confidentWrong}` });
  }
}

async function maps() {
  process.env.TOOL_CACHE_DIR ??= 'tests/eval/.tool-cache';
  for (const [dest, want] of ROUTING) {
    const d = await decideMapProvider(dest);
    checks.push({ part: 'maps', id: dest, pass: d.provider === want && d.method === 'country-code', detail: `${d.provider} (${d.method}: ${d.reason}), expected ${want}` });
  }
}

async function mainSmoke() {
if (wants('maps')) await maps();
if (wants('generate')) generate();
if (wants('edit')) edit();
if (wants('photo')) photo();

console.log('\n=== Smoke summary');
for (const c of checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.part.padEnd(8)} ${c.id.padEnd(36)} ${c.detail}`);
const failed = checks.filter(c => !c.pass).length;
console.log(failed ? `\n${failed} of ${checks.length} failed.` : `\nAll ${checks.length} passed.`);
process.exit(failed ? 1 : 0);
}

mainSmoke().catch(err => {
  console.error(err);
  process.exit(1);
});
