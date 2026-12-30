// SPEC-REF:
//   docs/rebuild/05-DATA-MODEL.md §1 (node:sqlite DatabaseSync, WAL, FK on),
//     §1.0 (the migration mechanism as it really is — inlined INIT_SQL constant
//     + this guarded reconcile, no migrations/ directory and no numbering; the
//     old citation here was §8.3 "fresh 001 numbering", which never happened)
//   docs/rebuild/13-LESSONS-LEARNED.md §3 D1 (migration version-bump-without-
//     writer class of bug — reconcile is guarded + idempotent by construction)
//
// Opens (or creates) a SQLite DB, runs the inlined migration idempotently, and
// returns the repo set. Node 22.22 ships node:sqlite without a flag. Path from
// opts/env; ':memory:' when unset (tests). Migration idempotency: re-running
// exec(INIT_SQL) + reconcileSchema() on an already-migrated DB is a no-op
// (CREATE ... IF NOT EXISTS + PRAGMA-guarded ADD COLUMN) — proven by the
// migration-idempotency contract test.

import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { timedOpen } from './timed-open';
import { ADDITIVE_INT_COLUMNS, ADDITIVE_TEXT_COLUMNS, INIT_SQL } from './schema';

// esbuild (via tsup) does not yet recognize the newer `node:sqlite` builtin and
// strips its `node:` prefix at bundle time (→ a bogus bare `sqlite` import).
// Resolve it through a runtime require with a non-static specifier so the
// bundler can't rewrite it; node loads the real builtin. The type import above
// is erased at compile time.
const nodeRequire = createRequire(import.meta.url);
const SQLITE_SPECIFIER = 'node:sqlite';
const { DatabaseSync: DatabaseSyncCtor } = nodeRequire(SQLITE_SPECIFIER) as {
  DatabaseSync: new (path: string, opts?: { enableForeignKeyConstraints?: boolean }) => DatabaseSync;
};
import { makeUserRepo, type UserRepo } from './repos/user.repo';
import { makeTrialLedgerRepo, type TrialLedgerRepo } from './repos/trial-ledger.repo';
import { makeIntegratorKeyRepo, type IntegratorKeyRepo } from './repos/integrator-key.repo';
import { makePcRepo, type PcRepo } from './repos/pc.repo';
import { makeMobileRepo, type MobileRepo } from './repos/mobile.repo';
import { makeSettingsRepo, type SettingsRepo } from './repos/settings.repo';
// `history.repo.ts` was DELETED on 2026-07-31 (0.2.27) with the
// `transcript_history` table — owner's architecture ruling (docs/decisions/
// 2026-07-31-no-cloud-sync-for-phone-pc.md): the server does not store
// transcripts. Every method it had was a read or a write over that table; after
// DROP TABLE its prepared statements could not even be built at construction
// time, so there was nothing to keep.
import { makeUsageRepo, type UsageRepo } from './repos/usage.repo';
import { makeUsageEventsRepo, type UsageEventsRepo } from './repos/usage-events.repo';
import { makeTimelineRepo, type TimelineRepo } from './repos/timeline.repo';
import { makeTimelineKeymetaRepo, type TimelineKeymetaRepo } from './repos/timeline-keymeta.repo';
import { makeTimelineGrantsRepo, type TimelineGrantsRepo } from './repos/timeline-grants.repo';
import { makeBillingRepo, type BillingRepo } from './repos/billing.repo';
import { makeOpsAuditRepo, type OpsAuditRepo } from './repos/ops-audit.repo';
import { makeEmailVerificationRepo, type EmailVerificationRepo } from './repos/email-verification.repo';
import { makeSiteCountsRepo, type SiteCountsRepo } from './repos/site-counts.repo';
import { makeRecoveryOperationsRepo, type RecoveryOperationsRepo } from './repos/recovery-operations.repo';
import { makeUsageEffectLedger, type UsageEffectLedger } from './repos/usage-effects.repo';
import { makeRecordingCoverageStore } from './repos/recording-coverage.repo';
import { makeTrialComposeCallsRepo, type TrialComposeCallsRepo } from './repos/trial-compose-calls.repo';
import { makeTrialArchiveRepo, type TrialArchiveRepo } from './repos/trial-archive.repo';
import { makeUsageArchiveRepo, type UsageArchiveRepo } from './repos/usage-archive.repo';
import { makeTransactionRunner, type TransactionRunner } from './tx';

export interface DbConnection {
  raw: DatabaseSync;
  users: UserRepo;
  pcs: PcRepo;
  mobiles: MobileRepo;
  settings: SettingsRepo;
  usage: UsageRepo;
  /** A2-5 / REQ-12-08 (2026-08-12) — the PER-EVENT usage log (`usage_events`).
   *
   *  🔴 A SEPARATE repo from `usage` above even though both are "usage", because
   *  they answer different questions and only ONE of them may be enforced on:
   *  `usage` is the month bucket the quota guard reads, this is the log behind
   *  it. Handed to exactly three consumers — the meter (billing/usage-tracker.ts,
   *  the only writer, and only with `FLOWMIC_USAGE_EVENTS_ENABLED`), the daily
   *  sweep (db/retention.ts, the only deleter) and the read route
   *  (http/usage-events-routes.ts) — each sliced to the methods it needs. */
  usageEvents: UsageEventsRepo;
  /** Card M4-01 (2026-09-09) — the site-demo grant record (`trial_ledger`).
   *
   *  🔴 A SEPARATE repo from `usage` for the same reason `usageEvents` is: they
   *  answer different questions and only one of them is the METER. This one
   *  records what was GRANTED to an anonymous visitor and when their token dies;
   *  what they actually SPENT is `usage_records` and nothing else, which is why
   *  the site-wide daily read in this repo is a JOIN rather than a column. */
  trials: TrialLedgerRepo;
  /** How often trial visitors used translate or organize (`trial_compose_calls`). */
  trialComposeCalls: TrialComposeCallsRepo;
  /** owner 2026-09-17 — where a `trial_ledger` row is copied one statement
   *  before the cleanup sweep destroys it (`trial_ledger_archive`).
   *
   *  🔴 ONE WRITER, `db/anon-cleanup.ts`, and it writes only inside `transact`
   *  below. Nothing reads this table in the server: what it is for happens on an
   *  operator's machine, through `src/tools/trial-ledger-export.ts`. */
  trialArchive: TrialArchiveRepo;
  /** owner 2026-09-17 — where an identity's `usage_records` rows are copied one
   *  statement before the cascade under the swept `users` row destroys them
   *  (`usage_records_archive`).
   *
   *  🔴 NOT A SECOND METER. Its rows are all about identities that no longer
   *  exist, so 「how much has this account used」 about a LIVE account still has
   *  exactly one answer, `usage` above. Same single writer, same transaction. */
  usageArchive: UsageArchiveRepo;
  /** Run something inside one sqlite transaction (db/tx.ts).
   *
   *  🔴 EXPOSED ON THE CONNECTION rather than reached for through `raw`, so the
   *  one caller that needs two repos to commit together can be handed a
   *  transaction without being handed a database. SQLite has no nested `BEGIN`:
   *  a caller already inside one must not use this. */
  transact: TransactionRunner;
  /** card MP-1 — publishable keys and the room→key edge. */
  integratorKeys: IntegratorKeyRepo;
  /** Card PR-2 (2026-09-06) — the operation registry (`recovery_operations`).
   *
   *  Written and read by ONE consumer, the `audio:start` admission step
   *  (socket/handlers/audio-start-operation.ts); swept daily by bootstrap-sweeps.
   *  Constructed unconditionally rather than behind a config switch, and that is
   *  load-bearing: the server ADVERTISES `recovery.idempotent_operation` on every
   *  pairing ack, so a deployment where this was optional-and-absent would be one
   *  that claims protection it does not give — audit §A7-3 names that as the worst
   *  available outcome. */
  recoveryOps: RecoveryOperationsRepo;
  /** Card PR-2 (2026-09-06) — the metering-effect ledger (`usage_effects`).
   *
   *  Handed to `makeUsageTracker` (its only caller) so the claim and the
   *  `usage_records` increment commit together; swept daily beside the registry.
   *  🔴 Handed to the writer's REPLAY tracker TOO (audit F1), but through
   *  `claimInCallerTransaction`: that tracker runs inside `forward-ledger.once`'s
   *  transaction and SQLite has no nested `BEGIN`. Same row, same key — which is
   *  what makes 「metered on the writer, re-sent to a replica」 one charge. */
  usageEffects: UsageEffectLedger;
  /** First-party public-site aggregate counts (`site_daily_counts`).
   *
   *  Written by site-collect-routes + auth success paths (when
   *  `FLOWMIC_SITE_ANALYTICS=1`); read by ops-site-routes; swept table-wide by
   *  retention (90 days). Not per-account — no FK to users. */
  siteCounts: SiteCountsRepo;
  timeline: TimelineRepo;
  /** SALT-1 (2026-08-11) — per-account blind-store key metadata (KDF salt +
   *  verification sentinel, `timeline_keymeta`). Consumed by the saas-only
   *  HTTP routes (http/timeline-keymeta-routes.ts) via bootstrap's `keymeta`
   *  dep — standalone never reads it (the routes 404 there). */
  timelineKeymeta: TimelineKeymetaRepo;
  /** GRANT-1 (2026-08-11) — web-preview grant authorization rows
   *  (`timeline_grants`). Written by the socket grant handshake
   *  (grant.handler.ts), read by the timeline pull gate and by the saas-only
   *  REST list/revoke routes (http/timeline-grants-routes.ts). The wrap is
   *  NEVER in here — see the DDL's argument in db/schema.ts. */
  timelineGrants: TimelineGrantsRepo;
  /** VERIFY-1 (2026-08-11) — the email-verification store (`email_verifications`
   *  + the one `users.email_verified_at` column it exists to set). Written by
   *  the saas-only verification routes (http/email-verification-routes.ts);
   *  read — through the narrow EmailVerifiedReader slice — by every D3 gate
   *  (console features, timeline-grants REST, the kind:'web' socket events).
   *  Standalone never consults it (no console surface is mounted there). */
  emailVerification: EmailVerificationRepo;
  /** Window D1 §3.4 — Paddle subscription truth + idempotency ledger. Consumed by the webhook handler
   *  (lane C) and the reconciliation reads (lane D). */
  billing: BillingRepo;
  /** 0.2.47 — ops-action audit trail (`ops_audit_log`). Constructed here so the repo lives
   *  wherever the DB lives.
   *
   *  ✅ 0.2.48 — wired up. bootstrap now hands this instance to BOTH Bearer-gated
   *  REST surfaces (`console: {opsAudit}` and `ops: {audit}`), and the single
   *  writer is `http/ops-audit-trail.ts` `adminGate`: every request that passes or
   *  is refused by the admin gate leaves one row. The 0.2.47 text here said
   *  "not wired: no production route calls it yet" — that sentence was true when it
   *  was written and is FALSE now, which is why it is replaced rather than
   *  softened. `test/ops-audit-wiring.test.ts` is the grep that keeps it honest:
   *  it asserts, from the source tree, that `append` has a production caller and
   *  that this repo reaches a route surface. If that test is ever deleted, the
   *  honest status reverts to [NOT WIRED] until somebody re-runs the grep by hand. */
  opsAudit: OpsAuditRepo;
  close(): void;
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

/**
 * Forward-port additive columns onto pre-existing DBs and (re)assert guarded
 * indexes. Every step is idempotent: on a fresh DB the columns already exist
 * (INIT_SQL created them), so no ALTER runs; on a re-run nothing changes.
 */
export function reconcileSchema(db: DatabaseSync): void {
  // ── 0.2.27 DESTRUCTIVE migration: drop `transcript_history` ────────────────
  //
  // owner's architecture ruling 2026-07-31 (docs/decisions/2026-07-31-no-cloud-sync-for-phone-
  // pc.md): "phone↔PC does not do cloud storage sync, the cloud does not store
  // transcripts (existing rows are deleted outright)". Every server
  // read/write path over this table is gone in the same round (history.handler
  // refuses, relay/inject-routes no longer write status, GET /api/cloud/history
  // and the LIKE search are deleted), so the table can only be dead weight
  // holding user transcripts at rest that nothing is entitled to keep.
  //
  // ⚠️ THIS DELETES PRODUCTION USER DATA. The window-A plan requires an export
  // BEFORE deploy (three-way: `sqlite3 .backup` snapshot + table `.dump` + JSON)
  // and the supervisor owns running it — this line does not and cannot check for one.
  //
  // Placed HERE, in reconcileSchema, not in INIT_SQL: this function is exactly
  // "forward-port an existing DB to today's schema", and it is the only step that
  // ever runs against a database that predates a change. `IF EXISTS` makes it
  // idempotent by construction (second boot: nothing to drop, no error) — the
  // same discipline as every guarded ADD COLUMN below.
  //
  // The two indexes (idx_transcript_user_time / idx_transcript_pc_time) need no
  // separate DROP: SQLite drops a table's own indexes with it, and an index
  // CANNOT outlive its table — so these two lines are belt-and-braces only.
  // (Supervisor human-audit 2026-07-31 corrected the original justification here, which claimed
  // they converge "a database carrying the index without the table". That state
  // is not reachable in SQLite. Defensive code is fine; a defence that names an
  // impossible state is a comment the next reader would have trusted — this repo's
  // anti-façade ④: the sentence a comment uses to justify a design is itself an
  // assertion, and it has to be true.)
  //
  // FK safety: transcript_history is a CHILD (it references users / pc_devices /
  // mobile_pairings); nothing references IT, so dropping it under
  // `PRAGMA foreign_keys = ON` cannot violate a constraint.
  //
  // ⚠️ LOADED-GUN WARNING (supervisor human-audit): this DROP runs on EVERY boot, forever. If a
  // future round ever creates a table named `transcript_history` again — a
  // multi-device lightweight-record feature is the plausible one — this line will silently destroy it on the
  // next restart, and the symptom will be "the table is empty again every morning"
  // with nothing in the logs. Reusing that name REQUIRES deleting this line in the
  // same change. Prefer a new name.
  db.exec('DROP INDEX IF EXISTS idx_transcript_user_time');
  db.exec('DROP INDEX IF EXISTS idx_transcript_pc_time');
  db.exec('DROP TABLE IF EXISTS transcript_history');
  // Partial unique index: (user_id, client_instance_id) where the instance id
  // is set (05 §1). IF NOT EXISTS makes it idempotent.
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_pc_devices_user_instance
       ON pc_devices(user_id, client_instance_id) WHERE client_instance_id IS NOT NULL`,
  );
  // The WP-R1-1 `edited` guarded ALTER lived here and went with the table.
  for (const [table, cols] of Object.entries(ADDITIVE_TEXT_COLUMNS)) {
    const present = tableColumns(db, table);
    for (const col of cols) {
      if (!present.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} TEXT`);
    }
  }
  // Window D1 §3.1: the same guarded ADD COLUMN, for INTEGER columns. A SEPARATE
  // loop because the emitted type differs and that difference is load-bearing —
  // see ADDITIVE_INT_COLUMNS in schema.ts for why an int flag must never ride
  // the TEXT loop ('0' is truthy in JS). `NOT NULL DEFAULT 0` is what makes this
  // legal on a table that already has rows: SQLite rejects ADD COLUMN NOT NULL
  // without a non-null default, and it BACKFILLS every existing row with it, so
  // an account that predates the column reads as "not exempt" — the honest
  // answer for a flag nobody has ever set.
  //
  // On a fresh DB the column already exists (INIT_SQL created it), so this ALTER
  // is skipped — same idempotency as the TEXT loop above, and the migration-
  // idempotency test proves both shapes converge on the same PRAGMA table_info.
  for (const [table, cols] of Object.entries(ADDITIVE_INT_COLUMNS)) {
    const present = tableColumns(db, table);
    for (const col of cols) {
      if (!present.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
    }
  }
  // NR-138 round 4 (book 22 §4.11) — usage_effects.billed_ms, INTEGER NULL, NO backfill: NULL is the honest value for
  // a claim written before anyone recorded what it paid, and usage-effects.repo.ts reads it as 「a pre-change claim」.
  if (!tableColumns(db, 'usage_effects').has('billed_ms')) db.exec('ALTER TABLE usage_effects ADD COLUMN billed_ms INTEGER');
  // NR-138 round 6 — the claim's binding range, INTEGER NULL, no backfill: NULL ⇔ an unbound claim (billed normally).
  for (const c of ['range_start_sample', 'range_end_sample']) if (!tableColumns(db, 'usage_effects').has(c)) db.exec(`ALTER TABLE usage_effects ADD COLUMN ${c} INTEGER`);
  // ── VERIFY-1 (2026-08-11): users.email_verified_at, guarded ADD COLUMN ─────
  //
  // Deliberately NOT in ADDITIVE_TEXT_COLUMNS / ADDITIVE_INT_COLUMNS: those
  // loops emit fixed shapes (TEXT NULL / INTEGER NOT NULL DEFAULT 0), and this
  // column is INTEGER NULL **with a one-time backfill** — schema.ts's own rule
  // for that case is 「a column that needs a different default is not additive —
  // it needs its own guarded step, written out in reconcileSchema」. This is
  // that step.
  //
  // 🔴 THE BACKFILL IS INSIDE THE COLUMN-WAS-MISSING GUARD, and that placement
  // is the whole design: it runs exactly once per database (the boot that
  // forward-ports the column), so a row registered AFTER the migration — which
  // is NULL by the CREATE/ALTER default — is never stamped by a later reboot's
  // reconcile pass. Grandfathering is for accounts that PREDATE the gate; the
  // DDL comment in schema.ts carries the argument (the stamp answers "does the
  // gate let them through or not", never "when was it verified", and without it every existing user including
  // the owner would be locked behind a mail channel production has not
  // configured). On a FRESH database the CREATE already made the column, the
  // guard sees it present, and no backfill runs — a fresh saas deployment's
  // first registrations correctly start unverified.
  //
  // Date.now() rather than an injected clock: reconcileSchema has no override
  // seam and needs none — the stamp's only consumer is a NULL/non-NULL verdict
  // (auth/email-verification.ts 「isEmailVerified」), so its exact value is
  // documentary, not load-bearing.
  {
    const usersCols = tableColumns(db, 'users');
    if (!usersCols.has('email_verified_at')) {
      db.exec('ALTER TABLE users ADD COLUMN email_verified_at INTEGER');
      db.prepare('UPDATE users SET email_verified_at = ?').run(Date.now());
    }
  }
  // ── A2-3 (2026-08-12): users.restricted_at, guarded ADD COLUMN, NO BACKFILL ─
  //
  // The SECOND hand-written users-column step, and it deliberately does NOT
  // look like the first one. It is not in ADDITIVE_INT_COLUMNS for the same
  // reason `email_verified_at` is not — that loop emits `INTEGER NOT NULL
  // DEFAULT 0`, and 0 is a legal ms-epoch, so every pre-existing account would
  // forward-port as「restricted since 1970-01-01」.
  //
  // 🔴 THERE IS NO `UPDATE` LINE HERE, AND ITS ABSENCE IS THE WHOLE STEP.
  // The block above stamps every legacy row on purpose (without it the gate
  // would lock out every existing user, owner included). This column's NULL
  // means the opposite: writing ANY non-NULL value here would restrict every
  // account on the platform in one migration. The two steps are adjacent, look
  // alike, and must never be made uniform — which is why this paragraph is
  // here rather than 「same as above」.
  //
  // Idempotent by the same guard: on a fresh DB the CREATE already made the
  // column, so no ALTER runs; on a re-run the column is present and this is a
  // no-op. `test/migration-idempotency.test.ts` drives both shapes and asserts
  // they converge on the same PRAGMA table_info.
  {
    const usersCols = tableColumns(db, 'users');
    if (!usersCols.has('restricted_at')) {
      db.exec('ALTER TABLE users ADD COLUMN restricted_at INTEGER');
    }
  }
  // ── LOGIN-1 (2026-08-19): users.last_login_at ──────────────────────────────
  //
  // The THIRD hand-written `users` column step, and it is hand-written for the
  // reason the two above are: `ADDITIVE_INT_COLUMNS` emits `INTEGER NOT NULL
  // DEFAULT 0`, and 0 is a legal ms-epoch, so every account that predates this
  // column would forward-port as「last signed in 1970-01-01」— a fabricated
  // sentence about a person, on the screen where an operator decides whether to
  // restrict them.
  //
  // 🔴 THERE IS NO `UPDATE` LINE HERE, AND ITS ABSENCE IS THE WHOLE STEP — the
  // third time this file says that, and the third DIFFERENT reason:
  //   · `email_verified_at` HAD to backfill (without it the gate locks every
  //     existing account out, owner included);
  //   · `restricted_at` MUST NOT (any non-NULL value restricts the platform);
  //   · this one must not because THE ANSWER IS NOT KNOWABLE. Nothing on disk
  //     records when anyone last signed in — that is the premise of the card —
  //     so every candidate stamp (`created_at`, a device's `last_seen_at`, the
  //     migration timestamp) would be a value invented here and read downstream
  //     as an observation. NULL is the only honest content, and the ops
  //     projection renders it as "nothing recorded yet" rather than as a date.
  // Three adjacent steps that look alike and must never be made uniform.
  //
  // Idempotent by the same guard as its neighbours: on a fresh DB the CREATE
  // already made the column, so no ALTER runs; on a re-run the column is present
  // and this is a no-op. test/migration-idempotency.test.ts drives both shapes.
  //
  // ⚠️ THE MIGRATION IS UNCONDITIONAL — it does NOT consult
  // `FLOWMIC_LOGIN_RECORD_ENABLED`. A schema that appears only when a switch is
  // on is a schema that differs between two machines running the same build, and
  // flipping the switch would then become a migration. The switch gates the
  // WRITE (auth/auth-service.ts `recordSignIn`), same division as
  // `FLOWMIC_USAGE_EVENTS_ENABLED`: table always, rows never until owner says so.
  {
    const usersLoginCols = tableColumns(db, 'users');
    if (!usersLoginCols.has('last_login_at')) {
      db.exec('ALTER TABLE users ADD COLUMN last_login_at INTEGER');
    }
  }
  // ── NR-1 (2026-08-27): users.google_sub + its partial UNIQUE index ─────────
  //
  // The FOURTH hand-written `users` column step. Unlike the three above it is
  // TEXT — the shape `ADDITIVE_TEXT_COLUMNS` emits — so the obvious question is
  // why it is not in that loop. Because the column is only half of the step: the
  // UNIQUE index is the other half, and an index cannot be created before the
  // column exists. Putting the ALTER a hundred lines above the CREATE INDEX
  // would split one migration across two places with an ordering dependency
  // nothing states; keeping both here makes the dependency impossible to break
  // by editing one of them.
  //
  // 🔴 THERE IS NO `UPDATE` LINE HERE, AND ITS ABSENCE IS THE WHOLE STEP — the
  // FOURTH time this file says that, and the FOURTH different reason:
  //   · `email_verified_at` HAD to backfill (else the gate locks everyone out);
  //   · `restricted_at` MUST NOT (any non-NULL value restricts the platform);
  //   · `last_login_at` MUST NOT (the answer is not knowable);
  //   · this one must not because ANY value would be an assertion that a
  //     particular GOOGLE account belongs to a particular person — the strongest
  //     claim on this table, invented for rows that have never been near Google.
  //     NULL says 「this account has never signed in with Google」, which is true
  //     of every row on every deployment the day this ships.
  //
  // 🔴 THE INDEX IS UNIQUE AND PARTIAL, and both halves are load-bearing (the
  // same pair of reasons `idx_pc_devices_pcid` below states):
  //   · UNIQUE, because 「which FlowMic account is this Google identity」 must have
  //     exactly one answer, and the enforcement belongs in the database: the
  //     route's alternative (SELECT-then-bind) is check-then-act with nothing
  //     holding a lock. It is the constraint, not the route, that makes a second
  //     row carrying the same `sub` impossible;
  //   · PARTIAL on `google_sub IS NOT NULL`, so it never covers the rows that
  //     have no Google identity — which is every row that exists today, and the
  //     migration therefore cannot fail on a populated production database.
  //
  // Idempotent by the same guard as its three neighbours plus `IF NOT EXISTS` on
  // the index: on a fresh DB the CREATE already made the column, so no ALTER
  // runs; on a re-run both statements are no-ops.
  // test/migration-idempotency.test.ts drives both shapes and asserts they
  // converge on the same PRAGMA table_info AND the same index set.
  {
    const usersGoogleCols = tableColumns(db, 'users');
    if (!usersGoogleCols.has('google_sub')) {
      db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT');
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL');
  }
  // ── REVIEW-GRACE (2026-09-09): users.verify_grace_until, NO BACKFILL ───────
  //
  // The FIFTH hand-written `users` column step, hand-written for the reason the
  // first three are: `ADDITIVE_INT_COLUMNS` emits `INTEGER NOT NULL DEFAULT 0`,
  // and 0 is a legal ms-epoch, so every account would forward-port carrying
  // 「grace extended until 1970-01-01」. The arithmetic would survive that
  // (auth/verification-grace.ts takes a max, and 1970 never wins it) — the row
  // would not: it would be a stored assertion about every person on the
  // platform that nobody made.
  //
  // 🔴 THERE IS NO `UPDATE` LINE HERE, AND ITS ABSENCE IS THE WHOLE STEP — the
  // FIFTH time this file says that, and the FIFTH different reason:
  //   · `email_verified_at` HAD to backfill (else the gate locks everyone out);
  //   · `restricted_at` MUST NOT (any non-NULL value restricts the platform);
  //   · `last_login_at` MUST NOT (the answer is not knowable);
  //   · `google_sub` MUST NOT (any value binds a stranger's Google identity);
  //   · this one must not because AN EXTENSION IS GRANTED, ONE ACCOUNT AT A
  //     TIME, BY A DECISION. A migration that wrote a date here would grant it
  //     to every account at once, which is the same shape as the sibling above:
  //     a policy change disguised as a schema change. The rows that need it are
  //     named in docs/strategy/2026-08-12-sensitive-surface-audit-queue.md and
  //     are written by an operator, never by this file.
  // Five adjacent steps that look alike and must never be made uniform.
  //
  // Idempotent by the same guard as its neighbours: on a fresh DB the CREATE
  // already made the column, so no ALTER runs; on a re-run the column is
  // present and this is a no-op. test/migration-idempotency.test.ts drives both
  // shapes and asserts they converge.
  {
    const usersGraceCols = tableColumns(db, 'users');
    if (!usersGraceCols.has('verify_grace_until')) {
      db.exec('ALTER TABLE users ADD COLUMN verify_grace_until INTEGER');
    }
  }
  // ── R-1 (2026-09-10): mobile_pairings.trial_user_id, NO BACKFILL ──────────
  //
  // The anonymous trial identity an UNSIGNED WEB pairing spends
  // (auth/web-trial-identity.ts). Hand-written for the same reason as its
  // neighbours: `ADDITIVE_INT_COLUMNS` emits integers, and this is a nullable
  // TEXT foreign key.
  //
  // 🔴 THE `REFERENCES … ON DELETE SET NULL` IS THE STEP, not decoration.
  // SQLite permits a REFERENCES clause on ADD COLUMN precisely because the
  // default is NULL, and this column's whole existence is an argument about
  // WHICH delete rule applies to a temporary identity: `user_id`'s CASCADE
  // would let the 48-hour anonymous sweep delete the PAIRING, i.e. the
  // desktop's never-duplicated web instance, two days after every visit. Both
  // directions are pinned by test/web-trial-identity-fk.test.ts, which drives
  // the sweep against a real database and asserts the row survives — and the
  // reverse control there writes the identity into `user_id` instead and
  // watches the pairing disappear.
  //
  // 🔴 NO BACKFILL, and the SIXTH different reason on this screen: there is
  // nothing true to write. A pairing that predates this column was metered to
  // the PC owner, and inventing an identity for it retroactively would create a
  // users row for a session that is over. Rows that need one get it at their
  // next admission, which is where the daily per-network sequence can still see
  // them.
  //
  // ⚠️ DEPLOY ORDER (NR-22): adding a column stalls replica replication until
  // BOTH nodes run this build. Writer first is wrong here for the same reason it
  // is wrong everywhere else in this file — deploy the REPLICA first, then the
  // writer.
  //
  // Idempotent by the same guard as its neighbours; test/migration-idempotency
  // .test.ts drives the fresh and the upgraded shape and asserts they converge.
  {
    const pairingTrialCols = tableColumns(db, 'mobile_pairings');
    if (!pairingTrialCols.has('trial_user_id')) {
      db.exec('ALTER TABLE mobile_pairings ADD COLUMN trial_user_id TEXT REFERENCES users(id) ON DELETE SET NULL');
    }
  }
  // ── A2-5 (2026-08-12): usage_events.{transcript_chars,delivered_chars} ─────
  //
  // The THIRD hand-written step, and it is here rather than in
  // ADDITIVE_INT_COLUMNS for that table's own stated rule: the loop emits
  // `INTEGER NOT NULL DEFAULT 0`, and 0 is a CLAIM here — 「we counted, it was
  // zero」 — about rows nobody ever counted. NULL is the only value that asserts
  // nothing, and the DDL (db/schema.ts `-- 14. usage_events`) argues at length
  // why these two columns are the one pair in this table that must be nullable.
  //
  // 🔴 NO BACKFILL, and unlike `restricted_at` above the reason is not danger —
  // it is arithmetic. A row written before these columns existed has a real
  // `stt_ms` and an unmeasured character count; stamping it 0 would put a
  // "0 chars / 40 seconds" line on a user's own usage page, which reads as a defect in
  // the product rather than as a gap in the record.
  // ⚠️ In practice there are no such rows on any deployment today: collection is
  // behind `FLOWMIC_USAGE_EVENTS_ENABLED`, which defaults OFF. That fact is a
  // convenience, NOT the argument — a migration that is only correct because a
  // switch happens to be off is a migration that becomes wrong the day it is
  // flipped.
  //
  // Idempotent by the same guard as the two steps above: on a fresh DB the
  // CREATE already made both columns, so no ALTER runs.
  //
  // ── 2026-08-17: usage_events.refused_user_id, in this SAME block ────────────
  //
  // 🔴 IT IS A NULLABLE TEXT COLUMN WITH NO DEFAULT — exactly what the
  // `ADDITIVE_TEXT_COLUMNS` loop emits — SO WHY IS IT NOT IN THAT LOOP. Because
  // that loop runs ~100 lines ABOVE this block, and on a database that predates
  // BOTH rounds it would append this column BEFORE the two character counts,
  // while a fresh `CREATE` appends it AFTER them. The two shapes would then
  // differ in column ORDER, and "the forward-ported usage_events is
  // INDISTINGUISHABLE from a fresh one" (test/migration-idempotency.test.ts)
  // compares `PRAGMA table_info` element by element. Keeping every ALTER for
  // this table in one block, in DDL order, is what makes that convergence hold
  // for every legacy shape rather than only for the ones a test happens to
  // build today.
  //
  // 🔴 NO BACKFILL, and here the reason is neither danger nor arithmetic — it is
  // that the answer is not knowable. Only the refusal path knows WHICH account's
  // quota threw; stamping legacy rows with their own `user_id` would manufacture
  // exactly the claim this column exists to stop manufacturing ("A hit A's
  // ceiling"), on the rows least able to defend themselves. NULL says "nobody
  // recorded it", which is the truth.
  {
    const usageEventCols = tableColumns(db, 'usage_events');
    if (!usageEventCols.has('transcript_chars')) {
      db.exec('ALTER TABLE usage_events ADD COLUMN transcript_chars INTEGER');
    }
    if (!usageEventCols.has('delivered_chars')) {
      db.exec('ALTER TABLE usage_events ADD COLUMN delivered_chars INTEGER');
    }
    // No `REFERENCES users(id)`: a second cascade into this table would let one
    // account's deletion erase another account's usage rows (schema.ts argues it
    // at the DDL). The cascade census pins the FK count at one.
    if (!usageEventCols.has('refused_user_id')) {
      db.exec('ALTER TABLE usage_events ADD COLUMN refused_user_id TEXT');
    }
    // ── 2026-09-11 (card MP-6): payer_reason + speaker_ref, SAME BLOCK ───────
    //
    // 🔴 IN THIS BLOCK AND IN THIS ORDER for the reason stated two paragraphs
    // up: `ADDITIVE_TEXT_COLUMNS` runs ~100 lines earlier, so on a database that
    // predates several rounds it would append these BEFORE `refused_user_id`
    // while a fresh `CREATE` appends them after — two shapes differing in column
    // ORDER, which is exactly what 「the forward-ported usage_events is
    // INDISTINGUISHABLE from a fresh one」 compares element by element.
    //
    // ⚠️ AND COLUMN ORDER IS LOAD-BEARING BEYOND THAT TEST ON A MULTI-NODE
    // DEPLOYMENT: `node/replica-puller.ts` applies the writer's snapshot with
    // `INSERT INTO main.t SELECT * FROM snap.t`, which maps BY POSITION (NR-22,
    // still open). Two shapes that differ in order would land values in the
    // wrong columns with no error at all.
    // > 🔴 IN-PLACE CORRECTION (2026-09-14, card D5/NR-22): the second half of
    // > that paragraph is no longer true and the original is kept because it was
    // > true when it was written. The puller now projects BY COLUMN NAME
    // > (grep `NR-22-PROJECT-BY-NAME`), so a column-order difference between the
    // > two ends can no longer land a value in the wrong column — it gets one
    // > forensic WARN instead. THE RULE ABOVE IS UNCHANGED ANYWAY: the
    // > convergence test still compares `PRAGMA table_info` element by element,
    // > and that is reason enough to keep every ALTER for one table in one block
    // > in DDL order.
    //
    // 🔴 NO BACKFILL, and here the reason is that the answer is not knowable:
    // only the admission knows which branch of the payer rule chose an account,
    // and stamping legacy rows 'self' would manufacture the exact claim these
    // columns exist to make checkable. NULL says 「nobody recorded it」.
    if (!usageEventCols.has('payer_reason')) {
      db.exec('ALTER TABLE usage_events ADD COLUMN payer_reason TEXT');
    }
    // No `REFERENCES users(id)`: it can hold another account's id OR a device
    // uid, and a second cascade into this table would let one account's deletion
    // erase another's usage rows. Same argument as `refused_user_id` above.
    if (!usageEventCols.has('speaker_ref')) {
      db.exec('ALTER TABLE usage_events ADD COLUMN speaker_ref TEXT');
    }
    // ── 2026-09-11 (card MP-1): usage_events.integrator_key_id, SAME BLOCK ────
    //
    // 🔴 LAST IN THIS BLOCK, AND THE POSITION IS THE WHOLE REASON THE BLOCK
    // EXISTS. A fresh CREATE (db/schema.ts) appends it after `speaker_ref`, so
    // the forward-ported table only matches a fresh one if the ALTER order is
    // the DDL order — and on a MULTI-NODE deployment column ORDER is not
    // cosmetic: node/replica-puller.ts applies the writer's snapshot with
    // `INSERT INTO main.t SELECT * FROM snap.t`, which maps BY POSITION.
    //
    // 🔴 AND THIS COLUMN NEEDS THE TWO NODES DEPLOYED IN ONE WINDOW (NR-22).
    // That same positional copy compares column COUNT: a writer with 15 columns
    // and a replica with 14 makes the statement throw, and because the pull is
    // one transaction it rolls back EVERY table. Card MP-1's two NEW tables are
    // free of that (an unknown table is skipped with a warning); this one
    // column is not, and it is the only reason MP-1 has a deploy order at all.
    // > 🔴 IN-PLACE CORRECTION (2026-09-14, card D5/NR-22). Original kept: it
    // > was true, and it is the reason the deploy order exists at all. What
    // > changed is the copy, not the discipline — `replica-puller.ts` now
    // > projects by column NAME, so a writer that is one column AHEAD no longer
    // > throws and no longer stalls every other table; the replica simply cannot
    // > store that column yet and says so once (`NR-22-WRITER-AHEAD`). The
    // > deploy order therefore became a written rule rather than a consequence
    // > of a crash: RELEASE-IRONRULES §1-23 — a version that changes the `users`
    // > structure deploys the REPLICA first, or both nodes in one window.
    //
    // NO BACKFILL, for `payer_reason`'s reason: only the admission knows which
    // key was presented, and NULL says 「nobody recorded it」.
    if (!usageEventCols.has('integrator_key_id')) {
      db.exec('ALTER TABLE usage_events ADD COLUMN integrator_key_id TEXT');
    }
    // ── 2026-12-16 (NR-150): operation / recording / attempt / session kind ──
    // SAME BLOCK, DDL ORDER, after integrator_key_id (the convergence test
    // compares PRAGMA table_info element by element). Nullable TEXT, NO BACKFILL:
    // only the frame that was metered knew these, and NULL says nobody recorded
    // them. The argument is at the DDL (db/schema-usage-events.ts).
    for (const col of ['operation_id', 'recording_id', 'attempt_id', 'session_kind']) {
      if (!usageEventCols.has(col)) db.exec(`ALTER TABLE usage_events ADD COLUMN ${col} TEXT`);
    }
  }
  // ── 2026-08-30 (gs-5): one_time_purchases.started_at, guarded ADD COLUMN ────
  //
  // The 'in_progress' state's stamp. Nullable TEXT, no default, NO backfill:
  // a purchase written before the state existed was never marked as begun,
  // and NULL says exactly that. On a fresh database the CREATE in
  // schema-billing.ts already made the column and this guard sees it present;
  // on a database that predates it the ALTER runs once and never again.
  // Idempotent, non-destructive, re-runnable — the same shape as every guarded
  // step above it.
  //
  // ── 2026-08-31: the refund release path's three columns, SAME BLOCK ────────
  //
  // 🔴 IN THIS BLOCK RATHER THAN IN `BILLING_ADDITIVE_TEXT_COLUMNS`, and the
  // reason is the one the usage_events block above states: that loop runs ~100
  // lines EARLIER, so on a database that predates both rounds it would append
  // these three BEFORE `started_at` while a fresh CREATE appends them after —
  // two shapes differing in column ORDER, which is exactly what
  // "the forward-ported table is INDISTINGUISHABLE from a fresh one" compares.
  // Keeping every one_time_purchases ALTER in one block, in DDL order, is what
  // makes that convergence hold.
  //
  // 🔴 NO BACKFILL, and here the truth is simply that there is nothing to write:
  // a purchase that predates these columns never had a stuck refund released by
  // a human, and NULL says that. A backfilled `refund_release_reason` would be
  // worse than untidy — 'provider_declined' takes a row off the 14-day sweep
  // for ever, so inventing one would silently withdraw a promised protection
  // from buyers on the rows least able to defend themselves.
  {
    const purchaseCols = tableColumns(db, 'one_time_purchases');
    if (!purchaseCols.has('started_at')) {
      db.exec('ALTER TABLE one_time_purchases ADD COLUMN started_at TEXT');
    }
    if (!purchaseCols.has('refund_released_at')) {
      db.exec('ALTER TABLE one_time_purchases ADD COLUMN refund_released_at TEXT');
    }
    if (!purchaseCols.has('refund_release_reason')) {
      db.exec('ALTER TABLE one_time_purchases ADD COLUMN refund_release_reason TEXT');
    }
    if (!purchaseCols.has('refund_external_reference')) {
      db.exec('ALTER TABLE one_time_purchases ADD COLUMN refund_external_reference TEXT');
    }
  }
  // -- EVERY INDEX BELOW IS HERE BECAUSE OF ONE RULE (NR-33) -----------------
  // An index / view / trigger over an ADDITIVE column (schema-additive-columns.ts,
  // or one of the hand-written guarded ADD COLUMN steps above) may live ONLY
  // here, after the ALTER loops -- never in INIT_SQL beside its table's CREATE.
  // INIT_SQL runs on every boot BEFORE any of this, so on a database that
  // predates the column such a statement fails with 'no such column: <name>'
  // and openDatabase rethrows it as 'FlowMic DB migration failed'. A fresh
  // database never sees it; every deployed node does. That is what took the
  // Japan replica down ten times on 2026-09-10 (r-20260910-123458), and the
  // rule is now enforced rather than remembered:
  // apps/server-core/test/init-sql-additive-column-order.test.ts (the scan) and
  // apps/server-core/test/migration-upgrade-from-release.test.ts (a real
  // previous release's DDL, opened by this function).
  //
  // v0.2.4 machine-level identity lookups. Created AFTER the ALTER loop above —
  // on a pre-0.2.4 DB the columns do not exist until that loop has run, and an
  // index on a missing column is a hard error, not a skipped step.
  //
  // Plain indexes, NOT unique: see ADDITIVE_TEXT_COLUMNS for why two rows may
  // legitimately share one uid on a database that predates this.
  db.exec('CREATE INDEX IF NOT EXISTS idx_pc_devices_machine ON pc_devices(user_id, machine_uid)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_mobile_pairings_uid ON mobile_pairings(pc_device_id, device_uid)');
  // 0.2.66 PCID addressing. Created here for the same reason as the two above —
  // on a pre-0.2.66 DB the column does not exist until the ALTER loop has run.
  //
  // 🔴 UNIQUE, and PARTIAL on `pcid IS NOT NULL`, and both halves are load-bearing:
  //   · unique, because a PCID is the ONLY addressing a cloud pairing has (04
  //     §3.1). Two rows sharing one would make 「which PC」 have two answers, which
  //     is the defect shape this whole feature exists to remove — and the guard
  //     belongs in the database, because the minting loop's alternative (SELECT
  //     then INSERT) is a check-then-act race with nothing holding a lock;
  //   · partial, because every row that predates this column is NULL and SQLite
  //     treats NULLs as distinct in a plain unique index anyway — spelling the
  //     predicate out states the intent and keeps the index off those rows, so
  //     the migration cannot fail on a populated legacy database.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_pc_devices_pcid ON pc_devices(pcid) WHERE pcid IS NOT NULL');
  // owner §10 (2026-09-11) — 「which trial identity is this browser」. Created
  // here rather than beside the table's own DDL for the reason every index in
  // this block is: on a database that predates the column the ALTER loop above
  // has to have run first, and an index on a missing column is a hard error.
  // UNIQUE + PARTIAL for the two reasons `idx_pc_devices_pcid` states just
  // above — the guard must be the database's (the alternative, SELECT then
  // INSERT, is a check-then-act) and every legacy row is NULL, so a populated
  // database cannot fail this migration.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_trial_ledger_device ON trial_ledger(device_uid) WHERE device_uid IS NOT NULL');
  // card S2-04b — the DB backstop behind `room/web-room.ts` `ensureWebRoom`'s
  // one-room-per-account rule. Created here for the same reason as the two
  // indexes above it: on a pre-S2-04 DB `room_kind` does not exist until the
  // ALTER loop has run.
  //
  // 🔴 UNIQUE, and PARTIAL on `room_kind='web'`, and both halves are load-bearing
  // for the SAME pair of reasons `idx_pc_devices_pcid` states just above:
  //   · unique, because `ensureWebRoom`'s own header documents the account key
  //     as THE identity this endpoint has to work with (the addendum's request
  //     body carries nothing else) — two rows for one account would mean the
  //     idempotent path has two candidates and no rule for which one is real.
  //     `ensureWebRoom` already does a find-then-insert (its own header: "pure
  //     over the deps ... no policy about who may call it"), and a find-then-
  //     insert with nothing enforcing the invariant underneath it is a
  //     check-then-act race with no lock behind it — the same sentence the
  //     `pcid` index above justifies itself with. The in-process per-account
  //     promise chain in `Registry.ensureWebRoom` (registry.ts) is the FAST
  //     PATH that makes two such inserts unreachable within one writer process
  //     (`admitCloudInstance`, two tables up, states the identical division of
  //     labour for the cloud-instance row: "the partial unique index ... is
  //     the DB backstop; the find-first-then-insert here is the fast path");
  //   · partial, on `room_kind='web'` rather than covering every row, because
  //     an ordinary desktop PC row's `user_id` is NOT unique — one account can
  //     and does own several real computers, and a plain unique index on
  //     `user_id` would make registering a second PC impossible for every
  //     account that predates this change.
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_pc_devices_web_room_owner ON pc_devices(user_id) WHERE room_kind='web'");
}

export function openDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSyncCtor(dbPath, { enableForeignKeyConstraints: true });
  try {
    // NR-161: WAL still has one writer. Set the connection-local wait before
    // migrations too; a concurrent writer must not make startup fail at once.
    db.exec('PRAGMA busy_timeout=5000');
    // A new file gets its whole schema in ONE commit. Statement by statement it is
    // about 70, each waiting for the disk: 5 to 14 s on a busy one, while the
    // desktop waits for this service to answer (07 §5). WAL cannot be switched on
    // inside a transaction. A file that has tables is migrated as before.
    const fresh = db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get() === undefined;
    if (fresh) db.exec('PRAGMA journal_mode = WAL; BEGIN IMMEDIATE');
    db.exec(INIT_SQL);
    reconcileSchema(db);
    if (fresh) db.exec('COMMIT');
  } catch (err) {
    db.close();
    throw new Error(`FlowMic DB migration failed: ${(err as Error).message}`);
  }
  return db;
}

export function createDbConnection(
  opts: { dbPath: string; encryptionKey: Buffer; now?: () => number },
): DbConnection {
  const db = timedOpen(() => openDatabase(opts.dbPath));
  return {
    raw: db,
    users: makeUserRepo(db),
    pcs: makePcRepo(db),
    mobiles: makeMobileRepo(db),
    settings: makeSettingsRepo(db, opts.encryptionKey),
    // 2026-09-02 (audit F15) — optional, defaults to `Date.now` inside
    // `makeUsageRepo` itself when omitted, so every existing caller of THIS
    // function (there are dozens across test/*.ts, none passing `now`) is
    // unaffected. A future test that wants `usage_records.updated_at` to agree
    // with the SAME fake clock its `UsageTracker`/`QuotaGuard` were built on
    // now has a seam to do it through, rather than a hardcoded wall-clock call
    // three layers down that no test could ever see or control.
    usage: makeUsageRepo(db, opts.now),
    usageEvents: makeUsageEventsRepo(db),
    trials: makeTrialLedgerRepo(db),
    trialComposeCalls: makeTrialComposeCallsRepo(db),
    trialArchive: makeTrialArchiveRepo(db),
    usageArchive: makeUsageArchiveRepo(db),
    transact: makeTransactionRunner(db),
    integratorKeys: makeIntegratorKeyRepo(db),
    recoveryOps: makeRecoveryOperationsRepo(db),
    usageEffects: makeUsageEffectLedger(db, makeRecordingCoverageStore(db)), // NR-224: the per-recording coverage store
    siteCounts: makeSiteCountsRepo(db),
    timeline: makeTimelineRepo(db),
    timelineKeymeta: makeTimelineKeymetaRepo(db),
    timelineGrants: makeTimelineGrantsRepo(db),
    emailVerification: makeEmailVerificationRepo(db),
    billing: makeBillingRepo(db),
    opsAudit: makeOpsAuditRepo(db),
    close(): void {
      db.close();
    },
  };
}
