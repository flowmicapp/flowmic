// 04 §3.3-e (2026-12-16) — `audio:start.polish_when`, end to end on the relay.
//
// TWO HALVES, both on production code:
//   (1) the arming: the audio:start frame → audio.handler.ts `readPolishWhen` →
//       SttStartArgs.polishWhen → engine/stt-factory.ts `polishNeedArg` → the
//       bridge's `deps.polish.need`. Only the speech engine is stubbed (the same
//       substitution test/focus-category-stt.test.ts makes).
//   (2) the bridge: engine/stt-session-polish.ts `runPolishedFinal` on the REAL
//       bridge and orchestrator (test/pol3-harness.ts), with a scripted model.
//
// REVERSE CONTROLS (2026-12-16, `npx vitest run test/polish-when-wiring.test.ts`):
//   ① audio.handler.ts: the `readPolishWhen(parsed.data)` line removed ⇒
//      「(1a) polish_when needed arms the gate」 red;
//   ② stt-session-polish.ts: the `if (!need.needed)` branch removed ⇒
//      「(2a) a clean line」 and 「(2c) segments」 red (the model is called).

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io';
import type { SttEngineId } from '@flowmic/protocol';

import type { SttEngine, SttEngineConfig } from '../src/stt/engines/base';
import type { EngineFactory, Routing } from '../src/stt/engine-router';

class StubEngine {
  state = 'closed' as const;
  constructor(public readonly id: SttEngineId, public cfg: SttEngineConfig) {}
  push(): void {}
  async flush(): Promise<void> {}
  async close(): Promise<void> {}
  on(): this { return this; }
  off(): this { return this; }
}
const stubFactory: EngineFactory = (id, cfg) => new StubEngine(id, cfg) as unknown as SttEngine;
const route = (): Routing => ({ language: '*', engine_id: 'soniox' as SttEngineId, api_key: 'platform-key' } as Routing);

const needControl = vi.hoisted(() => ({ throwInNeed: false }));

vi.mock('../src/stt/engine-factory', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/stt/engine-factory')>();
  return {
    ...real,
    makeSttOrchestratorFactory: (deps: Parameters<typeof real.makeSttOrchestratorFactory>[0]) =>
      real.makeSttOrchestratorFactory({ ...deps, engineFactory: stubFactory, managedDefault: route }),
  };
});

vi.mock('../src/stt/polish-need', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/stt/polish-need')>();
  return {
    ...real,
    polishNeed: (...args: Parameters<typeof real.polishNeed>) => {
      if (needControl.throwInNeed) throw new Error('need check failed');
      return real.polishNeed(...args);
    },
  };
});

import { createDbConnection } from '../src/db/connection';
import { deriveKey } from '../src/auth/crypto';
import { RoomStore } from '../src/room/store';
import { makeSttSessionFactory } from '../src/engine/stt-factory';
import { registerAudioHandlers, type AudioHandlerDeps, type SttStartArgs } from '../src/socket/handlers/audio.handler';
import { seedDefaultSettings } from '../src/settings/defaults';
import { __resetPolishCacheForTest } from '../src/stt/stt-polish';
import type { SttOrchestrator } from '../src/engine/orchestrator';
import type { QuotaGuard } from '../src/billing/quota-guard';
import type { UsageTracker } from '../src/billing/usage-tracker';
import type { PolishNeedGate } from '../src/stt/polish-need';
import { CFG, press, scriptedLlm, sleep } from './pol3-harness';

const U = 'u1';
const noopGuard: QuotaGuard = { ensureQuota() {}, remainingSttMs: () => Infinity, continuousCapMs: () => Infinity };
const noopUsage: UsageTracker = { recordSttUsage() {}, recordLlmUsage() {}, recordQuotaRefusal() {} };
const START = { sample_rate: 16000, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', source_lang: 'zh', delivery: 'none' };

class FakeSocket {
  data: Record<string, unknown> = {};
  readonly sent: Array<[string, Record<string, unknown>]> = [];
  private readonly handlers = new Map<string, (payload: unknown, ack?: unknown) => void>();
  constructor(readonly id: string) {}
  on(event: string, cb: (payload: unknown, ack?: unknown) => void): this { this.handlers.set(event, cb); return this; }
  emit(event: string, payload: Record<string, unknown>): boolean { this.sent.push([event, payload]); return true; }
  fire(event: string, payload: unknown, ack?: (r: unknown) => void): void { this.handlers.get(event)?.(payload, ack); }
}

/** One audio:start through the production handler + session factory. */
function start(extra: Record<string, unknown>, polishOn = true): { ack: Record<string, unknown> | undefined; args: SttStartArgs | undefined; need: PolishNeedGate | undefined | 'POLISH-NOT-ARMED'; speculative: boolean } {
  const db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('polish-when-wiring-key') });
  db.users.insert({ id: U, display_name: 'U', plan: 'free' });
  seedDefaultSettings(db.settings, U);
  db.settings.write(U, 'stt.polish', { enabled: polishOn });
  db.settings.write(U, 'llm.config', { protocol: 'openai-compatible', endpoint: 'http://x/v1', api_key: 'EMPTY', model: 'm' });
  db.settings.write(U, 'scenario.card', { professions: [], domains: [], packs: [], terms: [{ term: 'FlowMic', aliases: ['flow mike'] }] });
  const store = new RoomStore<FakeSocket>();
  const mobile = new FakeSocket('mobile');
  mobile.data = { auth: { kind: 'mobile', userId: U, deviceId: 'pc-1' }, roomUuid: 'room-1' };
  const factory = makeSttSessionFactory({ settings: db.settings, mode: 'standalone', store: store as unknown as RoomStore<Socket>, quota: noopGuard });
  let args: SttStartArgs | undefined;
  let bridge: SttOrchestrator | undefined;
  const deps: AudioHandlerDeps = {
    io: {} as unknown as import('socket.io').Server,
    guard: noopGuard,
    usageTracker: noopUsage,
    store: store as unknown as RoomStore<Socket>,
    sttFactory: (a: SttStartArgs) => { args = a; bridge = factory(mobile as unknown as Socket, a); return bridge; },
  };
  registerAudioHandlers(mobile as unknown as Socket, deps);
  let ack: Record<string, unknown> | undefined;
  mobile.fire('audio:start', { ...START, ...extra }, (r) => { ack = r as Record<string, unknown>; });
  const bridgeDeps = (bridge as unknown as { deps?: { polish?: { need?: PolishNeedGate }; polishSpeculative?: boolean } } | undefined)?.deps;
  const polish = bridgeDeps?.polish;
  mobile.fire('audio:stop', { discard: true }, () => {});
  return { ack, args, need: polish === undefined ? 'POLISH-NOT-ARMED' : polish.need, speculative: bridgeDeps?.polishSpeculative === true };
}

beforeEach(() => { __resetPolishCacheForTest(); });

describe('(1) arming: audio:start.polish_when reaches the bridge', () => {
  it('(1a) polish_when needed arms the gate with the session language and vocabulary', () => {
    const r = start({ polish_when: 'needed' });
    expect(r.ack?.ok).toBe(true);
    expect(r.args?.polishWhen).toBe('needed');
    expect(r.need).toEqual({ sessionLang: 'zh', terms: [{ canonical: 'FlowMic', wrongForms: ['flow mike'] }], ear: expect.any(Function) });
  });

  it.each([[undefined], ['always'], ['Needed'], [1], [null], [true]])('(1b) polish_when %j ⇒ accepted, no gate (today)', (value) => {
    const r = start(value === undefined ? {} : { polish_when: value });
    expect(r.ack?.ok).toBe(true);
    expect(r.args !== undefined && 'polishWhen' in r.args).toBe(false);
    expect(r.need, 'POSITIVE CONTROL: polish is armed, only the gate is absent').toBeUndefined();
  });

  it('(1c) polish off ⇒ the field changes nothing (no polish dep at all)', () => {
    expect(start({ polish_when: 'needed' }, false).need).toBe('POLISH-NOT-ARMED');
  });

  it('(1d) FLOWMIC_POLISH_SPECULATIVE=on does not arm speculation when polish_when is needed', () => {
    const prev = process.env.FLOWMIC_POLISH_SPECULATIVE;
    process.env.FLOWMIC_POLISH_SPECULATIVE = 'on';
    try {
      expect(start({}).speculative, 'CONTROL: speculation arms without polish_when').toBe(true);
      expect(start({ polish_when: 'needed' }).speculative).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.FLOWMIC_POLISH_SPECULATIVE;
      else process.env.FLOWMIC_POLISH_SPECULATIVE = prev;
    }
  });

  it('(1e) oversized objects in polish_when and focus_category are sanitized before forwarding to the paired PC', () => {
    const db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('polish-when-wiring-sanitize-key') });
    db.users.insert({ id: U, display_name: 'U', plan: 'free' });
    seedDefaultSettings(db.settings, U);
    const store = new RoomStore<FakeSocket>();
    const pc = new FakeSocket('pc');
    store.joinPc('room-1', pc);
    const mobile = new FakeSocket('mobile');
    mobile.data = { auth: { kind: 'mobile', userId: U, deviceId: 'pc-1' }, roomUuid: 'room-1' };
    const factory = makeSttSessionFactory({ settings: db.settings, mode: 'standalone', store: store as unknown as RoomStore<Socket>, quota: noopGuard });
    registerAudioHandlers(mobile as unknown as Socket, {
      io: {} as unknown as import('socket.io').Server,
      guard: noopGuard,
      usageTracker: noopUsage,
      store: store as unknown as RoomStore<Socket>,
      sttFactory: (a: SttStartArgs) => factory(mobile as unknown as Socket, a),
    });
    mobile.fire('audio:start', {
      ...START,
      delivery: 'inject',
      polish_when: { nested: 'B'.repeat(2_000_000) },
      focus_category: { nested: 'C'.repeat(2_000_000) },
    });
    const forwarded = pc.sent.find(([e]) => e === 'audio:start')?.[1];
    expect(forwarded).toBeDefined();
    expect(forwarded?.polish_when).toBeUndefined();
    expect(forwarded?.focus_category).toBe('other');
    expect(JSON.stringify(forwarded).length).toBeLessThan(1_000);
    mobile.fire('audio:stop', { discard: true }, () => {});
    db.close();
  });
});

// The harness engine reports 'en' (pol3-harness.ts), as Soniox reports the session's configured language.
const GATE: PolishNeedGate = { sessionLang: 'en', terms: [] };
const armed = (streamerFor: Parameters<typeof press>[0], need?: PolishNeedGate): Parameters<typeof press>[1] =>
  ({ sourceLang: 'en', polish: { llm: { cfg: CFG, source: 'user' as const }, deps: { streamerFor }, ...(need !== undefined ? { need } : {}) } });

describe('(2) the bridge', () => {
  it('(2a) a clean line, opted in ⇒ sent at once as skipped/not_needed, no model call, nothing metered', async () => {
    const llm = scriptedLlm(() => ({ full: 'SHOULD NOT BE USED', usage: { tokens_in: 9, tokens_out: 9 } }));
    const rig = await press(llm.streamerFor, armed(llm.streamerFor, GATE));
    await rig.release('Please send me the report before Friday.');
    expect(llm.calls).toHaveLength(0);
    expect(rig.usage).toHaveLength(0);
    expect(rig.finals()).toEqual([expect.objectContaining({ text: 'Please send me the report before Friday.', polish: 'skipped', polish_reason: 'not_needed', is_segment: false })]);
  });

  it('(2b) a line that needs it, opted in ⇒ polished as today', async () => {
    const llm = scriptedLlm(() => ({ full: 'So um we should ship it.', usage: { tokens_in: 9, tokens_out: 9 } }));
    const rig = await press(llm.streamerFor, armed(llm.streamerFor, GATE));
    await rig.release('So um we should ship it.');
    expect(llm.calls).toHaveLength(1);
    expect(rig.usage).toHaveLength(1);
    expect(rig.finals()[0]).toMatchObject({ polish: 'applied' });
    expect(rig.finals()[0]?.polish_reason).toBeUndefined();
  });

  it('(2c) segments are judged one by one; each frame says the truth about its own row', async () => {
    const llm = scriptedLlm((unit) => ({ full: unit, usage: { tokens_in: 1, tokens_out: 1 } }));
    const rig = await press(llm.streamerFor, armed(llm.streamerFor, GATE));
    rig.segment(0, 'So um we should ship it');
    rig.segment(1, 'The build passed, so we can merge it');
    await sleep(40);
    await rig.release('I will call you back in ten minutes.');
    expect(llm.calls.map((c) => c.user)).toEqual([expect.stringContaining('So um we should ship it')]);
    const f = rig.finals();
    expect(f.map((x) => [x.segment_idx, x.is_segment, x.polish, x.polish_reason])).toEqual([
      [0, true, 'applied', undefined],
      [1, true, 'skipped', 'not_needed'],
      [expect.any(Number), false, 'skipped', 'not_needed'],
    ]);
  });

  it('(2d) not opted in ⇒ the same clean line still waits for the model (today)', async () => {
    const llm = scriptedLlm(() => ({ full: 'Please send me the report before Friday.', usage: { tokens_in: 9, tokens_out: 9 } }));
    const rig = await press(llm.streamerFor, armed(llm.streamerFor));
    await rig.release('Please send me the report before Friday.');
    expect(llm.calls).toHaveLength(1);
    expect(rig.finals()[0]).toMatchObject({ polish: 'applied' });
  });

  it('(2e) if polishNeed throws, fall back to polishing as today and never drop the final', async () => {
    const llm = scriptedLlm(() => ({ full: 'Please send me the report before Friday.', usage: { tokens_in: 9, tokens_out: 9 } }));
    const rig = await press(llm.streamerFor, armed(llm.streamerFor, GATE));
    needControl.throwInNeed = true;
    try {
      await rig.release('Please send me the report before Friday.');
    } finally {
      needControl.throwInNeed = false;
    }
    expect(llm.calls).toHaveLength(1);
    expect(rig.finals()).toEqual([expect.objectContaining({ text: 'Please send me the report before Friday.', polish: 'applied', is_segment: false })]);
  });
});
