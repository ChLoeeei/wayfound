/**
 * Standalone agent evaluation harness.
 *
 * Runs the live DeepSeek tool-use agent against a fixed set of planning
 * queries (tests/eval/cases.json) and scores each run on:
 *   1. Tool-call correctness  — did it call the right tools, with valid
 *      args, without referencing POIs it never searched for?
 *   2. Constraint satisfaction — day count, schema validity, budget
 *      adherence, special-needs coverage.
 *   3. Hallucination rate     — what fraction of places in the final
 *      itinerary don't trace back to an actual search_places result?
 *      Grounded via Amap for mainland China and Mapbox everywhere else
 *      (see server/tools/provider.ts's getMapProvider).
 *   4. (optional) LLM-as-judge itinerary quality — reuses the 7-dimension
 *      rubric from tests/fuzzy/judge.ts.
 *
 * This is a reporting tool, not a CI gate — see tests/fuzzy/run.test.ts for
 * the smaller, pass/fail vitest suite that runs in CI.
 *
 * Cases (cases.json v2): 60 queries with a FROZEN train/test split, 15
 * domestic + 15 international on each side, each destination in exactly
 * one split. `train` feeds the v2 learning loop only; every headline
 * number comes from `test`. tests/unit/eval-cases.test.ts guards this.
 *
 * Usage:
 *   npm run eval                         # test split, 1 repeat, with LLM-judge
 *   npm run eval:test                    # test split, 3 repeats (headline numbers)
 *   EVAL_SPLIT=train npm run eval        # train | test | all (default test)
 *   EVAL_REPEATS=3 npm run eval          # repeat every case N times -> mean ± spread
 *   EVAL_FILTER=tokyo-family-food-culture npm run eval   # specific ids (overrides EVAL_SPLIT)
 *   EVAL_SKIP_JUDGE=1 npm run eval       # skip the judge (reward then excludes the judge term)
 *   EVAL_TEMPERATURE=0.7 npm run eval    # agent loop temperature (default 0.6)
 *   EVAL_DEGRADED_RERUNS=1               # reruns per run hit by provider errors (default 1, 0 = off)
 *   EVAL_SETUP=baseline                  # label for the ablation row this run belongs to
 *   TOOL_CACHE_DIR=tests/eval/.tool-cache  # replay tool responses (see server/tools/cache.ts)
 *
 * A full-split run (no EVAL_FILTER) also writes a compact, committable
 * summary to tests/eval/results/ with the case ids, cases.json hash, git
 * commit and env flags that produced it.
 *
 * Every run also writes tests/eval/reports/mapbox-errors-<timestamp>.log,
 * two sections: (1) every failed Mapbox-path tool call (HTTP status,
 * Mapbox's own error body, which function, the model's args) plus
 * search_places calls that came back HTTP-200-but-zero-results (a
 * language/format mismatch wouldn't necessarily throw — it'd just find
 * nothing); (2) every search_places request's exact outgoing method + full
 * URL + query params, success or failure, for replaying one directly
 * against Mapbox. Written every run, even when empty, so the filename is
 * predictable.
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import OpenAI from 'openai';
import { createHash } from 'crypto';
import { execSync } from 'child_process';
import { generateItinerary, type ToolCallRecord, type AgentStepRecord, type AgentUsage } from '../../server/agent';
import type { RubricResult } from '../fuzzy/judge';
import { getMapProvider } from '../../server/tools/provider';
import { decideMapProvider } from '../../server/maps';
import { computeGroundingWarning } from '../../server/tools/attributions';
import { drainMapboxRequestLog, type MapboxRequestLogEntry } from '../../server/tools/mapbox';
import {
  computeReward,
  REWARD_VERSION,
  REWARD_WEIGHTS,
  type Reward,
  type EvalCase,
  type ToolCallScore,
  type ConstraintScore,
  type HallucinationScore,
  type DestinationContextScore,
} from './scoring';
import type { Itinerary } from '../../src/types';
import { SCORING_SOURCES, scoreRun } from './score-run';
import { loadLibrary } from '../../server/experience/library';
import { lessonsForDestination } from '../../server/experience/retrieve';
import { allCases, caseHash, caseSetVersion, isHardCase, parseSplit, selectCases } from './cases';
import { summarizeRuns, fmtSpread, toRunMetrics, type GroupSummary } from './aggregate';
import { toolCacheDir, toolCacheStats } from '../../server/tools/cache';
import { geoapifyMeterSnapshot } from '../../server/tools/geoapify';
import { createDeepSeekClient, isInfraError } from '../../server/llm';
import { CheckpointStore, addDailyUsage, budgetExhausted, codeFingerprint, configKey, readDailyUsage } from './progress';
import { MemorySink, RunRecorder, sinkFromEnv, stepsFromEvents, type EventSink } from '../../server/events';
import { summarizeTrajectories, trajectoryFromEvents, type TrajectoryMetrics } from './trajectory';

/**
 * EVAL_EVENT_LOG=1: also write each run to the event log (config "eval",
 * sink from SUPABASE_SERVICE_ROLE_KEY / EVENT_LOG like the server), read it
 * back, and check the steps derived from it equal the in-memory stepTrace.
 * Used by the smoke suite; off by default so full evals don't fill the log.
 */
const eventSink: EventSink | null = process.env.EVAL_EVENT_LOG === '1' ? sinkFromEnv() : null;
/** Order-insensitive comparison key (the trace view's meaning, not its key order). */
const canonical = (v: any): any =>
  Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
const timeless = (xs: AgentStepRecord[]) => JSON.stringify(canonical(xs.map(({ timestamp: _t, ...x }) => x)));

async function checkEventLog(recorder: RunRecorder, stepTrace: AgentStepRecord[]) {
  await recorder.finish('ok'); // no-op when generateItinerary already finished it; waits for the writes
  const stored = await eventSink!.readRun(recorder.runId);
  if (!stored) return { runId: recorder.runId, sink: eventSink!.name, stored: false, stepsMatch: false, events: 0 };
  return {
    runId: recorder.runId,
    sink: eventSink!.name,
    stored: true,
    status: stored.run.status,
    events: stored.events.length,
    stepsMatch: timeless(stepsFromEvents(stored.events)) === timeless(stepTrace),
  };
}

const filterIds = (process.env.EVAL_FILTER ?? '').split(',').map(s => s.trim()).filter(Boolean);
const split = parseSplit(process.env.EVAL_SPLIT);
const cases = selectCases(allCases, { split, filterIds });
const skipJudge = process.env.EVAL_SKIP_JUDGE === '1';
const repeats = Math.max(1, Math.floor(Number(process.env.EVAL_REPEATS ?? 1)) || 1);
const temperature = process.env.EVAL_TEMPERATURE !== undefined ? Number(process.env.EVAL_TEMPERATURE) : undefined;
const degradedReruns = Math.max(0, Math.floor(Number(process.env.EVAL_DEGRADED_RERUNS ?? 1)) || 0);
const setupLabel = process.env.EVAL_SETUP?.trim() || 'default';
const geoapifyDailyLimit = Math.floor(Number(process.env.EVAL_GEOAPIFY_DAILY_LIMIT ?? 2700)) || 2700;
const freshStart = process.env.EVAL_FRESH === '1';
const allowCodeChange = process.env.EVAL_ALLOW_CODE_CHANGE === '1';
/** How long to wait before retrying a run invalidated by a Geoapify 429/quota error. */
const limitRetryWaitMs = Math.max(0, Number(process.env.EVAL_LIMIT_RETRY_WAIT_MS ?? 60000));

/**
 * EVAL_LIBRARY=<library.json>: plan every case with experience-library
 * lessons (v2 Core 1). The library's content hash is part of the
 * checkpoint key, so a changed library is a new setup, never a resume.
 */
const libraryPath = process.env.EVAL_LIBRARY?.trim() || null;
const library = libraryPath ? loadLibrary(path.resolve(libraryPath)) : null;
if (libraryPath && !fs.existsSync(path.resolve(libraryPath))) {
  console.error(`EVAL_LIBRARY=${libraryPath} does not exist.`);
  process.exit(1);
}

const REPORTS_DIR = path.join(process.cwd(), 'tests', 'eval', 'reports');
const USAGE_FILE = path.join(REPORTS_DIR, 'geoapify-usage.json');

interface CaseResult {
  id: string;
  /** caseHash() of the case as run; a mismatch with the current cases.json invalidates the run. Absent on runs saved before v3. */
  caseHash?: string;
  destination: string;
  region: 'domestic' | 'international';
  /** 1-based repeat index. */
  repeat: number;
  /** 1 + number of reruns this run needed because of provider-side errors. */
  attempts: number;
  /** Still provider-degraded after all reruns (see isProviderDegraded). */
  degraded: boolean;
  steps: number;
  usage: AgentUsage;
  /** Real Geoapify HTTP requests this run made (cache hits excluded). */
  geoapifyRequests: number;
  /** Token usage of the LLM-judge call(s) for this run, kept apart from the agent's own usage. */
  judgeUsage: AgentUsage;
  reward: Reward;
  durationMs: number;
  error?: string;
  toolCalls: ToolCallScore;
  constraints: ConstraintScore;
  hallucination: HallucinationScore;
  destinationContext: DestinationContextScore;
  judge?: RubricResult;
  /** Set when the judge call itself failed; the run's other scores still count, the reward omits the judge term. */
  judgeError?: string;
  /** The map provider the run used (server/maps). Absent on runs saved before it. */
  mapProvider?: string;
  /** How the run got there (tests/eval/trajectory.ts, item 22). Absent on runs saved before it. */
  trajectory?: TrajectoryMetrics;
  /** Event-log check (EVAL_EVENT_LOG=1). */
  eventLog?: { runId: string; sink: string; stored: boolean; stepsMatch: boolean; events: number; status?: string };
  /** Experience-library lesson ids injected into this run's system prompt (EVAL_LIBRARY). */
  usedLessonIds?: string[];
  /** For a failed segmented run: where its raw model replies were saved (under reports/). */
  rawRepliesFile?: string;
  /** Set when the run failed because of the network/API service (see isInfraError); such a run is never checkpointed. */
  infraError?: string;
  /**
   * Path (relative to tests/eval/reports/) to this case's full generated
   * itinerary JSON — coordinates, aiNote text, the whole day-by-day plan,
   * plus sourceAttributions/groundingWarning exactly as a real API
   * response would carry them. Absent for a case that failed to generate
   * at all (nothing to save). Kept as a sibling file rather than inlined
   * into the summary report so report-*.json/latest.json stay small and
   * diffable even as itineraries get long; scoring only ever needed the
   * trace, not the full object, until now (manual review does).
   */
  itineraryFile?: string;
}

interface MapboxDiagnosticEntry {
  caseId: string;
  destination: string;
  step: number;
  toolName: string;
  args: Record<string, any>;
  kind: 'error' | 'empty-result';
  detail: string;
}

/**
 * Scan one case's tool-call trace for Mapbox-path problems, for the
 * mapbox-errors-<timestamp>.log file. Two kinds:
 *   - 'error': the call actually failed (HTTP status + Mapbox's error body,
 *     already baked into resultSummary by mapbox.ts / summariseToolResult).
 *   - 'empty-result': search_places returned HTTP 200 with zero POIs — not
 *     a thrown error at all, so it would never show up as `!ok`, but
 *     exactly what a language/format mismatch would produce (see the
 *     hypothesis this is here to check).
 * Only collected for cases whose destination actually routes to Mapbox —
 * an Amap-side failure isn't part of what we're diagnosing here.
 */
function collectMapboxDiagnostics(c: EvalCase, trace: ToolCallRecord[]): MapboxDiagnosticEntry[] {
  if (getMapProvider(c.destination) !== 'mapbox') return [];
  const entries: MapboxDiagnosticEntry[] = [];
  for (const t of trace) {
    if (!t.ok) {
      entries.push({
        caseId: c.id,
        destination: c.destination,
        step: t.step,
        toolName: t.name,
        args: t.args,
        kind: 'error',
        detail: t.resultSummary,
      });
    } else if (t.name === 'search_places' && /^0 result/.test(t.resultSummary)) {
      entries.push({
        caseId: c.id,
        destination: c.destination,
        step: t.step,
        toolName: t.name,
        args: t.args,
        kind: 'empty-result',
        detail: t.resultSummary,
      });
    }
  }
  return entries;
}

type RunInfo = Pick<CaseResult, 'id' | 'caseHash' | 'usedLessonIds' | 'destination' | 'region' | 'repeat' | 'attempts' | 'degraded' | 'steps' | 'usage' | 'judgeUsage' | 'geoapifyRequests' | 'durationMs'>;

const emptyUsage = (): AgentUsage => ({ promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0, completions: 0 });

/** A failed generation scores as the worst case on every term (halluc 1, reward -0.5), never skipped. */
function failedResult(info: RunInfo, message: string): CaseResult {
  return {
    ...info,
    reward: computeReward({ toolCorrect: 0, constraint: 0, judgeOutOf5: null, hallucinationRate: 1 }),
    error: message,
    toolCalls: { score: 0, totalCalls: 0, errorCalls: 0, usedSearchPlaces: false, invalidPoiRefs: 0, issues: ['generation failed'] },
    constraints: { score: 0, schemaValid: false, dayCountMatches: false, budgetAdherence: 0, specialNeedsAddressed: 0, issues: ['generation failed'] },
    hallucination: { rate: 1, verifiable: false, totalPlaces: 0, unverifiedPlaceNames: [] },
    destinationContext: { called: false, calledCount: 0, successCount: 0, attributionConsistent: true, score: 1, issues: [] },
  };
}

/**
 * Run hygiene (v2 plan): a run is provider-degraded when a search_places
 * call errored, or most searches came back empty (computeGroundingWarning).
 * That reflects Overpass/Geoapify having a bad day, not the agent, so the
 * run is retried (EVAL_DEGRADED_RERUNS) and flagged if it stays degraded.
 */
function isProviderDegraded(trace: ToolCallRecord[]): boolean {
  return trace.some(t => t.name === 'search_places' && !t.ok) || computeGroundingWarning(trace);
}

function regionOf(c: EvalCase): 'domestic' | 'international' {
  return c.region ?? (getMapProvider(c.destination) === 'amap' ? 'domestic' : 'international');
}

async function main() {
  if (!process.env.DEEPSEEK_API_KEY && process.env.EVAL_PRINT_CHECKPOINT !== '1') {
    console.error('DEEPSEEK_API_KEY is not set — the eval harness calls the live agent, so it needs a real key.');
    process.exit(1);
  }
  if (cases.length === 0) {
    console.error('No cases matched EVAL_FILTER.');
    process.exit(1);
  }

  const client = createDeepSeekClient();

  console.log(
    `\nRunning eval harness: ${cases.length} case(s) × ${repeats} repeat(s), split=${filterIds.length ? `filter(${filterIds.join(',')})` : split}, setup=${setupLabel}` +
      `${skipJudge ? ', LLM-judge skipped' : ''}${temperature !== undefined ? `, temperature=${temperature}` : ''}${toolCacheDir() ? `, tool cache=${toolCacheDir()}` : ''}\n`,
  );

  // Computed once up front so per-run itinerary files can be named with it as they're generated.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const itinerariesDir = path.join(REPORTS_DIR, 'itineraries');
  fs.mkdirSync(itinerariesDir, { recursive: true });

  // ---- Checkpoint: same command = same directory = resume ----
  const meta = buildMeta(stamp);
  // The case set is not part of the key: runs are per case (with a per-run caseHash), so adding
  // cases to a split just adds runs to the same checkpoint, like raising EVAL_REPEATS does.
  const { stamp: _s, gitCommit: _g, gitDirty: _d, repeats: _r, caseSetVersion: _v, casesSha256: _h, caseIds: _ids, ...resultAffecting } = meta;
  const ckptDir = path.join(REPORTS_DIR, 'checkpoints', `${meta.setup}-${meta.split}-${configKey(resultAffecting)}`);
  if (process.env.EVAL_PRINT_CHECKPOINT === '1') {
    // Prints where this exact configuration checkpoints, without running anything.
    console.log(path.relative(process.cwd(), ckptDir));
    return;
  }
  const store = new CheckpointStore<CaseResult>(ckptDir);
  if (freshStart) {
    const archived = store.archive();
    if (archived) console.log(`EVAL_FRESH=1: previous checkpoint moved to ${path.relative(process.cwd(), archived)}`);
  }
  const refusal = store.open(resultAffecting, codeFingerprint(process.cwd(), SCORING_SOURCES), allowCodeChange, process.env.EVAL_CODE_CHANGE_NOTE ?? '');
  if (refusal) {
    console.error(`Refusing to resume: ${refusal}`);
    process.exit(1);
  }
  // Runs saved as failures that were really network/API outages (recorded
  // before infra errors were classified) get redone, not scored.
  // A case whose content changed since its runs were saved: redo those runs only.
  const byId = new Map(cases.map(c => [c.id, c]));
  const changedCases = store.invalidate(r => !!r.caseHash && byId.has(r.id) && r.caseHash !== caseHash(byId.get(r.id)!));
  if (changedCases.length) console.log(`Moved ${changedCases.length} run(s) of edited case(s) to invalidated/ to be redone: ${changedCases.join(', ')}`);
  const reclassified = store.invalidate(r => !!r.infraError || (!!r.error && isInfraError({ message: r.error })) || (!!r.judgeError && isInfraError({ message: r.judgeError })));
  if (reclassified.length) console.log(`Moved ${reclassified.length} network-failure run(s) to invalidated/ to be redone: ${reclassified.join(', ')}`);
  const total = cases.length * repeats;
  const already = cases.reduce((n, c) => n + Array.from({ length: repeats }, (_, i) => store.has(c.id, i + 1)).filter(Boolean).length, 0);
  console.log(`Checkpoint: ${path.relative(process.cwd(), ckptDir)} — ${already}/${total} run(s) already done${already ? ', skipping them' : ''}`);

  const startUsage = readDailyUsage(USAGE_FILE);
  console.log(`Geoapify today (UTC ${startUsage.date}, eval harness only): ${startUsage.requests}/${geoapifyDailyLimit} request(s)\n`);

  const mapboxDiagnostics: MapboxDiagnosticEntry[] = [];
  const mapboxRequests: Array<MapboxRequestLogEntry & { caseId: string; destination: string }> = [];
  let stopReason: string | null = null;
  let meterSeen = geoapifyMeterSnapshot().requests;
  const flushUsage = () => {
    const now = geoapifyMeterSnapshot().requests;
    const u = addDailyUsage(USAGE_FILE, now - meterSeen);
    meterSeen = now;
    return u;
  };

  // Repeat-major order: one full pass over the cases per repeat, so a run
  // stopped by the budget still has complete repeats rather than a few cases × 3.
  outer: for (let repeat = 1; repeat <= repeats; repeat++) {
    if (repeats > 1) console.log(`--- repeat ${repeat}/${repeats} ---`);
    for (const c of cases) {
      if (store.has(c.id, repeat)) continue;
      const usage = flushUsage();
      if (budgetExhausted(usage, geoapifyDailyLimit)) {
        stopReason = `Geoapify daily budget reached (${usage.requests}/${geoapifyDailyLimit} on ${usage.date} UTC)`;
        break outer;
      }
      const outcome = await runValidated(c, repeat, client, stamp, itinerariesDir, mapboxDiagnostics, mapboxRequests);
      flushUsage();
      if (outcome.kind === 'limit') {
        stopReason = `Geoapify kept returning 429/quota errors for ${c.id} r${repeat}; the run was not counted`;
        break outer;
      }
      if (outcome.kind === 'infra') {
        stopReason = `network/API errors kept failing ${c.id} r${repeat} (${outcome.message.slice(0, 120)}); the run was not counted`;
        break outer;
      }
      store.save(c.id, repeat, outcome.result);
    }
  }

  // Reports always cover every completed run in this checkpoint, from all sessions.
  const results: CaseResult[] = [];
  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const c of cases) {
      const r = store.load(c.id, repeat);
      if (r) results.push(r);
    }
  }
  const complete = results.length === total;
  if (results.length > 0) {
    writeReports(results, stamp, {
      ...meta,
      complete,
      completedRuns: results.length,
      plannedRuns: total,
      acceptedCodeChanges: store.manifest()?.acceptedCodeChanges ?? [],
    });
    if (filterIds.length === 0 && complete) {
      // The committed record must disclose how its runs were assembled (code changes accepted mid-checkpoint, reused runs, migrations).
      writeCommittedResult(results, stamp, { ...meta, acceptedCodeChanges: store.manifest()?.acceptedCodeChanges ?? [], checkpointMigrations: (store.manifest() as any)?.migrations ?? [] });
    }
    printSummary(results);
  }
  writeMapboxDiagnosticsLog(mapboxDiagnostics, mapboxRequests, stamp);
  if (toolCacheDir()) {
    const st = toolCacheStats();
    console.log(`Tool cache: ${st.hits} hit(s), ${st.misses} miss(es), ${st.writes} write(s)`);
  }
  const g = geoapifyMeterSnapshot();
  const finalUsage = readDailyUsage(USAGE_FILE);
  console.log(
    `Geoapify this session: ${g.requests} request(s), ${g.rateLimited} × 429, ${g.quotaErrors} × 401/402/403; today ${finalUsage.requests}/${geoapifyDailyLimit}`,
  );
  if (!complete) {
    console.log(
      `\nSTOPPED${stopReason ? `: ${stopReason}` : ''}. Progress saved: ${results.length}/${total} run(s) done.` +
        `\nRun the exact same command again (e.g. after 00:00 UTC) to continue; completed runs are skipped.`,
    );
    // Non-zero so a chained command (npm run eval:baseline) does not start the next row.
    process.exitCode = 2;
  } else {
    console.log(`\nAll ${total} run(s) complete.`);
  }
}

type RunOutcome = { kind: 'ok'; result: CaseResult } | { kind: 'limit' } | { kind: 'infra'; message: string };

/**
 * Any Geoapify 429 or quota/auth rejection during a run makes it INVALID:
 * those calls degrade to "found nothing", which would be scored as agent
 * hallucination. An invalid run is discarded (never checkpointed), and
 * retried once after a wait; if it is still invalid the session stops so
 * the run is redone on resume.
 */
async function runValidated(
  c: EvalCase,
  repeat: number,
  client: OpenAI,
  stamp: string,
  itinerariesDir: string,
  mapboxDiagnostics: MapboxDiagnosticEntry[],
  mapboxRequests: Array<MapboxRequestLogEntry & { caseId: string; destination: string }>,
): Promise<RunOutcome> {
  // Geoapify limits: 1 retry after a wait. Network/API errors: up to 3 tries
  // with growing waits (a laptop waking from sleep, a DeepSeek blip).
  let last: RunOutcome = { kind: 'limit' };
  for (let tryNo = 1; tryNo <= 3; tryNo++) {
    const r = await runCaseWithReruns(c, repeat, client, stamp, itinerariesDir, mapboxDiagnostics, mapboxRequests);
    if (r.kind === 'ok') return r;
    last = r;
    const maxTries = r.kind === 'limit' ? 2 : 3;
    if (tryNo >= maxTries) break;
    const waitMs = r.kind === 'limit' ? limitRetryWaitMs : limitRetryWaitMs * tryNo;
    console.log(
      `    ✗ INVALID (${r.kind === 'limit' ? 'Geoapify 429/quota error' : `network/API error: ${r.message.slice(0, 80)}`}) — discarded, retrying in ${Math.round(waitMs / 1000)}s`,
    );
    await new Promise(res => setTimeout(res, waitMs));
  }
  console.log('    ✗ INVALID again — stopping; this run will be redone on resume');
  return last;
}

const limitEvents = () => {
  const m = geoapifyMeterSnapshot();
  return m.rateLimited + m.quotaErrors;
};

async function runCaseWithReruns(
  c: EvalCase,
  repeat: number,
  client: OpenAI,
  stamp: string,
  itinerariesDir: string,
  mapboxDiagnostics: MapboxDiagnosticEntry[],
  mapboxRequests: Array<MapboxRequestLogEntry & { caseId: string; destination: string }>,
): Promise<RunOutcome> {
  let result: CaseResult | null = null;
  for (let attempt = 1; attempt <= 1 + degradedReruns; attempt++) {
    const isLast = attempt === 1 + degradedReruns;
    const before = limitEvents();
    const { result: r, trace } = await runCaseOnce(c, repeat, attempt, client, stamp, itinerariesDir);
    if (limitEvents() > before) {
      drainMapboxRequestLog();
      return { kind: 'limit' };
    }
    if (r.infraError) {
      drainMapboxRequestLog();
      return { kind: 'infra', message: r.infraError };
    }
    result = r;
    // Diagnostics only for the attempt we keep, so the log matches the report.
    if (!r.degraded || isLast) {
      mapboxDiagnostics.push(...collectMapboxDiagnostics(c, trace));
      for (const req of drainMapboxRequestLog()) mapboxRequests.push({ caseId: c.id, destination: c.destination, ...req });
      break;
    }
    drainMapboxRequestLog();
    console.log(`    ↻ provider-degraded run, rerunning (${attempt}/${degradedReruns})`);
  }
  return { kind: 'ok', result: result! };
}

async function runCaseOnce(
  c: EvalCase,
  repeat: number,
  attempt: number,
  client: OpenAI,
  stamp: string,
  itinerariesDir: string,
): Promise<{ result: CaseResult; trace: ToolCallRecord[] }> {
  const trace: ToolCallRecord[] = [];
  const stepTrace: AgentStepRecord[] = [];
  const usage = emptyUsage();
  const judgeUsage = emptyUsage();
  const geoapifyBefore = geoapifyMeterSnapshot().requests;
  const start = Date.now();
  const region = regionOf(c);
  const tag = repeats > 1 ? ` r${repeat}` : '';
  process.stdout.write(`  ${c.id}${tag} — ${c.destination} ${c.days}d ${c.people}p ... `);
  const lessons = library ? lessonsForDestination(library, c.destination) : undefined;
  const info = (): RunInfo => ({
    id: c.id,
    caseHash: caseHash(c),
    usedLessonIds: lessons?.ids,
    destination: c.destination,
    region,
    repeat,
    attempts: attempt,
    degraded: isProviderDegraded(trace),
    steps: stepTrace.filter(s => !s.segment).length, // agent steps only, not long-trip writing segments
    usage,
    judgeUsage,
    geoapifyRequests: geoapifyMeterSnapshot().requests - geoapifyBefore,
    durationMs: Date.now() - start,
  });
  // Every run is recorded: to the event log with EVAL_EVENT_LOG=1, else in memory only (trajectory metrics, item 22).
  const recorder = new RunRecorder(eventSink ?? new MemorySink(), { kind: 'generate', config: 'eval', destination: c.destination });
  // Same decision as the server makes before a generation (server/maps).
  const route = await decideMapProvider(c.destination);
  try {
    const itinerary = (await generateItinerary(
      {
        destination: c.destination,
        days: c.days,
        people: c.people,
        preferences: c.preferences,
        groupType: c.groupType,
        budget: c.budget,
        specialNeeds: c.specialNeeds,
      },
      { client, trace, stepTrace, usage, temperature, lessons, recorder, config: 'eval', mapProvider: route.provider },
    )) as Itinerary;
    const base = info();
    const eventLog = eventSink ? await checkEventLog(recorder, stepTrace) : undefined;
    const trajectory = trajectoryFromEvents(recorder.events);

    const { toolCalls, constraints, hallucination, destinationContext, judge, judgeError, judgeInfraError, reward } = await scoreRun({
      c,
      trace,
      itinerary,
      client,
      judgeUsage,
      skipJudge,
    });
    if (judgeInfraError) {
      console.log(`judge network error: ${judgeInfraError}`);
      return { trace, result: { ...failedResult(info(), judgeInfraError), infraError: judgeInfraError } };
    }

    const itineraryFileName = `${stamp}-${c.id}-r${repeat}.json`;
    fs.writeFileSync(path.join(itinerariesDir, itineraryFileName), JSON.stringify(itinerary, null, 2));

    console.log(
      `reward=${reward.value.toFixed(3)} tools=${toolCalls.score.toFixed(2)} constraints=${constraints.score.toFixed(2)} halluc=${(hallucination.rate * 100).toFixed(0)}%${judge ? ` judge=${judge.weighted_total}` : ''}${judgeError ? ' judge=ERROR' : ''} steps=${base.steps}${base.degraded ? ' [PROVIDER-DEGRADED]' : ''} [${base.durationMs}ms]`,
    );
    return {
      trace,
      result: { ...base, reward, toolCalls, constraints, hallucination, destinationContext, judge, judgeError, itineraryFile: `itineraries/${itineraryFileName}`, mapProvider: route.provider, trajectory, ...(eventLog ? { eventLog } : {}) },
    };
  } catch (err: any) {
    const message = err.message ?? String(err);
    if (isInfraError(err)) {
      console.log(`NETWORK/API ERROR (run discarded): ${message}`);
      return { trace, result: { ...failedResult(info(), message), infraError: message } };
    }
    console.log(`FAILED: ${message}`);
    const failed = failedResult(info(), message);
    // Segmented-generation failures carry the model's raw replies: keep them for diagnosis.
    if (Array.isArray(err?.rawReplies)) {
      const dir = path.join(REPORTS_DIR, 'raw-failures');
      fs.mkdirSync(dir, { recursive: true });
      const file = `${stamp}-${c.id}-r${repeat}-a${attempt}.json`;
      fs.writeFileSync(path.join(dir, file), JSON.stringify({ caseId: c.id, repeat, attempt, error: message, rawReplies: err.rawReplies }, null, 2));
      console.log(`    raw model replies saved to tests/eval/reports/raw-failures/${file}`);
      return { trace, result: { ...failed, rawRepliesFile: `raw-failures/${file}` } };
    }
    return { trace, result: failed };
  }
}

function buildMeta(stamp: string) {
  const casesRaw = fs.readFileSync(path.join(process.cwd(), 'tests', 'eval', 'cases.json'));
  let gitCommit: string | null = null;
  let gitDirty: boolean | null = null;
  try {
    gitCommit = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    gitDirty = execSync('git status --porcelain', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().length > 0;
  } catch {
    // Not a git checkout; leave null.
  }
  return {
    stamp,
    setup: setupLabel,
    split: filterIds.length ? 'filter' : split,
    caseSetVersion,
    casesSha256: createHash('sha256').update(casesRaw).digest('hex').slice(0, 16),
    caseIds: cases.map(c => c.id),
    repeats,
    temperature: temperature ?? 0.6,
    judge: !skipJudge,
    degradedReruns,
    rewardVersion: REWARD_VERSION,
    rewardWeights: REWARD_WEIGHTS,
    // Only present with EVAL_LIBRARY, so library-off checkpoint keys are unchanged.
    ...(library
      ? {
          library: {
            path: libraryPath,
            sha256: createHash('sha256').update(fs.readFileSync(path.resolve(libraryPath!))).digest('hex').slice(0, 16),
            libraryVersion: library.libraryVersion,
            method: library.method,
            epoch: library.epoch,
            lessons: library.lessons.length,
          },
        }
      : {}),
    gitCommit,
    gitDirty,
    flags: {
      // Sprint 2.5 step dashboard (server/agent.ts stepDashboardOn); part of the checkpoint key, so on/off never share runs.
      AGENT_STEP_DASHBOARD: process.env.AGENT_STEP_DASHBOARD !== 'off',
      DISABLE_GEOAPIFY_SIMPLIFIED_RETRY: process.env.DISABLE_GEOAPIFY_SIMPLIFIED_RETRY === 'true',
      DISABLE_ERROR_RECOVERY: process.env.DISABLE_ERROR_RECOVERY === 'true',
      TOOL_CACHE: !!toolCacheDir(),
    },
  };
}
type EvalMeta = ReturnType<typeof buildMeta> & {
  complete?: boolean;
  completedRuns?: number;
  plannedRuns?: number;
  acceptedCodeChanges?: Array<{ from: string; to: string; at: string; completedRunsBefore: number; note: string }>;
  checkpointMigrations?: Array<{ at: string; from: string; note: string }>;
};

function avg(nums: number[]): number {
  if (nums.length === 0) return 0;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

const hardIds = new Set(allCases.filter(isHardCase).map(c => c.id));

function buildSummary(results: CaseResult[]) {
  const ok = results.filter(r => !r.error);
  const called = ok.filter(r => r.destinationContext.called);
  return {
    generatedAt: new Date().toISOString(),
    caseCount: new Set(results.map(r => r.id)).size,
    runCount: results.length,
    failedRunCount: results.length - ok.length,
    degradedRunCount: results.filter(r => r.degraded).length,
    rerunCount: results.reduce((n, r) => n + (r.attempts - 1), 0),
    judgeErrorCount: results.filter(r => r.judgeError).length,
    /** Mean ± spread across repeats of each repeat's case-average; failed runs count as worst-case. */
    aggregate: summarizeRuns(results.map(toRunMetrics)),
    /** Same, restricted to the original v2 cases (no "hard" tag); null when no hard case ran. Keeps numbers comparable with pre-v3 reports. */
    aggregateCore: results.some(r => hardIds.has(r.id)) ? summarizeRuns(results.filter(r => !hardIds.has(r.id)).map(toRunMetrics)) : null,
    coreCaseCount: new Set(results.filter(r => !hardIds.has(r.id)).map(r => r.id)).size,
    // Informational, not graded — see scoring.ts's scoreDestinationContextUsage docstring.
    destinationContextUsageRate: ok.length > 0 ? called.length / ok.length : 0,
    destinationContextSuccessRate: called.length > 0 ? avg(called.map(r => (r.destinationContext.successCount > 0 ? 1 : 0))) : null,
    destinationContextAttributionWiringOkRate: ok.length > 0 ? avg(ok.map(r => r.destinationContext.score)) : 1,
    judgePassRate: ok.some(r => r.judge) ? ok.filter(r => r.judge?.pass).length / ok.filter(r => r.judge).length : null,
    /** Trajectory metrics (item 22), means over successful runs that carry them. */
    trajectory: summarizeTrajectories(ok.map(r => r.trajectory).filter((t): t is TrajectoryMetrics => !!t)),
  };
}

function headlineRows(g: GroupSummary): Array<[string, string]> {
  const m = g.metrics;
  return [
    ['Hallucination rate', fmtSpread(m.hallucinationRate, { percent: true })],
    ['Tool-call correctness', fmtSpread(m.toolCorrect)],
    ['Constraint satisfaction', fmtSpread(m.constraint)],
    ['LLM-judge (0-5)', fmtSpread(m.judge)],
    [`Reward${g.rewardIncludesJudge ? '' : ' (no judge term)'}`, fmtSpread(m.reward, { digits: 3 })],
    ['Avg steps', fmtSpread(m.steps, { digits: 1 })],
    ['Tokens per run, agent+judge (prompt / completion)', `${fmtSpread(m.promptTokens, { digits: 0 })} / ${fmtSpread(m.completionTokens, { digits: 0 })}`],
    ['  of which cached prompt tokens', fmtSpread(m.cachedPromptTokens, { digits: 0 })],
    ['Geoapify requests per run (after cache)', fmtSpread(m.geoapifyRequests, { digits: 1 })],
    ['  of which judge (prompt / completion)', `${fmtSpread(m.judgePromptTokens, { digits: 0 })} / ${fmtSpread(m.judgeCompletionTokens, { digits: 0 })}`],
  ];
}

function printSummary(results: CaseResult[]) {
  const s = buildSummary(results);
  console.log('\n=== Eval summary ===');
  console.log(
    `  ${s.caseCount} case(s), ${s.runCount} run(s): ${s.failedRunCount} failed, ${s.degradedRunCount} still provider-degraded, ${s.rerunCount} rerun(s), ${s.judgeErrorCount} judge error(s)`,
  );
  console.log(`  (mean ± sample std across ${repeats} repeat(s))`);
  const blocks: Array<[string, ReturnType<typeof summarizeRuns>]> = s.aggregateCore
    ? [[`full test set, ${s.caseCount} cases`, s.aggregate], [`original ${s.coreCaseCount} cases (no hard cases)`, s.aggregateCore]]
    : [['', s.aggregate]];
  for (const [title, agg] of blocks) {
    if (title) console.log(`  ## ${title}`);
    for (const [label, g] of [['overall', agg.overall], ['domestic', agg.domestic], ['international', agg.international]] as const) {
      if (g.runCount === 0) continue;
      console.log(`  [${label}]`);
      for (const [k, v] of headlineRows(g)) console.log(`    ${k.padEnd(50)} ${v}`);
    }
  }
  console.log(
    `  get_destination_context usage: ${(s.destinationContextUsageRate * 100).toFixed(0)}% of runs; attribution wiring OK in ${(s.destinationContextAttributionWiringOkRate * 100).toFixed(0)}%`,
  );
  console.log('====================\n');
}

function renderMarkdown(summary: ReturnType<typeof buildSummary>, results: CaseResult[], meta: EvalMeta): string {
  const lines: string[] = [];
  lines.push('# Wayfound agent eval report');
  lines.push('');
  lines.push(`Generated: ${summary.generatedAt}`);
  lines.push('');
  if (meta.complete === false) {
    lines.push(`> **PARTIAL:** ${meta.completedRuns}/${meta.plannedRuns} planned runs done. Rerun the same command to continue. Do not report these numbers yet.`);
    lines.push('');
  }
  lines.push(
    `- Setup: **${meta.setup}**, split: **${meta.split}**, ${summary.caseCount} case(s) × ${meta.repeats} repeat(s) = ${summary.runCount} run(s); temperature ${meta.temperature}; judge ${meta.judge ? 'on' : 'off'}`,
  );
  lines.push(`- Runs: ${summary.failedRunCount} failed to generate, ${summary.degradedRunCount} still provider-degraded after ${summary.rerunCount} rerun(s), ${summary.judgeErrorCount} judge error(s)`);
  lines.push(`- cases.json v${meta.caseSetVersion} sha256 \`${meta.casesSha256}\`, commit \`${meta.gitCommit ?? 'n/a'}\`${meta.gitDirty ? ' (dirty)' : ''}, reward v${meta.rewardVersion}`);
  lines.push(`- Flags: ${Object.entries(meta.flags).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  for (const ch of meta.acceptedCodeChanges ?? []) {
    lines.push(`- Code change accepted mid-run at ${ch.at} (${ch.from} -> ${ch.to}, after ${ch.completedRunsBefore} run(s)): ${ch.note || 'no note'}`);
  }
  lines.push('- Numbers are mean ± sample std across repeats of each repeat\'s case-average. Failed runs count as worst-case (halluc 100%, reward -0.5).');
  lines.push('');
  const tables: Array<[string, ReturnType<typeof summarizeRuns>]> = summary.aggregateCore
    ? [[`Full test set (${summary.caseCount} cases, incl. hard cases)`, summary.aggregate], [`Original ${summary.coreCaseCount} cases (comparable with pre-v3 reports)`, summary.aggregateCore]]
    : [['', summary.aggregate]];
  for (const [title, agg] of tables) {
    if (title) lines.push(`### ${title}`, '');
    const groups = [['Overall', agg.overall], ['Domestic', agg.domestic], ['International', agg.international]] as const;
    const shown = groups.filter(([, g]) => g.runCount > 0);
    if (shown.length === 0) {
      // e.g. only hard cases ran: the "original cases" table has no runs.
      lines.push('_No runs in this group._', '');
      continue;
    }
    lines.push(`| Metric | ${shown.map(([l]) => l).join(' | ')} |`);
    lines.push(`|---|${shown.map(() => '---:').join('|')}|`);
    const rowsByGroup = shown.map(([, g]) => headlineRows(g));
    for (let i = 0; i < rowsByGroup[0].length; i++) {
      lines.push(`| ${rowsByGroup[0][i][0]} | ${rowsByGroup.map(r => r[i][1]).join(' | ')} |`);
    }
    lines.push('');
  }
  lines.push(
    `get_destination_context (Wikivoyage) usage: ${(summary.destinationContextUsageRate * 100).toFixed(0)}% of runs; CC BY-SA attribution wiring OK in ${(summary.destinationContextAttributionWiringOkRate * 100).toFixed(0)}%.`,
  );
  lines.push('');
  lines.push('## Runs');
  lines.push('');
  lines.push('| Case | Rep | Region | Reward | Tools | Constraints | Halluc. | Judge | Steps | Notes | Time |');
  lines.push('|---|---:|---|---:|---:|---:|---:|---:|---:|---|---:|');
  for (const r of results) {
    const notes = [r.degraded ? 'provider-degraded' : '', r.attempts > 1 ? `${r.attempts} attempts` : '', r.judgeError ? 'judge error' : ''].filter(Boolean).join(', ');
    if (r.error) {
      lines.push(`| ${r.id} | ${r.repeat} | ${r.region} | ${r.reward.value.toFixed(3)} | — | — | — | — | ${r.steps} | FAILED: ${r.error} | ${r.durationMs}ms |`);
      continue;
    }
    const caseLabel = r.itineraryFile ? `[${r.id}](${r.itineraryFile})` : r.id;
    lines.push(
      `| ${caseLabel} | ${r.repeat} | ${r.region} | ${r.reward.value.toFixed(3)} | ${r.toolCalls.score.toFixed(2)} | ${r.constraints.score.toFixed(2)} | ${(r.hallucination.rate * 100).toFixed(0)}% | ${r.judge ? r.judge.weighted_total.toFixed(2) : '—'} | ${r.steps} | ${notes} | ${r.durationMs}ms |`,
    );
  }
  lines.push('');
  const withTrajectory = results.filter(r => r.trajectory && !r.error);
  if (withTrajectory.length) {
    lines.push('## Trajectory (how each run got there)');
    lines.push('');
    lines.push('| Case | Rep | Model calls | Tool calls | Errors (recovered) | Duplicates | Invalid POI ids | Memo hits | Budget stops | Forced final | Prompt tokens (cached) | Model / tool time | Sources |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---|');
    for (const r of withTrajectory) {
      const t = r.trajectory!;
      const sources = Object.entries(t.sources).map(([k, v]) => `${k} ${v}`).join(', ');
      lines.push(
        `| ${r.id} | ${r.repeat} | ${t.modelCalls} | ${t.toolCalls} | ${t.toolErrors} (${t.recoveredErrors}) | ${t.duplicateCalls} | ${t.invalidPoiRefs} | ${t.memoHits} | ${t.budgetStops} | ${t.forcedFinal ? 'yes' : '—'} | ${t.promptTokens} (${(t.cacheHitRate * 100).toFixed(0)}%) | ${(t.modelMs / 1000).toFixed(0)}s / ${(t.toolMs / 1000).toFixed(0)}s | ${sources} |`,
      );
    }
    const m = summary.trajectory;
    if (m) {
      lines.push('');
      lines.push(
        `Means over ${m.runs} run(s): ${m.modelCalls.toFixed(1)} model calls, ${m.toolCalls.toFixed(1)} tool calls, ${m.toolErrors.toFixed(2)} tool errors, ${m.duplicateCalls.toFixed(2)} duplicate calls, ${m.invalidPoiRefs.toFixed(2)} invalid POI ids, cache hit ${(m.cacheHitRate * 100).toFixed(0)}%; forced final in ${(m.forcedFinalRate * 100).toFixed(0)}% of runs, repair retry in ${(m.repairRetryRate * 100).toFixed(0)}%.`,
      );
    }
    lines.push('');
  }
  lines.push('## Issues by run');
  lines.push('');
  let anyIssues = false;
  for (const r of results) {
    const allIssues = [...r.toolCalls.issues, ...r.constraints.issues, ...r.destinationContext.issues];
    if (r.error) allIssues.push(`generation error: ${r.error}`);
    if (r.judgeError) allIssues.push(`judge error: ${r.judgeError}`);
    if (allIssues.length === 0) continue;
    anyIssues = true;
    lines.push(`**${r.id}** (repeat ${r.repeat})`);
    for (const issue of allIssues) lines.push(`- ${issue}`);
    lines.push('');
  }
  if (!anyIssues) lines.push('None.');
  return lines.join('\n');
}

function writeReports(results: CaseResult[], stamp: string, meta: EvalMeta) {
  const dir = path.join(process.cwd(), 'tests', 'eval', 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const summary = buildSummary(results);
  const payload = JSON.stringify({ meta, summary, results }, null, 2);
  const markdown = renderMarkdown(summary, results, meta);

  fs.writeFileSync(path.join(dir, `report-${stamp}.json`), payload);
  fs.writeFileSync(path.join(dir, `report-${stamp}.md`), markdown);
  fs.writeFileSync(path.join(dir, 'latest.json'), payload);
  fs.writeFileSync(path.join(dir, 'latest.md'), markdown);

  console.log(`Reports written to tests/eval/reports/report-${stamp}.{json,md} (and latest.{json,md})`);
}

/**
 * Compact, committable record of a full-split run (v2 plan: keep the case
 * list that produced each number in the repo). No itineraries or traces,
 * just meta + aggregate + per-run scalar metrics. tests/eval/reports/ stays
 * gitignored; tests/eval/results/ is meant to be committed.
 */
function writeCommittedResult(results: CaseResult[], stamp: string, meta: EvalMeta) {
  // Smoke runs (tests/eval/smoke.ts) are pass/fail checks, not results to compare against.
  if (process.env.EVAL_NO_COMMIT === '1') return;
  const dir = path.join(process.cwd(), 'tests', 'eval', 'results');
  fs.mkdirSync(dir, { recursive: true });
  const summary = buildSummary(results);
  const file = path.join(dir, `${meta.setup}-${meta.split}-${stamp}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        meta,
        aggregate: summary.aggregate,
        aggregateCore: summary.aggregateCore,
        trajectory: summary.trajectory,
        runs: results.map(r => ({ ...toRunMetrics(r), attempts: r.attempts, error: r.error, judgeError: r.judgeError, ...(r.trajectory ? { trajectory: r.trajectory } : {}) })),
      },
      null,
      2,
    ) + '\n',
  );
  console.log(`Committable result summary: ${path.relative(process.cwd(), file)}`);
}

/**
 * Diagnostics for Priority 2 prep. Two sections, one file, written every
 * run (even empty, so the filename `mapbox-errors-<stamp>.log` is
 * predictable and a clean run is visibly confirmed clean rather than just
 * absent):
 *   1. Tool-call diagnostics — every Mapbox-path failure and every
 *      HTTP-200-but-zero-results search_places call.
 *   2. Full outgoing requests — every search_places (Search Box "suggest")
 *      request's exact method + complete URL + query params as actually
 *      sent, success or failure, plus how many candidates `suggest` itself
 *      returned vs. how many survived the follow-up `retrieve` calls (so a
 *      "0 results" case can be told apart as "suggest itself found
 *      nothing" vs. "suggest found candidates but retrieve killed them
 *      all" before manually replaying a URL against Mapbox).
 */
function writeMapboxDiagnosticsLog(
  entries: MapboxDiagnosticEntry[],
  requests: Array<MapboxRequestLogEntry & { caseId: string; destination: string }>,
  stamp: string,
) {
  const dir = path.join(process.cwd(), 'tests', 'eval', 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `mapbox-errors-${stamp}.log`);

  const lines: string[] = [];
  lines.push(`Mapbox tool-call diagnostics — ${new Date().toISOString()}`);
  lines.push(`Cases in this run: ${cases.length} × ${repeats} repeat(s)${filterIds.length ? ` (EVAL_FILTER=${filterIds.join(',')})` : ` (split=${split})`}`);
  lines.push('');

  lines.push('== 1. Tool-call diagnostics ==');
  lines.push(`Entries: ${entries.length} (${entries.filter(e => e.kind === 'error').length} error, ${entries.filter(e => e.kind === 'empty-result').length} empty-result)`);
  lines.push('');
  if (entries.length === 0) {
    lines.push('No Mapbox tool-call failures or empty results recorded in this run.');
  } else {
    for (const e of entries) {
      lines.push(`[${e.caseId}] ${e.destination} (step ${e.step}) — ${e.toolName} — ${e.kind}`);
      lines.push(`  args: ${JSON.stringify(e.args)}`);
      lines.push(`  ${e.kind === 'error' ? 'error' : 'result'}: ${e.detail}`);
      lines.push('');
    }
  }

  lines.push('== 2. Full outgoing search_places (suggest) requests ==');
  lines.push(`Requests: ${requests.length}`);
  lines.push('');
  if (requests.length === 0) {
    lines.push('No search_places (Mapbox) requests recorded in this run.');
  } else {
    for (const r of requests) {
      const counts =
        r.suggestionCount === undefined
          ? '(suggest call failed — no counts)'
          : `suggest returned ${r.suggestionCount} candidate(s), ${r.retrievedCount} survived retrieve, ${r.nearbyCount} within the geographic sanity radius`;
      lines.push(`[${r.caseId}] ${r.destination} — ${r.timestamp} — strategy=${r.strategy}`);
      lines.push(`  ${r.method} ${r.url}`);
      lines.push(`  ${counts}`);
      lines.push('');
    }
  }

  fs.writeFileSync(filePath, lines.join('\n'));
  console.log(
    `Mapbox diagnostics written to tests/eval/reports/mapbox-errors-${stamp}.log (${entries.length} tool-call entries, ${requests.length} requests)`,
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
