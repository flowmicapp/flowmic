// LANG-MATCH (book 07 §8, book 06 §3.1): the settings screen follows the
// language that was spoken, offers our suggestion for it, downloads nothing
// without a press, says it once, and says so when we have nothing good enough.
//
// The deliverable is the SCREEN, so every case mounts SttSettings.vue whole and
// presses its real buttons. The models, the languages and the suggestions are
// the server's own tables, imported rather than copied: a fixture model would
// keep passing on the day the real table changed underneath it. Only the disk
// and the network are replaced, by a small server that keeps its answers in
// memory.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRenderer, h, nextTick, ssrContextKey, type Component } from 'vue';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn(), listen: vi.fn(async () => () => undefined) }));

import { CATALOG_SPOKEN_LANGS, catalogModelById, downloadBytesOf, isPreviewModel, MODEL_CATALOG } from '../../../server-core/src/stt/sherpa/model-catalog';
import { modelChoiceFor, MODEL_LANGUAGE_CHOICES, type ModelLanguageChoice } from '../../../server-core/src/stt/sherpa/model-language-choice';
import { candidateRowsForLanguage, recommendedModelId } from '../../../server-core/src/stt/sherpa/model-resolve';
import { onPlatform } from '../../../server-core/test/helpers/platform';
import SttSettings from './components/SttSettings.vue';
import SttSetupCard from './components/SttSetupCard.vue';
import { model, type Routing } from './settings-model';
import { hydrateSttSetupCardDismissal } from '../lib/stt-setup-card';
import { defaultModelTransport, modelStore, refreshModelStatus, resetModelStoreForTest } from '../lib/model-client';
import { requestedModelLang, resetModelCardFocusForTest } from '../lib/model-card-focus';
import { hydrateDeclinedModelOffers } from '../lib/model-offer';
import { anyModelReady, formatMbCoarse } from '../lib/model-status';
import { statedLanguageName } from '../lib/spoken-langs';
import { S, setLocale } from '../lib/strings';
import { SETTINGS_MSG } from '../lib/strings/settings';
import { UI_LOCALES } from '../lib/strings/locale';

onPlatform('linux'); // a system on which every pack works (book 06 §3.1 ⑪)

const LANGS = [...CATALOG_SPOKEN_LANGS];
const WHISPER = 'sherpa-onnx-whisper-turbo';
const best = (lang: string): string => modelChoiceFor(lang, 'desktop')!.final!;
const second = (lang: string): string => modelChoiceFor(lang, 'desktop')!.alternatives[0]!;
/** A model the table calls worth replacing, or null: some languages have none. */
const poor = (lang: string): string | null => modelChoiceFor(lang, 'desktop')!.replaces[0] ?? null;
const WITH_A_POOR_ONE = LANGS.filter((l) => poor(l) !== null);
const previewOf = (lang: string): string | null => modelChoiceFor(lang, 'desktop')!.preview;
const bytesOf = (id: string): number => downloadBytesOf(catalogModelById(id)!)!;
/** A computer with room for every model. */
const MEMORY_MB = 15_900;

// ── the local service, in memory ─────────────────────────────────────────────

interface World {
  ready: Set<string>;
  downloading: string | null;
  picks: Record<string, string>;
  spoken: string | null;
  choices: readonly ModelLanguageChoice[];
  posts: Record<string, unknown>[];
  /** What a press on a download button ends in. */
  press: 'works' | 'answers too late' | 'refuses';
}
let world: World;

function answer(): Record<string, unknown> {
  const models = MODEL_CATALOG.map((m) => ({
    state: world.ready.has(m.model_id) ? 'ready' : world.downloading === m.model_id ? 'downloading' : 'absent',
    model_id: m.model_id, dir: `/models/${m.model_id}`, bytes_done: 0, bytes_total: m.files.length > 0 ? bytesOf(m.model_id) : null,
    files_done: 0, files_total: m.files.length, current_file: null, source: null, resumed_from_bytes: 0,
    rate_bytes_per_sec: null, disk_bytes: 0, error: null,
  }));
  const verdict = (lang: string): { recommended: string | null; opens: string | null; worth_replacing: boolean } => {
    const opens = candidateRowsForLanguage(lang, world.picks, MODEL_CATALOG, world.choices, MEMORY_MB)
      .find((m) => world.ready.has(m.model_id))?.model_id ?? null;
    return {
      recommended: recommendedModelId(lang, { choices: world.choices, memoryMb: MEMORY_MB }),
      opens,
      worth_replacing: opens !== null && (modelChoiceFor(lang, 'desktop', world.choices)?.replaces.includes(opens) ?? false),
    };
  };
  return {
    ...models[0],
    catalog: MODEL_CATALOG.map((m) => ({
      model_id: m.model_id, spoken: m.spoken, tier: m.tier, loader: m.loader, license_class: m.license_class,
      license: m.license_spdx_or_name, attribution: m.attribution, streaming: m.streaming,
      bytes_total: m.files.length > 0 ? bytesOf(m.model_id) : null,
    })),
    models,
    selected_by_lang: world.picks,
    spoken_langs: LANGS,
    models_root: { dir: '/models', default_dir: '/models', configured: false },
    busy_model_id: world.downloading,
    in_use_model_ids: [],
    language_models: Object.fromEntries([...LANGS, '*'].map((l) => [l, verdict(l)])),
    last_spoken_lang: world.spoken,
  };
}

// ── the screen ───────────────────────────────────────────────────────────────

interface El {
  tag: string; children: El[]; props: Record<string, unknown>; text: string; parent: El | null;
  listeners: Record<string, (e: unknown) => void>; options: El[];
  addEventListener(type: string, fn: (e: unknown) => void): void;
}
const newEl = (tag: string, text = ''): El => {
  const el: El = {
    tag, children: [], props: {}, text, parent: null, listeners: {}, options: [],
    addEventListener(type, fn) { el.listeners[type] = fn; },
  };
  return el;
};
const renderer = createRenderer<El, El>({
  patchProp(el, key, _prev, next) { el.props[key] = next; },
  insert(el, parent, anchor) {
    if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1);
    el.parent = parent;
    const i = anchor ? parent.children.indexOf(anchor) : -1;
    if (i >= 0) parent.children.splice(i, 0, el);
    else parent.children.push(el);
  },
  remove(el) {
    if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1);
    el.parent = null;
  },
  createElement: (tag) => newEl(tag),
  createText: (text) => newEl('#text', text),
  createComment: () => newEl('#comment'),
  setText(node, text) { node.text = text; },
  setElementText(el, text) { el.children = [{ ...newEl('#text', text), parent: el }]; },
  parentNode: (n) => n.parent,
  nextSibling: (n) => (n.parent ? n.parent.children[n.parent.children.indexOf(n) + 1] ?? null : null),
});
const textOf = (el: El): string => el.text + el.children.map(textOf).join('');
const all = (el: El, pred: (e: El) => boolean): El[] =>
  [...(pred(el) ? [el] : []), ...el.children.flatMap((c) => all(c, pred))];
const byTestId = (tree: El, id: string): El | null => all(tree, (e) => e.props['data-testid'] === id)[0] ?? null;
const hasClass = (e: El, name: string): boolean => String(e.props.class ?? '').split(' ').includes(name);
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) { await Promise.resolve(); await nextTick(); }
};
const press = async (el: El | null): Promise<void> => {
  if (el === null) throw new Error('there is no such button on the screen');
  if (el.props.disabled === true) throw new Error('the button is disabled');
  (el.props.onClick as () => void)();
  await settle();
};
const offerText = (tree: El): string | null => {
  const box = byTestId(tree, 'model-offer');
  return box === null ? null : textOf(all(box, (e) => e.tag === 'p')[0]!).trim();
};

let unmount: (() => void) | null = null;
async function show(comp: Component = SttSettings): Promise<El> {
  await refreshModelStatus();
  expect(modelStore.reachReason).toBeNull();
  const root = newEl('root');
  const app = renderer.createApp({ render: () => h(comp) });
  app.provide(ssrContextKey, {});
  app.mount(root);
  unmount = () => app.unmount();
  await settle();
  return root;
}

const memory = new Map<string, string>();
const kv = { get: (k: string) => memory.get(k) ?? null, set: (k: string, v: string) => void memory.set(k, v) };

beforeEach(() => {
  world = { ready: new Set(), downloading: null, picks: {}, spoken: null, choices: MODEL_LANGUAGE_CHOICES, posts: [], press: 'works' };
  setLocale('en');
  memory.clear();
  hydrateDeclinedModelOffers(kv);
  hydrateSttSetupCardDismissal(kv);
  resetModelStoreForTest();
  resetModelCardFocusForTest();
  model.routings = [{ language: '*', engine_id: 'sherpa-local' } as Routing];
  vi.spyOn(defaultModelTransport, 'baseUrl').mockResolvedValue('http://127.0.0.1:1');
  vi.stubGlobal('navigator', { language: 'en-US' });
  vi.stubGlobal('localStorage', { getItem: (k: string) => kv.get(k), setItem: (k: string, v: string) => kv.set(k, v) });
  vi.stubGlobal('document', { getElementById: () => null, documentElement: {} });
  vi.stubGlobal('fetch', async (_url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === 'POST') {
      const post = JSON.parse(init.body ?? '{}') as { model_id: string; lang: string; recommended?: boolean };
      world.posts.push(post);
      if (world.press === 'answers too late') throw new DOMException('signal timed out', 'TimeoutError');
      if (world.press === 'refuses') return { status: 409, json: async () => ({ ok: false, error: 'MODEL_DOWNLOAD_BUSY', message: 'x' }) };
      if (world.ready.has(post.model_id)) {
        if (post.recommended === true) delete world.picks[post.lang];
        else world.picks[post.lang] = post.model_id;
      } else world.downloading = post.model_id;
    }
    return { status: 200, json: async () => answer() };
  });
});
afterEach(() => {
  unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a language whose model is not here', () => {
  it.each(LANGS)('%s, just spoken: one line names it, the size and the use, and only a press downloads', async (lang) => {
    world.spoken = lang;
    const tree = await show();
    expect(offerText(tree)).toBe(
      SETTINGS_MSG.modelOfferMissing(statedLanguageName(lang), formatMbCoarse(bytesOf(best(lang)))),
    );
    expect(world.posts, 'nothing may be fetched because a screen was opened').toEqual([]);
    const buttons = all(byTestId(tree, 'model-offer')!, (e) => e.tag === 'button');
    expect(buttons.map((b) => textOf(b).trim())).toEqual([S.stt_setup_download]);
    await press(buttons[0]!);
    expect(world.posts).toEqual([{ model_id: best(lang), lang, recommended: true }]);
    expect(offerText(tree), 'its row shows the progress now').toBeNull();
  });

  it('while another model downloads the button waits', async () => {
    world.spoken = 'fr';
    world.downloading = best('zh');
    const tree = await show();
    expect(best('fr')).not.toBe(best('zh'));
    expect(byTestId(tree, 'model-offer-accept')!.props.disabled).toBe(true);
  });

  it('nothing spoken yet: the card is about the interface language', async () => {
    setLocale('de');
    expect(offerText(await show())).toContain(statedLanguageName('de'));
  });

  it('follows the next language that is spoken while the screen is open', async () => {
    world.spoken = 'fr';
    const tree = await show();
    world.spoken = 'ja';
    await refreshModelStatus();
    await settle();
    expect(offerText(tree)).toContain(statedLanguageName('ja'));
  });

  it('but not once the reader has chosen a language in the picker', async () => {
    world.spoken = 'fr';
    const tree = await show();
    const card = all(tree, (e) => e.props.id === 'flowmic-local-model-card')[0]!;
    const picker = all(card, (e) => e.tag === 'select')[0]!;
    (picker.props['onUpdate:modelValue'] as (v: string) => void)('ko');
    world.spoken = 'ja';
    await refreshModelStatus();
    await settle();
    expect(offerText(tree)).toContain(statedLanguageName('ko'));
  });
});

describe('the best model is here', () => {
  it.each(LANGS)('%s: it is used, one row says so, one row is recommended, and nothing is offered', async (lang) => {
    world.spoken = lang;
    world.ready = new Set(MODEL_CATALOG.filter((m) => m.files.length > 0).map((m) => m.model_id));
    const tree = await show();
    expect(offerText(tree)).toBeNull();
    const rows = all(tree, (e) => hasClass(e, 'pack'));
    const having = (label: string): string[] => rows
      .filter((r) => all(r, (e) => hasClass(e, 'chip') && textOf(e).trim() === label).length > 0)
      .map((r) => textOf(all(r, (e) => hasClass(e, 'pid'))[0]!).trim());
    expect(having(S.model_in_use)).toEqual([best(lang)]);
    expect(having(S.model_tier_recommended)).toEqual([best(lang)]);
  });
});

describe('the user is using another model', () => {
  it.each(LANGS)('%s: a model that is good enough is not talked about', async (lang) => {
    const good = modelChoiceFor(lang, 'desktop')!.alternatives.find((id) => !modelChoiceFor(lang, 'desktop')!.replaces.includes(id))!;
    world.spoken = lang;
    world.ready.add(good);
    const tree = await show();
    expect(offerText(tree)).toBeNull();
    // Control: it is really the one in use, and really not our first choice.
    expect(textOf(tree)).toContain(good);
    expect(good).not.toBe(best(lang));
  });

  it.each(WITH_A_POOR_ONE)('%s: we say so once, and "keep" settles it for good', async (lang) => {
    world.spoken = lang;
    world.ready.add(poor(lang)!);
    world.picks = { [lang]: poor(lang)! };
    const tree = await show();
    expect(offerText(tree)).toBe(
      SETTINGS_MSG.modelOfferBetter(statedLanguageName(lang), formatMbCoarse(bytesOf(best(lang)))),
    );
    await press(byTestId(tree, 'model-offer-keep'));
    expect(offerText(tree)).toBeNull();
    expect(world.posts, 'keeping changes nothing on the server').toEqual([]);
    expect(world.picks).toEqual({ [lang]: poor(lang) });
    // The next launch reads the same answer back.
    unmount?.();
    resetModelStoreForTest();
    hydrateDeclinedModelOffers(kv);
    expect(offerText(await show())).toBeNull();
  });

  it('a different suggestion is a new fact and may be said once more', async () => {
    world.spoken = 'zh';
    world.ready.add(poor('zh')!);
    world.picks = { zh: poor('zh')! };
    await press(byTestId(await show(), 'model-offer-keep'));
    const other = second('zh');
    expect(other).not.toBe(poor('zh'));
    world.choices = MODEL_LANGUAGE_CHOICES.map((c) => (c.lang === 'zh' ? { ...c, final: other, alternatives: [best('zh'), poor('zh')!] } : c));
    unmount?.();
    expect(offerText(await show())).toContain(formatMbCoarse(bytesOf(other)));
  });

  it('when the suggestion is already on disk the button only switches, back to automatic', async () => {
    world.spoken = 'zh';
    world.ready = new Set([best('zh'), poor('zh')!]);
    world.picks = { zh: poor('zh')! };
    const tree = await show();
    expect(offerText(tree)).toBe(SETTINGS_MSG.modelOfferBetterReady(statedLanguageName('zh')));
    expect(textOf(byTestId(tree, 'model-offer-accept')!).trim()).toBe(S.model_use);
    await press(byTestId(tree, 'model-offer-accept'));
    expect(world.posts).toEqual([{ model_id: best('zh'), lang: 'zh', recommended: true }]);
    expect(world.picks).toEqual({});
    expect(offerText(tree)).toBeNull();
  });
});

describe('the live-preview pack of a language', () => {
  const rowOf = (tree: El, id: string): El => all(tree, (e) => hasClass(e, 'pack')
    && all(e, (x) => hasClass(x, 'pid') && textOf(x).trim() === id).length > 0)[0]!;
  const buttonsOf = (row: El): El[] => all(row, (e) => e.tag === 'button');

  it.each(LANGS.filter((l) => previewOf(l) !== null))('%s: it has a row of its own, downloads for no language, and is never "in use"', async (lang) => {
    const id = previewOf(lang)!;
    world.spoken = lang;
    world.ready.add(best(lang));
    const tree = await show();
    const row = rowOf(tree, id);
    expect(textOf(row)).toContain(S.model_stream_quasi);
    expect(buttonsOf(row)).toHaveLength(1);
    await press(buttonsOf(row)[0]!);
    expect(world.posts, 'no language: there is nothing to choose it for').toEqual([{ model_id: id }]);
    expect(textOf(buttonsOf(rowOf(tree, id))[0]!).trim()).toBe(S.model_cancel);

    world.downloading = null;
    world.ready.add(id);
    await refreshModelStatus();
    await settle();
    const done = rowOf(tree, id);
    expect(textOf(done)).toContain(S.model_state_ready);
    expect(textOf(done)).not.toContain(S.model_in_use);
    expect(buttonsOf(done).map(textOf), 'it cannot be chosen').toEqual([]);
  });

  it('alone it recognises nothing: the model is still offered, and nothing claims to be verified and in use', async () => {
    world.spoken = 'fr';
    world.ready.add(previewOf('fr')!);
    const tree = await show();
    expect(offerText(tree)).toContain(statedLanguageName('fr'));
    expect(textOf(tree)).toContain(S.model_in_use_none);
    expect(textOf(tree)).not.toContain(S.model_verified);
    expect(anyModelReady(modelStore.status)).toBe(false);
    world.ready.add(best('fr'));
    await refreshModelStatus();
    await settle();
    expect(textOf(tree), 'control').toContain(S.model_verified);
    expect(anyModelReady(modelStore.status)).toBe(true);
  });

  it('is listed after every model', async () => {
    world.spoken = 'zh';
    const ids = all(await show(), (e) => hasClass(e, 'pid')).map((e) => textOf(e).trim());
    const previews = ids.map((id) => isPreviewModel(catalogModelById(id)!));
    expect(previews).toContain(true);
    expect(previews.lastIndexOf(false)).toBeLessThan(previews.indexOf(true));
  });
});

describe('a language we have no good model for', () => {
  beforeEach(() => {
    world.choices = MODEL_LANGUAGE_CHOICES.map((c) => (c.lang === 'fr' ? { ...c, final: null, alternatives: [] } : c));
    world.ready.add(WHISPER);
    world.spoken = 'fr';
    model.routings = [{ language: 'fr', engine_id: 'sherpa-local' } as Routing];
  });

  it.each([...UI_LOCALES])('%s: says so in the table and on the card, and does not tell anybody to download one', async (loc) => {
    setLocale(loc);
    const seen = textOf(await show());
    const sentence = SETTINGS_MSG.modelOfferNone(statedLanguageName('fr'));
    expect(seen.split(sentence).length - 1).toBe(2);
    expect(seen).not.toContain(S.model_in_use_none);
    expect(seen).not.toContain(S.stt_model_missing);
  });

  it('there is no suggestion and no setup card', async () => {
    expect(byTestId(await show(), 'model-offer')).toBeNull();
    unmount?.();
    expect(byTestId(await show(SttSetupCard), 'stt-setup-card')).toBeNull();
  });

  it('control: with its row back the same screen offers the model', async () => {
    world.choices = MODEL_LANGUAGE_CHOICES;
    world.ready.clear();
    const tree = await show();
    expect(offerText(tree)).toContain(statedLanguageName('fr'));
    expect(textOf(tree)).toContain(S.stt_model_missing);
  });
});

describe('the first-run card', () => {
  it('is about the language that was spoken, not the computer\'s own', async () => {
    world.spoken = 'fr';
    const tree = await show(SttSetupCard);
    expect(textOf(tree)).toContain(statedLanguageName('fr'));
    expect(world.posts).toEqual([]);
    await press(byTestId(tree, 'stt-setup-download'));
    expect(world.posts).toEqual([{ model_id: best('fr'), lang: 'fr', recommended: true }]);
  });

  it('🔴 no answer in time is not called a refusal: it goes to where the truth is shown', async () => {
    world.spoken = 'fr';
    world.press = 'answers too late';
    const tree = await show(SttSetupCard);
    await press(byTestId(tree, 'stt-setup-download'));
    expect(textOf(tree)).not.toContain(S.model_action_failed);
    expect(requestedModelLang.value?.lang).toBe('fr');
    unmount?.();
    // Control: a real refusal is said here, and the reader stays.
    resetModelCardFocusForTest();
    world.press = 'refuses';
    world.downloading = null;
    const refused = await show(SttSetupCard);
    await press(byTestId(refused, 'stt-setup-download'));
    expect(textOf(refused)).toContain(S.model_action_failed);
    expect(requestedModelLang.value).toBeNull();
  });

  it('putting away our guess does not put away a language that was really spoken, nor the reverse', async () => {
    const later = (tree: El): El => all(tree, (e) => e.tag === 'button' && textOf(e).trim() === S.stt_setup_dismiss)[0]!;
    await press(later(await show(SttSetupCard))); // the guess: English
    unmount?.();
    expect(byTestId(await show(SttSetupCard), 'stt-setup-card')).toBeNull();
    unmount?.();
    world.spoken = 'fr';
    const french = await show(SttSetupCard);
    expect(textOf(french)).toContain(statedLanguageName('fr'));
    await press(later(french));
    expect(byTestId(french, 'stt-setup-card')).toBeNull();
    unmount?.();
    world.spoken = 'ru';
    expect(textOf(await show(SttSetupCard))).toContain(statedLanguageName('ru'));
    expect(modelStore.actionError).toBeNull();
  });
});
