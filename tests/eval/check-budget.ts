/**
 * Checks the budget tables (supabase/migrations/0005_usage_budget.sql)
 * without any model call: caps are enforced all-or-nothing, concurrent
 * increments are not lost, the run lock works, and the anon key can reach
 * none of it. Uses its own subjects ("check-…") and deletes them afterwards.
 *
 *   npm run check:budget
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { SupabaseUsageStore, type UsageItem } from '../../server/rateLimit';

async function main() {
  const url = process.env.SUPABASE_URL!;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  if (!url || !key) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed');
  const store = new SupabaseUsageStore(url, key);
  const db = createClient(url, key, { auth: { persistSession: false } });
  const subject = `check-${randomUUID().slice(0, 8)}`;
  const item = (over: Partial<UsageItem>): UsageItem => ({ scope: 'client', subject, period: 'day:2026-12-30', metric: 'units', amount: 3, cap: 6, ...over });
  const results: Array<[string, boolean]> = [];
  try {
    results.push(['within cap: counted', (await store.consume([item({})])).ok]);
    results.push(['second within cap: counted', (await store.consume([item({})])).ok]);
    const over = await store.consume([item({})]);
    results.push(['over cap: refused, says which cap', !over.ok && (over as any).cap === 6 && (over as any).count === 6]);

    // All-or-nothing: the second item is over its cap, so the first must not be counted either.
    const other = item({ subject: `${subject}-b`, cap: 100 });
    const mixed = await store.consume([other, item({})]);
    results.push(['mixed request refused as a whole', !mixed.ok && (await store.read('client', `${subject}-b`, 'day:2026-12-30', 'units')) === 0]);

    // 20 concurrent +1s on one counter: none lost.
    const c = item({ subject: `${subject}-c`, amount: 1, cap: 0 });
    await Promise.all(Array.from({ length: 20 }, () => store.consume([c])));
    results.push(['20 concurrent increments all counted', (await store.read('client', `${subject}-c`, 'day:2026-12-30', 'units')) === 20]);

    // Run lock.
    const lockSubject = `${subject}-lock`;
    const r1 = randomUUID();
    const r2 = randomUUID();
    results.push(['lock taken', await store.acquireLock(lockSubject, r1, 60)]);
    results.push(['second holder refused', !(await store.acquireLock(lockSubject, r2, 60))]);
    results.push(['same run may re-take its lock', await store.acquireLock(lockSubject, r1, 60)]);
    await store.releaseLock(lockSubject, r1);
    results.push(['after release another run gets it', await store.acquireLock(lockSubject, r2, 60)]);
    await store.releaseLock(lockSubject, r2);
    const r3 = randomUUID();
    await store.acquireLock(lockSubject, r3, 0); // expires immediately
    await new Promise(r => setTimeout(r, 1100));
    results.push(['an expired lock can be taken over', await store.acquireLock(lockSubject, randomUUID(), 60)]);

    // Anon key: no rows, no functions.
    const anon = createClient(url, process.env.SUPABASE_ANON_KEY!, { auth: { persistSession: false } });
    const rows = await anon.from('usage_counters').select('subject').like('subject', `${subject}%`);
    results.push(['anon key sees no counters', (rows.data?.length ?? 0) === 0]);
    const rpc = await anon.rpc('consume_usage', { p_items: [item({ subject: `${subject}-anon` })] });
    results.push(['anon key cannot call consume_usage', !!rpc.error]);
  } finally {
    await db.from('usage_counters').delete().like('subject', `${subject}%`);
    await db.from('run_locks').delete().like('subject', `${subject}%`);
  }
  for (const [name, ok] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(failed ? `\n${failed} check(s) failed.` : `\nAll ${results.length} checks passed.`);
  process.exit(failed ? 1 : 0);
}

main().catch(err => {
  console.error(err?.message ?? err);
  process.exit(1);
});
