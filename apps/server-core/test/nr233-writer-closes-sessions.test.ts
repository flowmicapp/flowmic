// NR-233 parts 1 and 3 — the writer closes the live sessions it invalidates.
//
// Before this card only a replica's revocation follower closed sockets whose
// credential died (node/revocation-follower.ts). On the writer (and a single
// node) an account deletion, the growth reaper, the anonymous cleanup and an
// in-place token rotation left those sockets up until they reconnected (audit
// queue, REVOKE-PUSH 「Residuals」). The close step is now one shared function
// (src/socket/session-close.ts); these cases pin the closer itself, the two
// rotation legs through the REAL handlers, and the sweep wiring. The account
// deletion route is pinned in account-lifecycle.test.ts.
//
// *** HUMAN-AUDIT SENSITIVE (auth) ***

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server, Socket } from 'socket.io';
import { NODE_CAN_WRITE } from '../src/node/writer-only';
import { registerMobileHandlers } from '../src/socket/handlers/mobile.handler';
import { registerPcHandlers } from '../src/socket/handlers/pc.handler';
import { makeWriterSessionCloser, type SessionCloser, type SessionCloseCause } from '../src/socket/session-close';
import { Registry } from '../src/room/registry';
import { RoomStore } from '../src/room/store';
import { PairRateLimiter } from '../src/room/pair-rate-limit';
import { createDbConnection } from '../src/db/connection';
import { deriveKey } from '../src/auth/crypto';
import type { AuthContext } from '../src/auth/middleware';
import { BillingService } from '../src/billing/billing-service';
import { startBackgroundSweeps } from '../src/bootstrap-sweeps';
import { loadConfig } from '../src/config';

type Db = ReturnType<typeof createDbConnection>;

class FakeSocket {
  connected = true;
  readonly emitted: { event: string; payload: unknown }[] = [];
  readonly handshake = { address: '10.0.0.9' };
  private readonly handlers = new Map<string, ((payload: unknown, ack: unknown) => void)[]>();
  data: { auth?: AuthContext | null; roomUuid?: string } = { auth: null };
  constructor(readonly id: string, auth: AuthContext | null = null) {
    this.data.auth = auth;
  }
  on(event: string, fn: (payload: unknown, ack: unknown) => void): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
    return this;
  }
  off(event: string, fn: (payload: unknown, ack: unknown) => void): this {
    this.handlers.set(event, (this.handlers.get(event) ?? []).filter((f) => f !== fn));
    return this;
  }
  emit(event: string, payload: unknown): boolean {
    this.emitted.push({ event, payload });
    return true;
  }
  disconnect(): this {
    this.connected = false;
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

let db: Db;
let registry: Registry;
let store: RoomStore<Socket>;
let live: FakeSocket[];
let sessions: SessionCloser;

beforeEach(() => {
  db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('test-secret-32-bytes-or-more-xx') });
  db.users.insert({ id: 'default', display_name: 'D', plan: 'free' });
  db.users.insert({ id: 'u2', display_name: 'U2', plan: 'free' });
  registry = new Registry({ pcs: db.pcs, mobiles: db.mobiles });
  store = new RoomStore<Socket>();
  live = [];
  sessions = makeWriterSessionCloser(registry, { info: () => {} });
  sessions.bindSockets(() => live);
});
afterEach(() => db.close());

const track = (s: FakeSocket): FakeSocket => {
  live.push(s);
  return s;
};

function wirePc(socket: FakeSocket): FakeSocket {
  registerPcHandlers(socket as unknown as Socket, {
    sessions, pcAbsence: { note: () => {}, clear: () => {} },
    writerOnly: NODE_CAN_WRITE, io: {} as Server, registry, store,
    resolveActingUser: () => ({ userId: 'default' }),
    liveness: { setTimer: (fn) => { fn(); return 0; }, clearTimer: () => {} },
  });
  return track(socket);
}

function wireMobile(socket: FakeSocket): FakeSocket {
  registerMobileHandlers(socket as unknown as Socket, {
    sessions, writerOnly: NODE_CAN_WRITE, io: {} as Server, registry, store,
    pairLimiter: new PairRateLimiter({}), mode: 'standalone',
    resolveActingUser: () => ({ userId: 'default' }),
    restriction: { getUser: (id) => db.users.findById(id) },
  });
  return track(socket);
}

const REGISTER = { device_name: 'dev-pc-a', client_instance_id: 'inst-0123456789abcdef', machine_uid: 'pc-00112233445566aa' };

describe('the closer', () => {
  it('closeDead closes exactly the admissions the database no longer holds — phone told, PC dropped', () => {
    const gone = registry.registerPc({ device_name: 'gone', user_id: 'default', client_instance_id: 'inst-gone-000000000' });
    const kept = registry.registerPc({ device_name: 'kept', user_id: 'u2', client_instance_id: 'inst-kept-000000000' });
    const gonePair = registry.pairMobile({ short_code: gone.pc.short_code, mobile_name: 'p1', user_id: 'default' });
    const keptPair = registry.pairMobile({ short_code: kept.pc.short_code, mobile_name: 'p2', user_id: 'u2' });
    const gonePc = track(new FakeSocket('g-pc', { userId: 'default', deviceId: gone.pc.id, kind: 'pc' } as AuthContext));
    const gonePhone = track(new FakeSocket('g-ph', { userId: 'default', deviceId: gone.pc.id, pairingId: gonePair.mobile.id, kind: 'mobile' } as AuthContext));
    const keptPc = track(new FakeSocket('k-pc', { userId: 'u2', deviceId: kept.pc.id, kind: 'pc' } as AuthContext));
    const keptPhone = track(new FakeSocket('k-ph', { userId: 'u2', deviceId: kept.pc.id, pairingId: keptPair.mobile.id, kind: 'mobile' } as AuthContext));

    db.pcs.remove(gone.pc.id); // cascades the pairing
    const closed = sessions.closeDead('reaper');

    expect(closed).toEqual({ evicted: 2, pairings: [gonePair.mobile.id], pcs: [gone.pc.id] });
    expect(gonePhone.emitted).toEqual([{ event: 'mobile:released', payload: { retry_after_ms: 0, revoked: true } }]);
    expect(gonePhone.connected).toBe(false);
    expect(gonePc.connected).toBe(false);
    expect(gonePc.emitted).toEqual([]);
    // Positive control: the held admissions were asked about and stayed up.
    expect(keptPc.connected).toBe(true);
    expect(keptPhone.connected).toBe(true);
  });

  it('before socket.io is bound it closes nothing (there is nothing up yet)', () => {
    const unbound = makeWriterSessionCloser(registry, { info: () => {} });
    expect(unbound.closeDead('account_deleted')).toEqual({ evicted: 0, pairings: [], pcs: [] });
  });
});

describe('an in-place token rotation closes the sockets that held the old token', () => {
  it('pc:register of a known machine drops another socket admitted as that PC', async () => {
    const first = await wirePc(new FakeSocket('pc-1')).invoke('pc:register', REGISTER);
    const pcId = first.pc_id as string;
    // Admitted as this PC (a handshake on the old device token), never in the room.
    const stale = track(new FakeSocket('pc-stale', { userId: 'default', deviceId: pcId, kind: 'pc' } as AuthContext));
    const other = track(new FakeSocket('pc-other', { userId: 'default', deviceId: 'some-other-pc', kind: 'pc' } as AuthContext));

    const again = wirePc(new FakeSocket('pc-2'));
    const ack = await again.invoke('pc:register', REGISTER);
    expect(ack.pc_id).toBe(pcId); // positive control: the SAME row, token rotated

    expect(stale.connected).toBe(false);
    expect(again.connected).toBe(true);
    expect(other.connected).toBe(true);
  });

  it('mobile:pair of a returning handset drops another socket admitted as that pairing, without a revoke', async () => {
    const reg = await wirePc(new FakeSocket('pc-1')).invoke('pc:register', REGISTER);
    const pair = { short_code: reg.short_code, mobile_name: 'Pixel', device_uid: 'mb-00112233445566aa' };
    const firstPair = await wireMobile(new FakeSocket('mob-1')).invoke('mobile:pair', pair);
    const pairingId = firstPair.pairing_id as string;
    expect(pairingId).toBeTruthy();
    const stale = track(new FakeSocket('mob-stale', { userId: 'default', deviceId: reg.pc_id as string, pairingId, kind: 'mobile' } as AuthContext));

    const again = wireMobile(new FakeSocket('mob-2'));
    const second = await again.invoke('mobile:pair', pair);
    expect(second.pairing_id).toBe(pairingId); // the SAME row, token rotated

    expect(stale.connected).toBe(false);
    expect(stale.emitted).toEqual([]);
    expect(again.connected).toBe(true);
  });
});

describe('the sweeps are wired to the closer', () => {
  it('a reaper pass that removed a PC row asks for a close, naming the cause', () => {
    const causes: SessionCloseCause[] = [];
    const billing = new BillingService({ settings: db.settings, users: db.users, usage: db.usage, billing: db.billing, unlockAll: false });
    const sweeps = startBackgroundSweeps({
      config: loadConfig({ mode: 'saas', secret: 'nr-233-sweep-wiring-secret-32bytes', port: 0, dbPath: ':memory:', trustedProxies: [] }),
      db, billing, nodeRole: 'single',
      sessions: { closeDead: (cause) => { causes.push(cause); return { evicted: 0, pairings: [], pcs: [] }; } },
      setIntervalFn: () => 0, clearIntervalFn: () => {},
    });
    try {
      expect(sweeps.growthReaper.runOnce().pcDevices).toBe(0);
      expect(causes).toEqual([]); // nothing removed ⇒ nothing asked

      db.pcs.insert({ id: 'stale', user_id: 'default', device_name: 'stale', device_token: `tok-${'x'.repeat(40)}`, room_uuid: 'room-stale', short_code: '1234' });
      db.raw.prepare('UPDATE pc_devices SET created_at=?, last_seen_at=?, is_online=0 WHERE id=?')
        .run('2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 'stale');
      expect(sweeps.growthReaper.runOnce({ dryRun: true }).pcDevices).toBe(1);
      expect(causes).toEqual([]); // a dry run removed nothing

      expect(sweeps.growthReaper.runOnce().pcDevices).toBe(1);
      expect(causes).toEqual(['reaper']);
    } finally {
      sweeps.retention.stop();
      sweeps.growthReaper.stop();
      sweeps.anonCleanup.stop();
      sweeps.recoveryPrune.stop();
    }
  });
});
