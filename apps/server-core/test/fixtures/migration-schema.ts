// The migration suite's shared vocabulary: the de-facto table registry, the
// legacy `users` DDL fixture, and the four schema-reading helpers.
//
// WHY THIS FILE EXISTS. All of it was module-private inside
// `test/migration-idempotency.test.ts` from that file's first line until
// 2026-08-27, when NR-1's `users.google_sub` step took that file past the
// 1200-line cap and its own test had to move out. Both halves still need the
// same registry and the same helpers — and a SECOND copy of `TABLES` would be
// the worst possible duplication here, because the whole point of that array is
// that it is the ONE place a new table has to be registered. Two copies means a
// new table registered in one of them, and the test that would have caught the
// omission passing in the other.
//
// This is therefore a MOVE, not a multiplication: every declaration below is
// verbatim from that file, comments included, behaviour unchanged.

import type { DatabaseSync } from 'node:sqlite';

// SIX tables since 0.2.27: `transcript_history` was DROPPED (owner architecture ruling
// docs/decisions/2026-07-31-no-cloud-sync-for-phone-pc.md — the server does not
// store transcripts). (05-DATA-MODEL §1 used to still list seven; it was rewritten
// 2026-08-02 and its §1.1 now lists all nine, so the doc and this array agree.)
// EIGHT since Window D1 (docs/archive/strategy/2026-08-01-d1-paddle-sandbox-design.md §3.2/§3.3):
// `paddle_subscriptions` (subscription truth) + `billing_events` (idempotency ledger). Both are ADDITIVE —
// nothing was dropped for them.
// NINE since 0.2.47: `ops_audit_log` (ops-action trail, schema.ts `-- 10.`). Also purely
// additive — one CREATE TABLE IF NOT EXISTS, no ALTER, no new reconcileSchema step.
// TEN since card SALT-1 (2026-08-11): `timeline_keymeta` (per-account blind-store
// key metadata, schema.ts `-- 11.`). Purely additive, same shape as ops_audit_log.
// ELEVEN since card GRANT-1 (same batch): `timeline_grants` (web-preview grant
// authorization rows + one index, schema.ts `-- 12.`). Purely additive too.
// TWELVE since card VERIFY-1 (same batch): `email_verifications` (the one active
// verification code per account, schema.ts `-- 13.`) — plus the guarded
// `users.email_verified_at` ADD COLUMN in reconcileSchema, the one ALTER in this
// repo that also BACKFILLS (the grandfather stamp; its own tests below).
// THIRTEEN since card A2-5 / REQ-12-08 (2026-08-12): `usage_events` (one row per
// metered event, schema.ts `-- 14.`) — purely additive, one CREATE plus one
// index, no ALTER and no new reconcileSchema step.
//
// 🔴 THIS ARRAY IS THE DE-FACTO TABLE REGISTRY. 'has exactly the N tables it
// should' below compares it against `sqlite_master`, so a table added to
// INIT_SQL without being appended here turns that test RED — which is the point:
// a new table nobody registered is a new table nobody proves converges.
// TWENTY-TWO since card MP-1 (2026-09-11): `integrator_keys` (publishable keys
// and each key's per-cycle sub-quota counter) and `integrator_rooms` (which key
// minted which room). Both purely additive — two CREATEs and two indexes in
// db/schema-integrator.ts, no ALTER on either. The third change that card makes
// to this file's world is a COLUMN (`usage_events.integrator_key_id`) with its
// own guarded step in reconcileSchema, which is why it is not a table here.
export const TABLES = [
  'users',
  'pc_devices',
  'mobile_pairings',
  'user_settings',
  'usage_records',
  'usage_events',
  // Card MP-1 (2026-09-11) — the third-party integration domain. `integrator_keys`
  // cascades from `users`; `integrator_rooms` reaches `users` through neither of
  // its parents directly, so it is a RETAINED table in the delete census (it dies
  // with the room row and with the key row, both of which cascade).
  'integrator_keys',
  'integrator_rooms',
  'integrator_visitor_rooms',
  'integrator_visitor_days',
  'timeline_blobs',
  'timeline_keymeta',
  'timeline_grants',
  'email_verifications',
  'paddle_subscriptions',
  // 0.3.25 B1 (card D-2) — the tombstone table. NO foreign key by design: it
  // records subscriptions whose owning users row is already gone.
  'paddle_subscription_tombstones',
  // 0.3.25 B3 — refund records. HAS a foreign key (cascades with the account),
  // unlike the tombstone above; the two sit together so the contrast is visible.
  'refund_requests',
  // 2026-08-29 — one-time (non-subscription) purchases, i.e. the paid service.
  // NO foreign key, like the tombstone above and for a related reason: money
  // received is a commercial record that must outlive the account it was
  // received from. Its `user_id` is nullable for the same reason billing_events'
  // is — a paid order we could not attribute must still be written down.
  'one_time_purchases',
  'billing_events',
  'ops_audit_log',
  'site_daily_counts',
  // 2026-09-06 card PR-2: the recovery domain's two tables (db/schema-recovery.ts).
  // FIFTEEN/SIXTEEN. Purely additive — two CREATEs plus two indexes, no ALTER and
  // no new reconcileSchema step. BOTH carry `REFERENCES users(id) ON DELETE
  // CASCADE` (db/schema-recovery.ts:118 and :158), i.e. they are the OPPOSITE of
  // the tombstone above: a deleted account takes its dedupe markers with it,
  // which is what a seven-day marker keyed on a user id should do.
  // ⚠️ B5 (2026-10-01, book 22 §4.11): the `usage_effects` marker is no longer seven-day — it is kept for the life
  // of the account, which makes the cascade its ONLY way out. ⚠️ Round 5 (same day): 90 days, then swept; the
  // cascade is again one of two ways out.
  // ⚠️ This comment said 「NEITHER has a foreign key」 and argued it from a
  // standalone sidecar admitting identities with no users row. The DDL never
  // said that, and the argument survived here only because nothing in this file
  // reads the constraint — the list below is table NAMES. Corrected 2026-09-06
  // (audit F4).
  'recovery_operations',
  'usage_effects',
  // 2026-09-09 card M4-01: the site-demo grant record (db/schema-trial.ts).
  // SEVENTEEN. Purely additive — one CREATE plus two indexes, no ALTER. It
  // carries `REFERENCES users(id) ON DELETE CASCADE`, like the recovery pair
  // above and unlike the billing tombstone: a swept anonymous identity must
  // take its grant record with it, or the sweep would leave a ledger row
  // pointing at an account that no longer exists.
  'trial_ledger',
  // owner 2026-09-17: the archive the sweep copies a row into one statement
  // before it destroys it (db/schema-trial.ts TRIAL_ARCHIVE_SQL). EIGHTEEN.
  // Purely additive — one CREATE plus one index, no ALTER and no new
  // reconcileSchema step. 🔴 It carries NO foreign key, and that is the one
  // thing about it worth registering here: a `REFERENCES users(id) ON DELETE
  // CASCADE`, copied from its neighbour above out of symmetry, would erase each
  // archive row in the very DELETE that writes it.
  'trial_ledger_archive',
  // owner 2026-09-17, second half: the same sweep's METER archive. NINETEEN.
  // Additive in the same way — one CREATE plus one index, no ALTER — and with
  // the same missing foreign key, for the same reason.
  'usage_records_archive',
  // NR-224 (2026-10-10, book 22 §4.12): the per-recording coverage store (db/schema-recovery.ts table 17). TWENTY.
  // Purely additive — one CREATE plus one index, no ALTER, no reconcileSchema step. It carries `REFERENCES users(id)
  // ON DELETE CASCADE` like the recovery pair it sits beside: a deleted account takes its coverage with it.
  'recording_coverage',
  // 2026-12-24 (book 22 §4.3): calls to the model from trial rooms, per identity and day (db/schema-trial.ts).
  // TWENTY-ONE. One CREATE plus one index. No foreign key: the day's total must not shrink when an identity is swept.
  'trial_compose_calls',
  // Same day (book 22 §4.3): trial speech of the whole site by day. TWENTY-TWO. One CREATE; a date and a number.
  'trial_speech_days',
  // Same day (book 22 §4.3): phones a trial page brought in. TWENTY-THREE. One CREATE, FK to users, cascading.
  'trial_room_phones',
  // Same day (book 22 §4.3): presses of a trial identity. One CREATE, FK to users, cascading.
  'trial_presses',
  // Same day (book 22 §4.3): trial identities without a passed human check. TWENTY-FOUR. One CREATE, FK, cascading.
  'trial_unchecked',
];

/** The `users` DDL exactly as it stood BEFORE Window D1 (0.2.36) — no
 *  `permanent_free`, and no billing tables anywhere in the file. Kept as a
 *  fixture so the guarded ADD COLUMN can be tested against a database that
 *  really predates the column, which is the only kind of database it ever runs
 *  against in production. */
export const LEGACY_USERS_PRE_D1 = /* sql */ `
CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,
  email           TEXT UNIQUE,
  password_hash   TEXT,
  display_name    TEXT NOT NULL DEFAULT 'User',
  plan            TEXT NOT NULL DEFAULT 'free',
  locale          TEXT NOT NULL DEFAULT 'zh-CN',
  is_admin        INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

export interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
}

export function columnInfo(db: DatabaseSync, table: string, column: string): ColumnInfo | undefined {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as ColumnInfo[]).find((c) => c.name === column);
}

/** Names of every table AND index currently in the DB. */
export function masterNames(db: DatabaseSync, type: 'table' | 'index'): string[] {
  return (
    db.prepare(`SELECT name FROM sqlite_master WHERE type='${type}' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as {
      name: string;
    }[]
  ).map((r) => r.name);
}

export function schemaSnapshot(db: DatabaseSync): Record<string, unknown> {
  const snap: Record<string, unknown> = {};
  for (const t of TABLES) {
    snap[`table:${t}`] = db.prepare(`PRAGMA table_info(${t})`).all();
    snap[`index:${t}`] = db.prepare(`PRAGMA index_list(${t})`).all();
  }
  snap.master = db
    .prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all();
  return snap;
}
