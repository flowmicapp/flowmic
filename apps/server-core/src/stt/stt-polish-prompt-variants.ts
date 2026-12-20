// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §6, the 2026-12-10 LLM-FALLBACK block
//     ("prompt per model": realtime polish only)
//   apps/server-core/src/stt/stt-polish-prompts.ts (the production templates whose
//     rule sentences the variants lift verbatim)
//
// THE ONE PLACE that answers "which realtime-polish prompt does this model get".
// Organize and translate do not consult it: both models get today's prompts there.
//
// Why a per-model prompt at all (measured 2026-12-10 from the production relay,
// card LLM-BAKEOFF-2): gemini-3.5-flash-lite given the production polish prompt
// returned most Chinese input unpunctuated and unchanged; given `lite-v1` (the
// same rule sentences in explicit steps, plus "always return the full text") it
// punctuated correctly. Every rule sentence below is taken VERBATIM from the
// production template by its rule number, so a reworded production rule reaches
// the variant too, and a renumbered one fails at load (and in
// test/llm-fallback-prompts.test.ts) instead of silently dropping a rule.
//
// 🔴 Consulted only while the fallback feature is active (stt-polish.ts passes
// the model only when a route exists). With the switch off every model,
// including a user's own Lite model, gets today's prompt: the "off = byte for
// byte today" promise of the fallback contract.

import type { PolishStrength } from '@flowmic/protocol';
import { polishSystemPrompt, polishSystemPromptWithScenario, withScenarioBlock } from './stt-polish-prompts';

export type PolishPromptVariant = 'production' | 'lite-v1';

interface FamilyRule { family: string; match: RegExp; variant: PolishPromptVariant }

/** Model family -> prompt variant. Anything unmatched gets `production`. */
export const POLISH_PROMPT_FAMILIES: readonly FamilyRule[] = [
  // Google's Lite fast tier, as named on its OpenAI-compatible endpoint
  // (`gemini-3.5-flash-lite`; the `models/` prefix is accepted there too).
  { family: 'gemini-flash-lite', match: /^(?:models\/)?gemini-[\w.-]*flash-lite(?:$|[-@:])/i, variant: 'lite-v1' },
];

export function polishPromptVariantFor(model: string | null): { family: string | null; variant: PolishPromptVariant } {
  if (model === null) return { family: null, variant: 'production' };
  const hit = POLISH_PROMPT_FAMILIES.find((r) => r.match.test(model.trim()));
  return hit ? { family: hit.family, variant: hit.variant } : { family: null, variant: 'production' };
}

/** "N) text" lines of a production template, keyed by N ("1a", "3", ...). */
function ruleMap(prompt: string): Record<string, string> {
  const m: Record<string, string> = {};
  for (const line of prompt.split('\n')) {
    const r = /^(\d+[a-z]?)\) (.*)$/.exec(line);
    if (r) m[r[1] as string] = r[2] as string;
  }
  return m;
}

function need(rules: Record<string, string>, key: string, shape: RegExp): string {
  const t = rules[key];
  if (t === undefined || !shape.test(t)) throw new Error(`polish prompt variant: production rule ${key} changed shape (${shape})`);
  return t;
}

const PUNCT_STEP = 'Punctuation. Speech-to-text output often has missing or wrong punctuation. Add the sentence punctuation a careful writer of that language would use: a sentence-ending mark at the end of every sentence (。？！ in Chinese and Japanese; . ? ! in the other languages) and commas where a reader needs a pause (，、 in Chinese and Japanese; , elsewhere). A transcript that lacks the sentence punctuation its language needs is NOT already correct.';
const WORD_STEP = 'Mis-recognized words. Fix typos, dropped characters and homophone mis-recognitions: replace a word only when it is clearly a wrong word that sounds like the intended one. When you are not sure what was meant, keep the word as it is.';
const KEEP_LANGUAGE = '- Keep the language of the transcript. A transcript that mixes languages stays mixed.';

function liteV1Strict(lineBreaks: boolean): string {
  const S = ruleMap(polishSystemPrompt('strict', lineBreaks));
  return [
    'You correct a speech-to-text transcript. The user message is the transcript. Always return the FULL transcript, corrected.',
    '',
    'Do these steps every time:',
    `STEP 1. ${PUNCT_STEP}`,
    `STEP 2. ${WORD_STEP}`,
    `STEP 3. ${need(S, '4', /letter\/digit entities/)}`,
    `STEP 4. ${need(S, '1a', /dictates punctuation/)}`,
    '',
    'Hard limits that override every step:',
    `- ${need(S, '2', /Preserve the original meaning/)} Keep fillers and repeated words in this mode.`,
    `- ${need(S, '3', /Never reorder/)}`,
    KEEP_LANGUAGE,
    `- ${need(S, '7', /^DATA BOUNDARY/)}`,
    '',
    `${need(S, '5', /^Output the corrected text only/)} If nothing needed to change, output the transcript unchanged.`,
  ].join('\n');
}

function liteV1Smooth(lineBreaks: boolean): string {
  const M = ruleMap(polishSystemPrompt('smooth', lineBreaks));
  return [
    'You correct and lightly smooth a speech-to-text transcript. The user message is the transcript. Always return the FULL transcript, corrected and smoothed.',
    '',
    'Do these steps every time:',
    `STEP 1. ${PUNCT_STEP}`,
    `STEP 2. ${WORD_STEP}`,
    `STEP 3. ${need(M, '2', /Remove fillers/)}`,
    `STEP 4. ${need(M, '5', /letter\/digit entities/)}`,
    `STEP 5. ${need(M, '1a', /dictates punctuation/)}`,
    '',
    'Hard limits that override every step:',
    `- ${need(M, '3', /Preserve the meaning/)}`,
    `- ${need(M, '3a', /form of address/)}`,
    `- ${need(M, '4', /Never reorder/)}`,
    KEEP_LANGUAGE,
    `- ${need(M, '8', /^DATA BOUNDARY/)}`,
    '',
    `${need(M, '6', /^Output the corrected text only/)} If nothing needed to change, output the transcript unchanged.`,
  ].join('\n');
}

// Built once at load: a production template that no longer has the rules the
// variant lifts fails the relay's start, loudly, rather than at someone's sentence.
const LITE_V1: Readonly<Record<string, string>> = {
  'strict:0': liteV1Strict(false),
  'strict:1': liteV1Strict(true),
  'smooth:0': liteV1Smooth(false),
  'smooth:1': liteV1Smooth(true),
};

/**
 * The realtime-polish task prompt for `model` (null = no per-model choice, i.e.
 * the fallback feature is off). `production` returns exactly what
 * polishSystemPromptWithScenario returns.
 */
export function polishTaskPromptFor(model: string | null, strength: PolishStrength, scenarioBlock: string, lineBreaks: boolean): string {
  const { variant } = polishPromptVariantFor(model);
  if (variant === 'production') return polishSystemPromptWithScenario(strength, scenarioBlock, lineBreaks);
  return withScenarioBlock(LITE_V1[`${strength}:${lineBreaks ? 1 : 0}`] as string, scenarioBlock);
}
