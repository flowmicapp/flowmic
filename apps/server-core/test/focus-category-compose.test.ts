// 04 §3.3-c (2026-12-11) — `compose:start.focus_category` on the compose path.
//
// THE CHAIN, production code end to end except the LLM streamer (a spy that
// records the system prompt it was handed):
//   compose:start frame → compose.handler.ts `focusCategoryArg` (and, when
//   declared, no room-focus read) → ComposeStartArgs.focusCategory →
//   compose/index.ts `createComposeFactory` → the app-scenario descriptor
//   ("Active application: …") in the system prompt.
// The room-focus path it replaces is pinned in test/compose-focus.test.ts and
// test/compose-scenario-infer-store.test.ts ("the built-in leg still reaches the
// prompt through the store").

import { describe, expect, it } from 'vitest';
import type { Socket } from 'socket.io';
import { createDbConnection, type DbConnection } from '../src/db/connection';
import { deriveKey } from '../src/auth/crypto';
import { RoomStore } from '../src/room/store';
import { createComposeFactory, type ComposeStartArgs } from '../src/compose';
import type { LlmStreamer } from '../src/compose/llm';
import { registerComposeHandlers, type ComposeHandlerDeps } from '../src/socket/handlers/compose.handler';
import type { QuotaGuard } from '../src/billing/quota-guard';
import type { UsageTracker } from '../src/billing/usage-tracker';

const U = 'u1';
const ROOM = 'room-1';
const SOURCE = 'so uh i was just writing some notes about the project plan';
const APP_LINE = 'Active application';
const EMAIL = 'Active application: composing an email';
const noopGuard: QuotaGuard = { ensureQuota() {}, remainingSttMs: () => Infinity, continuousCapMs: () => Infinity };
const noopUsage: UsageTracker = { recordSttUsage() {}, recordLlmUsage() {}, recordQuotaRefusal() {} };

class FakeSocket {
  data: Record<string, unknown> = {};
  private readonly handlers = new Map<string, (payload: unknown, ack?: unknown) => void>();
  constructor(readonly id: string) {}
  on(event: string, cb: (payload: unknown, ack?: unknown) => void): this { this.handlers.set(event, cb); return this; }
  emit(): boolean { return true; }
  fire(event: string, payload: unknown, ack?: (r: unknown) => void): void { this.handlers.get(event)?.(payload, ack); }
}

function freshDb(): DbConnection {
  const db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('focus-category-compose-key') });
  db.users.insert({ id: U, display_name: 'U', plan: 'free' });
  db.settings.write(U, 'llm.config', { protocol: 'openai-compatible', endpoint: 'http://192.168.1.5:8000/v1', api_key: 'EMPTY', model: 'qwen' });
  return db;
}

interface Turn { system: string[]; args: ComposeStartArgs | undefined; ack: Record<string, unknown> | undefined }

/** One compose:start through the production handler and the production factory. */
async function compose(extra: Record<string, unknown>, pcFocus: string | null): Promise<Turn> {
  const db = freshDb();
  const system: string[] = [];
  const streamer: LlmStreamer = async function* (opts) {
    system.push(opts.system);
    yield { kind: 'done', full: SOURCE };
  };
  const factory = createComposeFactory({ settings: db.settings, usage: noopUsage, streamerFor: () => streamer });
  const store = new RoomStore<FakeSocket>();
  if (pcFocus !== null) {
    store.joinPc(ROOM, new FakeSocket('pc'));
    store.setFocusProcess(ROOM, pcFocus);
  }
  const mobile = new FakeSocket('mobile');
  mobile.data = { auth: { kind: 'mobile', userId: U }, roomUuid: ROOM };
  let args: ComposeStartArgs | undefined;
  const deps: ComposeHandlerDeps = {
    io: {} as unknown as import('socket.io').Server,
    guard: noopGuard,
    usageTracker: noopUsage,
    store: store as unknown as RoomStore<Socket>,
    composeFactory: (a) => { args = a; return factory(a); },
  };
  registerComposeHandlers(mobile as unknown as Socket, deps);
  const ack = await new Promise<Record<string, unknown>>((resolve) => {
    mobile.fire('compose:start', { task: 'organize', source_text: SOURCE, ...extra }, (r) => resolve(r as Record<string, unknown>));
  });
  db.close();
  return { system, args, ack };
}

describe('compose:start.focus_category decides the app-scenario descriptor', () => {
  it('(e) declared email, no PC in the room ⇒ the email descriptor is in the prompt', async () => {
    const t = await compose({ focus_category: 'email' }, null);
    expect(t.system, 'POSITIVE CONTROL: the model was asked once').toHaveLength(1);
    expect(t.system[0]).toContain(EMAIL);
  });

  it('(e) declared other while the PC focus is `outlook` ⇒ no descriptor, and the room focus is not read', async () => {
    const control = await compose({}, 'outlook');
    expect(control.system[0], 'POSITIVE CONTROL: the same room without a declaration gets the email line').toContain(EMAIL);
    const t = await compose({ focus_category: 'other' }, 'outlook');
    expect(t.system).toHaveLength(1);
    expect(t.system[0]).not.toContain(APP_LINE);
    expect(t.args?.processName).toBeUndefined();
    expect(t.args?.focusCategory).toEqual({ declared: true, category: undefined });
  });

  it('declared coding / chat ⇒ that descriptor, whatever the PC has focused', async () => {
    expect((await compose({ focus_category: 'coding' }, 'outlook')).system[0]).toContain(`${APP_LINE}: writing code`);
    expect((await compose({ focus_category: 'chat' }, null)).system[0]).toContain(`${APP_LINE}: writing a chat`);
  });

  it.each([[42], ['banana'], [null]])('focus_category %j ⇒ the turn runs, no descriptor', async (value) => {
    const t = await compose({ focus_category: value }, 'outlook');
    expect(t.ack?.error).toBeUndefined();
    expect(t.system).toHaveLength(1);
    expect(t.system[0]).not.toContain(APP_LINE);
  });

  it('field absent ⇒ the room focus, exactly as before (args carry no focusCategory)', async () => {
    const t = await compose({}, 'outlook');
    expect(t.args?.processName).toBe('outlook');
    expect(t.args && 'focusCategory' in t.args).toBe(false);
    expect(t.system[0]).toContain(EMAIL);
  });
});
