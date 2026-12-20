// SPEC-REF:
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §6 (usage_events columns)
//   src/db/schema-usage-events.ts (the four NR-150 columns) · src/db/connection.ts (their ALTERs)
//   src/billing/usage-event-trace.ts (what each column holds) · src/billing/usage-tracker.ts appendEvent
//   src/node/forwarding-usage-tracker.ts + src/node/forwarded-write.ts (attempt_id rides the replica body)
//
// NR-150 — a usage_events row names the operation, recording and attempt it metered and whether the frame was a
// live press or a recovery leg, so 「was this recording charged twice?」 can be answered by joining it to
// usage_effects / recording_coverage. Log only: no assertion here touches a charge.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Socket } from 'socket.io';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDbConnection, type DbConnection } from '../src/db/connection';
import { deriveKey } from '../src/auth/crypto';
import { BillingService } from '../src/billing/billing-service';
import { makeQuotaGuard } from '../src/billing/quota-guard';
import { makeUsageTracker, type UsageTracker } from '../src/billing/usage-tracker';
import { currentMonth } from '../src/db/repos/usage.repo';
import { claimInCallerTransaction } from '../src/db/repos/usage-effects.repo';
import { RoomStore } from '../src/room/store';
import { registerAudioHandlers } from '../src/socket/handlers/audio.handler';
import { makeForwardingUsageTracker } from '../src/node/forwarding-usage-tracker';
import { makeForwardLedger } from '../src/node/forward-ledger';
import { makeForwardReceiver } from '../src/node/forward-receiver';
import type { OutboxRecord } from '../src/db/replica-outbox';

const USER = 'u-nr150';
const NOW = Date.parse('2026-12-16T00:00:00.000Z');
const MONTH = currentMonth(() => NOW);
const CHARS = { transcript: 3, delivered: 3 } as const;
const KEY = deriveKey('nr-150-usage-event-trace-32bytes!');
const BINDING = { recording_id: 'rec-150', job_id: 'job-150', range_start_sample: 0, range_end_sample: 960_000 };
const TRACE_COLS = ['operation_id', 'recording_id', 'attempt_id', 'session_kind'] as const;

const dbs: DbConnection[] = [];
function freshDb(dbPath = ':memory:'): DbConnection {
  const db = createDbConnection({ dbPath, encryptionKey: KEY });
  if (db.raw.prepare('SELECT 1 FROM users WHERE id=?').get(USER) === undefined) db.users.insert({ id: USER, display_name: 'U', plan: 'pro' });
  dbs.push(db);
  return db;
}
function closeDbs(): void {
  while (dbs.length > 0) dbs.pop()!.close();
}
afterEach(closeDbs);

function tracker(db: DbConnection, operations = true): UsageTracker {
  return makeUsageTracker(db.usage, {
    mode: 'saas', usageEventsEnabled: true, events: db.usageEvents, periodKeyFor: () => MONTH, now: () => NOW,
    ...(operations ? { operations: db.usageEffects } : {}),
  });
}

type TraceRow = { kind: string; stt_ms: number; operation_id: string | null; recording_id: string | null; attempt_id: string | null; session_kind: string | null };
function rows(db: DbConnection): TraceRow[] {
  return db.raw.prepare(
    'SELECT kind, stt_ms, operation_id, recording_id, attempt_id, session_kind FROM usage_events WHERE user_id=? ORDER BY id',
  ).all(USER).map((r) => ({ ...(r as TraceRow), stt_ms: Number((r as TraceRow).stt_ms) }));
}

describe('NR-150 migration — four nullable columns, idempotent, no backfill', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'nr150-')); });
  // Close open SQLite handles before unlinking the temp dir: Vitest runs inner
  // afterEach hooks before top-level ones, and Windows refuses EBUSY on unlink
  // while a DB handle is still open.
  afterEach(() => {
    closeDbs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a database from before NR-150 gains the columns, its old rows read NULL, and a second open changes nothing', () => {
    const path = join(dir, 'legacy.db');
    // Build the pre-NR-150 shape: today's schema with the four columns taken away, plus one row written then.
    const first = freshDb(path);
    first.close(); dbs.pop();
    const raw = new DatabaseSync(path);
    let before: string[];
    try {
      // DROP COLUMN cannot rewrite this table's commented DDL, so the table is rebuilt in its 0.3.136 shape.
      raw.exec(`DROP TABLE usage_events;
        CREATE TABLE usage_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          occurred_at INTEGER NOT NULL, kind TEXT NOT NULL, stt_ms INTEGER NOT NULL DEFAULT 0,
          tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, is_byok INTEGER NOT NULL DEFAULT 0,
          channel TEXT, outcome TEXT NOT NULL, transcript_chars INTEGER, delivered_chars INTEGER, refused_user_id TEXT,
          payer_reason TEXT, speaker_ref TEXT, integrator_key_id TEXT);
        CREATE INDEX idx_usage_events_user_seq ON usage_events(user_id, id);`);
      raw.prepare("INSERT INTO usage_events (user_id, occurred_at, kind, stt_ms, is_byok, outcome) VALUES (?,?,?,?,0,'ok')")
        .run(USER, NOW, 'stt', 60_000);
      before = (raw.prepare('PRAGMA table_info(usage_events)').all() as { name: string }[]).map((c) => c.name);
    } finally {
      raw.close();
    }
    // The premise, asserted: this really is the old shape.
    for (const c of TRACE_COLS) expect(before).not.toContain(c);

    const migrated = freshDb(path);
    const after = (migrated.raw.prepare('PRAGMA table_info(usage_events)').all() as { name: string }[]).map((c) => c.name);
    expect(after.slice(-4)).toEqual([...TRACE_COLS]);
    expect(rows(migrated)).toEqual([
      { kind: 'stt', stt_ms: 60_000, operation_id: null, recording_id: null, attempt_id: null, session_kind: null },
    ]);
    migrated.close(); dbs.pop();

    const again = freshDb(path);
    const third = (again.raw.prepare('PRAGMA table_info(usage_events)').all() as { name: string }[]).map((c) => c.name);
    expect(third).toEqual(after);
    expect(rows(again)).toHaveLength(1);
  });
});

describe('NR-150 meter — each row names what the meter was handed, and nothing it was not', () => {
  it('a live press: recording, attempt and kind live; no operation', () => {
    const db = freshDb();
    tracker(db).recordSttUsage(USER, { is_byok: false }, 60_000, CHARS, {}, undefined, undefined, undefined, 'att-live',
      { recording_id: 'rec-live', start_sample: 0, end_sample: 960_000, attempt_kind: 'live' });
    expect(rows(db)).toEqual([
      { kind: 'stt', stt_ms: 60_000, operation_id: null, recording_id: 'rec-live', attempt_id: 'att-live', session_kind: 'live' },
    ]);
  });

  it('a coverage that declares an automatic retry reads recovery even without a binding', () => {
    const db = freshDb();
    tracker(db).recordSttUsage(USER, { is_byok: false }, 30_000, CHARS, {}, undefined, undefined, undefined, undefined,
      { recording_id: 'rec-r', start_sample: 0, end_sample: 480_000, attempt_kind: 'auto_retry' });
    expect(rows(db)[0]).toMatchObject({ recording_id: 'rec-r', attempt_id: null, session_kind: 'recovery' });
  });

  it('the polish leg of a live press: its attempt, so it joins its STT row; no kind is invented', () => {
    const db = freshDb();
    tracker(db).recordLlmUsage(USER, { is_byok: false }, 10, 20, {}, undefined, undefined, 'att-live');
    expect(rows(db)).toEqual([
      { kind: 'llm', stt_ms: 0, operation_id: null, recording_id: null, attempt_id: 'att-live', session_kind: null },
    ]);
  });

  it('a call that names nothing (the compose turn) writes four NULLs, not a guess', () => {
    const db = freshDb();
    tracker(db).recordLlmUsage(USER, { is_byok: false }, 10, 20, {});
    expect(rows(db)[0]).toMatchObject({ operation_id: null, recording_id: null, attempt_id: null, session_kind: null });
  });
});

/* ── the production audio handler, as in replica-replay-bound.test.ts ─────────────────────────────────────── */

class FakeSocket {
  data: { auth?: unknown; roomUuid?: string } = { auth: { kind: 'mobile', userId: USER } };
  private readonly handlers = new Map<string, (payload: unknown, ack?: unknown) => void>();
  on(event: string, cb: (payload: unknown, ack?: unknown) => void): this { this.handlers.set(event, cb); return this; }
  emit(): boolean { return true; }
  fire(event: string, payload: unknown, ack?: (r: unknown) => void): void { this.handlers.get(event)?.(payload, ack); }
}

function relay(db: DbConnection, usageTracker: UsageTracker): (f: Record<string, unknown>, billedMs: number) => unknown {
  const billing = new BillingService({ settings: db.settings, users: db.users, usage: db.usage, billing: db.billing, unlockAll: true, now: () => NOW });
  const guard = makeQuotaGuard(db.usage, { effectiveLimits: (u) => billing.effectiveLimits(u), usagePeriodKey: () => MONTH }, { mode: 'saas', now: () => NOW });
  const socket = new FakeSocket();
  let seam: ((d: number, byok: boolean, chars: typeof CHARS) => void) | null = null;
  registerAudioHandlers(socket as unknown as Socket, {
    io: {} as unknown as import('socket.io').Server,
    guard, usageTracker, recoveryOps: db.recoveryOps,
    store: new RoomStore<Socket>() as unknown as RoomStore<Socket>,
    sttFactory: (args) => { seam = args.onComplete; return { pushChunk(): void {}, async finish(): Promise<void> {}, dispose(): void {} }; },
    now: () => NOW,
  });
  return (f, billedMs) => {
    seam = null;
    let ack: unknown;
    socket.fire('audio:start', f, (r) => { ack = r; });
    if (seam !== null) (seam as (d: number, b: boolean, c: typeof CHARS) => void)(billedMs, false, CHARS);
    return ack;
  };
}

let attemptSeq = 0;
function recoveryFrame(): Record<string, unknown> {
  return {
    sample_rate: 16000, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', delivery: 'none', source_lang: 'en',
    ...BINDING, attempt_id: `a-${++attemptSeq}`, operation_id: 'o-150', attempt_kind: 'auto_retry', audio_format_version: 1,
  };
}

describe('NR-150 through the audio handler — a replayed operation is findable by its operation id', () => {
  beforeEach(() => { attemptSeq = 0; });

  it('direct: seven sends of one operation; every row it wrote carries the operation, the recording and its own attempt', () => {
    const db = freshDb();
    const send = relay(db, tracker(db));
    for (let i = 0; i < 7; i += 1) expect(send(recoveryFrame(), 60_000)).toMatchObject({ ok: true });
    const r = rows(db);
    // The first send and the billed sixth replay write rows (a free replay moves nothing and writes nothing).
    expect(r.length).toBeGreaterThanOrEqual(2);
    for (const row of r) expect(row).toMatchObject({ operation_id: 'o-150', recording_id: 'rec-150', session_kind: 'recovery' });
    expect(r[0]!.attempt_id).toBe('a-1');
    expect(r.at(-1)!.attempt_id).toBe('a-7');
  });

  it('via a replica: the writer row carries the same four facts, attempt included', () => {
    const replicaDb = freshDb();
    const writerDb = freshDb();
    const owed: OutboxRecord[] = [];
    const forwarding = makeForwardingUsageTracker({
      outbox: { enqueue: (rec: Omit<OutboxRecord, 'at'>) => { owed.push({ at: NOW, ...rec }); } } as never,
      nodeId: 'srvjp',
      newId: (() => { let n = 0; return (): string => `random-${++n}`; })(),
    });
    const receive = makeForwardReceiver({
      ledger: makeForwardLedger(writerDb.raw),
      targets: {
        usage: makeUsageTracker(writerDb.usage, {
          mode: 'saas', usageEventsEnabled: true, events: writerDb.usageEvents, now: () => NOW, periodKeyFor: () => MONTH,
          operations: claimInCallerTransaction(writerDb.usageEffects),
        }),
        setHomeNode: () => {}, setPresence: () => {}, setPcIdentity: () => {}, setPcAbsence: () => {},
      },
    });
    const send = relay(replicaDb, forwarding);
    expect(send(recoveryFrame(), 60_000)).toMatchObject({ ok: true });
    receive(owed.splice(0), 'srvjp');
    expect(rows(writerDb)).toEqual([
      { kind: 'stt', stt_ms: 60_000, operation_id: 'o-150', recording_id: 'rec-150', attempt_id: 'a-1', session_kind: 'recovery' },
    ]);
  });
});
