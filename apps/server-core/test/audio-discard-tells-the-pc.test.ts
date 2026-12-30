// NR-360 — the relay throws a phone's recording away because no stop ever came.
// The computer that was shown it is told `audio:stop {discard:true}`, once, and
// nobody else is told anything.
//
// SPEC-REF: docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §3.2,
//           docs/rebuild/04-PROTOCOL-SPEC.md §3.3 (`audio:stop`)
//
// Real handlers, real registry, real room store, a hand-driven clock; the last
// block is a real server with real sockets. What a computer heard is asserted on
// its FRAMES, all of them, so "nothing" means nothing.
//
// REVERSE CONTROLS (each seen red, then put back): `onDiscarded` not handed to
// `sessions.put`; the `shown` comparison taken out of `dispose`; `shown` set after
// the old recording is disposed; the `settled` test taken out; `stopAll` left
// announcing; the bound-computer comparison taken out of `discardTeller`.

import { afterEach, describe, expect, it } from 'vitest';
import type { Socket } from 'socket.io';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { RoomStore } from '../src/room/store';
import { registerAudioHandlers, type AudioHandlerDeps } from '../src/socket/handlers/audio.handler';
import { AudioSessionRegistry, adoptAudioSession, audioSessionKey, mobileLeftOnGraceExpiry } from '../src/engine/audio-registry';
import { startServer, type BootstrapHandle } from '../src/bootstrap';
import { loadConfig } from '../src/config';

const ROOM = 'room-1';
const PC_ID = 'pc-1';
const START = { sample_rate: 16000, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', source_lang: 'zh' };
const DISCARD = { event: 'audio:stop', payload: { discard: true } };

class FakeSocket {
  data: Record<string, unknown> = {};
  frames: Array<{ event: string; payload: unknown }> = [];
  private readonly handlers = new Map<string, (payload: unknown, ack?: unknown) => void>();
  constructor(readonly id: string) {}
  on(event: string, cb: (payload: unknown, ack?: unknown) => void): this { this.handlers.set(event, cb); return this; }
  emit(event: string, payload?: unknown): boolean { this.frames.push({ event, payload }); return true; }
  fire(event: string, payload?: unknown): void { this.handlers.get(event)?.(payload, () => undefined); }
  /** Everything heard since the last call. */
  heard(): Array<{ event: string; payload: unknown }> { return this.frames.splice(0); }
}

interface Engine { settled: boolean; disposed: number }

function rig() {
  const timers = new Map<number, () => void>();
  let id = 0;
  const registry = new AudioSessionRegistry({
    setTimeoutFn: ((cb: () => void) => { id += 1; timers.set(id, cb); return id; }) as unknown as typeof setTimeout,
    clearTimeoutFn: ((h: unknown) => { timers.delete(h as number); }) as unknown as typeof clearTimeout,
  });
  const store = new RoomStore<FakeSocket>();
  const engines: Engine[] = [];
  const pcWith = (sockId: string, pcId: string): FakeSocket => {
    const s = new FakeSocket(sockId);
    s.data = { auth: { kind: 'pc', userId: 'u1', deviceId: pcId }, roomUuid: ROOM };
    store.joinPc(ROOM, s);
    return s;
  };
  const pc = pcWith('pc-sock', PC_ID);
  const deps = {
    io: {}, store, sessions: registry,
    guard: { ensureQuota() {}, remainingSttMs: () => Infinity, continuousCapMs: () => Infinity },
    usageTracker: { recordSttUsage() {}, recordLlmUsage() {}, recordQuotaRefusal() {} },
    sttFactory: () => {
      const e: Engine = { settled: false, disposed: 0 };
      engines.push(e);
      return { pushChunk() {}, async finish() { e.settled = true; }, dispose() { e.disposed += 1; e.settled = true; }, get settled() { return e.settled; } };
    },
  } as unknown as AudioHandlerDeps;
  const phone = (pairingId: string, sockId = `${pairingId}-sock`): FakeSocket => {
    const s = new FakeSocket(sockId);
    s.data = { auth: { kind: 'mobile', userId: 'u1', pairingId, deviceId: PC_ID }, roomUuid: ROOM };
    store.joinMobile(ROOM, pairingId, s);
    registerAudioHandlers(s as unknown as Socket, deps);
    return s;
  };
  /** What bootstrap.ts does when a phone's connection goes. */
  const drop = (s: FakeSocket): void => {
    const pairingId = (s.data.auth as { pairingId: string }).pairingId;
    s.fire('disconnect', 'transport close');
    registry.beginGrace(
      audioSessionKey(ROOM, pairingId),
      mobileLeftOnGraceExpiry({ store: store as unknown as RoomStore<Socket>, roomUuid: ROOM, pairingId, socketId: s.id }),
      s.id,
    );
  };
  const runOut = (): void => { const due = [...timers.values()]; timers.clear(); for (const cb of due) cb(); };
  return { registry, store, pc, pcWith, phone, drop, runOut, engines };
}

describe('the computer is told that the recording it shows is gone', () => {
  it('the phone never came back: once, before "the phone left"', () => {
    const h = rig();
    const a = h.phone('mob-a');
    a.fire('audio:start', START);
    expect(h.pc.heard().map((f) => f.event)).toEqual(['audio:start']);
    h.drop(a);
    expect(h.pc.heard()).toEqual([]); // a blip is not a loss
    h.runOut();
    expect(h.pc.heard()).toEqual([DISCARD, { event: 'pc:mobile-left', payload: { mobile_id: 'mob-a' } }]);
    expect(h.engines[0]!.disposed).toBe(1);
  });

  it('the phone left on purpose while recording: at once, the same two frames', () => {
    const h = rig();
    const a = h.phone('mob-a');
    a.fire('audio:start', START);
    h.pc.heard();
    h.drop(a);
    expect(h.registry.expireGraceNow(audioSessionKey(ROOM, 'mob-a'))).toBe(true);
    expect(h.pc.heard()).toEqual([DISCARD, { event: 'pc:mobile-left', payload: { mobile_id: 'mob-a' } }]);
  });

  it('the engine never opened, and the phone went away: the computer had been shown it all the same', () => {
    const h = rig();
    const a = h.phone('mob-a');
    a.fire('audio:start', START);
    h.registry.get(audioSessionKey(ROOM, 'mob-a'))!.orchestrator = null;
    h.pc.heard();
    h.drop(a);
    h.runOut();
    expect(h.pc.heard()[0]).toEqual(DISCARD);
  });

  it('replaced by a recording that stays on the phone', () => {
    const h = rig();
    const a = h.phone('mob-a');
    a.fire('audio:start', START);
    h.pc.heard();
    a.fire('audio:start', { ...START, delivery: 'none' });
    expect(h.pc.heard()).toEqual([DISCARD]);
    // And that one is nobody's business when it goes.
    h.drop(a);
    h.runOut();
    expect(h.pc.heard().map((f) => f.event)).toEqual(['pc:mobile-left']);
  });
});

describe('and in every other case it hears nothing of the kind', () => {
  it('the phone came back inside the window', () => {
    const h = rig();
    const a = h.phone('mob-a');
    a.fire('audio:start', START);
    h.drop(a);
    const b = h.phone('mob-a', 'mob-a-again');
    expect(adoptAudioSession(b as unknown as Socket, ROOM, 'mob-a')).toBe(true);
    h.runOut();
    h.pc.heard();
    b.fire('audio:stop', {});
    expect(h.pc.heard()).toEqual([{ event: 'audio:stop', payload: {} }]); // the ordinary end, once
  });

  it('replaced by a recording the computer was just shown: that one must stay open', () => {
    const h = rig();
    const a = h.phone('mob-a');
    a.fire('audio:start', START);
    a.fire('audio:start', START);
    expect(h.pc.heard().map((f) => f.event)).toEqual(['audio:start', 'audio:start']);
    expect(h.engines[0]!.disposed).toBe(1);
    h.drop(a);
    h.runOut();
    expect(h.pc.heard().map((f) => f.event)).toEqual(['audio:stop', 'pc:mobile-left']); // the second one's own
  });

  it('another phone is speaking to the same computer by the time the window runs out', () => {
    const h = rig();
    const a = h.phone('mob-a');
    a.fire('audio:start', START);
    h.drop(a);
    const b = h.phone('mob-b');
    b.fire('audio:start', START);
    h.pc.heard();
    h.runOut();
    expect(h.pc.heard().map((f) => f.event)).toEqual(['pc:mobile-left']);
    // Positive control: the other phone's own loss is still announced.
    h.drop(b);
    h.runOut();
    expect(h.pc.heard()[0]).toEqual(DISCARD);
  });

  it('another phone spoke since and finished', () => {
    const h = rig();
    const a = h.phone('mob-a');
    a.fire('audio:start', START);
    h.drop(a);
    const b = h.phone('mob-b');
    b.fire('audio:start', START);
    b.fire('audio:stop', {});
    h.pc.heard();
    h.runOut();
    expect(h.pc.heard().map((f) => f.event)).toEqual(['pc:mobile-left']);
  });

  it('a recording that was stopped, or had ended by itself', () => {
    const h = rig();
    const a = h.phone('mob-a');
    a.fire('audio:start', START);
    a.fire('audio:stop', {});
    h.pc.heard();
    h.drop(a);
    h.runOut();
    expect(h.pc.heard().map((f) => f.event)).toEqual(['pc:mobile-left']);

    const c = h.phone('mob-c');
    c.fire('audio:start', START);
    h.engines[1]!.settled = true; // a ceiling closed it and its words are out
    h.pc.heard();
    h.drop(c);
    h.runOut();
    expect(h.pc.heard().map((f) => f.event)).toEqual(['pc:mobile-left']);
  });

  it('a recording that stays on the phone: not one frame about it, ever', () => {
    const h = rig();
    const a = h.phone('mob-a');
    a.fire('audio:start', { ...START, delivery: 'none' });
    h.drop(a);
    h.runOut();
    expect(h.pc.heard().map((f) => f.event)).toEqual(['pc:mobile-left']);
  });

  it('the server is going down', () => {
    const h = rig();
    h.phone('mob-a').fire('audio:start', START);
    h.pc.heard();
    h.registry.stopAll();
    expect(h.engines[0]!.disposed).toBe(1);
    expect(h.pc.heard()).toEqual([]);
  });

  it('the computer in the room is not the one this phone is paired with', () => {
    const h = rig();
    const a = h.phone('mob-a');
    a.fire('audio:start', START);
    h.drop(a);
    const other = h.pcWith('other-pc-sock', 'pc-2');
    h.runOut();
    expect(other.heard().map((f) => f.event)).toEqual(['pc:mobile-left']);
    expect(h.pc.heard().map((f) => f.event)).toEqual(['audio:start']);
  });

  it('nobody in the room: no frame, no throw, and "the phone left" still runs', () => {
    const h = rig();
    const a = h.phone('mob-a');
    a.fire('audio:start', START);
    h.store.leavePc(ROOM, 'pc-sock');
    h.drop(a);
    expect(() => h.runOut()).not.toThrow();
    expect(h.store.getMobiles(ROOM)).toEqual([]);
  });
});

// ── a real server ───────────────────────────────────────────────────────────

describe('over real sockets', () => {
  let server: BootstrapHandle | null = null;
  const sockets: ClientSocket[] = [];
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.disconnect();
    await server?.close();
    server = null;
  });
  const connect = (auth: Record<string, unknown> = {}): Promise<ClientSocket> => {
    const s = ioClient(`http://127.0.0.1:${server!.port}`, { transports: ['websocket'], auth, forceNew: true, reconnection: false });
    sockets.push(s);
    s.on('sys:ping', (p: { nonce: string }) => s.emit('sys:pong', { nonce: p.nonce, ok: true }));
    return new Promise((resolve, reject) => { s.on('connect', () => resolve(s)); s.on('connect_error', reject); });
  };
  const ask = (s: ClientSocket, event: string, payload: unknown): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${event} ack timeout`)), 10_000);
      s.emit(event, payload, (r: Record<string, unknown>) => { clearTimeout(t); resolve(r); });
    });
  const until = async (what: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !what(); i += 1) await new Promise((r) => setTimeout(r, 25));
    expect(what()).toBe(true);
  };

  it('the discard arrives, and the same words delivered afterwards still do', async () => {
    server = await startServer(loadConfig({ port: 0, dbPath: ':memory:', secret: 'audio-discard-secret-32-bytes-xxx' }));
    const pc = await connect();
    const heard: Array<[string, unknown]> = [];
    pc.onAny((e: string, p: unknown) => heard.push([e, p]));
    const reg = await ask(pc, 'pc:register', { device_name: 'PC', client_instance_id: 'inst-audiodiscard0001' });
    const phone = await connect();
    const pair = await ask(phone, 'mobile:pair', { short_code: reg.short_code });
    const token = pair.mobile_token as string;
    await ask(phone, 'audio:start', START);
    await until(() => heard.some(([e]) => e === 'audio:start'));
    phone.disconnect();
    await until(() => heard.some(([e]) => e === 'pc:mobile-left'));
    const names = heard.map(([e]) => e);
    expect(heard.filter(([e]) => e === 'audio:stop')).toEqual([['audio:stop', { discard: true }]]);
    expect(names.indexOf('audio:stop')).toBeLessThan(names.indexOf('pc:mobile-left'));

    const back = await connect({ token });
    await ask(back, 'mobile:reconnect', { token });
    back.emit('inject:request', {
      text: 'the words of that recording', source: 'stt', request_id: 'r-1', entry_id: 'e-1', target_pc_id: reg.pc_id,
    });
    await until(() => heard.some(([e]) => e === 'inject:request'));
    expect(heard.find(([e]) => e === 'inject:request')![1]).toMatchObject({ text: 'the words of that recording', request_id: 'r-1' });
  }, 30_000);
});
