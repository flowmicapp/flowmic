import { log } from '../log';
import { checkOriginalBounds } from '../stt/stt-polish-guard-bounds';
import { checkMeaningPreservedV2 } from '../stt/stt-polish-guard-v2';
import { baseLanguage, tcorr } from './utterance-timing';
import { closedClassDeltas } from '../stt/stt-polish-guard-deltas';
import type { GuardResult } from '../stt/stt-polish-guard';
interface PolishDeps { utteranceId?: string; language?: string; strength?: 'strict' | 'smooth'; protectedTerms?: readonly string[] }
import type { SelectedLlmConfig } from '../compose/llm-config';

export function guardFamily(reason?: string): string {
  if (reason?.startsWith('closed-class-drift:')) return 'closed_class';
  if (reason?.startsWith('dict-term-drift:')) return 'dict';
  if (reason?.startsWith('language-drift:')) return 'language';
  return ({ 'edit-distance-exceeded': 'edit', 'length-ratio-exceeded': 'length',
    'han-count-exceeded': 'han', 'open-class-delta-exceeded': 'open_class',
    'too-long': 'too_long', 'answer-too-long': 'too_long' } as Record<string, string>)[reason ?? ''] ?? 'none';
}

/** Second passes still to run. Each entry holds the text of one recording for as
 *  long as it waits, so the number is bounded and an entry leaves before the next
 *  one is scheduled. */
const waiting: (() => void)[] = [];
const MAX_WAITING = 50;

/** Writes one `stt.polish.guard` line after the result has been delivered.
 *
 *  An immediate runs after the final's promise continuation (including its emit),
 *  and it only logs: it cannot emit or reorder protocol frames.
 *
 *  ONE PER TURN OF THE EVENT LOOP (NR-371): the line measures the two texts again,
 *  and immediates queued together all run in the same turn. Ten recordings ending
 *  at once made everybody else's text wait for ten passes; now sockets are served
 *  between two of them. The checks themselves are not repeated (NR-468): the line
 *  takes over the live verdict. */
export function logPolishGuard(raw: string, polished: string, guard: GuardResult, deps: PolishDeps): void {
  try {
    if (waiting.length >= MAX_WAITING) {
      setImmediate(() => observe(() => recordPolishGuard('', '', guard, deps, true)));
      return;
    }
    if (waiting.length === 0) setImmediate(runNext);
    waiting.push(() => recordPolishGuard(raw, polished, guard, deps));
  } catch { /* Scheduling is also optional telemetry, never a polish failure. */ }
}

function runNext(): void {
  const record = waiting[0];
  if (record) observe(record);
  waiting.shift();
  if (waiting.length === 0) return;
  try { setImmediate(runNext); } catch { waiting.length = 0; }
}

function observe(record: () => void): void {
  try { record(); } catch { /* All observation failures, including metrics and logger, are isolated. */ }
}

/** `busy`: too many were waiting, so the text was not kept and nothing that needs
 *  it is measured; the verdict and what else the caller already knew still are. */
function recordPolishGuard(raw: string, polished: string, guard: GuardResult, deps: PolishDeps, busy = false): void {
  const skipped = busy || Math.max(raw.length, polished.length) > 1500;
  const m = guard.metrics ?? (skipped ? undefined : checkOriginalBounds(raw, polished, {
    ...(deps.strength ? { strength: deps.strength } : {}),
    ...(deps.protectedTerms ? { declaredTerms: deps.protectedTerms } : {}),
  }).metrics);
  // Record only. Dictionary refusal remains decisive in both reported verdicts.
  let shadow: ReturnType<typeof checkMeaningPreservedV2> | null = null;
  // The live verdict is handed over, so the checks run once per answer (NR-468). A
  // dictionary refusal was made before the checks ran: only then they run here.
  const decided = guardFamily(guard.reason) === 'dict' ? undefined : guard;
  try {
    if (!skipped) shadow = checkMeaningPreservedV2(raw, polished, { ...(deps.strength ? { strength: deps.strength } : {}), ...(deps.protectedTerms ? { declaredTerms: deps.protectedTerms } : {}), ...(deps.language ? { language: deps.language } : {}) }, decided);
    if (shadow && guardFamily(guard.reason) === 'dict') shadow = { ...shadow, ok: false, reason: 'dict-term-drift:' };
  } catch { /* Observation failure must not change a live decision. Null means unmeasured. */ }
  log.info('stt.polish.guard', {
    tcorr: tcorr(deps.utteranceId), verdict: guard.ok ? 'ok' : 'reject', family: guardFamily(guard.reason),
    ...(skipped ? { first_category: null, d_numeral: null, d_digit: null, d_modal: null, d_negation: null, d_quantifier: null } : closedClassDeltas(raw, polished)), distance: m?.distance ?? null, edit_bound: m?.editBound ?? null,
    length_ratio: m?.lengthRatio ?? null, open_class_delta: m?.openClassDelta ?? null,
    open_class_k: m?.openClassK ?? null, strength: deps.strength ?? 'strict', lang: baseLanguage(deps.language),
    v2_verdict: shadow === null ? null : shadow.ok ? 'ok' : 'reject', v2_family: busy ? 'skipped_busy' : skipped ? 'skipped_len' : shadow === null ? null : guardFamily(shadow.reason),
    v2_explained: shadow?.explained ?? null,
    // NR-245: accepted against a reading with an explicit self-correction
    // applied (smooth only). A boolean, never text.
    self_correction: guard.selfCorrection === true,
  });
}

export function modelFields(selected: SelectedLlmConfig): { llm_source: 'managed' | 'user' | 'seed'; model: string } {
  const source = selected.source === 'managed-default' ? 'managed' : selected.source;
  return { llm_source: source, model: source === 'managed' ? selected.cfg.model : 'byok' };
}
