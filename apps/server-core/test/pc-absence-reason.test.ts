// card F6 / owner ruling ⑧ (2026-08-04) — "why is that PC not there".
//
// Contract: docs/rebuild/18-CONNECTION-STATES-THREE-ENDS.md §7.3 (written FIRST,
// per the repo's contract-area order). What these cases pin, in the order of how
// much it costs to get wrong:
//   ① 🔴 the END-TO-END fact that did not exist before: after the watchdog kicks
//      an expired cloud PC, the phone's own HTTP question comes back with
//      `pc_absent_reason: 'auth_expired'` instead of a bare 「not here」. Driven
//      through the REAL watchdog, the REAL pc handler and the REAL route, with
//      NOTHING injected between them — the module table they share is the
//      production one, so a table nobody wired would fail here.
//   ② the same for write site ②, the pc:reconnect account gate — and the
//      NEGATIVE half: an AUTH_TOKEN_INVALID verdict records nothing, because
//      「did not verify」 is not 「expired」.
//   ③ 🔴 no cross-PC / cross-ACCOUNT leak: a reason filed against someone else's
//      machine is never visible to this phone. With a positive control, so the
//      「absent」 cannot be a broken recorder.
//   ④ the reason cannot outlive its fact: coming back into the room erases it,
//      so the NEXT ordinary shutdown is reported exactly as today.
//   ⑤ the response is byte-identical to today's whenever nothing was recorded —
//      that is the whole "failure direction degrades to the status quo" argument, asserted rather than
//      claimed in a comment.
//   ⑥ its value set is CLOSED.
//   ⑦ 🔴 NR-212: the reason lives on the pc_devices row — it survives a new
//      process over the same database, has no 24 h limit, and a replica's write
//      reaches the writer (forwarded, ordered by `absent_reason_at`).
//
// *** HUMAN-AUDIT SENSITIVE (auth) — reviewable in isolation ***

import { NODE_CAN_WRITE } from '../src/node/writer-only';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { Server, Socket } from 'socket.io';
import { PC_PRESENCE_PATH, tryHandlePresenceRoutes } from '../src/http/presence-routes';
import { registerPcHandlers } from '../src/socket/handlers/pc.handler';
import { armAuthExpiry } from '../src/socket/handlers/auth-expiry';
import {
  PC_ABSENT_REASONS,
  absentReasonOf,
  makeLocalPcAbsenceRecorder,
  type PcAbsenceRecorder,
} from '../src/room/pc-absence';
import { makeForwardingPcAbsenceRecorder } from '../src/node/pc-absence-forward';
import { applyForwardedWrite, parseForwardedWrite, type ForwardTargets } from '../src/node/forwarded-write';
import { Registry } from '../src/room/registry';
import { RoomStore } from '../src/room/store';
import { createDbConnection } from '../src/db/connection';
import { deriveKey } from '../src/auth/crypto';
import type { AuthContext } from '../src/auth/middleware';

/** Single node: no FLOWMIC_NODE_ID (so `nodeIdFor` answers null) and rows that
 *  are this process's own. `pcPresence` takes its local branch and this route
 *  answers exactly what it answered before it learned about nodes. */
const SINGLE_NODE = { nodeIdFor: (): null => null, rowsFromReplicationPull: false };

type Db = ReturnType<typeof createDbConnection>;

// ── the http half (same shapes as http-pc-presence.test.ts) ──────────────────

function request(url: string, token?: string): IncomingMessage {
  const req = Readable.from([]) as unknown as IncomingMessage;
  req.method = 'GET';
  req.url = url;
  (req as { headers: Record<string, string> }).headers =
    token === undefined ? {} : { authorization: `Bearer ${token}` };
  (req as { socket: { remoteAddress: string } }).socket = { remoteAddress: '10.0.0.44' };
  return req;
}

function response(): { res: ServerResponse; read(): { status: number; body: Record<string, unknown> } } {
  let status = 0;
  let body: Record<string, unknown> = {};
  const res = {
    writeHead(code: number) {
      status = code;
      return res;
    },
    end(payload?: string) {
      body = payload ? (JSON.parse(payload) as Record<string, unknown>) : {};
    },
  } as unknown as ServerResponse;
  return { res, read: () => ({ status, body }) };
}

// ── the socket half (same FakeSocket shape as pc-reconnect-account-auth) ─────

const PC_INSTANCE = 'desktop-instance-aaaa';

interface SocketData {
  auth: AuthContext | null;
  roomUuid?: string;
  accountAuthError?: 'AUTH_TOKEN_EXPIRED' | 'AUTH_TOKEN_INVALID';
}

class FakeSocket {
  readonly emitted: { event: string; payload: unknown }[] = [];
  disconnected = false;
  private readonly handlers = new Map<string, ((payload: unknown, ack: unknown) => void)[]>();
  readonly handshake = { address: '10.0.0.9' };

  constructor(
    readonly id: string,
    public data: SocketData = { auth: null },
  ) {}

  on(event: string, fn: (payload: unknown, ack: unknown) => void): this {
    const list = this.handlers.get(event) ?? [];
    list.push(fn);
    this.handlers.set(event, list);
    return this;
  }

  off(): this {
    return this;
  }

  emit(event: string, payload: unknown): boolean {
    this.emitted.push({ event, payload });
    return true;
  }

  disconnect(): this {
    this.disconnected = true;
    return this;
  }

  invoke(event: string, payload: unknown): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      const list = this.handlers.get(event) ?? [];
      if (list.length === 0) return resolve({ __no_handler: true });
      for (const fn of list) fn(payload, (r: unknown) => resolve((r ?? {}) as Record<string, unknown>));
    });
  }
}

/** Fire the auth:expired watchdog on demand: `armAuthExpiry`'s scheduler seam is
 *  captured, so nothing sleeps and the fire happens where the test says. */
function armAndFire(socket: FakeSocket): void {
  let fire: (() => void) | null = null;
  armAuthExpiry(socket as unknown as Socket, 0, absence, {
    nowMs: () => 0,
    setTimeoutFn: ((fn: () => void) => {
      fire = fn;
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as unknown as typeof clearTimeout,
  });
  if (fire === null) throw new Error('the watchdog scheduled nothing — this run proves nothing');
  (fire as () => void)();
}

// ── one real world: real db, real Registry, real RoomStore, real handlers ────
//
// TWO users on purpose. 「Never leak another account's machine」 cannot be
// asserted against a single-tenant world, and the relay is the deployment that
// has more than one.

let db: Db;
let registry: Registry;
let store: RoomStore<Socket>;
let absence: PcAbsenceRecorder;

interface Pc {
  pcId: string;
  roomUuid: string;
  deviceToken: string;
  mobileToken: string;
}

function makePc(userId: string, name: string, instance: string): Pc {
  const reg = registry.registerPc({ device_name: name, user_id: userId, client_instance_id: instance });
  const pair = registry.pairMobile({ short_code: reg.pc.short_code, mobile_name: `${name} phone`, user_id: userId });
  return {
    pcId: reg.pc.id,
    roomUuid: reg.pc.room_uuid,
    deviceToken: reg.token,
    mobileToken: pair.token,
  };
}

/** The phone's own question, asked exactly the way the router asks it — the
 *  reason comes off the row, with nothing injected. */
function askPresence(mobileToken: string): { status: number; body: Record<string, unknown> } {
  const { res, read } = response();
  tryHandlePresenceRoutes(request(PC_PRESENCE_PATH, mobileToken), res, {
    registry,
    store: store as unknown as RoomStore,
    pcs: db.pcs,
    ...SINGLE_NODE,
  });
  return read();
}

function wirePc(socket: FakeSocket): FakeSocket {
  registerPcHandlers(socket as unknown as Socket, { sessions: { closeRotated: () => ({ evicted: 0, pairings: [], pcs: [] }) }, writerOnly: NODE_CAN_WRITE,
    io: {} as Server,
    registry,
    store,
    resolveActingUser: () => ({ userId: 'u1' }),
    pcAbsence: absence,
  });
  return socket;
}

beforeEach(() => {
  db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('test-secret-32-bytes-or-more-xx') });
  db.users.insert({ id: 'u1', display_name: 'U1', plan: 'free' });
  db.users.insert({ id: 'u2', display_name: 'U2', plan: 'free' });
  registry = new Registry({ pcs: db.pcs, mobiles: db.mobiles });
  store = new RoomStore<Socket>();
  absence = makeLocalPcAbsenceRecorder(db.pcs);
});

const rowsWithAReason = (): number =>
  (db.raw.prepare('SELECT COUNT(*) AS n FROM pc_devices WHERE absent_reason IS NOT NULL').get() as { n: number }).n;
afterEach(() => db.close());

describe('① 🔴 the watchdog kick becomes an ANSWER the phone can read', () => {
  it('expired cloud key ⇒ presence says pc_online:false + pc_absent_reason:auth_expired', () => {
    const pc = makePc('u1', 'PC-A', PC_INSTANCE);
    store.joinPc(pc.roomUuid, { id: 's-pc' } as unknown as Socket);
    // Before: online, and the reason field has no business being there.
    expect(askPresence(pc.mobileToken).body).toEqual({ ok: true, pc_id: pc.pcId, pc_online: true });

    // The kick, through the REAL watchdog on a socket shaped like the one
    // bootstrap arms: a PC that reached its room (kind:'pc' + roomUuid are
    // stamped together by pc:register/pc:reconnect).
    const pcSocket = new FakeSocket('s-pc', {
      auth: { userId: 'u1', deviceId: pc.pcId, kind: 'pc' } as AuthContext,
      roomUuid: pc.roomUuid,
    });
    armAndFire(pcSocket);
    // The kick's own contract still holds (this card must not have moved it).
    expect(pcSocket.emitted).toEqual([{ event: 'auth:expired', payload: {} }]);
    expect(pcSocket.disconnected).toBe(true);
    // Production empties the room from bootstrap's disconnect hook; that file is
    // untouched by this card, so the test does what it does.
    store.leavePc(pc.roomUuid, 's-pc');

    expect(askPresence(pc.mobileToken).body).toEqual({
      ok: true,
      pc_id: pc.pcId,
      pc_online: false,
      pc_absent_reason: 'auth_expired',
    });
  });

  it('a MOBILE socket whose own login expires records nothing about any PC', () => {
    const pc = makePc('u1', 'PC-A', PC_INSTANCE);
    // Same watchdog, armed for an in-session mobile:login (auth.handler). Its
    // expiry is a fact about a phone; answering it into PRESENCE would be one
    // value answering two questions.
    const phone = new FakeSocket('s-mob', {
      auth: { userId: 'u1', pairingId: 'pair-x', kind: 'mobile' } as unknown as AuthContext,
      roomUuid: pc.roomUuid,
    });
    armAndFire(phone);
    expect(phone.emitted).toEqual([{ event: 'auth:expired', payload: {} }]);
    expect(askPresence(pc.mobileToken).body).toEqual({ ok: true, pc_id: pc.pcId, pc_online: false });
  });
});

describe('② the pc:reconnect account gate — write site ②', () => {
  it('AUTH_TOKEN_EXPIRED refusal ⇒ the phone is told WHY, on the very next poll', async () => {
    const pc = makePc('u1', 'PC-A', PC_INSTANCE);
    // The incident's shape: the PC is NOT in the room (its socket bounced), so
    // nothing about its room can be recorded — the refusal holds only the token.
    expect(askPresence(pc.mobileToken).body).toEqual({ ok: true, pc_id: pc.pcId, pc_online: false });

    const zombie = wirePc(new FakeSocket('s-zombie', { auth: null, accountAuthError: 'AUTH_TOKEN_EXPIRED' }));
    const ack = await zombie.invoke('pc:reconnect', { token: pc.deviceToken });
    expect(ack).toEqual({ error: 'AUTH_TOKEN_EXPIRED' });
    // The gate itself must not have loosened: the room stays empty.
    expect(store.getPc(pc.roomUuid)).toBeNull();

    expect(askPresence(pc.mobileToken).body).toEqual({
      ok: true,
      pc_id: pc.pcId,
      pc_online: false,
      pc_absent_reason: 'auth_expired',
    });
  });

  it('🔴 AUTH_TOKEN_INVALID records NOTHING — "did not verify" is not "expired"', async () => {
    const pc = makePc('u1', 'PC-A', PC_INSTANCE);
    const bad = wirePc(new FakeSocket('s-badjwt', { auth: null, accountAuthError: 'AUTH_TOKEN_INVALID' }));
    expect(await bad.invoke('pc:reconnect', { token: pc.deviceToken })).toEqual({ error: 'AUTH_TOKEN_INVALID' });
    // Degrades to exactly today's answer. An INVALID key may not even be that
    // PC calling, so "login has expired" would be a fact we invented.
    expect(askPresence(pc.mobileToken).body).toEqual({ ok: true, pc_id: pc.pcId, pc_online: false });
  });

  it('a dead DEVICE token cannot file a reason against a PC (IT-13: unresolved ⇒ no write)', async () => {
    const pc = makePc('u1', 'PC-A', PC_INSTANCE);
    const stranger = wirePc(new FakeSocket('s-stranger', { auth: null, accountAuthError: 'AUTH_TOKEN_EXPIRED' }));
    await stranger.invoke('pc:reconnect', { token: 'f'.repeat(64) });
    expect(rowsWithAReason()).toBe(0);
    expect(askPresence(pc.mobileToken).body).toEqual({ ok: true, pc_id: pc.pcId, pc_online: false });
  });
});

describe('③ 🔴 a phone is only ever told about ITS OWN PC (ID mix-up / cross-account)', () => {
  it('another ACCOUNT\'s expired PC is invisible here — with a positive control', () => {
    const mine = makePc('u1', 'PC-A', PC_INSTANCE);
    const theirs = makePc('u2', 'PC-C', 'desktop-instance-cccc');
    expect(mine.roomUuid).not.toBe(theirs.roomUuid);

    // u2's machine died of an expired key.
    const theirSocket = new FakeSocket('s-u2', {
      auth: { userId: 'u2', deviceId: theirs.pcId, kind: 'pc' } as AuthContext,
      roomUuid: theirs.roomUuid,
    });
    armAndFire(theirSocket);

    // u1's phone sees its OWN offline PC and not one word about u2's.
    expect(askPresence(mine.mobileToken).body).toEqual({ ok: true, pc_id: mine.pcId, pc_online: false });
    // 🔴 Positive control: the reason really was recorded, so the absence above
    // is this route refusing to say it — not a recorder that did nothing.
    expect(askPresence(theirs.mobileToken).body).toEqual({
      ok: true,
      pc_id: theirs.pcId,
      pc_online: false,
      pc_absent_reason: 'auth_expired',
    });
  });

  it('a second PC of the SAME user is just as separate', () => {
    const a = makePc('u1', 'PC-A', PC_INSTANCE);
    const b = makePc('u1', 'PC-B', 'desktop-instance-bbbb');
    armAndFire(
      new FakeSocket('s-b', {
        auth: { userId: 'u1', deviceId: b.pcId, kind: 'pc' } as AuthContext,
        roomUuid: b.roomUuid,
      }),
    );
    expect(askPresence(a.mobileToken).body).toEqual({ ok: true, pc_id: a.pcId, pc_online: false });
    expect(askPresence(b.mobileToken).body.pc_absent_reason).toBe('auth_expired');
  });
});

describe('④ a reason must never outlive the fact it describes', () => {
  it('coming back into the room erases it — the next ordinary shutdown reads as today', async () => {
    const pc = makePc('u1', 'PC-A', PC_INSTANCE);
    armAndFire(
      new FakeSocket('s-old', {
        auth: { userId: 'u1', deviceId: pc.pcId, kind: 'pc' } as AuthContext,
        roomUuid: pc.roomUuid,
      }),
    );
    expect(askPresence(pc.mobileToken).body.pc_absent_reason).toBe('auth_expired');

    // The owner logs in again: a clean socket (no jwt verdict) reconnects.
    const fresh = wirePc(new FakeSocket('s-fresh'));
    const ack = await fresh.invoke('pc:reconnect', { token: pc.deviceToken });
    expect(ack.pc_id).toBe(pc.pcId);
    expect(askPresence(pc.mobileToken).body).toEqual({ ok: true, pc_id: pc.pcId, pc_online: true });

    // …and later switches the machine off. THIS is the direction a leftover
    // entry would turn into a lie: "powered off" reported as "login expired".
    store.leavePc(pc.roomUuid, 's-fresh');
    expect(askPresence(pc.mobileToken).body).toEqual({ ok: true, pc_id: pc.pcId, pc_online: false });
  });

  it('the register leg erases too (a desktop that lost its credentials keeps its room)', async () => {
    const sock = wirePc(new FakeSocket('s-reg'));
    const reg = await sock.invoke('pc:register', { device_name: 'PC-R', client_instance_id: PC_INSTANCE });
    const pair = registry.pairMobile({
      short_code: reg.short_code as string,
      mobile_name: 'phone',
      user_id: 'u1',
    });
    const roomUuid = reg.room_uuid as string;
    store.leavePc(roomUuid, 's-reg');
    armAndFire(
      new FakeSocket('s-reg-old', {
        auth: { userId: 'u1', deviceId: reg.pc_id as string, kind: 'pc' } as AuthContext,
        roomUuid,
      }),
    );
    expect(askPresence(pair.token).body.pc_absent_reason).toBe('auth_expired');

    // registerPc recognises the machine and returns it to the SAME room.
    const again = wirePc(new FakeSocket('s-reg2'));
    await again.invoke('pc:register', { device_name: 'PC-R', client_instance_id: PC_INSTANCE });
    store.leavePc(roomUuid, 's-reg2');
    expect(askPresence(pair.token).body).toEqual({
      ok: true,
      pc_id: reg.pc_id,
      pc_online: false,
    });
  });

  it('⑤ an ONLINE PC is never given a reason, even when one is on file', () => {
    const pc = makePc('u1', 'PC-A', PC_INSTANCE);
    armAndFire(
      new FakeSocket('s-old', {
        auth: { userId: 'u1', deviceId: pc.pcId, kind: 'pc' } as AuthContext,
        roomUuid: pc.roomUuid,
      }),
    );
    // Something else puts a socket back in the room without going through the
    // handlers' erase (belt and braces: the online answer must be the three keys
    // whatever the table holds — 「why is it not here」 has no answer for a PC
    // that IS here).
    store.joinPc(pc.roomUuid, { id: 's-back' } as unknown as Socket);
    expect(Object.keys(askPresence(pc.mobileToken).body).sort()).toEqual(['ok', 'pc_id', 'pc_online']);
  });
});

describe('⑥ the reason set', () => {
  it('is CLOSED — adding a value is a contract change (book 18 §7.3.1)', () => {
    expect([...PC_ABSENT_REASONS]).toEqual(['auth_expired']);
  });

  it('a stored value outside the set reads as no reason', () => {
    expect(absentReasonOf({ absent_reason: 'auth_expired' })).toBe('auth_expired');
    expect(absentReasonOf({ absent_reason: 'signed_out' })).toBeNull();
    expect(absentReasonOf({ absent_reason: null })).toBeNull();
    expect(absentReasonOf({})).toBeNull();
  });
});

describe('⑦ 🔴 NR-212 — the reason lives on the row, not in this process', () => {
  it('a NEW process over the same database still answers auth_expired', async () => {
    const pc = makePc('u1', 'PC-A', PC_INSTANCE);
    const zombie = wirePc(new FakeSocket('s-zombie', { auth: null, accountAuthError: 'AUTH_TOKEN_EXPIRED' }));
    expect(await zombie.invoke('pc:reconnect', { token: pc.deviceToken })).toEqual({ error: 'AUTH_TOKEN_EXPIRED' });

    // Relay restart: every in-memory structure is new; only the database stays.
    registry = new Registry({ pcs: db.pcs, mobiles: db.mobiles });
    store = new RoomStore<Socket>();
    absence = makeLocalPcAbsenceRecorder(db.pcs);
    expect(askPresence(pc.mobileToken).body).toEqual({
      ok: true, pc_id: pc.pcId, pc_online: false, pc_absent_reason: 'auth_expired',
    });
  });

  it('there is no 24 h limit: a reason written two days ago still answers', () => {
    const pc = makePc('u1', 'PC-A', PC_INSTANCE);
    makeLocalPcAbsenceRecorder(db.pcs, () => Date.now() - 48 * 60 * 60 * 1000).note(pc.pcId, 'auth_expired');
    expect(askPresence(pc.mobileToken).body.pc_absent_reason).toBe('auth_expired');
  });

  it('a replica writes its own row AND forwards the fact; the writer applies it', () => {
    const pc = makePc('u1', 'PC-A', PC_INSTANCE);
    const queued: { kind: string; body: unknown }[] = [];
    const replica = makeForwardingPcAbsenceRecorder({
      pcs: db.pcs, outbox: { enqueue: (r) => { queued.push(r); } }, nodeId: 'srvjp',
      log: { error: () => {} }, now: () => 2_000, newId: () => 'rec-1',
    });
    replica.note(pc.pcId, 'auth_expired');
    expect(askPresence(pc.mobileToken).body.pc_absent_reason).toBe('auth_expired');
    expect(queued).toEqual([{ id: 'rec-1', kind: 'pc_absence', node: 'srvjp',
      body: { kind: 'pc.absence', pc_id: pc.pcId, reason: 'auth_expired', at: 2_000 } }]);

    // The writer: a second database, the same row, applying the forwarded body.
    const writer = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('test-secret-32-bytes-or-more-xx') });
    try {
      writer.users.insert({ id: 'u1', display_name: 'U1', plan: 'free' });
      const row = db.pcs.findById(pc.pcId)!;
      writer.pcs.upsertReplicated(row);
      const targets = {
        setPcAbsence: (id: string, reason: string | null, at: number) =>
          writer.pcs.setAbsentReasonIfNewer(id, reason, new Date(at).toISOString()),
      } as unknown as ForwardTargets;
      applyForwardedWrite(parseForwardedWrite(queued[0]!.body), targets);
      expect(absentReasonOf(writer.pcs.findById(pc.pcId)!)).toBe('auth_expired');
    } finally {
      writer.close();
    }
  });

  it('an erase cannot be undone by an OLDER note arriving late (cross-node order)', () => {
    const pc = makePc('u1', 'PC-A', PC_INSTANCE);
    makeLocalPcAbsenceRecorder(db.pcs, () => 5_000).clear(pc.pcId);
    makeLocalPcAbsenceRecorder(db.pcs, () => 4_000).note(pc.pcId, 'auth_expired');
    expect(rowsWithAReason()).toBe(0);
    makeLocalPcAbsenceRecorder(db.pcs, () => 6_000).note(pc.pcId, 'auth_expired');
    expect(rowsWithAReason()).toBe(1);
  });

  it('the writer refuses a forwarded body with a reason outside the set', () => {
    expect(() => parseForwardedWrite({ kind: 'pc.absence', pc_id: 'p', reason: 'signed_out', at: 1 })).toThrow();
    expect(parseForwardedWrite({ kind: 'pc.absence', pc_id: 'p', reason: null, at: 1 }))
      .toEqual({ kind: 'pc.absence', pc_id: 'p', reason: null, at: 1 });
  });
});
