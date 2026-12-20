// SPEC-REF:
//   docs/rebuild/04-PROTOCOL-SPEC.md §3.3-d (`heard_as`, card R2, 2026-12-16)
//
// The declared wrong forms of each vocabulary term, handed to the polish check
// (PolishDeps.declaredForms → GuardOpts.declaredForms). Two kinds, kept apart
// because they are two tiers: `aliases` are replaced deterministically before
// polish ever runs; `heardAs` are hints only. What the check does with them is
// card R1's (stt-polish-guard*.ts); this file only carries the list.

import type { TermRule } from '../compose/dictionary-replace';

export interface DeclaredTermForms {
  /** The canonical spelling. */
  term: string;
  /** Wrong forms that are always replaced (`=` in Solo's vocabulary file). */
  aliases: readonly string[];
  /** Wrong forms the speaker corrected once (`~`): hints, never replaced. */
  heardAs: readonly string[];
}

/** Terms with at least one declared wrong form, in rule order; `undefined`
 *  when none has any, so a session without them passes nothing new. */
export function declaredFormsOf(rules: readonly TermRule[]): DeclaredTermForms[] | undefined {
  const out: DeclaredTermForms[] = [];
  for (const r of rules) {
    const aliases = r.aliases ?? [];
    const heardAs = r.heardAs ?? [];
    if (aliases.length === 0 && heardAs.length === 0) continue;
    out.push({ term: r.canonical, aliases: [...aliases], heardAs: [...heardAs] });
  }
  return out.length > 0 ? out : undefined;
}
