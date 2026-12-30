// LANG-MATCH — the ONE line the local-model card says about the language on
// screen: whether we have something to suggest for it, and what.
//
// SPEC-REF: docs/rebuild/07-DESKTOP-SPEC.md §8 (本地识别：模型跟着说的语言走),
//   docs/rebuild/06-STT-ENGINE-LAYER.md §3.1.
//
// Three rules live here so that no screen can answer them differently:
//   · nothing is ever downloaded by this decision; it only picks the words that
//     stand next to a button;
//   · a model that works for the user is only questioned when the server says
//     ours is worth the change, and never twice: once they
//     say "keep it", the same suggestion for the same language is gone. A NEW
//     suggestion is a new fact and may be said once more;
//   · "we have no good model" is an answer with its own sentence, not a missing
//     download button.

import { ref } from 'vue';
import type { DismissalKv } from './llm-setup-card';
import { localKv } from './storage';
import {
  baseSpokenLang, namesNoLanguage, readyPackForLang, recommendedPackForLang, snapshotForModel, verdictFor,
  type CatalogEntry, type ModelsStatus,
} from './model-status';

export type ModelOffer =
  /** Nothing opens for this language; `pack` would. */
  | { kind: 'missing'; pack: CatalogEntry }
  /** Something opens, and we suggest `pack` instead. `installed` decides whether
   *  the button downloads or only switches. */
  | { kind: 'better'; pack: CatalogEntry; installed: boolean }
  /** No model of ours is good enough, and nothing opens. */
  | { kind: 'no-model' };

/** `<lang>:<model id>` per line. Never travels the wire. */
export const K_MODEL_OFFER_DECLINED = 'flowmic.ui.stt.modelOffer.declined';

function readDeclined(kv: DismissalKv): string[] {
  try {
    return (kv.get(K_MODEL_OFFER_DECLINED) ?? '').split('\n').filter((x) => x !== '');
  } catch {
    return [];
  }
}

const declined = ref<string[]>(readDeclined(localKv));

/** Test seam, and the reset path: adopt what `kv` holds. */
export function hydrateDeclinedModelOffers(kv: DismissalKv): void {
  declined.value = readDeclined(kv);
}

/** "Keep the current model": this suggestion, for this language, is settled. */
export function declineModelOffer(language: string, modelId: string, kv: DismissalKv = localKv): void {
  const key = `${baseSpokenLang(language)}:${modelId}`;
  if (declined.value.includes(key)) return;
  const next = [...declined.value, key];
  kv.set(K_MODEL_OFFER_DECLINED, next.join('\n'));
  declined.value = next;
}

/** What to say for `language`, or `null` for nothing. Reactive: it reads the
 *  declined list, so a `computed` around it follows the button. */
export function modelOfferFor(status: ModelsStatus | null, language: string): ModelOffer | null {
  const verdict = verdictFor(status, language);
  if (verdict === null) return null; // we were not told, so we claim nothing
  // The fallback row is about no one language, so there is nothing to suggest.
  if (namesNoLanguage(language)) return null;
  const pack = recommendedPackForLang(status, language);
  const opens = readyPackForLang(status, language);
  if (pack === null) return opens === null ? { kind: 'no-model' } : null;
  if (opens?.model_id === pack.model_id) return null;
  const state = snapshotForModel(status, pack.model_id)?.state;
  // Its row is already showing the progress and the cancel button.
  if (state === 'downloading') return null;
  if (opens === null) return { kind: 'missing', pack };
  // Which working models are worth replacing is the server's table, not ours.
  if (!verdict.worth_replacing) return null;
  if (declined.value.includes(`${baseSpokenLang(language)}:${pack.model_id}`)) return null;
  return { kind: 'better', pack, installed: state === 'ready' };
}
