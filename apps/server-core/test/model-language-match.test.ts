// LANG-MATCH (06 §3.1): the choice table, the order models are tried in, the
// refusal when nothing fits, and what a recording does with its model.
//
// The ids, languages and tiers come from the REAL catalogue; only the file
// lists are swapped for 16-byte ones, because the real packs are gigabytes of
// pinned bytes.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { defaultEngineFactory } from '../src/stt/engine-factory';
import { SttConfigMissingError } from '../src/stt/engine-router';
import {
  CATALOG_SPOKEN_LANGS, catalogModelById, isPreviewModel, MODEL_CATALOG, SENSE_VOICE_MODEL_ID,
  sherpaModelCanRecognize, type CatalogModel,
} from '../src/stt/sherpa/model-catalog';
import { inUseFromVerdicts } from '../src/stt/sherpa/model-in-use';
import { MODEL_LANGUAGE_CHOICES, modelChoiceFor, type ModelLanguageChoice } from '../src/stt/sherpa/model-language-choice';
import { resetSherpaModelControllers } from '../src/stt/sherpa/model-downloader';
import { resolveModelDir } from '../src/stt/sherpa/model-manifest';
import {
  ANY_LANGUAGE, candidateRowsForLanguage, computerMemoryMb, languageModelVerdicts, localEngineCanServe,
  noteModelDidNotLoad, noteModelLoaded, recommendedModelId,
  resolveReadyModelForLanguage, resolveReadyPreviewForLanguage,
} from '../src/stt/sherpa/model-resolve';
import { onPlatform } from './helpers/platform';

const LANGS = [...CATALOG_SPOKEN_LANGS];
const SMALL: readonly CatalogModel[] = MODEL_CATALOG.map((m) => ({
  ...m, files: m.files.length === 0 ? [] : [{ path: 'tokens.txt', size: 16, role: 'tokens' as const }],
}));
const WHISPER = 'sherpa-onnx-whisper-turbo';
const X_ASR = 'sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03';
const X_ASR_LIVE = 'sherpa-onnx-x-asr-480ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05';
const ULTRA = 'sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8';
const CANARY = 'sherpa-onnx-nemo-canary-180m-flash-en-es-de-fr-int8';
const GIGAAM_V3 = 'sherpa-onnx-nemo-transducer-punct-giga-am-v3-russian-2025-12-16';
const GIGAAM_V2 = 'sherpa-onnx-nemo-ctc-giga-am-v2-russian-2025-04-19';
const NEMO_DE = 'sherpa-onnx-nemo-transducer-stt_de_fastconformer_hybrid_large_pc-int8';
const NEMO_ES = 'sherpa-onnx-nemo-fast-conformer-transducer-es-1424-int8';
/** What a computer sold with 16, 8 and 4 GB reports. */
const GB16 = 15_900;
const GB8 = 7_900;
const GB4 = 3_900;

onPlatform('linux'); // a system on which every pack works; the Mac cases are in model-on-a-mac.test.ts

let env: NodeJS.ProcessEnv;
beforeEach(() => {
  resetSherpaModelControllers();
  const dir = mkdtempSync(join(tmpdir(), 'flowmic-langmatch-'));
  env = { APPDATA: dir, XDG_DATA_HOME: dir } as NodeJS.ProcessEnv;
});
function install(...ids: string[]): void {
  for (const id of ids) {
    const dir = resolveModelDir(id, env);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'tokens.txt'), Buffer.alloc(16));
  }
}
const opens = async (
  lang: string, selection: Record<string, string> = {},
  choices: readonly ModelLanguageChoice[] = MODEL_LANGUAGE_CHOICES, memoryMb = GB16,
): Promise<string | null> =>
  (await resolveReadyModelForLanguage(lang, env, { catalog: SMALL, selection, choices, memoryMb }))?.row.model_id ?? null;

describe('the choice table', () => {
  it('has exactly one desktop row for each of the eight languages, and no phone row yet', () => {
    expect(LANGS).toHaveLength(8);
    for (const lang of LANGS) {
      expect(MODEL_LANGUAGE_CHOICES.filter((c) => c.lang === lang && c.device === 'desktop'), lang).toHaveLength(1);
      expect(modelChoiceFor(lang, 'phone'), 'not decided is not the same as unsuitable').toBeNull();
    }
    expect(MODEL_LANGUAGE_CHOICES).toHaveLength(8);
  });

  it('names only catalogue models that claim the language and that this build can open', () => {
    for (const c of MODEL_LANGUAGE_CHOICES) {
      const named = [...(c.final === null ? [] : [c.final]), ...c.alternatives];
      expect(new Set(named).size, `${c.lang}: a model is listed twice`).toBe(named.length);
      if (c.final === null) expect(c.alternatives, `${c.lang}: no good model, yet alternatives`).toEqual([]);
      for (const id of [...named, ...(c.preview === null ? [] : [c.preview])]) {
        const row = catalogModelById(id);
        expect(row, `${c.lang}: '${id}' is not in the catalogue`).not.toBeNull();
        expect(sherpaModelCanRecognize(c.lang, row!), `${id} does not claim ${c.lang}`).toBe(true);
        expect(isPreviewModel(row!), `${id} is in the wrong column`).toBe(id === c.preview);
      }
      if (c.small !== null) expect(c.alternatives, `${c.lang}: the small one is no alternative`).toContain(c.small.final);
      // A model may only be called worth replacing if it can be the one in use,
      // and never the one we would put in its place.
      for (const [list, ours] of [[c.replaces, c.final], [c.small?.replaces ?? [], c.small?.final ?? null]] as const) {
        for (const id of list) {
          expect(c.alternatives, `${c.lang}: ${id}`).toContain(id);
          expect(id, c.lang).not.toBe(ours);
        }
      }
    }
  });

  it('forgets no model: every one that can serve a language is placed for it', () => {
    for (const lang of LANGS) {
      const c = modelChoiceFor(lang, 'desktop')!;
      const able = MODEL_CATALOG.filter((m) => !isPreviewModel(m) && sherpaModelCanRecognize(lang, m)).map((m) => m.model_id);
      if (c.final !== null) expect([c.final, ...c.alternatives].sort(), lang).toEqual(able.sort());
    }
  });

  it('is plain data: it survives JSON unchanged', () => {
    expect(JSON.parse(JSON.stringify(MODEL_LANGUAGE_CHOICES))).toEqual(MODEL_LANGUAGE_CHOICES);
  });
});

describe('which model opens', () => {
  it.each(LANGS)('%s: the best installed one, and the next in line when the best is missing', async (lang) => {
    const c = modelChoiceFor(lang, 'desktop')!;
    const order = [c.final!, ...c.alternatives];
    install(...order.slice().reverse());
    expect(await opens(lang)).toBe(order[0]);
    expect(recommendedModelId(lang, { memoryMb: GB16 })).toBe(order[0]);
    for (let missing = 1; missing < order.length; missing += 1) {
      const have = order.slice(missing);
      const only = SMALL.filter((m) => have.includes(m.model_id));
      expect((await resolveReadyModelForLanguage(lang, env, { catalog: only, selection: {}, choices: MODEL_LANGUAGE_CHOICES, memoryMb: GB16 }))?.row.model_id)
        .toBe(order[missing]);
    }
  });

  it.each(LANGS)('%s: a model of another language is never used, however ready it is', async (lang) => {
    const others = MODEL_CATALOG.filter((m) => !isPreviewModel(m) && !sherpaModelCanRecognize(lang, m)).map((m) => m.model_id);
    expect(others.length).toBeGreaterThan(0);
    install(...others);
    expect(await opens(lang)).toBeNull();
    // Even when the table or the stored pick names one by mistake.
    const wrong: ModelLanguageChoice = {
      lang, device: 'desktop', final: others[0]!, preview: null, alternatives: others.slice(1), small: null, replaces: [],
      basis: 'catalogue-order',
    };
    expect(await opens(lang, { [lang]: others[0]! }, [wrong])).toBeNull();
    // Control: the same folder answers the moment a fitting model is there.
    install(modelChoiceFor(lang, 'desktop')!.final!);
    expect(await opens(lang)).toBe(modelChoiceFor(lang, 'desktop')!.final);
  });

  it.each(LANGS)('%s: the user\'s pick wins over ours; without its files ours is used', async (lang) => {
    const c = modelChoiceFor(lang, 'desktop')!;
    const pick = c.alternatives[c.alternatives.length - 1]!;
    install(c.final!);
    expect(await opens(lang, { [lang]: pick })).toBe(c.final);
    install(pick);
    expect(await opens(lang, { [lang]: pick })).toBe(pick);
    expect(await opens(lang)).toBe(c.final);
  });

  it('a region tag is read as its language', async () => {
    install(SENSE_VOICE_MODEL_ID);
    expect(await opens('zh-TW')).toBe(SENSE_VOICE_MODEL_ID);
  });
});

describe('after the update, for somebody who never picked a model by hand', () => {
  // What 0.5.13 could download, in its order: tier first, then the catalogue.
  const OLD = [
    SENSE_VOICE_MODEL_ID, 'sherpa-onnx-zipformer-zh-en-2023-11-22', 'sherpa-onnx-zipformer-en-2023-06-26',
    'sherpa-onnx-nemo-fast-conformer-ctc-es-1424-int8', 'sherpa-onnx-nemo-stt_de_fastconformer_hybrid_large_pc-int8',
    'sherpa-onnx-zipformer-ja-reazonspeech-2024-08-01', 'sherpa-onnx-zipformer-korean-2024-06-24', GIGAAM_V2,
    WHISPER, CANARY,
    'sherpa-onnx-moonshine-tiny-en-int8', 'sherpa-onnx-zipformer-ru-int8-2025-04-20',
  ].map((id) => catalogModelById(id)!);

  it.each(LANGS)('🔴 %s: of any two old models the same one opens as before, unless ours is the other', async (lang) => {
    const able = OLD.filter((m) => sherpaModelCanRecognize(lang, m)).map((m) => m.model_id);
    let pairs = 0;
    for (const memoryMb of [GB16, GB4]) {
      const ours = recommendedModelId(lang, { memoryMb });
      for (const [i, before] of able.entries()) {
        for (const other of able.slice(i + 1)) {
          const order = candidateRowsForLanguage(lang, {}, undefined, undefined, memoryMb).map((m) => m.model_id);
          const now = order.find((id) => id === before || id === other);
          if (now !== ours) expect(now, `${before} next to ${other}`).toBe(before);
          pairs += 1;
        }
      }
    }
    expect(pairs, 'the premise: there are pairs to compare').toBeGreaterThan(0);
  });
});

describe('a downloaded model that does not load', () => {
  it('🔴 another one opens, the card is told that one, and nobody is asked to take the broken one', async () => {
    install(ULTRA, SENSE_VOICE_MODEL_ID);
    const told = async (): Promise<unknown> =>
      (await languageModelVerdicts(env, { catalog: SMALL, selection: {}, choices: MODEL_LANGUAGE_CHOICES, memoryMb: GB16 }))['en'];
    const dir = resolveModelDir(ULTRA, env);
    expect(await opens('en')).toBe(ULTRA);
    noteModelDidNotLoad(dir);
    expect(await opens('en')).toBe(SENSE_VOICE_MODEL_ID);
    expect(await opens('en', { en: ULTRA }), 'also when it is the pick').toBe(SENSE_VOICE_MODEL_ID);
    expect(await told()).toEqual({ recommended: ULTRA, opens: SENSE_VOICE_MODEL_ID, worth_replacing: false });
    // Where nothing else can do the language it is still tried.
    expect(await opens('de')).toBe(ULTRA);
    expect(await resolveReadyModelForLanguage('de', env, { catalog: SMALL, selection: {}, memoryMb: GB16, choices: MODEL_LANGUAGE_CHOICES }, new Set([dir])), 'just tried').toBeNull();
    noteModelLoaded(dir);
    expect(await opens('en')).toBe(ULTRA);
  });
});

// The decisions of 2026-12-28 written out by hand, so that a slip in the table
// is a red line here and not a new truth.
describe('what a new install is offered', () => {
  it.each([
    // language, 16 GB, 8 GB, 4 GB, live preview
    ['zh', X_ASR, X_ASR, X_ASR, X_ASR_LIVE],
    ['en', ULTRA, ULTRA, SENSE_VOICE_MODEL_ID, X_ASR_LIVE],
    ['ja', SENSE_VOICE_MODEL_ID, SENSE_VOICE_MODEL_ID, SENSE_VOICE_MODEL_ID, null],
    ['ko', SENSE_VOICE_MODEL_ID, SENSE_VOICE_MODEL_ID, SENSE_VOICE_MODEL_ID, null],
    ['fr', ULTRA, ULTRA, CANARY, 'sherpa-onnx-streaming-zipformer-fr-2023-04-14'],
    ['es', ULTRA, ULTRA, NEMO_ES, null],
    ['de', ULTRA, ULTRA, NEMO_DE, null],
    ['ru', GIGAAM_V3, GIGAAM_V3, GIGAAM_V3, 'sherpa-onnx-streaming-zipformer-small-ru-vosk-int8-2025-08-16'],
  ])('%s', async (lang, gb16, gb8, gb4, live) => {
    const at = (memoryMb: number): string | null => recommendedModelId(lang, { memoryMb });
    expect([at(GB16), at(GB8), at(GB4)]).toEqual([gb16, gb8, gb4]);
    expect(at(0), 'memory that cannot be read counts as little').toBe(gb4);
    // Opened, not only recommended: with both on disk each computer takes its own.
    install(gb16, gb4);
    expect(await opens(lang, {}, MODEL_LANGUAGE_CHOICES, GB16)).toBe(gb16);
    expect(await opens(lang, {}, MODEL_LANGUAGE_CHOICES, GB4)).toBe(gb4);
    const ready = async (): Promise<string | null> =>
      (await resolveReadyPreviewForLanguage(lang, env, { catalog: SMALL, selection: {} }))?.row.model_id ?? null;
    expect(await ready(), 'optional: nothing until it was downloaded').toBeNull();
    if (live !== null) install(live);
    expect(await ready()).toBe(live);
  });

  it('the large package still opens on a small computer when it is the only one there', async () => {
    install(ULTRA);
    expect(await opens('de', {}, MODEL_LANGUAGE_CHOICES, GB4)).toBe(ULTRA);
  });

  it('memory that throws, or is nonsense, is "could not be read"', () => {
    expect(computerMemoryMb(() => { throw new Error('no'); })).toBe(0);
    for (const bad of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) expect(computerMemoryMb(() => bad)).toBe(0);
    expect(computerMemoryMb(() => 8 * 1024 ** 3)).toBe(8192);
    expect(computerMemoryMb(), 'control: this computer can say').toBeGreaterThan(0);
  });
});

describe('what somebody with a working model is offered', () => {
  const offered = async (lang: string, has: string[], memoryMb = GB16): Promise<string | null> => {
    install(...has);
    const v = (await languageModelVerdicts(env, { catalog: SMALL, selection: {}, choices: MODEL_LANGUAGE_CHOICES, memoryMb }))[lang]!;
    expect(v.opens, 'the premise: something works already').not.toBeNull();
    return v.worth_replacing ? v.recommended : null;
  };

  it.each([
    ['zh', SENSE_VOICE_MODEL_ID, null],
    ['fr', CANARY, null],
    ['ru', GIGAAM_V2, null],
    ['en', SENSE_VOICE_MODEL_ID, ULTRA],
    ['de', CANARY, ULTRA],
    ['es', CANARY, ULTRA],
    ['ja', 'sherpa-onnx-zipformer-ja-reazonspeech-2024-08-01', null],
    // No longer recommended, but whoever has one keeps it until they say so.
    ['zh', 'sherpa-onnx-zipformer-zh-en-2023-11-22', X_ASR],
    ['en', 'sherpa-onnx-zipformer-en-2023-06-26', ULTRA],
    ['en', 'sherpa-onnx-moonshine-tiny-en-int8', ULTRA],
    ['ko', 'sherpa-onnx-zipformer-korean-2024-06-24', SENSE_VOICE_MODEL_ID],
    // Not measured, so nothing is claimed about it.
    ['en', WHISPER, null], ['de', WHISPER, null],
  ])('%s with %s: %s', async (lang, has, expected) => {
    expect(await offered(lang, [has])).toBe(expected);
  });

  it.each(['en', 'fr', 'de', 'es'])('one package for four languages: with it here, %s is offered nothing', async (lang) => {
    expect(await offered(lang, [ULTRA, CANARY, SENSE_VOICE_MODEL_ID])).toBeNull();
    expect(await opens(lang)).toBe(ULTRA);
  });

  it('on a small computer nobody is talked into the large package', async () => {
    expect(await offered('en', [SENSE_VOICE_MODEL_ID], GB4)).toBeNull();
    expect(await offered('de', [CANARY], GB4)).toBeNull();
    expect(await offered('en', ['sherpa-onnx-moonshine-tiny-en-int8'], GB16), 'control').toBe(ULTRA);
  });
});

describe('a language with no good model', () => {
  const none = MODEL_LANGUAGE_CHOICES.map((c): ModelLanguageChoice =>
    c.lang === 'fr' ? { ...c, final: null, alternatives: [], basis: 'measured' } : c);

  it('uses nothing by itself, even with a model that claims it installed', async () => {
    install(WHISPER);
    expect(await opens('fr', {}, none)).toBeNull();
    expect(await opens('de', {}, none), 'control: the same model still serves German').toBe(WHISPER);
    expect(localEngineCanServe('fr', env, { selection: {}, choices: none })).toBe(false);
    expect(recommendedModelId('fr', { choices: none })).toBeNull();
  });

  it('still uses the one the user picked by hand', async () => {
    install(WHISPER);
    expect(await opens('fr', { fr: WHISPER }, none)).toBe(WHISPER);
    expect(localEngineCanServe('fr', env, { selection: { fr: WHISPER }, choices: none })).toBe(true);
  });
});

describe('what the settings card is told', () => {
  it('one verdict per language, equal to what would open', async () => {
    install(SENSE_VOICE_MODEL_ID);
    const v = await languageModelVerdicts(env, { catalog: SMALL, selection: {}, choices: MODEL_LANGUAGE_CHOICES, memoryMb: GB16 });
    expect(Object.keys(v).sort()).toEqual([...LANGS, ANY_LANGUAGE].sort());
    expect(v[ANY_LANGUAGE]!.opens, 'no language named: whatever is ready').toBe(await opens('auto'));
    expect(v[ANY_LANGUAGE]!.opens).toBe(SENSE_VOICE_MODEL_ID);
    for (const lang of LANGS) {
      expect(v[lang]!.recommended, lang).toBe(modelChoiceFor(lang, 'desktop')!.final);
      expect(v[lang]!.opens, lang).toBe(await opens(lang));
    }
    expect(v['zh']!.opens).toBe(SENSE_VOICE_MODEL_ID);
    expect(v['fr']!.opens).toBeNull();
  });

  it('the fallback row holds no model: only a language somebody can speak does', () => {
    const v = {
      en: { recommended: 'a', opens: 'a', worth_replacing: false },
      [ANY_LANGUAGE]: { recommended: 'b', opens: 'b', worth_replacing: false },
    };
    expect([...inUseFromVerdicts(v).keys()]).toEqual(['a']);
  });

  it('a pick changes what opens and never what we recommend', () => {
    expect(candidateRowsForLanguage('zh', { zh: WHISPER })[0]!.model_id).toBe(WHISPER);
    expect(recommendedModelId('zh')).toBe(X_ASR);
  });
});

describe('a language no model claims', () => {
  it('is refused by name', () => {
    const open = (): unknown => defaultEngineFactory('sherpa-local', { id: 'sherpa-local', language: 'it', sample_rate: 16_000 });
    expect(open).toThrow(SttConfigMissingError);
    try { open(); } catch (err) { expect((err as SttConfigMissingError).code).toBe('STT_LANGUAGE_UNSUPPORTED'); }
  });
});
