// A preference and the other window. Contract: docs/rebuild/07-DESKTOP-SPEC.md §8.
//
// The two windows are two web processes: here two copies of the modules, each with a
// store of its own that never sees the other's write. That is the worst case of what a
// busy machine showed (the event overtakes the store).
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (p: unknown) => void;
const listeners: Listener[] = [];
const sent: unknown[] = [];
vi.mock('./bridge', () => ({
  UI_PREFS_SYNC: 'flowmic://ui-prefs-sync',
  notifyPrefsChanged: (p: unknown) => { sent.push(p); },
  onChannel: async (_c: string, cb: Listener) => { listeners.push(cb); return () => {}; },
}));
const arrive = (p: unknown): void => { for (const l of listeners) l(p); };

interface Win { kv: { get(k: string): string | null; set(k: string, v: string): unknown }; share(k: string, v: string): void; seen: Array<string | null> }
async function openWindow(): Promise<Win> {
  vi.resetModules();
  const own = new Map<string, string>();
  const local = { getItem: (k: string) => own.get(k) ?? null, setItem: (k: string, v: string) => void own.set(k, v) };
  const { localKv } = await import('./storage');
  const sync = await import('./prefs-sync');
  const inMine = <T>(f: () => T): T => { vi.stubGlobal('localStorage', local); return f(); };
  const win: Win = {
    kv: { get: (k) => inMine(() => localKv.get(k)), set: (k, v) => inMine(() => localKv.set(k, v)) },
    share: (k, v) => { win.kv.set(k, v); sync.sharePref(k, v); },
    seen: [],
  };
  await sync.onPrefsChanged(() => win.seen.push(win.kv.get('k')));
  return win;
}

let main: Win;
let capsule: Win;
beforeEach(async () => {
  listeners.length = 0;
  sent.length = 0;
  main = await openWindow();
  capsule = await openWindow();
  capsule.kv.set('k', 'old');
});

describe('a preference changed in one window', () => {
  it('is what the other one reads from then on, though its store still has the old value', () => {
    main.share('k', 'new');
    arrive(sent[0]);
    expect(capsule.seen).toEqual(['new']);
    expect(capsule.kv.get('k')).toBe('new');
    expect(capsule.kv.get('other')).toBeNull();
  });

  it('two changes in the same millisecond that arrive in the wrong order: the last one stays, in both windows', () => {
    main.share('k', 'a');
    main.share('k', 'b');
    arrive(sent[1]);
    arrive(sent[0]);
    expect(capsule.seen).toEqual(['b', 'b']);
    expect(main.seen).toEqual(['b', 'b']);
  });

  it('the window that writes the key itself reads its own value again', () => {
    main.share('k', 'a');
    arrive(sent[0]);
    capsule.kv.set('k', 'mine');
    expect(capsule.kv.get('k')).toBe('mine');
  });

  it('an event without a value still means: read the store again', () => {
    capsule.kv.set('k', 'from the store');
    for (const p of [{}, null, { key: 'k' }, { key: 'k', value: 'x' }]) arrive(p);
    expect(capsule.seen).toEqual(Array(4).fill('from the store'));
  });
});
