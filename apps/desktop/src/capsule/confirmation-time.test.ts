// How long the capsule's confirmation stands, through the handlers `initCapsule`
// registers and the real 150 ms tick. Contract: docs/rebuild/07-DESKTOP-SPEC.md §4.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (p: unknown) => void>();
vi.mock('../lib/bridge', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  const shell = new Proxy({}, { get: () => () => Promise.resolve(null) });
  return {
    ...real,
    capsule: shell,
    appendForensic: () => {},
    onChannel: async (channel: string, cb: (p: unknown) => void) => {
      handlers.set(channel, cb);
      return () => {};
    },
  };
});

import { CH } from '../lib/bridge';
import { initCapsule, state } from './controller';

const START = { sample_rate: 16000, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', source_lang: 'en' };
const DONE = { ok: true, mode: 'clipboard', inject_target: { window_title: 'Far desk' }, row_id: 'r1', channel: 'lan' };

const send = (channel: string, payload: unknown): void => handlers.get(channel)!(payload);
const after = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

describe('how long a confirmation stands', () => {
  beforeAll(async () => {
    vi.useFakeTimers();
    await initCapsule();
  });
  beforeEach(async () => {
    send(CH.connection, { connected: true, registered: true, mobiles: 1, channel: 'lan', primary: true });
    send(CH.audioStop, { discard: true });
    await after(4_000); // the case before is over
    send(CH.audioStart, START);
  });

  it('"Sent to the other computer" stands for 3 s', async () => {
    send(CH.injectResult, { ...DONE, to_other_computer: true });
    await after(2_850);
    expect(state.form).toBe('just_injected');
    expect(state.injected?.toOther).toBe(true);
    await after(300);
    expect(state.form).toMatch(/^idle/);
  });

  it('every other confirmation stands for 0.8 s, as before', async () => {
    send(CH.injectResult, DONE);
    await after(750);
    expect(state.form).toBe('just_injected');
    await after(200);
    expect(state.form).toMatch(/^idle/);
  });

  it('speaking again ends it, and a short press does not bring it back', async () => {
    send(CH.injectResult, { ...DONE, to_other_computer: true });
    await after(300);
    send(CH.audioStart, START);
    await after(300);
    expect(state.form).toBe('speaking');
    send(CH.audioStop, { discard: true });
    await after(300);
    expect(state.form).toMatch(/^idle/);
  });
});
