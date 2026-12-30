// Rule 8 of docs/decisions/2026-12-30-owner-capsule-hides-after-landing.md on Linux: the
// native side says whether the capsule can come up by itself in this session. Where it
// cannot (Wayland), the setting changes nothing, whatever is stored. The capsule is
// started anew for each case, because it asks only once, at start.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, Array<(p: unknown) => void>>();
const asked: string[] = [];
let native: boolean | undefined;
vi.mock('../lib/credentials-at-rest', async (orig) => ({ ...((await orig()) as object), hostPlatform: () => 'linux' }));
vi.mock('../lib/bridge', async (orig) => ({
  ...((await orig()) as object),
  capsule: new Proxy({}, { get: (_t, name) => () => { asked.push(String(name)); return Promise.resolve(null); } }),
  appendForensic: () => {},
  invokeSafe: async (cmd: string) => (cmd === 'capsule_shows_by_itself' ? native : undefined),
  onChannel: async (channel: string, cb: (p: unknown) => void) => {
    handlers.set(channel, [...(handlers.get(channel) ?? []), cb]);
    return () => {};
  },
}));

import { CH } from '../lib/bridge-channels';

const send = (channel: string, payload: unknown): void => { for (const h of handlers.get(channel)!) h(payload); };
const after = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const shown = (): boolean => asked.filter((a) => a === 'surface' || a === 'hide').at(-1) === 'surface';

async function start(answer: boolean | undefined): Promise<void> {
  native = answer;
  vi.resetModules();
  handlers.clear();
  asked.length = 0;
  await (await import('./controller')).initCapsule();
  send(CH.connection, { connected: true, registered: true, mobiles: 1, channel: 'lan', primary: true, room_uuid: 'room-1' });
  await after(300);
}
function sayAndLand(): void {
  send(CH.audioStart, { mode: 'realtime' });
  send(CH.audioStop, {});
  send(CH.sttFinal, { segment_idx: 0, text: 'one', is_segment: false });
  send(CH.injectResult, { ok: true, mode: 'clipboard' });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} }); // never set: on
});
afterEach(() => { vi.useRealTimers(); });

describe('rule 8 on Linux', () => {
  it('Wayland: a capsule opened from the tray is still there after a landing', async () => {
    await start(false);
    send(CH.traySummon, {});
    await after(300);
    sayAndLand();
    await after(10_000);
    expect(shown()).toBe(true);
    expect(asked).not.toContain('hide');
  });

  it('a native side that does not answer counts as Wayland', async () => {
    await start(undefined);
    send(CH.traySummon, {});
    sayAndLand();
    await after(10_000);
    expect(shown()).toBe(true);
  });

  it('X11: up for the sentence, gone after the landing, as on Windows', async () => {
    await start(true);
    expect(shown()).toBe(false);
    sayAndLand();
    await after(300);
    expect(shown()).toBe(true);
    await after(700);
    expect(shown()).toBe(false);
  });
});
