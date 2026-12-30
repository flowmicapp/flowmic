// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §4.1 (STT-FAILOVER: the settings table)
//
// The operator's switch for a second speech route, read once when the engine
// factory is built. Off ⇒ null ⇒ nothing below the factory is even constructed,
// which is how 「off changes nothing」 is kept true by construction.

import { LANGUAGE_ANY, type PoolRoute } from '../pool/select-route';
import { POOL_ENV, type LoadedPool } from './pool-config';
import { isStreamingEngine } from './streaming-engines';

export const FAILOVER_ENABLED_ENV = 'FLOWMIC_STT_FAILOVER_ENABLED';
export const FAILOVER_STALL_ENV = 'FLOWMIC_STT_FAILOVER_STALL_MS';

/** While recording. The same limit as for a single route (card NR-448, `stall-watch.ts`); after the release never more than 4 s.
 *  It was 4_000, 「twice the furthest behind in 840 legs」, until a healthy stop of 3.85 s was found in 2.5 h of saved answers. */
export const DEFAULT_FAILOVER_STALL_MS = 6_000;
const STALL_MIN_MS = 2_000;
const STALL_MAX_MS = 10_000;

export interface FailoverConfig {
  /** A position that has stood still this long, with 2 s of audio unanswered, is a route that stopped answering. */
  readonly stallMs: number;
}

/** null = off. Neither on nor off, or on but unusable, throws, like `managed-default.ts` and `pool-config.ts` do for their own rows. */
export function readFailoverConfig(pool: LoadedPool, env: NodeJS.ProcessEnv = process.env): FailoverConfig | null {
  const on = (env[FAILOVER_ENABLED_ENV] ?? '').trim();
  if (on === '' || on === '0' || on === 'false') return null;
  // `yes`, `on`, `TRUE`: somebody meant something by it, and would find out during the outage that it meant off.
  if (on !== '1' && on !== 'true') throw new Error(`${FAILOVER_ENABLED_ENV} must be 1 or true (on), or 0, false or empty (off)`);
  const at = `${FAILOVER_ENABLED_ENV} is set but`;
  if (pool.source !== 'pool-env') throw new Error(`${at} ${POOL_ENV} is not: a second route has to be named there`);
  const routes = pool.pool.filter((r) => r.enabled && r.group_id === pool.defaultGroupId);
  if (routes.length < 2) throw new Error(`${at} ${POOL_ENV} has ${routes.length} enabled route(s) in group '${pool.defaultGroupId}'; two are needed`);
  for (const r of routes) {
    // Billing (`gated`) and the silence hang-up are decided once, at the start of a recording, from the engine kind.
    if (!isStreamingEngine(r.provider as Parameters<typeof isStreamingEngine>[0])) {
      throw new Error(`${at} route '${r.id}' uses '${r.provider}', which is not a streaming engine`);
    }
    if (r.role === 'backup' && r.languages.includes(LANGUAGE_ANY)) {
      throw new Error(`${at} backup route '${r.id}' claims every language ('${LANGUAGE_ANY}'); list the ones it can really write`);
    }
  }
  const raw = env[FAILOVER_STALL_ENV];
  const stallMs = raw === undefined || raw === '' ? DEFAULT_FAILOVER_STALL_MS : Number(raw);
  if (!Number.isInteger(stallMs) || stallMs < STALL_MIN_MS || stallMs > STALL_MAX_MS) {
    throw new Error(`${FAILOVER_STALL_ENV} must be a whole number of milliseconds between ${STALL_MIN_MS} and ${STALL_MAX_MS}`);
  }
  return { stallMs };
}

const base = (tag: string): string => tag.split('-')[0]!.toLowerCase();

/**
 * The pool as ONE language sees it: every route that can serve it says so by name.
 * `selectRoute` puts a route that names the language ahead of one that says `*`
 * whatever their `priority` (`pool/select-route.ts` `TIER_ORDER`), so a backup that
 * must list its languages would outrank a primary that serves them all.
 */
export function poolForLanguage(pool: LoadedPool, language: string): LoadedPool {
  const serves = (r: PoolRoute): boolean => r.languages.some((l) => l === LANGUAGE_ANY || base(l) === base(language));
  return { ...pool, pool: pool.pool.map((r) => (serves(r) ? { ...r, languages: [language] } : r)) };
}
