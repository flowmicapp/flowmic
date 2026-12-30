// A capsule that went away on purpose is not put back on screen by the end of a
// confirmation. Through the handlers `initCapsule` registers and the real 150 ms tick.
// Contract: docs/rebuild/07-DESKTOP-SPEC.md §4. The native half (the click-through
// switch neither hides nor shows the window) is tested in shell/capsule_style.rs.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (p: unknown) => void>();
/** What the capsule asked of its native window, in order. */
const asked: string[] = [];
vi.mock('../lib/bridge', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  const shell = new Proxy({}, { get: (_t, name) => (...a: unknown[]) => { asked.push([String(name), ...a].join(' ')); return Promise.resolve(null); } });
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

// These cases describe the capsule with "goes away once the text has landed" switched
// off; the default since 2026-12-30 is in hides-after-landing.test.ts.
vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'flowmic.ui.capsule_autohide' ? 'off' : null), setItem: () => {} });

import { CH } from '../lib/bridge';
import { dismiss, initCapsule } from './controller';

const PHONE = { connected: true, registered: true, mobiles: 1, channel: 'lan', primary: true };
const START = { sample_rate: 16000, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', source_lang: 'en' };
const DONE = { ok: true, mode: 'clipboard', inject_target: { window_title: 'Letter' }, row_id: 'r1', channel: 'lan' };

const send = (channel: string, payload: unknown): void => handlers.get(channel)!(payload);
const after = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const switches = (): string[] => asked.filter((a) => /^clickThrough|^surface|^hide/.test(a));

describe('the capsule window during and after a confirmation', () => {
  beforeAll(async () => {
    vi.useFakeTimers();
    await initCapsule();
  });
  beforeEach(async () => {
    send(CH.connection, { ...PHONE, mobiles: 0 });
    send(CH.audioStop, { discard: true });
    await after(4_000); // the case before is over
    send(CH.connection, PHONE);
    send(CH.audioStart, START);
    await after(300); // the routine re-assert is 2 s after the capsule came up
    asked.length = 0;
  });

  it('"Injected" lets clicks through for its time and is not hidden', async () => {
    send(CH.injectResult, DONE);
    await after(1_000);
    expect(switches()).toEqual(['clickThrough true', 'clickThrough false']);
  });

  it('a text that was not injected keeps the window as it is', async () => {
    send(CH.injectResult, { ...DONE, ok: false, mode: 'cached', error: 'INJECT_FOCUS_LOST' });
    await after(1_500);
    expect(switches()).toEqual([]);
  });

  it.each<[string, () => void]>([
    ['the × of the capsule', () => dismiss()],
    ['the phone leaving', () => send(CH.connection, { ...PHONE, mobiles: 0 })],
    ['the phone going to the background', () => send(CH.audioPause, {})],
  ])('stays closed after %s in the middle of it', async (_what, close) => {
    send(CH.injectResult, DONE);
    await after(300);
    asked.length = 0;
    close();
    await after(6_000);
    expect([...new Set(switches())]).toEqual(['hide', 'clickThrough false']);
  });

  it('a capsule closed by hand goes away with the result and does not come back', async () => {
    send(CH.injectResult, DONE);
    await after(1_000);
    dismiss();
    send(CH.audioStart, START);
    await after(300);
    asked.length = 0;
    send(CH.injectResult, DONE);
    await after(6_000);
    expect(switches()).toEqual(['clickThrough true', 'hide', 'clickThrough false']);
  });
});
