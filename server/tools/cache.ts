import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { NO_STORE_SOURCES } from './registry';

/**
 * Disk-backed read-through cache for external tool calls, keyed by
 * provider + tool + arguments. OFF unless TOOL_CACHE_DIR is set — meant for
 * the eval harness and the v2 learning loop, not production:
 *
 *   TOOL_CACHE_DIR=tests/eval/.tool-cache npm run eval
 *
 * Why: (1) saves Geoapify/ORS free-tier quota across hundreds of repeated
 * runs, (2) makes ablation runs see identical tool outputs, and (3) keeps
 * runs reproducible on days Overpass is down.
 *
 * Only "good" results are written (see `shouldStore`): an empty search or
 * null lookup during an outage is NOT cached, otherwise one bad day would
 * freeze the outage into every later run. Read per call, not at import, so
 * tests can toggle it.
 *
 * TOOL_CACHE_MODE (plan item 21, recording / replay of external APIs):
 *   read-through  the default with a TOOL_CACHE_DIR: reuse a recorded good
 *                 result, else call live and record it if good
 *   record        always call live; record every result, good or not
 *                 (marked), so a run can later be replayed exactly
 *   replay        never touch the network (http.ts refuses every request):
 *                 a recorded result, good or not, or a ReplayMissError
 * The first key part is always the provider (amap / mapbox = the free
 * international chain / geoapify-http / wikivoyage; google later), so results
 * of different providers never share an entry; each entry also records it as
 * `provider`. Google Maps content must not be stored (item 41): calls whose
 * provider is in NO_STORE_SOURCES are never read from or written to the
 * cache (and cannot be replayed). Recordings stay in the gitignored cache
 * directory.
 */
export function toolCacheDir(): string | null {
  const dir = process.env.TOOL_CACHE_DIR;
  return dir && dir.trim() ? dir.trim() : null;
}

export type ToolCacheMode = 'off' | 'read-through' | 'record' | 'replay';

export function toolCacheMode(): ToolCacheMode {
  const raw = process.env.TOOL_CACHE_MODE?.trim();
  if (!toolCacheDir()) {
    if (raw === 'replay' || raw === 'record') throw new Error(`TOOL_CACHE_MODE=${raw} needs TOOL_CACHE_DIR`);
    return 'off';
  }
  if (!raw) return 'read-through';
  if (raw === 'read-through' || raw === 'record' || raw === 'replay') return raw;
  throw new Error(`TOOL_CACHE_MODE must be read-through, record or replay (got "${raw}")`);
}

/** A replayed run asked for a tool result that was never recorded. */
export class ReplayMissError extends Error {
  constructor(readonly key: unknown[]) {
    super(`not recorded (replay mode): ${JSON.stringify(key).slice(0, 200)}`);
    this.name = 'ReplayMissError';
  }
}

export function toolCacheKey(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

const stats = { hits: 0, misses: 0, writes: 0 };
export function toolCacheStats() {
  return { ...stats };
}

export async function cachedToolCall<T>(
  parts: unknown[],
  fn: () => Promise<T>,
  shouldStore: (value: T) => boolean,
): Promise<T> {
  const mode = toolCacheMode();
  if (mode === 'off') return fn();
  const provider = String(parts[0] ?? '');
  if (NO_STORE_SOURCES.includes(provider)) {
    if (mode === 'replay') throw new ReplayMissError(parts);
    return fn();
  }
  const dir = toolCacheDir()!;

  const file = path.join(dir, `${toolCacheKey(parts)}.json`);
  if (mode !== 'record' && existsSync(file)) {
    try {
      const entry = JSON.parse(readFileSync(file, 'utf8'));
      // `good: false` entries exist only for exact replay; read-through calls live for them.
      if (mode === 'replay' || entry.good !== false) {
        stats.hits++;
        return entry.value as T;
      }
    } catch {
      // Corrupt entry: fall through and overwrite it.
    }
  }
  if (mode === 'replay') {
    stats.misses++;
    throw new ReplayMissError(parts);
  }

  stats.misses++;
  const value = await fn();
  const good = shouldStore(value);
  if (good || mode === 'record') {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify({ key: parts, provider, savedAt: new Date().toISOString(), ...(good ? {} : { good: false }), value }));
      stats.writes++;
    } catch (err) {
      console.warn(`[tool-cache] write failed for ${file}:`, (err as Error).message);
    }
  }
  return value;
}
