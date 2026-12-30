// The switch "the capsule goes away once the text has landed" (owner 2026-12-30), on the
// real Settings page: mounted, read, clicked. Contract: docs/rebuild/07-DESKTOP-SPEC.md §8.
// What the capsule does with it is in capsule/hides-after-landing.test.ts.
//
// The node transform gives a .vue file only its server render function, and that one has
// no click handlers. So the page's own template is compiled here for the client, over the
// page's own setup; its child components are empty.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { compile, createRenderer, h, nextTick, ssrContextKey, type Component } from 'vue';
import { parse } from 'vue/compiler-sfc';

const emitMock = vi.hoisted(() => vi.fn(async (_event: string, _payload: unknown) => {}));
const native = vi.hoisted(() => ({ showsByItself: true as boolean | null }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string) => (cmd === 'capsule_shows_by_itself' ? native.showsByItself : null)),
}));
vi.mock('@tauri-apps/api/event', () => ({ emit: emitMock, listen: vi.fn(async () => () => {}) }));

import SettingsPage from './SettingsPage.vue';
import { UI_PREFS_SYNC } from '../lib/bridge';
import { CAPSULE_AUTOHIDE_KEY, readCapsuleAutoHide } from '../lib/capsule-autohide';
import { localKv } from '../lib/storage';
import { S } from '../lib/strings';

interface TestEl {
  tag: string;
  children: TestEl[];
  props: Record<string, unknown>;
  text: string;
  parent: TestEl | null;
}
const newEl = (tag: string): TestEl => ({ tag, children: [], props: {}, text: '', parent: null });
const renderer = createRenderer<TestEl, TestEl>({
  patchProp(el, key, _prev, next) { el.props[key] = next; },
  insert(el, parent, anchor) {
    el.parent = parent;
    const i = anchor ? parent.children.indexOf(anchor) : -1;
    if (i >= 0) parent.children.splice(i, 0, el);
    else parent.children.push(el);
  },
  remove(el) {
    const p = el.parent;
    if (p) p.children.splice(p.children.indexOf(el), 1);
    el.parent = null;
  },
  createElement: (tag) => newEl(tag),
  createText: (text) => ({ ...newEl('#text'), text }),
  createComment: (text) => ({ ...newEl('#comment'), text }),
  setText(node, text) { node.text = text; },
  setElementText(el, text) { el.children = [{ ...newEl('#text'), text, parent: el }]; },
  parentNode: (n) => n.parent,
  nextSibling: (n) => n.parent?.children[n.parent.children.indexOf(n) + 1] ?? null,
});

const source = readFileSync(fileURLToPath(new URL('./SettingsPage.vue', import.meta.url)), 'utf8');
const template = parse(source).descriptor.template!.content;
const children = Object.fromEntries([...source.matchAll(/^import (\w+) from '[^']+\.vue';$/gm)].map((m) => [m[1]!, { render: () => null }]));
type Setup = (props: unknown, ctx: unknown) => Record<string, unknown>;
const page = {
  ...(SettingsPage as object),
  // The copy drops the mark that would hide a <script setup>'s names from this template.
  setup: (props: unknown, ctx: unknown) => ({ ...(SettingsPage as unknown as { setup: Setup }).setup(props, ctx) }),
  render: compile(template),
  components: children,
} as Component;

let unmount = (): void => {};
async function open(platform: string): Promise<TestEl> {
  const root = newEl('root');
  const app = renderer.createApp({ render: () => h(page, { platform }) });
  app.provide(ssrContextKey, {}); // the node transform registers modules through it
  app.mount(root);
  unmount = () => { app.unmount(); unmount = () => {}; };
  for (let i = 0; i < 20; i += 1) await nextTick(); // the page's own mounted hook
  return root;
}
const textOf = (el: TestEl): string => el.text + el.children.map(textOf).join('');
function findAll(el: TestEl, pred: (e: TestEl) => boolean, out: TestEl[] = []): TestEl[] {
  if (pred(el)) out.push(el);
  for (const c of el.children) findAll(c, pred, out);
  return out;
}
const switchOf = (tree: TestEl): TestEl | undefined => findAll(tree, (e) => 'data-capsule-autohide' in e.props)[0];
const isOn = (row: TestEl): boolean => /\bon\b/.test(String(findAll(row, (e) => /\bchk\b/.test(String(e.props.class)))[0]!.props.class));
const click = async (row: TestEl): Promise<void> => { (row.props.onClick as () => void)(); await nextTick(); };

const stored = new Map<string, string>();
beforeEach(() => {
  native.showsByItself = true;
  stored.clear();
  emitMock.mockClear();
  vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) });
  vi.stubGlobal('window', { __TAURI_INTERNALS__: {}, addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout });
  vi.stubGlobal('document', { getElementById: () => null, addEventListener() {}, removeEventListener() {} });
});
afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
});

describe('the capsule switch in Settings > Preferences', () => {
  it('is on for somebody who never set it, and sits directly above "Reset capsule position"', async () => {
    const tree = await open('windows');
    const row = switchOf(tree)!;
    expect(isOn(row)).toBe(true);
    expect(textOf(row)).toContain(S.set_prefs_capsule_autohide);
    expect(textOf(row)).toContain(S.set_prefs_capsule_autohide_hint);
    const rows = findAll(tree, (e) => /\bprefs-row\b/.test(String(e.props.class)));
    expect(textOf(rows[rows.indexOf(row) + 1]!)).toContain(S.set_prefs_capsule_reset);
  });

  it('a click saves at once and tells the capsule window, both ways', async () => {
    const row = switchOf(await open('windows'))!;
    await click(row);
    expect(isOn(row)).toBe(false);
    expect(readCapsuleAutoHide(localKv, 'windows')).toBe(false);
    const told = (): unknown[] => emitMock.mock.calls.filter(([e]) => e === UI_PREFS_SYNC).map(([, p]) => p);
    expect(told()).toMatchObject([{ key: CAPSULE_AUTOHIDE_KEY, value: 'off' }]);
    await click(row);
    expect(isOn(row)).toBe(true);
    expect(readCapsuleAutoHide(localKv, 'windows')).toBe(true);
    expect(told()).toMatchObject([{ value: 'off' }, { key: CAPSULE_AUTOHIDE_KEY, value: 'on' }]);
  });

  it('survives a restart', async () => {
    await click(switchOf(await open('linux'))!);
    unmount();
    expect(isOn(switchOf(await open('linux'))!)).toBe(false);
  });

  it('a store that refuses the write leaves the check mark where the capsule is', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => { throw new Error('full'); } });
    const row = switchOf(await open('windows'))!;
    await click(row);
    expect(isOn(row)).toBe(true);
  });

  it('is not there on macOS, and a stored value counts as off there', async () => {
    expect(switchOf(await open('darwin'))).toBeUndefined();
    stored.set(CAPSULE_AUTOHIDE_KEY, 'on');
    expect(readCapsuleAutoHide(localKv, 'darwin')).toBe(false);
  });

  it('on Linux it is there only when the capsule can come up by itself (X11, not Wayland)', async () => {
    stored.set(CAPSULE_AUTOHIDE_KEY, 'on');
    for (const [answer, there] of [[true, true], [false, false], [null, false]] as const) {
      native.showsByItself = answer;
      expect(switchOf(await open('linux')) !== undefined, String(answer)).toBe(there);
      expect(readCapsuleAutoHide(localKv, 'linux'), String(answer)).toBe(there);
      unmount();
    }
  });
});
