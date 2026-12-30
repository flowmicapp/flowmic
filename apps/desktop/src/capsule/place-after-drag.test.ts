// Only a place the user dragged the capsule to is remembered (docs/rebuild/07-DESKTOP-SPEC.md §4).
//
// On Linux the window manager may move the capsule when it is shown again. That arrives as
// the same `tauri://move` a drag ends with, and used to be saved as the user's place.
// The real CapsuleApp is set up here (no markup); the header handlers are the page's own.
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createRenderer, h, ssrContextKey, type Component } from 'vue';

const store = new Map<string, string>();
const moves: string[] = [];
let moved = (): void => {};
let place = { x: 520, y: 12 };
vi.mock('./controller', async (orig) => ({ ...((await orig()) as object), initCapsule: async () => {} }));
vi.mock('../lib/bridge', async (orig) => ({
  ...((await orig()) as object),
  appendForensic: () => {},
  capsule: new Proxy({}, {
    get: (_t, name) => (...a: unknown[]) => {
      if (name === 'onMoved') moved = a[0] as () => void;
      if (name === 'position') return Promise.resolve({ ...place });
      if (name === 'startDrag') return Promise.resolve(true);
      if (name === 'move') moves.push(a.join(','));
      return Promise.resolve(() => {});
    },
  }),
}));

import { CAPSULE_POS_KEY } from '../lib/capsule-position';
import CapsuleApp from './CapsuleApp.vue';
import { state } from './controller';

interface Page { onHeaderDown(e: unknown): void; onHeaderMove(e: unknown): void }
let page: Page;
let unmount = (): void => {};
const none = (): null => null;
const renderer = createRenderer<object, object>({
  patchProp: none, insert: none, remove: none, createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
  setText: none, setElementText: none, parentNode: none, nextSibling: none,
});
const after = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const saved = (): string | undefined => store.get(CAPSULE_POS_KEY);
/** What the system reports: the window is somewhere else now. */
const windowMoves = (x: number, y: number): void => { place = { x, y }; moved(); };
async function drag(x: number, y: number): Promise<void> {
  const el = { closest: () => null, setPointerCapture() {}, releasePointerCapture() {} };
  page.onHeaderDown({ target: el, currentTarget: el, screenX: 0, screenY: 0, pointerId: 1 });
  page.onHeaderMove({ target: el, currentTarget: el, screenX: 50, screenY: 0, pointerId: 1 });
  await after(0);
  windowMoves(x, y);
}

beforeEach(() => {
  vi.useFakeTimers();
  store.clear();
  store.set(CAPSULE_POS_KEY, '{"x":520,"y":12}');
  place = { x: 520, y: 12 };
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
  vi.stubGlobal('window', { screen: { width: 1600, height: 1000, availWidth: 1600, availHeight: 1000 }, addEventListener() {}, removeEventListener() {} });
  const setup = (CapsuleApp as unknown as { setup(p: unknown, c: unknown): Page }).setup;
  const app = renderer.createApp({ render: () => h({ setup: (p: unknown, c: unknown) => { page = setup(p, c); return () => null; } } as Component) });
  app.provide(ssrContextKey, {}); // the node transform registers modules through it
  app.mount({});
  unmount = () => app.unmount();
  state.visible = true;
});
afterEach(() => { state.visible = false; unmount(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('a drag is saved', async () => {
  await drag(300, 400);
  await after(250);
  expect(saved()).toBe('{"x":300,"y":400}');
});

it('a drag that pauses goes on', async () => {
  await drag(300, 400);
  await after(1_000);
  windowMoves(320, 410);
  await after(250);
  expect(saved()).toBe('{"x":320,"y":410}');
});

it('where the window manager puts it at the next sentence is not', async () => {
  await drag(300, 400);
  await after(250);
  state.visible = false; // the sentence landed
  await after(1_000);
  state.visible = true;
  windowMoves(520, 490);
  await after(1_000);
  expect(saved()).toBe('{"x":300,"y":400}');
});

it('a drag that ends just as the capsule goes away is saved', async () => {
  await drag(300, 400);
  await after(50);
  state.visible = false;
  await after(0);
  expect(saved()).toBe('{"x":300,"y":400}');
});

it('without any drag nothing is saved', async () => {
  windowMoves(520, 490);
  await after(1_000);
  expect(saved()).toBe('{"x":520,"y":12}');
});
