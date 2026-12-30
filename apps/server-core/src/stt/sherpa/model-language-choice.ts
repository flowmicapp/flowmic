// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ① (LANG-MATCH, owner 2026-12-28)
//
// THE ONE ANSWER to 「which model should be used for this language on this kind
// of device」. The engine reads it when a recording starts (model-resolve.ts)
// and the settings card gets the verdict through GET /api/stt/model/status
// (`language_models`), so no screen keeps a second list.
//
// The rows are plain JSON values on purpose: a phone build can be generated
// from them without running this file's types.
//
// ── WHERE THE VALUES BELOW COME FROM ────────────────────────────────────────
// `basis: 'measured'` = chosen from the comparison of 2026-12-28 on the packs'
// own bytes with the pinned addon; the numbers are kept internally (D-19).
// `basis: 'catalogue-order'` = nobody measured it, the order is the one the
// catalogue's hand-written tiers gave. A row becomes `measured` only together
// with numbers. Whisper turbo was not measured (too slow to finish), so it is
// an alternative everywhere and in no `replaces` list.

export type ChoiceDevice = 'desktop' | 'phone';

/** What a computer with little memory is told instead. */
export interface SmallMemoryChoice {
  /** Compared with what the system reports, in MiB. A computer sold with 8 GB
   *  reports somewhat less than 8192, hence the values in the table. */
  below_mb: number;
  final: string;
  /** See {@link ModelLanguageChoice.replaces}; for `final` here. */
  replaces: readonly string[];
}

export interface ModelLanguageChoice {
  /** Bare spoken-language code, a CATALOG_SPOKEN_LANGS key. */
  lang: string;
  device: ChoiceDevice;
  /** The model whose text becomes the transcript. `null` = we looked and no
   *  model is good enough; the language is then refused unless the user picked
   *  a model by hand. A MISSING ROW means something else: not decided yet. */
  final: string | null;
  small: SmallMemoryChoice | null;
  /** Models worth replacing with `final` for somebody who already works with
   *  one of them. "Best for a new install" and "worth another download" are two
   *  questions: a small gain answers only the first. */
  replaces: readonly string[];
  /** A streaming pack that shows words while the user speaks, or null. It is
   *  optional: nothing about the transcript depends on it (06 §3.1 ⑦). */
  preview: string | null;
  /** Used when `final` is not downloaded, in this order. What opened before the
   *  table existed still opens for somebody who picked nothing: hence retired
   *  Zipformer packs before Whisper and Canary (06 §3.1 ②). */
  alternatives: readonly string[];
  basis: 'catalogue-order' | 'measured';
}

const X_ASR = 'sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03';
const X_ASR_PREVIEW = 'sherpa-onnx-x-asr-480ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05';
const PARAKEET_ULTRA = 'sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8';
const SENSE_VOICE = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';
const WHISPER_TURBO = 'sherpa-onnx-whisper-turbo';
const CANARY = 'sherpa-onnx-nemo-canary-180m-flash-en-es-de-fr-int8';
const NEMO_DE = 'sherpa-onnx-nemo-transducer-stt_de_fastconformer_hybrid_large_pc-int8';
const NEMO_DE_CTC = 'sherpa-onnx-nemo-stt_de_fastconformer_hybrid_large_pc-int8';
const NEMO_ES = 'sherpa-onnx-nemo-fast-conformer-transducer-es-1424-int8';
const NEMO_ES_CTC = 'sherpa-onnx-nemo-fast-conformer-ctc-es-1424-int8';
const GIGAAM_V2 = 'sherpa-onnx-nemo-ctc-giga-am-v2-russian-2025-04-19';
// No longer recommended. They stay in the catalogue for whoever uses them.
const ZIPFORMER_ZH_EN = 'sherpa-onnx-zipformer-zh-en-2023-11-22';
const ZIPFORMER_EN = 'sherpa-onnx-zipformer-en-2023-06-26';
const ZIPFORMER_KO = 'sherpa-onnx-zipformer-korean-2024-06-24';
const MOONSHINE_EN = 'sherpa-onnx-moonshine-tiny-en-int8';

/** Parakeet Ultra needs about 0.9 GB and more than that after long recordings.
 *  7 GiB as reported leaves a computer sold with 8 GB on the large side. */
const PARAKEET_NEEDS_MB = 7168;

const desktop = (
  lang: string, final: string, alternatives: readonly string[],
  more: Partial<Pick<ModelLanguageChoice, 'small' | 'replaces' | 'preview'>> = {},
): ModelLanguageChoice => ({
  lang, device: 'desktop', final, small: null, replaces: [], preview: null, ...more, alternatives, basis: 'measured',
});

export const MODEL_LANGUAGE_CHOICES: readonly ModelLanguageChoice[] = [
  desktop('zh', X_ASR, [SENSE_VOICE, ZIPFORMER_ZH_EN, WHISPER_TURBO], {
    replaces: [ZIPFORMER_ZH_EN],
    preview: X_ASR_PREVIEW,
  }),
  desktop('en', PARAKEET_ULTRA, [SENSE_VOICE, ZIPFORMER_ZH_EN, ZIPFORMER_EN, WHISPER_TURBO, CANARY, X_ASR, MOONSHINE_EN], {
    small: { below_mb: PARAKEET_NEEDS_MB, final: SENSE_VOICE, replaces: [ZIPFORMER_ZH_EN, ZIPFORMER_EN, MOONSHINE_EN] },
    replaces: [SENSE_VOICE, CANARY, X_ASR, ZIPFORMER_ZH_EN, ZIPFORMER_EN, MOONSHINE_EN],
    preview: X_ASR_PREVIEW,
  }),
  desktop('ja', SENSE_VOICE, ['sherpa-onnx-zipformer-ja-reazonspeech-2024-08-01', WHISPER_TURBO]),
  desktop('ko', SENSE_VOICE, [ZIPFORMER_KO, WHISPER_TURBO], { replaces: [ZIPFORMER_KO] }),
  desktop('fr', PARAKEET_ULTRA, [WHISPER_TURBO, CANARY], {
    small: { below_mb: PARAKEET_NEEDS_MB, final: CANARY, replaces: [] },
    preview: 'sherpa-onnx-streaming-zipformer-fr-2023-04-14',
  }),
  desktop('es', PARAKEET_ULTRA, [NEMO_ES, NEMO_ES_CTC, WHISPER_TURBO, CANARY], {
    small: { below_mb: PARAKEET_NEEDS_MB, final: NEMO_ES, replaces: [] },
    replaces: [CANARY, NEMO_ES_CTC],
  }),
  desktop('de', PARAKEET_ULTRA, [NEMO_DE, NEMO_DE_CTC, WHISPER_TURBO, CANARY], {
    small: { below_mb: PARAKEET_NEEDS_MB, final: NEMO_DE, replaces: [] },
    replaces: [CANARY, NEMO_DE_CTC],
  }),
  desktop('ru', 'sherpa-onnx-nemo-transducer-punct-giga-am-v3-russian-2025-12-16', [
    GIGAAM_V2, WHISPER_TURBO, 'sherpa-onnx-zipformer-ru-int8-2025-04-20',
  ], { preview: 'sherpa-onnx-streaming-zipformer-small-ru-vosk-int8-2025-08-16' }),
];

/** The row for one language on one kind of device, or null when nobody has
 *  decided it yet. `lang` is a bare code; callers strip the region. */
export function modelChoiceFor(
  lang: string,
  device: ChoiceDevice,
  choices: readonly ModelLanguageChoice[] = MODEL_LANGUAGE_CHOICES,
): ModelLanguageChoice | null {
  return choices.find((c) => c.lang === lang && c.device === device) ?? null;
}
