// NR-477 — a database read or write that fails for a moment costs one caller one
// answer at most. It never ends the process (everybody's recording on that node),
// and it never makes a computer throw its pairing away.
//
// SPEC-REF: docs/rebuild/04-PROTOCOL-SPEC.md §2, §3.1; apps/desktop/src-tauri/src/
//   socket/reconnect_ack.rs `on_reconnect_ack`: every error but AUTH_TOKEN_EXPIRED and
//   AUTH_TOKEN_UNVERIFIABLE deletes the token there.
// *** HUMAN-AUDIT SENSITIVE (auth) ***
//
// REVERSE CONTROL (seen red): the source of 6ebfe2728 put back file by file. Every
// `it` below that carries 「fault」 is then red; the others are the positive controls.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server, Socket } from 'socket.io';
import { ServerError } from '../src/errors';
import { log } from '../src/log';
import { loadConfig } from '../src/config';
import { authRefusalLog } from '../src/auth/refusal-log';
import { deriveKey } from '../src/auth/crypto';
import { createDbConnection, type DbConnection } from '../src/db/connection';
import { Registry } from '../src/room/registry';
import { RoomStore } from '../src/room/store';
import { NODE_CAN_WRITE } from '../src/node/writer-only';
import { installRevocationHint } from '../src/node/revocation-hint';
import { registerPcHandlers, type PcHandlerDeps } from '../src/socket/handlers/pc.handler';
import { registerComposeHandlers, type ComposeHandlerDeps } from '../src/socket/handlers/compose.handler';
import { armAuthExpiry } from '../src/socket/handlers/auth-expiry';
import { BillingService } from '../src/billing/billing-service';
import type { BudgetPusher } from '../src/billing/budget-push';
import { startBackgroundSweeps } from '../src/bootstrap-sweeps';
import { startServer } from '../src/bootstrap';
import { makeEmailVerificationMailer } from '../src/mail';

const LOCKED = 'database is locked while reading the words of somebody';
const locked = (): never => { throw new Error(LOCKED); };
const ACCOUNT = { userId: 'default', plan: 'free' as const, exp: 4102444800 };

class FakeSocket {
  readonly emitted: { event: string; payload: unknown }[] = [];
  readonly handshake = { address: '10.0.0.9', headers: {} };
  disconnected = false;
  private readonly handlers = new Map<string, (payload: unknown, ack?: unknown) => unknown>();
  constructor(readonly id: string, public data: Record<string, unknown> = { auth: null }) {}
  on(event: string, fn: (payload: unknown, ack?: unknown) => unknown): this { this.handlers.set(event, fn); return this; }
  off(): this { return this; }
  emit(event: string, payload: unknown): boolean { this.emitted.push({ event, payload }); return true; }
  disconnect(): this { this.disconnected = true; return this; }
  /** The answers the caller got. A rejected listener is what `wrapSocketHandlers` would drop: no answer. */
  async ask(event: string, payload: unknown): Promise<Record<string, unknown>[]> {
    const said: Record<string, unknown>[] = [];
    try { await this.handlers.get(event)!(payload, (r: Record<string, unknown>) => { said.push(r); }); } catch { /* no answer */ }
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    return said;
  }
}

let db: DbConnection;
let registry: Registry;
let store: RoomStore<Socket>;
let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
/** What would have ended the process. */
const fatal: unknown[] = [];
const onFatal = (e: unknown): void => { fatal.push(e); };

beforeEach(() => {
  authRefusalLog.resetForTests(); // it is written once per caller and window
  db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('test-secret-32-bytes-or-more-xx') });
  db.users.insert({ id: 'default', display_name: 'D', plan: 'free' });
  registry = new Registry({ pcs: db.pcs, mobiles: db.mobiles });
  store = new RoomStore<Socket>();
  warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
  error = vi.spyOn(log, 'error').mockImplementation(() => undefined);
  fatal.length = 0;
  process.on('unhandledRejection', onFatal);
});
afterEach(() => {
  process.off('unhandledRejection', onFatal);
  vi.restoreAllMocks();
  db.close();
});

function pcSocket(id: string, data: Record<string, unknown> = { auth: null, account: ACCOUNT }, over: Partial<PcHandlerDeps> = {}): FakeSocket {
  const socket = new FakeSocket(id, data);
  registerPcHandlers(socket as unknown as Socket, {
    sessions: { closeRotated: () => ({ evicted: 0, pairings: [], pcs: [] }) }, pcAbsence: { note: () => {}, clear: () => {} },
    writerOnly: NODE_CAN_WRITE, io: {} as Server, registry, store, resolveActingUser: () => ({ userId: 'default' }), ...over,
  });
  return socket;
}
async function registered(): Promise<{ token: string; room: string }> {
  const first = pcSocket('first');
  const [ack] = await first.ask('pc:register', { device_name: 'PC-A', client_instance_id: 'desktop-instance-aaaa' });
  store.leavePc(ack!.room_uuid as string, 'first');
  return { token: ack!.token as string, room: ack!.room_uuid as string };
}
/** The n-th lookup of the token fails, the others are answered. */
function failLookup(n: number): void {
  const real = registry.findPcByToken.bind(registry);
  let asked = 0;
  vi.spyOn(registry, 'findPcByToken').mockImplementation((t) => { asked += 1; return asked === n ? locked() : real(t); });
}

describe('pc:reconnect during a database fault', () => {
  it.each([
    ['the lookup of the account gate', () => failLookup(1)],
    ['the lookup of the origin gate', () => failLookup(2)],
    ['the write that marks it online', () => { vi.spyOn(registry, 'reconnectPc').mockImplementation(locked); }],
  ])('fault in %s: AUTH_TOKEN_UNVERIFIABLE once, and the computer is not in', async (_name, breakIt) => {
    const pc = await registered();
    breakIt();
    const socket = pcSocket('second');
    expect(await socket.ask('pc:reconnect', { token: pc.token })).toEqual([{ error: 'AUTH_TOKEN_UNVERIFIABLE' }]);
    expect(socket.data.auth).toBeNull();
    expect(store.getPc(pc.room)).toBeNull();
    expect(fatal).toEqual([]);
    const refused = warn.mock.calls.find(([text]) => text === 'auth: refused');
    expect(refused?.[1]).toMatchObject({ code: 'AUTH_TOKEN_UNVERIFIABLE', where: 'pc:reconnect' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('words of somebody');

    vi.restoreAllMocks(); // the database is back: the same token, the same socket
    const [again] = await socket.ask('pc:reconnect', { token: pc.token });
    expect(again).toMatchObject({ room_uuid: pc.room });
  });

  it('fault while the minutes are read: the computer is in, the answer leaves the minutes out', async () => {
    const pc = await registered();
    const budget = { view: locked, push: () => undefined } as unknown as BudgetPusher;
    const [ack, ...more] = await pcSocket('second', undefined, { budget }).ask('pc:reconnect', { token: pc.token });
    expect(ack).toMatchObject({ room_uuid: pc.room });
    expect(ack).not.toHaveProperty('budget');
    expect(more).toEqual([]);
    expect(fatal).toEqual([]);
  });

  it('fault while the reason of an expired login is written: the answer is still AUTH_TOKEN_EXPIRED', async () => {
    const pc = await registered();
    const socket = pcSocket('second', { auth: null, accountAuthError: 'AUTH_TOKEN_EXPIRED' }, { pcAbsence: { note: locked, clear: () => {} } });
    expect(await socket.ask('pc:reconnect', { token: pc.token })).toEqual([{ error: 'AUTH_TOKEN_EXPIRED' }]);
    expect(store.getPc(pc.room)).toBeNull();
  });

  it('the decisions keep their words: another account, an unknown token, a refused origin', async () => {
    const pc = await registered();
    const other = pcSocket('other', { auth: null, account: { ...ACCOUNT, userId: 'user-b' } });
    expect(await other.ask('pc:reconnect', { token: pc.token })).toEqual([{ error: 'AUTH_TOKEN_INVALID' }]);
    expect(await pcSocket('gone').ask('pc:reconnect', { token: 'a'.repeat(64) })).toEqual([{ error: 'AUTH_TOKEN_INVALID' }]);
    vi.spyOn(registry, 'reconnectPc').mockImplementation(() => { throw new ServerError('WEB_ROOM_ORIGIN_NOT_ALLOWED'); });
    const [ack] = await pcSocket('origin').ask('pc:reconnect', { token: pc.token });
    expect(ack).toMatchObject({ error: 'WEB_ROOM_ORIGIN_NOT_ALLOWED' });
  });
});

describe('compose:start during a database fault', () => {
  it('fault in the question before the quota: the phone is told, on both channels, and no model is asked', async () => {
    const asked = vi.fn();
    const socket = new FakeSocket('phone', { auth: { kind: 'mobile', userId: 'default' }, roomUuid: 'room-1' });
    registerComposeHandlers(socket as unknown as Socket, {
      io: {} as Server, guard: { ensureQuota: asked } as unknown as ComposeHandlerDeps['guard'],
      usageTracker: {} as ComposeHandlerDeps['usageTracker'], store, verificationGrace: { check: locked, daysLeft: () => null },
      composeFactory: asked as unknown as ComposeHandlerDeps['composeFactory'],
    });
    const acks = await socket.ask('compose:start', { task: 'organize', source_text: 'hello', request_id: 'r-1' });
    expect(acks).toMatchObject([{ error: 'SETTINGS_SYNC_FAIL' }]);
    expect(socket.emitted).toMatchObject([{ event: 'compose:error', payload: { code: 'SETTINGS_SYNC_FAIL', request_id: 'r-1' } }]);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe('timers during a database fault', () => {
  it('fault when a login runs out: the socket is disconnected all the same', () => {
    let fire = (): void => { throw new Error('no timer'); };
    const socket = new FakeSocket('pc', { auth: { kind: 'pc', userId: 'default', deviceId: 'pc-1' }, roomUuid: 'room-1', account: ACCOUNT });
    armAuthExpiry(socket as unknown as Socket, 1, { note: locked, clear: () => {} }, {
      nowMs: () => 0, setTimeoutFn: ((fn: () => void) => { fire = fn; return 0; }) as unknown as typeof setTimeout, clearTimeoutFn: () => {},
    });
    expect(() => fire()).not.toThrow();
    expect(socket.disconnected).toBe(true);
    expect(socket.data.account).toBeNull();
    expect(socket.emitted.map((e) => e.event)).toEqual(['auth:expired']);
  });

  it('fault under the sweeps: every one of them survives a database that answers nothing, and says so', () => {
    const ticks: (() => void)[] = [];
    const billing = new BillingService({ settings: db.settings, users: db.users, usage: db.usage, billing: db.billing, unlockAll: false });
    const gone = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('test-secret-32-bytes-or-more-xx') });
    startBackgroundSweeps({
      config: loadConfig({ mode: 'saas', secret: 'nr-477-sweeps-secret-32-bytes-min', port: 0, dbPath: ':memory:', trustedProxies: [] }),
      db: gone, billing, nodeRole: 'single', sessions: { closeDead: () => ({ evicted: 0, pairings: [], pcs: [] }) },
      forwardLedger: { prune: locked } as never,
      setIntervalFn: (fn) => { ticks.push(fn); return 0; }, clearIntervalFn: () => {},
    });
    gone.close();
    expect(ticks.length).toBeGreaterThanOrEqual(5);
    for (const tick of ticks) expect(tick).not.toThrow();
    const said = error.mock.calls.filter(([text]) => String(text).startsWith('timer work failed'));
    expect(said.length).toBeGreaterThanOrEqual(3); // the ledger, the recovery tables, the dry run of the visitor rows
    expect(said[0]![1]).toMatchObject({ name: 'background sweep' });
    expect(JSON.stringify(error.mock.calls)).not.toContain('words of somebody');
  });

  it('fault under a held revocation question: it is answered with what the asker knew, and the poll goes on', async () => {
    const timers: (() => void)[] = [];
    let deadline = (): void => { throw new Error('no deadline'); };
    const other = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('test-secret-32-bytes-or-more-xx') });
    const hint = installRevocationHint(other.raw, {
      log: { info: () => {}, warn: () => {} }, bootId: 'b', setIntervalFn: (fn) => { timers.push(fn); return 0; }, clearIntervalFn: () => {},
      setTimeoutFn: (fn) => { deadline = fn; return 0; }, clearTimeoutFn: () => {},
    });
    const held = hint.waitForChange({ boot: 'b', gen: 0 }, 1000);
    const left = hint.waitForChange({ boot: 'b', gen: 0 }, 1000);
    other.close();
    expect(() => timers[0]!()).not.toThrow();
    expect(() => deadline()).not.toThrow();
    expect(() => held.cancel()).not.toThrow();
    expect(await Promise.all([held.promise, left.promise])).toEqual([{ boot: 'b', gen: 0 }, { boot: 'b', gen: 0 }]);
  });
});

describe('a new account during a database fault', () => {
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  afterEach(async () => { await server?.close(); server = undefined; });

  it('fault after the mail went out: the account stands, the process stands, the log says the code is not stored', async () => {
    const sent: unknown[] = [];
    const dbPath = ':memory:';
    server = await startServer(loadConfig({ mode: 'saas', secret: 'nr-477-register-secret-32-bytes-x', port: 0, dbPath, trustedProxies: [] }), {
      verificationMail: makeEmailVerificationMailer({ provider: {
        id: 'fake', send: async (m: unknown) => { sent.push(m); server!.db.raw.exec('DROP TABLE email_verifications'); },
      } as never }),
    });
    const res = await fetch(`http://127.0.0.1:${server.port}/api/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'nr477@flowmic.test', password: 'longenough1', display_name: 'n' }),
    });
    expect(res.status).toBe(201);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await vi.waitFor(() => expect(error.mock.calls.map(([t]) => String(t)).join()).toContain('MAILED but not stored'));
    expect(fatal).toEqual([]);
  });
});
