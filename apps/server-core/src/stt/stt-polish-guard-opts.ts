// Options for `checkMeaningPreserved`, separated from stt-polish-guard.ts so
// stt-polish-guard-termunits.ts can import `GuardOpts` without a cycle.

import type { PolishStrength } from '@flowmic/protocol';
import type { AppCategory } from '../compose/app-category';
import type { DeclaredTermForms } from './declared-forms';

export interface GuardOpts {
  /** Card C8. Absent ⇒ `strict` ⇒ the verbatim legacy calibration, so every
   *  existing caller and every ported vector is unaffected by the parameter's
   *  existence. */
  strength?: PolishStrength;
  /**
   * The terms the USER declared (scenario card + dictionary packs + personal
   * dictionary). An edit that introduces one of these does not count against the
   * §3.1 cardinality budget.
   *
   * 🔴 WHY THIS EXISTS — measured 2026-08-24 against the production DeepSeek
   * line (report: .local/pipeline-probe/polish-context-eval.json). With the
   * scenario block carrying the user's own term list, the model answered
   * 「这批数据都存在洛克斯托里面」 with 「…存在Rockstore里面」 — exactly the
   * correction the whole terminology feature exists to produce — AND THE GUARD
   * THREW IT AWAY as `edit-distance-exceeded`. It had to: four Han characters
   * became nine Latin ones, which IS a large character-level edit. The same run
   * refused 「打开FlowMic…」 as `length-ratio-exceeded`.
   *
   * So the budget was not wrong about the DISTANCE, it was wrong about what the
   * distance MEANT. Substituting a span with a term the user themselves typed
   * into their settings is the intended behaviour; counting it as drift makes
   * the guard refuse the product's differentiator, and refusing correct work is
   * how a guard gets loosened until it never fires (this file's own history).
   *
   * ⚠️ DELIBERATELY NOT A WIDER BOUND. The measured calibration above does not
   * move by a single digit — a blanket loosening would buy this case by paying
   * for every other case too. The allowance is capped by the declared terms'
   * OWN LENGTHS and applies only to terms present in the output and absent from
   * the input, so a model cannot use it to smuggle content: the most it can add
   * for free is the words the user already asked for.
   *
   * ⚠️ §3.2 (closed-class multiset) is NOT touched by this and must never be. A
   * declared term cannot license a negation flip.
   *
   * 🔴 R1 (Solo round, 2026-12-16) narrowed the above: the allowance, the
   * one-token count and the content excuse now go ONLY to a declared-term unit
   * (the one input stretch the term replaced, when it sounds like the term or
   * is one of its declared wrong forms; stt-polish-guard-termunits.ts). A
   * declared term anywhere else buys nothing: "the term's own length" was
   * enough to accept real -> Unreal, descend -> Ascend and a term inserted
   * where nothing was said. A unit is allowed its own edit, and its growth
   * (term minus what it replaced) on the length ratio.
   */
  declaredTerms?: readonly string[];
  /** Card R2: each term's declared wrong forms — `aliases` (always replaced)
   *  and `heardAs` (hints) — from stt/declared-forms.ts. Read by card R1's
   *  declared-term units (stt-polish-guard-termunits.ts): a term written over
   *  one of them is a unit even when the two do not sound alike (a heard-as
   *  hint only when it is not an ordinary word). Absent ⇒ sound-alike only. */
  declaredForms?: readonly DeclaredTermForms[];
  /**
   * NR-245: the target PC's focused-app category, snapshotted at audio:start
   * (engine/stt-factory.ts appCategoryFor). 'coding' adds the coding default
   * list (coding-terms.ts) to the KNOWN terms the content check and the
   * open-class count accept as replacements. Absent ⇒ declared terms only.
   */
  appCategory?: AppCategory;
  /**
   * ML-1: the session's spoken language (PolishDeps.language). Turns on the
   * per-language rules (stt-polish-guard-ml.ts) and the language-drift
   * refusal (stt-polish-guard-lang.ts). Absent or unknown ⇒ both are silent
   * and the verdict is exactly what it was without this field.
   */
  language?: string;
  /**
   * ML-2: may the output carry line breaks the input did not? `false` when the
   * utterance is typed into a PC (delivery 'inject', PolishDeps.lineBreaks): the desktop types a line
   * break as Enter (desktop inject/sendinput.rs NL-1), and Enter sends in a
   * chat box. Absent ⇒ no opinion (callers with no delivery, e.g. fixtures).
   */
  lineBreaks?: boolean;
}
