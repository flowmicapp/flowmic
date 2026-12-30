// WP-R2-2 five-state delivery badge mapping (master-plan §4.0 D; demo desktop.html
// timeline rows). status records DELIVERY TRUTH ONLY (injected | cached | failed |
// noted); `edited` is an orthogonal overlay bit, NOT a fifth status color — the
// underlying delivery color is preserved and an "已编辑" ("edited") chip is added on top.

import type { HistoryStatus } from '@flowmic/protocol';
import { S } from './strings';
import type { FocusEvidence } from './types';

export interface StatusBadge {
  /** leading glyph shown before the label */
  glyph: string;
  /** status label (without the injection target) */
  label: string;
  /** css class for the status text (st-g / st-y / st-r / st-n) */
  cls: string;
  /** css class for the leading status dot (dot g / y / r / o / n) */
  dot: string;
}

// V2-07.8a: labels are GETTERS, not init-time snapshots — a `label: S.st_cached`
// capture would freeze the language this module happened to boot with, and the
// badge would stay zh after a switch to English (same bug class as the SettingsPage
// SECS array). Reading S during render is what makes the rows re-render.
const BADGES: Record<HistoryStatus, StatusBadge> = {
  injected: { glyph: '✓', get label() { return S.st_injected; }, cls: 'st-g', dot: 'g' },
  cached: { glyph: '⏳', get label() { return S.st_cached; }, cls: 'st-y', dot: 'y' },
  failed: { glyph: '✗', get label() { return S.st_failed; }, cls: 'st-r', dot: 'r' },
  noted: { glyph: '📥', get label() { return S.st_noted; }, cls: 'st-n', dot: 'n' },
};
const UNCERTAIN: StatusBadge = {
  glyph: '?', get label() { return S.st_uncertain; }, cls: 'st-y', dot: 'y',
};

/** 🔴 A-3's WEAK half of `injected` (owner 2026-08-07). A SEPARATE constant rather
 *  than `{ ...BADGES.injected, label: … }`: spreading an object whose `label` is a
 *  getter EVALUATES it, freezing the language the spread happened to run in — the
 *  exact bug class the getters above exist to avoid. Everything else (glyph, colour,
 *  dot) is identical on purpose: delivered is not a worse OUTCOME, it is the same
 *  outcome with less evidence, so recolouring it would be a second claim. */
const INJECTED_UNCONFIRMED: StatusBadge = {
  glyph: '✓', get label() { return S.st_delivered; }, cls: 'st-g', dot: 'g',
};

/** NR-424: `injected` into a window that shows another computer. Weaker than both of the above,
 *  and it wins over a readable box: that box belongs to the program, not to the other computer. */
const SENT_OTHER: StatusBadge = {
  glyph: '✓', get label() { return S.st_sent_other; }, cls: 'st-g', dot: 'g',
};

/** The badge for a delivery status (defensive default → cached, never blank).
 *
 *  🔴 `evidence` splits `injected` in two and NOTHING ELSE (owner 2026-08-07 A-3,
 *  design §4-1). The `status` enum still has four values; the enum→face mapping is
 *  untouched; there is deliberately NO branch anywhere that reads evidence and
 *  rewrites `status` — 「evidence 是 unknown 所以判成 failed」("evidence is unknown so it's judged failed") would be this repo's
 *  #1 bug shape (one value answering two questions) committed in a new direction.
 *
 *  🔴 ABSENT EVIDENCE TAKES THE WEAK WORD (§C-2). 「我们没问过」("we never asked") can never license
 *  「已确认」("confirmed"), so `undefined` and `'unknown'` and `'not_editable'` all land on delivered.
 *  They are three DIFFERENT facts (see [[FocusEvidence]]) that happen to share one
 *  rendering, which is not the same as being collapsed into one value. */
export function statusBadge(status: HistoryStatus, evidence?: FocusEvidence | null, code?: string | null, toOther = false): StatusBadge {
  if (status === 'cached' && code === 'INJECT_SUBMISSION_UNCERTAIN') return UNCERTAIN;
  if (status === 'injected') {
    if (toOther) return SENT_OTHER;
    return evidence === 'editable' ? BADGES.injected : INJECTED_UNCONFIRMED;
  }
  return BADGES[status] ?? BADGES.cached;
}

/** THE ONE COMPOSITION of a row's status line (design §C-2):
 *
 *      {glyph} {resultWord}{ · namedReason}{ → target}{（evidence）}
 *
 *  · `injected` + `editable`  → `✓ 已注入 → 微信（已确认可输入）`
 *  · `injected` + anything else, INCLUDING absent → `✓ 已送入 → 微信（未确认）`
 *  · `injected` + `toOther`   → `✓ 已送往远程电脑 → rustdesk` (NR-424; the word itself says what is known)
 *  · `cached`   → `⏳ 未注入 · 已缓存 → chrome`  (never an evidence parenthetical:
 *                 nothing was sent, so there is no landing to be confident about;
 *                 its cause rides the hover tooltip — cachedCauseTooltip — not
 *                 this line, 卡 L7's ruling, unchanged)
 *  · `failed`   → `✗ 未注入 · <具名原因> → chrome` when a reason is supplied, else
 *                 §C-2's own stated fallback `✗ 未注入`.
 *                 ⚠️ Until 2026-08-19 this paragraph read 「NO PRODUCTION CALLER
 *                 SUPPLIES ONE TODAY」 and the parameter was deliberately absent
 *                 (a parameter with no caller is 反 façade's #1 shape). Both halves
 *                 changed together on that date: `onInjectResult` now keeps the
 *                 verdict code on failed rows (TimelineRow.cached_cause), and
 *                 TimelinePage passes the sentence resolved through the same
 *                 INJECT_FAIL_REASON table the capsule's ✗ flash reads (book 15
 *                 §2.5c: one definition, both PC surfaces). `namedReason` is the
 *                 ALREADY-RESOLVED sentence, never the raw code — a bare
 *                 `INJECT_*` token on the row is not an explanation (0.2.53), so
 *                 the code→sentence mapping stays in inject-provenance.ts where
 *                 an unmapped code becomes null, which lands on the fallback.
 *  · `noted`    → `📥 仅记录`
 *
 *  🔴 `targetLabel` NOW APPLIES TO EVERY STATUS, not just `injected`. Until
 *  2026-08-07 a non-injected row had no window to name (the wire only carried
 *  `inject_target`, and only on success), so the arrow was gated on `injected` —
 *  that gate encoded a DATA gap as a POLICY. With `focus_window` on the failure path
 *  the data exists, owner addendum① asks for exactly it (「注到哪个窗口」("which window did it inject into")), and the
 *  capsule's own failure face has always had this slot (`CapsuleApp.vue`, the
 *  `v-if="state.injectFailed?.target"` that was permanently false) — rebuild vol. 15 §2.5c
 *  requires the two PC surfaces to say one thing, so they now fill the same slot. */
export function statusLine(
  status: HistoryStatus,
  targetLabel?: string | null,
  evidence?: FocusEvidence | null,
  namedReason?: string | null,
  code?: string | null,
  toOther = false,
): string {
  const b = statusBadge(status, evidence, code, toOther);
  // The reason slot is `failed`'s alone (§C-2): `cached` already carries 「· 已缓存」
  // inside its badge word and explains itself on the tooltip, and putting a second
  // ` · ` clause here would give one row two explanations — the exact charge the
  // 2026-08-19 correction found to be FALSE about the ✗ face and TRUE about 📥.
  const reason = (status === 'failed' || (status === 'cached' &&
    (code === 'INJECT_SUBMISSION_UNCERTAIN' || code === 'INJECT_WAYLAND_UNSUPPORTED' || code === 'INJECT_DISPLAY_UNAVAILABLE'))) && namedReason && namedReason.length > 0
    ? ` · ${namedReason}`
    : '';
  const arrow = targetLabel && targetLabel.length > 0 ? ` ${S.to} ${targetLabel}` : '';
  // The parenthetical rides `injected` alone (§C-2). It is NOT appended to `cached`
  // /`failed`: those rows sent nothing, and 「未注入（未确认）」("not injected (unconfirmed)") would invite the
  // reading 「不确定有没有注进去」("uncertain whether it went in or not") — the one thing we DO know about them.
  const ev = status === 'injected' && !toOther
    ? (evidence === 'editable' ? S.ev_confirmed : S.ev_unconfirmed)
    : '';
  return `${b.glyph} ${b.label}${reason}${arrow}${ev}`;
}

/** Whether the re-inject / make-up-delivery op applies to a row, BY STATUS. All
 *  delivery states can be re-sent — the demo shows re-inject on injected rows
 *  too (a deliberate re-send) — so every status returns true here and `noted`
 *  merely relabels the op to 补投 (make-up).
 *
 *  R6 T-4: the entry KIND is the other half of the judgement and is NOT visible
 *  from a status alone. TimelinePage.rowCanReinject composes the two and
 *  withholds the op for image rows (re-injecting one would type its descriptor
 *  and call that a delivery). This function is status-only on purpose — it has
 *  no row to inspect.
 *
 *  🔴 `'noted'` IS CONFIRMED UNREACHABLE ON THIS PC TODAY (P2 #7, 2026-09-02) —
 *  `status-noted-reachability.test.ts` reads `row_transit.rs::row_status()`
 *  (the ONLY writer of a row's status on the live path) and shows it never
 *  returns `"noted"`, then imports a hand-built same-end file to prove even
 *  that door cannot carry one (a desktop export could only ever repeat what
 *  live delivery already minted). The branch stays anyway: `HistoryStatus` is
 *  the SAME type mobile's own history uses, where `noted` really is reachable
 *  (a「仅记录」row), so `Record<HistoryStatus, StatusBadge>` above and both
 *  functions below must stay TOTAL for type-exhaustiveness over that shared
 *  enum. This is completeness, not evidence the branch does anything here. */
export function canReinject(status: HistoryStatus): boolean {
  return status === 'injected' || status === 'cached' || status === 'failed' || status === 'noted';
}

/** noted rows carry a 补投 ("inject to PC") action label; others carry 重新注入 ("re-inject").
 *  See `canReinject`'s note just above — unreachable on this PC today, kept for
 *  exhaustiveness over the protocol-shared `HistoryStatus` type. */
export function reinjectLabel(status: HistoryStatus): string {
  return status === 'noted' ? S.op_makeup : S.op_reinject;
}
