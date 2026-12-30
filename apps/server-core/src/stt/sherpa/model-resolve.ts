// SPEC-REF:
//   docs/archive/strategy/2026-08-22-per-language-stt-model-catalog-task.md (LM-CAT)
//     §6 (spoken language → the ready model, one value one question)
//   CLAUDE.md red line: 绝不许串号 in model form — task §3-3: a language the
//     user never downloaded a model for must REFUSE, never silently borrow a
//     model downloaded for another language that cannot recognise it.
//
// The ladder (LM-CAT §6 as changed by 06 §3.1 ②, LANG-MATCH 2026-12-28):
//   1. the model the user EXPLICITLY SELECTED for this language, if ready;
//   2. otherwise the language's row in model-language-choice.ts: `final`, then
//      its `alternatives` in order; on a computer with little memory the row's
//      `small.final` goes first and `final` last. A language with NO row there keeps the
//      older rule, any model claiming it in tier order;
//   3. otherwise: nothing (the caller throws the loud STT_CONFIG_MISSING).
//
// Preview packs are in none of these: they never write the transcript.
//
// "Ready" is the controller's verdict (integrity-verified files, no download
// in flight) — the stat-keyed memo makes the repeated
// per-utterance asks cheap.

import { totalmem } from 'node:os';
import {
  baseLang, CATALOG_SPOKEN_LANGS, isPreviewModel, isWildcardLang, MODEL_CATALOG,
  sherpaModelCanRecognize, worksHere, type CatalogModel, type CatalogTier,
} from './model-catalog';
import { MODEL_LANGUAGE_CHOICES, modelChoiceFor, type ModelLanguageChoice } from './model-language-choice';
import { getModelController } from './model-downloader';
import { resolveModelDir } from './model-manifest';
import { readModelSelection } from './model-selection';

export interface ResolvedModel {
  row: CatalogModel;
  dir: string;
}

const TIER_ORDER: readonly CatalogTier[] = ['recommended', 'multilingual', 'lite'];

/** Test seam: a synthetic catalog/selection/choice table. Production passes
 *  none of them — the real catalog rows carry pinned sizes/hashes, so a suite
 *  exercising the LADDER would otherwise have to stage gigabytes of correct
 *  bytes per case. A synthetic catalog without `choices` has no choice rows. */
export interface ResolveSeams {
  catalog?: readonly CatalogModel[];
  selection?: Record<string, string>;
  choices?: readonly ModelLanguageChoice[];
  /** MiB of memory this computer has. */
  memoryMb?: number;
}

/** 0 = it could not be read, and every "less than" then says yes: too small a
 *  model works everywhere, too large a one may not. */
export function computerMemoryMb(read: () => number = totalmem): number {
  try {
    const mb = Math.floor(read() / (1024 * 1024));
    return Number.isFinite(mb) && mb > 0 ? mb : 0;
  } catch {
    return 0;
  }
}

function hasLittleMemory(choice: ModelLanguageChoice, memoryMb: number): boolean {
  return choice.small !== null && !(memoryMb >= choice.small.below_mb);
}

/** One language's models in the order we would use them, the user's pick aside. */
function automaticOrder(choice: ModelLanguageChoice, memoryMb: number): readonly string[] {
  const final = choice.final === null ? [] : [choice.final];
  return hasLittleMemory(choice, memoryMb)
    ? [choice.small!.final, ...choice.alternatives, ...final]
    : [...final, ...choice.alternatives];
}

/** Which models may serve `language`, best first. Preview packs, and packs that
 *  do not work on this system, are excluded whatever the selection or the table
 *  says. */
export function candidateRowsForLanguage(
  language: string,
  selection: Record<string, string>,
  catalog: readonly CatalogModel[] = MODEL_CATALOG,
  choices: readonly ModelLanguageChoice[] = catalog === MODEL_CATALOG ? MODEL_LANGUAGE_CHOICES : [],
  memoryMb: number = computerMemoryMb(),
): CatalogModel[] {
  const rowsById = (ids: readonly string[]): CatalogModel[] =>
    ids.map((id) => catalog.find((m) => m.model_id === id)).filter((m): m is CatalogModel => m !== undefined);
  if (isWildcardLang(language)) {
    // No language named ⇒ any model may serve. Selected rows first
    // (they are the user's stated preferences), then catalog order — which
    // deliberately starts with SenseVoice, preserving the pre-LM-CAT auto
    // behaviour on machines that downloaded it.
    const selected = [...new Set(Object.values(selection))];
    const rest = catalog.filter((m) => !selected.includes(m.model_id));
    return [...rowsById(selected), ...rest].filter((m) => !isPreviewModel(m) && worksHere(m));
  }
  const base = baseLang(language);
  const choice = modelChoiceFor(base, 'desktop', choices);
  const automatic = choice === null
    ? [...catalog].sort((a, b) => TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier))
    : rowsById(automaticOrder(choice, memoryMb));
  const picked = selection[base];
  // The claim check runs over EVERYTHING, the user's pick and the table
  // included: a wrong row in either must produce a refusal, never text that a
  // model of another language made up.
  return [...new Set([...(picked === undefined ? [] : rowsById([picked])), ...automatic])]
    .filter((m) => !isPreviewModel(m) && worksHere(m) && sherpaModelCanRecognize(base, m));
}

/**
 * Can the built-in engine serve this language at all, downloaded or not? The
 * engine factory's synchronous gate. "No" is STT_LANGUAGE_UNSUPPORTED; "yes,
 * but nothing is downloaded" is answered at open() with STT_CONFIG_MISSING.
 * The two have different next steps for the user, so they stay two questions.
 */
export function localEngineCanServe(
  language: string,
  env: NodeJS.ProcessEnv = process.env,
  seams: ResolveSeams = {},
): boolean {
  if (isWildcardLang(language)) return true;
  const selection = seams.selection ?? readModelSelection(env);
  return candidateRowsForLanguage(language, selection, seams.catalog, seams.choices, seams.memoryMb).length > 0;
}

/** Directories whose files are right and which did not load in this run of the
 *  service (06 §3.1 ②). In memory only: after a restart they get a new chance. */
const DID_NOT_LOAD = new Set<string>();
export function noteModelDidNotLoad(dir: string): void { DID_NOT_LOAD.add(dir); }
/** It loaded, was downloaded anew, or the user asked for it by hand. */
export function noteModelLoaded(dir: string): void { DID_NOT_LOAD.delete(dir); }

/**
 * The first candidate that is actually ready on disk, or null. One that did not
 * load comes after all others, and `except` leaves out what the caller has just
 * tried. Sequential on
 * purpose: readiness is a (memoised) SHA-256 in the worst case, and asking
 * candidates in preference order means the common case — the selected model
 * is ready — costs exactly one memo hit.
 */
export async function resolveReadyModelForLanguage(
  language: string,
  env: NodeJS.ProcessEnv = process.env,
  seams: ResolveSeams = {},
  except: ReadonlySet<string> = new Set(),
): Promise<ResolvedModel | null> {
  const selection = seams.selection ?? readModelSelection(env);
  let last: ResolvedModel | null = null;
  for (const row of candidateRowsForLanguage(language, selection, seams.catalog, seams.choices, seams.memoryMb)) {
    const dir = resolveModelDir(row.model_id, env);
    if (except.has(dir) || !(await getModelController(row, env).isReady())) continue;
    if (!DID_NOT_LOAD.has(dir)) return { row, dir };
    last ??= { row, dir };
  }
  return last;
}

/** The model we would use for `language` if the user had picked none and every
 *  model were downloaded: with an empty selection, the first candidate. */
export function recommendedModelId(language: string, seams: ResolveSeams = {}): string | null {
  return candidateRowsForLanguage(language, {}, seams.catalog, seams.choices, seams.memoryMb)[0]?.model_id ?? null;
}

/**
 * Is replacing `opens` with what we recommend worth another download? Data, from
 * the choice row (`replaces`), because "a little better" is not a reason to ask
 * somebody whose dictation works.
 */
function worthReplacing(lang: string, opens: string | null, recommended: string | null, seams: ResolveSeams): boolean {
  if (opens === null || recommended === null || opens === recommended) return false;
  const choices = seams.choices ?? (seams.catalog === undefined || seams.catalog === MODEL_CATALOG ? MODEL_LANGUAGE_CHOICES : []);
  const choice = modelChoiceFor(lang, 'desktop', choices);
  if (choice === null) return false;
  const small = hasLittleMemory(choice, seams.memoryMb ?? computerMemoryMb());
  return (small ? choice.small!.replaces : choice.replaces).includes(opens);
}

/** The ready preview pack for `language`, or null: most languages have none, and
 *  where there is one the user may not have downloaded it (06 §3.1 ⑦). */
export async function resolveReadyPreviewForLanguage(
  language: string,
  env: NodeJS.ProcessEnv = process.env,
  seams: ResolveSeams = {},
): Promise<ResolvedModel | null> {
  const id = modelChoiceFor(baseLang(language), 'desktop', seams.choices)?.preview;
  const row = (seams.catalog ?? MODEL_CATALOG).find((m) => m.model_id === id);
  if (row === undefined || !worksHere(row) || !(await getModelController(row, env).isReady())) return null;
  return { row, dir: resolveModelDir(row.model_id, env) };
}

/** One language's verdict, for the settings card (06 §3.1 ⑥). */
export interface LanguageModelVerdict {
  /** What we would use if it were downloaded. Null = no model is good enough. */
  recommended: string | null;
  /** What opens if this language is spoken now. Null = nothing does. */
  opens: string | null;
  /** Suggest `recommended` to somebody who has `opens`? */
  worth_replacing: boolean;
}

/** The verdict key for "no language named" (the routing table's `*` row). */
export const ANY_LANGUAGE = '*';

/**
 * The verdict for every language the card lists plus {@link ANY_LANGUAGE}, out
 * of the SAME functions the engine opens with. This is what lets the desktop render "recommended" and
 * "in use" without a copy of the ladder.
 */
export async function languageModelVerdicts(
  env: NodeJS.ProcessEnv = process.env,
  seams: ResolveSeams = {},
): Promise<Record<string, LanguageModelVerdict>> {
  const out: Record<string, LanguageModelVerdict> = {};
  for (const lang of [...CATALOG_SPOKEN_LANGS, ANY_LANGUAGE]) {
    const ready = await resolveReadyModelForLanguage(lang, env, seams);
    const opens = ready?.row.model_id ?? null;
    const recommended = recommendedModelId(lang, seams);
    // Suggesting a model that is here and does not load helps nobody.
    const stuck = recommended !== null && DID_NOT_LOAD.has(resolveModelDir(recommended, env));
    out[lang] = { recommended, opens, worth_replacing: !stuck && worthReplacing(lang, opens, recommended, seams) };
  }
  return out;
}
