// FLOWMIC_POLISH_BOTH_AT_ONCE from the environment to the recording (NR-468): the real
// session factory, with only the speech engine replaced. Who takes part is decided here,
// and the desktop program's local service and other people's models never do.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io';
import type { SttEngine } from '../src/stt/engines/base';
import type { Routing } from '../src/stt/engine-router';

vi.mock('../src/stt/engine-factory', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/stt/engine-factory')>();
  const engine = { state: 'closed', id: 'soniox', push() {}, async flush() {}, async close() {}, on() { return engine; }, off() { return engine; } };
  return {
    ...real,
    makeSttOrchestratorFactory: (deps: Parameters<typeof real.makeSttOrchestratorFactory>[0]) => real.makeSttOrchestratorFactory({
      ...deps, engineFactory: () => engine as unknown as SttEngine, managedDefault: () => ({ language: '*', engine_id: 'soniox', api_key: 'k' } as Routing),
    }),
  };
});

import type { QuotaGuard } from '../src/billing/quota-guard';
import { deriveKey } from '../src/auth/crypto';
import { createDbConnection } from '../src/db/connection';
import { makeSttSessionFactory } from '../src/engine/stt-factory';
import type { SttOrchestrator } from '../src/engine/orchestrator';
import { log } from '../src/log';
import { RoomStore } from '../src/room/store';
import { seedDefaultSettings } from '../src/settings/defaults';
import type { SttStartArgs } from '../src/socket/handlers/audio.handler';

const quota: QuotaGuard = { ensureQuota() {}, remainingSttMs: () => Infinity, continuousCapMs: () => Infinity };

function armed(a: { mode: 'saas' | 'standalone'; env: Record<string, string>; ownModel?: boolean }): boolean | undefined {
  vi.stubEnv('FLOWMIC_MANAGED_LLM_ENABLED', '1'); vi.stubEnv('FLOWMIC_MANAGED_LLM_PROTOCOL', 'openai-compatible');
  vi.stubEnv('FLOWMIC_MANAGED_LLM_ENDPOINT', 'http://127.0.0.1:9/v1'); vi.stubEnv('FLOWMIC_MANAGED_LLM_MODEL', 'm'); vi.stubEnv('FLOWMIC_MANAGED_LLM_API_KEY', 'k');
  for (const k of ['FLOWMIC_POLISH_BOTH_AT_ONCE', 'FLOWMIC_POLISH_SPECULATIVE', 'FLOWMIC_POLISH_STAGES']) vi.stubEnv(k, a.env[k]);
  const db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('polish-both-wiring') });
  db.users.insert({ id: 'u', display_name: 'U', plan: 'free' });
  seedDefaultSettings(db.settings, 'u');
  db.settings.write('u', 'stt.polish', { enabled: true, strength: 'smooth' });
  if (a.ownModel) db.settings.write('u', 'llm.config', { protocol: 'openai-compatible', endpoint: 'https://api.example.com/v1', api_key: 'their-own', model: 'm' });
  const factory = makeSttSessionFactory({ settings: db.settings, mode: a.mode, store: new RoomStore() as unknown as RoomStore<Socket>, quota });
  const socket = { id: 's', data: { auth: { kind: 'mobile', userId: 'u', deviceId: 'pc' } }, emit: () => true };
  const session: SttOrchestrator = factory(socket as unknown as Socket, { userId: 'u', mode: 'realtime', sourceLang: 'zh', delivery: 'none', roomUuid: null, resolveSocket: () => socket, onComplete: () => {} } as unknown as SttStartArgs);
  const polish = (session as unknown as { deps: { polish?: { deps?: { bothAtOnce?: boolean } } } }).deps.polish;
  expect(polish, 'the polish is armed in every case here').toBeDefined();
  void session.dispose?.();
  return polish!.deps?.bothAtOnce;
}
const ON = { FLOWMIC_POLISH_BOTH_AT_ONCE: 'on' };
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('who is asked twice', () => {
  it('our model on the relay, when it is switched on', () => {
    expect(armed({ mode: 'saas', env: ON })).toBe(true);
  });
  it.each([
    ['not switched on', { mode: 'saas', env: {} }],
    ['switched off', { mode: 'saas', env: { FLOWMIC_POLISH_BOTH_AT_ONCE: 'off' } }],
    ['the desktop program\'s local service', { mode: 'standalone', env: ON }],
    ['the person\'s own model', { mode: 'saas', env: ON, ownModel: true }],
    ['his own model in the desktop program', { mode: 'standalone', env: ON, ownModel: true }],
    ['polish while speaking is on', { mode: 'saas', env: { ...ON, FLOWMIC_POLISH_SPECULATIVE: 'on' } }],
    ['polish in stages is on', { mode: 'saas', env: { ...ON, FLOWMIC_POLISH_STAGES: 'context' } }],
  ] as const)('not: %s', (_, a) => {
    expect(armed(a)).toBeUndefined();
  });
  it('a value nobody can read: the relay does not start', () => {
    expect(() => armed({ mode: 'saas', env: { FLOWMIC_POLISH_BOTH_AT_ONCE: '1' } })).toThrow('FLOWMIC_POLISH_BOTH_AT_ONCE');
  });
  it('the start log has the value in force', () => {
    const info = vi.spyOn(log, 'info');
    armed({ mode: 'saas', env: ON });
    expect(info).toHaveBeenCalledWith('stt.polish both-at-once switch', { FLOWMIC_POLISH_BOTH_AT_ONCE: 'on', in_force: true });
  });
});
