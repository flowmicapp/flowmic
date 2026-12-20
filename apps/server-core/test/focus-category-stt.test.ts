// 04 §3.3-c (2026-12-11) — `audio:start.focus_category`, the speaker's own
// app category, on the STT path.
//
// THE CHAIN, all production code except the engine constructor and the managed
// route (the same substitution test/ctx1-coding-default-context.test.ts makes):
//   audio:start frame → audio.handler.ts `focusCategoryArg` → SttStartArgs.focusCategory
//   → engine/stt-factory.ts `resolveAppCategory` → (a) the Soniox `context` the
//   engine is constructed with, and (b) the polish guard's `appCategory`
//   (resolvePolishDep → PolishDeps.appCategory → stt-polish-guard.ts
//   `categoryDefaultTerms`).
//
// REVERSE CONTROLS (run with `npx vitest run test/focus-category-stt.test.ts`):
//   ① audio.handler.ts: the `...focusCategoryArg(parsed.data)` line removed ⇒
//      「(a) declared coding, no PC」 red;
//   ② app-category.ts `resolveAppCategory`: a declared non-category falls back to
//      the room focus ⇒ 「(b) declared other, PC focus code」 red.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io';
import type { SttEngineId } from '@flowmic/protocol';

import type { SttEngine, SttEngineConfig } from '../src/stt/engines/base';
import type { EngineFactory, Routing } from '../src/stt/engine-router';

const captured = vi.hoisted(() => ({ configs: [] as Array<Record<string, unknown>> }));

class StubEngine {
  state = 'closed' as const;
  constructor(public readonly id: SttEngineId, public cfg: SttEngineConfig) {}
  push(): void {}
  async flush(): Promise<void> {}
  async close(): Promise<void> {}
  on(): this { return this; }
  off(): this { return this; }
}
const stubFactory: EngineFactory = (id, cfg) => {
  captured.configs.push(cfg as unknown as Record<string, unknown>);
  return new StubEngine(id, cfg) as unknown as SttEngine;
};
const route = (): Routing => ({ language: '*', engine_id: 'soniox' as SttEngineId, api_key: 'platform-key' } as Routing);

vi.mock('../src/stt/engine-factory', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/stt/engine-factory')>();
  return {
    ...real,
    makeSttOrchestratorFactory: (deps: Parameters<typeof real.makeSttOrchestratorFactory>[0]) => {
      const f = real.makeSttOrchestratorFactory({ ...deps, engineFactory: stubFactory, managedDefault: route });
      return (...a: Parameters<ReturnType<typeof real.makeSttOrchestratorFactory>>) => {
        const built = f(...a);
        (built.orchestrator as unknown as { engineFactory: () => unknown }).engineFactory();
        return built;
      };
    },
  };
});

import { createDbConnection, type DbConnection } from '../src/db/connection';
import { deriveKey } from '../src/auth/crypto';
import { RoomStore } from '../src/room/store';
import { makeSttSessionFactory } from '../src/engine/stt-factory';
import { registerAudioHandlers, type AudioHandlerDeps, type SttStartArgs } from '../src/socket/handlers/audio.handler';
import { seedDefaultSettings } from '../src/settings/defaults';
import { CODING_DEFAULT_TERMS } from '../src/stt/coding-terms';
import { declaredFocusCategory, readFocusCategory, resolveAppCategory } from '../src/compose/app-category';
import type { SttOrchestrator } from '../src/engine/orchestrator';
import type { QuotaGuard } from '../src/billing/quota-guard';
import type { UsageTracker } from '../src/billing/usage-tracker';

const U = 'u1';
const ROOM = 'room-1';
const CODING_TERM = CODING_DEFAULT_TERMS[0]!;
const noopGuard: QuotaGuard = { ensureQuota() {}, remainingSttMs: () => Infinity, continuousCapMs: () => Infinity };
const noopUsage: UsageTracker = { recordSttUsage() {}, recordLlmUsage() {}, recordQuotaRefusal() {} };
const START = { sample_rate: 16000, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', source_lang: 'en', delivery: 'none' };

class FakeSocket {
  data: Record<string, unknown> = {};
  readonly emitted: Array<{ event: string; payload: unknown }> = [];
  private readonly handlers = new Map<string, (payload: unknown, ack?: unknown) => void>();
  constructor(readonly id: string) {}
  on(event: string, cb: (payload: unknown, ack?: unknown) => void): this { this.handlers.set(event, cb); return this; }
  emit(event: string, payload?: unknown): boolean { this.emitted.push({ event, payload }); return true; }
  fire(event: string, payload: unknown, ack?: (r: unknown) => void): void { this.handlers.get(event)?.(payload, ack); }
}

function freshDb(): DbConnection {
  const db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('focus-category-stt-key') });
  db.users.insert({ id: U, display_name: 'U', plan: 'free' });
  seedDefaultSettings(db.settings, U);
  // Polish ON with a configured LLM, so the guard's dep is armed and readable.
  db.settings.write(U, 'stt.polish', { enabled: true });
  db.settings.write(U, 'llm.config', { protocol: 'openai-compatible', endpoint: 'http://x/v1', api_key: 'EMPTY', model: 'm' });
  return db;
}

interface Started {
  ack: Record<string, unknown> | undefined;
  /** The `context` the Soniox engine was constructed with ('' when none). */
  context: string;
  /** PolishDeps.appCategory as the production factory armed it. */
  polishCategory: unknown;
  args: SttStartArgs | undefined;
}

/** One audio:start through the production handler + production session factory. */
function start(extra: Record<string, unknown>, pcFocus: string | null): Started {
  const db = freshDb();
  const store = new RoomStore<FakeSocket>();
  if (pcFocus !== null) {
    store.joinPc(ROOM, new FakeSocket('pc'));
    store.setFocusProcess(ROOM, pcFocus);
  }
  const mobile = new FakeSocket('mobile');
  mobile.data = { auth: { kind: 'mobile', userId: U, deviceId: 'pc-1' }, roomUuid: ROOM };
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
  const cfg = captured.configs[captured.configs.length - 1];
  const polish = (bridge as unknown as { deps?: { polish?: { deps: { appCategory?: unknown } } } } | undefined)?.deps?.polish;
  const out: Started = {
    ack,
    context: cfg && typeof cfg.context === 'string' ? cfg.context : '',
    polishCategory: polish === undefined ? 'POLISH-NOT-ARMED' : polish.deps.appCategory,
    args,
  };
  mobile.fire('audio:stop', { discard: true }, () => {});
  return out;
}

beforeEach(() => { captured.configs.length = 0; });

describe('the rule (compose/app-category.ts) — pure', () => {
  it('present key: exactly coding/email/chat is that category; anything else is none', () => {
    for (const c of ['coding', 'email', 'chat'] as const) expect(declaredFocusCategory(true, c)).toEqual({ declared: true, category: c });
    for (const v of ['other', 'banana', '', 'Coding', ' coding', 42, null, {}, ['coding'], true]) {
      expect(declaredFocusCategory(true, v), JSON.stringify(v)).toEqual({ declared: true, category: undefined });
    }
  });

  it('absent key, or present as undefined, is not a declaration', () => {
    expect(declaredFocusCategory(false, 'coding')).toEqual({ declared: false });
    expect(declaredFocusCategory(true, undefined)).toEqual({ declared: false });
    expect(readFocusCategory({})).toEqual({ declared: false });
    expect(readFocusCategory({ focus_category: undefined })).toEqual({ declared: false });
    expect(readFocusCategory({ focus_category: 'chat' })).toEqual({ declared: true, category: 'chat' });
  });

  it('a declaration never reads the room focus; no declaration reads it as before', () => {
    const room = vi.fn(() => 'code');
    expect(resolveAppCategory({ declared: true, category: undefined }, room)).toBeUndefined();
    expect(resolveAppCategory({ declared: true, category: 'email' }, room)).toBe('email');
    expect(room).not.toHaveBeenCalled();
    expect(resolveAppCategory({ declared: false }, room)).toBe('coding');
    expect(resolveAppCategory(undefined, room)).toBe('coding');
  });
});

describe('audio:start.focus_category reaches the engine context and the polish guard', () => {
  it('(a) declared coding, no PC in the room ⇒ the coding default terms reach the engine', () => {
    const r = start({ focus_category: 'coding' }, null);
    expect(r.ack?.ok).toBe(true);
    expect(r.context).toContain(CODING_TERM);
  });

  it('(b) declared other while the PC focus is `code` ⇒ no coding default term (no fallback)', () => {
    const control = start({}, 'code');
    expect(control.context, 'POSITIVE CONTROL: the same room without a declaration gets the terms').toContain(CODING_TERM);
    const r = start({ focus_category: 'other' }, 'code');
    expect(r.ack?.ok).toBe(true);
    expect(r.context).not.toContain(CODING_TERM);
  });

  it('(c) field absent + PC focus `code` ⇒ coding default terms, as before', () => {
    const r = start({}, 'code');
    expect(r.args && 'focusCategory' in r.args, 'an undeclared frame builds the same args as before').toBe(false);
    expect(r.context).toContain(CODING_TERM);
    expect(r.polishCategory).toBe('coding');
  });

  it.each([[42], ['banana'], [null], ['']])('(d) focus_category %j ⇒ accepted, no category (PC focus `code` ignored)', (value) => {
    const r = start({ focus_category: value }, 'code');
    expect(r.ack?.ok).toBe(true);
    expect(r.args?.focusCategory).toEqual({ declared: true, category: undefined });
    expect(r.context).not.toContain(CODING_TERM);
    expect(r.polishCategory).toBeUndefined();
  });

  it('(f) the polish guard gets the declared category (PolishDeps.appCategory)', () => {
    expect(start({ focus_category: 'coding' }, null).polishCategory).toBe('coding');
    expect(start({ focus_category: 'email' }, 'code').polishCategory).toBe('email');
    expect(start({}, null).polishCategory, 'POSITIVE CONTROL: polish is armed and reports no category').toBeUndefined();
  });
});
