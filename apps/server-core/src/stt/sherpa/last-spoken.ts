// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ⑥ (LANG-MATCH)
//
// Which language the built-in engine was last ASKED to recognise. The phone
// sends it with every recording and, until this existed, the desktop never
// learned it: the settings card could only offer a model for the computer's own
// system language.
//
// Memory only. It says what somebody just did, and a value from last month
// would answer a different question. (Which model to load at the next start IS
// a question about an earlier day; stt/local-warmup.ts listens here and keeps
// its own small file.) Written by `makeSttOrchestratorFactory`,
// once per recording and BEFORE any engine is built, because a language we had
// to refuse is the one the desktop most needs to hear about. NOT written by the
// engine factory: the settings page's "test connection" builds an engine for
// every routing row, and nobody spoke those languages.

import { baseLang, CATALOG_SPOKEN_LANGS } from './model-catalog';

let last: string | null = null;
let listener: ((lang: string) => void) | null = null;

/** One listener, set by stt/local-warmup.ts; null removes it. */
export function onLocalSpokenLanguage(fn: ((lang: string) => void) | null): void {
  listener = fn;
}

/** Records `language` if it names one of the languages the card can show.
 *  A wildcard ('auto', '*') names none and leaves the previous answer. */
export function noteLocalSpokenLanguage(language: string): void {
  const base = baseLang(language);
  if (!CATALOG_SPOKEN_LANGS.includes(base)) return;
  last = base;
  listener?.(base);
}

export function lastLocalSpokenLanguage(): string | null {
  return last;
}

/** Test seam: module state must not leak from one case into the next. */
export function resetLocalSpokenLanguage(): void {
  last = null;
}
