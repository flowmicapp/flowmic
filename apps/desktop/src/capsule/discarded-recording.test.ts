// NR-360 — `audio:stop {discard:true}` closes the capsule at once and claims nothing.
//
// Driven the way production drives it: the handlers `initCapsule` registers on the
// bridge channels, the real 150 ms tick, and the real CapsuleApp rendered to markup.
// Contract: docs/rebuild/07-DESKTOP-SPEC.md §3, the NR-360 line.
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

// These cases describe the capsule with "goes away once the text has landed" switched
// off; the default since 2026-12-30 is in hides-after-landing.test.ts.
vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'flowmic.ui.capsule_autohide' ? 'off' : null), setItem: () => {} });

import { CH } from '../lib/bridge';
import CapsuleApp from './CapsuleApp.vue';
import { initCapsule, state } from './controller';
import { setLocale } from '../lib/strings/locale';

const START = { sample_rate: 16000, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', source_lang: 'en' };
const INJECTED = { ok: true, mode: 'clipboard', inject_target: { window_title: 'Notes' }, row_id: 'r1', channel: 'lan' };

const send = (channel: string, payload: unknown): void => handlers.get(channel)!(payload);
const markup = (): Promise<string> => renderToString(createSSRApp(CapsuleApp));
const after = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

describe('a recording its sender threw away', () => {
  beforeAll(async () => {
    vi.useFakeTimers();
    setLocale('en');
    await initCapsule();
  });
  beforeEach(async () => {
    vi.useFakeTimers();
    send(CH.connection, { connected: true, registered: true, mobiles: 1, channel: 'lan', primary: true });
    await after(3000); // every flash of the case before is over
  });
  afterEach(async () => {
    send(CH.audioStop, { discard: true });
    await after(3000);
  });

  it('leaves the speaking form at once, with no words, no lock and no verdict', async () => {
    send(CH.audioStart, START);
    send(CH.sttInterim, { segment_idx: 0, text: 'half a sentence' });
    await after(300);
    expect(state.form).toBe('speaking');
    expect(state.locked).toBe(true);
    expect(await markup()).toContain('half a sentence');

    send(CH.audioStop, { discard: true });
    await after(150); // one tick, not the 6 s watchdog

    expect(state.form).toMatch(/^idle/);
    expect(state.speaking).toBe(false);
    expect(state.locked).toBe(false);
    expect(state.injected).toBeNull();
    expect(state.injectFailed).toBeNull();
    const html = await markup();
    expect(html).not.toContain('half a sentence');
    expect(html).not.toMatch(/caps-ok|caps-fail/);
  });

  it('an ordinary stop still waits for its result', async () => {
    send(CH.audioStart, START);
    send(CH.audioStop, {});
    await after(150);
    expect(state.form).toBe('speaking');
    expect(state.locked).toBe(true);
  });

  it('does not take away what is on screen when nobody is speaking', async () => {
    send(CH.audioStart, START);
    send(CH.injectResult, INJECTED);
    await after(150);
    expect(state.form).toBe('just_injected');

    send(CH.audioStop, { discard: true });
    await after(150);
    expect(state.form).toBe('just_injected');
    expect(state.injected?.target).toBe('Notes');
    expect(state.visible).toBe(true);
  });

  it('the words recovered later are still typed and still shown, with no numbers of the void one', async () => {
    send(CH.audioStart, START);
    send(CH.sttFinal, { segment_idx: 0, text: 'one two three', is_segment: true });
    await after(7000); // the phone is gone; the watchdog has already closed the form
    expect(state.form).toMatch(/^idle/);
    send(CH.audioStop, { discard: true }); // the relay gives up after its 30 s
    await after(60_000);

    send(CH.injectResult, INJECTED); // the phone came back and delivered
    await after(150);
    expect(state.form).toBe('just_injected');
    expect(state.injected?.target).toBe('Notes');
    // Without this the card said "3 words · 67 s" about a recording it did not type.
    expect(state.injected?.metrics).toBeNull();
  });

  it('the next recording starts clean', async () => {
    send(CH.audioStart, START);
    send(CH.sttInterim, { segment_idx: 0, text: 'void' });
    send(CH.audioStop, { discard: true });
    send(CH.audioStart, START); // the same instant
    await after(150);
    expect(state.form).toBe('speaking');
    expect(state.locked).toBe(true);
    expect(state.finalText + state.interim).toBe('');
  });
});
