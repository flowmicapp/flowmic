// The liveness probe of an engine that reports no processed position waits a fixed time for an error, and used to leave
// its 25 ms poll running for ever when none came: one more timer per probe, for the life of the relay.

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineFactory, Routing } from '../src/stt/engine-router';
import { probeRouteLiveness } from '../src/stt/pool-health';

afterEach(() => { vi.restoreAllMocks(); });

describe('probeRouteLiveness', () => {
  it.each([['no error comes', null], ['an error comes', 10]])('stops every timer it started: %s', async (_n, errorAfterMs) => {
    const running = new Set<unknown>();
    const { setInterval: set, clearInterval: clear } = globalThis;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms: number) => { const h = set(fn, ms); running.add(h); return h; }) as never);
    vi.spyOn(globalThis, 'clearInterval').mockImplementation(((h: never) => { running.delete(h); clear(h); }) as never);
    const factory = (() => Object.assign(new EventEmitter(), {
      id: 'soniox', async open(this: EventEmitter) { if (errorAfterMs !== null) setTimeout(() => this.emit('error', new Error('refused')), errorAfterMs); }, async close() {},
    })) as unknown as EngineFactory;
    const v = await probeRouteLiveness(factory, { language: '*', engine_id: 'soniox', endpoint: 'ws://127.0.0.1:1' } as unknown as Routing, 'en', { settleMs: 80 });
    expect(v.ok).toBe(errorAfterMs === null);
    expect(vi.mocked(globalThis.setInterval).mock.calls.length).toBe(1); // there was one to stop
    expect(running.size).toBe(0);
  });

  // The same rule through the real adapter: `stt-failover-probe-stt-cloud.test.ts`.
  it.each([['a position comes', 40, true], ['none comes', null, false]])('asked for an answer, a connection alone does not pass: %s', async (_n, answersAfterMs, ok) => {
    const heard: number[] = [];
    const factory = (() => Object.assign(new EventEmitter(), {
      id: 'soniox', ackedAudioMs: 0, async open() {}, async close() {}, async flush() {},
      push(this: { ackedAudioMs: number }, audio: Buffer) { heard.push(audio.length); if (answersAfterMs !== null) setTimeout(() => { this.ackedAudioMs = 100; }, answersAfterMs); },
    })) as unknown as EngineFactory;
    const probe = (more: { answerWithinMs?: number }): ReturnType<typeof probeRouteLiveness> =>
      probeRouteLiveness(factory, { language: '*', engine_id: 'soniox', endpoint: 'ws://127.0.0.1:1' } as unknown as Routing, 'en', { settleMs: 20, ...more });
    expect(await probe({ answerWithinMs: 300 })).toMatchObject({ ok, code: ok ? null : 'STT_ENGINE_TIMEOUT' });
    expect(heard.length).toBe(1);
    expect((await probe({})).ok).toBe(true); // not asked: an open connection is enough, as before
  });
});
