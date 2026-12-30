// SPEC-REF:
//   docs/archive/strategy/2026-08-22-per-language-stt-model-catalog-task.md (LM-CAT)
//     §5 (typed loading; a streaming row must fail LOUD AND NAMED here, never be
//     fed to an OfflineRecognizer)
//   CLAUDE.md red line: no silent failure
//
// The ONE place a catalog row becomes a sherpa-onnx-node OfflineRecognizer
// config. `sherpa-local.ts` used to inline a senseVoice-only config; that
// inline is gone and this switch is the only writer. The field names below
// are sherpa-onnx-node 1.13.4's OfflineModelConfig (read from the installed
// package's types.js, 2026-08-22): transducer{encoder,decoder,joiner} /
// nemoCtc{model} / canary{encoder,decoder,srcLang,tgtLang,usePnc} /
// whisper{encoder,decoder,language,task} / moonshine{preprocessor,encoder,
// uncachedDecoder,cachedDecoder} / senseVoice{model,language,
// useInverseTextNormalization}.

import { join } from 'node:path';
import {
  baseLang, isWildcardLang,
  type CatalogModel, type ModelFileRole,
} from './model-catalog';

/** Thrown when a preview pack is asked to write a transcript. A NAMED type: it
 *  means one of our own tables is wrong, which wants a different fix than
 *  broken model files do. */
export class PreviewModelAsFinalError extends Error {
  constructor(readonly modelId: string) {
    super(`'${modelId}' is a preview pack; it cannot be opened as the model that writes the transcript`);
    this.name = 'PreviewModelAsFinalError';
  }
}

/** A required role missing from a row is a CATALOG bug, not a user problem —
 *  named so the test suite can pin that the message blames the right party. */
export class CatalogRoleMissingError extends Error {
  constructor(modelId: string, role: ModelFileRole) {
    super(`catalog row '${modelId}' declares no file with role '${role}' — the catalog row is wrong, not your download`);
    this.name = 'CatalogRoleMissingError';
  }
}

function fileByRole(model: CatalogModel, role: ModelFileRole, dir: string): string {
  const f = model.files.find((x) => x.role === role);
  if (!f) throw new CatalogRoleMissingError(model.model_id, role);
  return join(dir, f.path);
}

/**
 * Build the `modelConfig` half of an OfflineRecognizer config for one catalog
 * row installed in `dir`.
 *
 * `language` matters to two kinds only:
 *   · whisper — a concrete tag pins decoding to that language; a wildcard
 *     leaves '' and Whisper detects. (Its `language` is part of the model
 *     config, which is why sherpa-local's recognizer cache key carries the
 *     language facet for these kinds.)
 *   · canary — srcLang/tgtLang are REQUIRED and there is no auto: a wildcard
 *     request falls back to 'en', which is a documented limitation of the
 *     pack, not a guess dressed as a detection.
 */
export function offlineModelConfigFor(
  model: CatalogModel,
  dir: string,
  language: string,
  numThreads: number,
): Record<string, unknown> {
  if (model.loader === 'streaming-transducer') throw new PreviewModelAsFinalError(model.model_id);
  const common = {
    tokens: fileByRole(model, 'tokens', dir),
    numThreads,
    provider: 'cpu',
    debug: 0,
  };
  const kind = model.loader;
  switch (kind) {
    case 'senseVoice':
      return {
        senseVoice: {
          model: fileByRole(model, 'model', dir),
          useInverseTextNormalization: 1,
          language: 'auto',
        },
        ...common,
      };
    case 'whisper':
      return {
        whisper: {
          encoder: fileByRole(model, 'encoder', dir),
          decoder: fileByRole(model, 'decoder', dir),
          language: isWildcardLang(language) ? '' : baseLang(language),
          task: 'transcribe',
        },
        ...common,
      };
    case 'offline-transducer':
    case 'nemo-transducer':
      return {
        transducer: {
          encoder: fileByRole(model, 'encoder', dir),
          decoder: fileByRole(model, 'decoder', dir),
          joiner: fileByRole(model, 'joiner', dir),
        },
        ...common,
      };
    case 'nemo-ctc':
      return { nemoCtc: { model: fileByRole(model, 'model', dir) }, ...common };
    case 'canary': {
      const lang = isWildcardLang(language) ? 'en' : baseLang(language);
      return {
        canary: {
          encoder: fileByRole(model, 'encoder', dir),
          decoder: fileByRole(model, 'decoder', dir),
          srcLang: lang,
          tgtLang: lang,
          usePnc: 1,
        },
        ...common,
      };
    }
    case 'moonshine':
      return {
        moonshine: {
          preprocessor: fileByRole(model, 'preprocessor', dir),
          encoder: fileByRole(model, 'encoder', dir),
          uncachedDecoder: fileByRole(model, 'uncached-decoder', dir),
          cachedDecoder: fileByRole(model, 'cached-decoder', dir),
        },
        ...common,
      };
    // 'streaming-transducer' has no arm: the refusal at the top of the
    // function already narrowed it away, and the compiler enforces that.
    default: {
      // Exhaustiveness: a ninth LoaderKind without an arm here fails to
      // compile, which is the whole reason the union is closed.
      const _exhaustive: never = kind;
      throw new Error(`unknown loader kind: ${String(_exhaustive)}`);
    }
  }
}

/** The whole OnlineRecognizer config of a preview pack. One thread: more of them
 *  only take the processor away from the model that writes the transcript. */
export function previewRecognizerConfigFor(model: CatalogModel, dir: string): Record<string, unknown> {
  return {
    featConfig: { sampleRate: 16_000, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: fileByRole(model, 'encoder', dir),
        decoder: fileByRole(model, 'decoder', dir),
        joiner: fileByRole(model, 'joiner', dir),
      },
      tokens: fileByRole(model, 'tokens', dir),
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
    },
    decodingMethod: 'greedy_search',
    // The orchestrator decides where a line ends; the preview only shows text.
    enableEndpoint: false,
  };
}

/** Do the two kinds whose config embeds the language need a per-language
 *  recognizer instance? Read by sherpa-local's cache key. */
export function loaderConfigEmbedsLanguage(model: CatalogModel): boolean {
  return model.loader === 'whisper' || model.loader === 'canary';
}

/**
 * 🔴 card NR-60 — Whisper's encoder takes a FIXED 30-second mel window, so a
 * whisper recognizer decodes the first 30 s of whatever wave it is given and
 * throws the rest away. sherpa-onnx says so itself:
 *
 *   Only waves less than 30 seconds are supported. We process only the first
 *   30 seconds and discard the remaining data
 *
 * — a literal in `sherpa-onnx-c-api.dll` 1.13.4 (measured 2026-09-16 on
 * dev-pc-a; the ONLY audio-length limit string in that binary, which is the
 * evidence for the `undefined` every other arm returns). Not raisable:
 * `OfflineWhisperModelConfig` is `{encoder, decoder, language, task,
 * tailPaddings}` and `tailPaddings` pads a short wave rather than extending the
 * window.
 *
 * Keyed on the LOADER KIND, not on `model_id`: it is a property of Whisper's
 * architecture, so a second whisper row added to the catalog tomorrow inherits
 * it without anyone remembering to.
 *
 * ⚠️ `undefined` means UNMEASURED, not unlimited — see `SttEngine.maxDecodeAudioMs`.
 * The other kinds are here because nothing in that binary limits them, not
 * because someone fed each of them a 60-second wave and watched.
 */
export const WHISPER_MAX_DECODE_AUDIO_MS = 30_000;

export function maxDecodeAudioMsFor(model: CatalogModel): number | undefined {
  return model.loader === 'whisper' ? WHISPER_MAX_DECODE_AUDIO_MS : undefined;
}
