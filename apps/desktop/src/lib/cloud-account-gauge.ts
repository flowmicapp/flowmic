// SPEC-REF:
//   apps/desktop/src/lib/cloud-account.ts (the card this gauge is one row of; that
//     file re-exports every symbol here, so callers and tests keep one import)
//   docs/decisions/2026-12-28-owner-price-minutes-and-local-recognition-order.md
//     (owner: only minutes are promised; no screen shows the AI safety limit)
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.6 item 7
//   docs/decisions/2026-08-27-owner-quota-gauge-and-token-caps.md (the two-way gauge
//     this replaces; "the colour changes, the numbers do not" still comes from there)
//
// ④ The quota gauge, moved out of cloud-account.ts VERBATIM when
// that file reached the 800-line cap (card NR-109 needed room for one more
// account phase). Nothing below was edited in the move except ONE token:
// `quotaGauge` takes `A extends GaugeAccount` instead of `LiveAccount`, because importing
// `LiveAccount` back from cloud-account.ts is a cycle (`verify:lint circular`).
// `GaugeAccount` is exactly the fields the gauge reads, and `LiveAccount`
// satisfies it structurally; the generic keeps a caller that passes a full
// `LiveAccount` literal free of excess-property errors, so every caller is unchanged.

import { S } from './strings';
import { resetLine } from './cloud-account-reset';
/** The slice of `LiveAccount` (cloud-account.ts) the gauge reads — see the header. */
export interface GaugeAccount {
  quota_exempt: boolean;
  used_min: number | null;
  limit_min: number | null;
  resets_at: number | null;
}

// ── ④ the quota gauge ───────────────────────────────────────────────────────
//
// ONE bar: speech minutes, filling the whole rail from the left. In clients up to 0.5.13
// a second meter (AI processing) filled the rail from the right and each one's 100%
// was a tick in the middle. That half is gone, and the middle went with it: a bar that
// stopped at 50% with nothing beside it would read as "half left" on an account that
// has none.
//
// 🔴 WHICH SENTENCE the gauge prints still comes from `quota_exempt` and
// nothing else, and it is still the same two strings as before the gauge — the
// 2026-08-07 reasoning is unchanged and worth restating because it is what keeps
// this honest:
//
//   Until then an exempt account had no limit at all, so the exempt line printed
//   "unlimited" and needed no `{limit}`. owner then capped `permanent_free` at the
//   monthly MAX tier (docs/decisions/2026-08-07-owner-permanent-free-becomes-max-
//   and-test-accounts-reset-to-free.md ①) ⇒ the server enforces 3,000 minutes on
//   that account, and "unlimited" became a LABEL CONTRADICTING A LIVE GATE — R11 /
//   D1's red line exactly.
//
// ⇒ both branches render a real `{used}/{limit}`; the exempt branch adds the one
// thing that is still uniquely true of it (nothing is billed). Every number is the
// SERVER's — they live in billing/plans.ts, and typing any of them
// here would make this the second answer.

/** The minutes bar and its sentence. */
export interface GaugeMinutes {
  /** Width as a percentage of the track (0–100). Already clamped. */
  pct: number;
  /** The small line under the bar, already formatted in the current locale. */
  label: string;
  /** used ≥ limit — the bar is full and must switch to the warning colour. 🔴 It does
   *  NOT change the numbers: the label keeps saying what was really used, including
   *  when that is more than the limit. */
  over: boolean;
}

/** ④ what the card draws. The whole gauge is `null` when the minutes could not be
 *  read — never a zero-length bar (a zero bar reads as "you have used none of it", an
 *  answer we do not have). */
export interface QuotaGauge {
  minutes: GaugeMinutes;
  /** ④-ter "and it starts over on…" — one short sentence under the rail (owner
   *  2026-09-07). `null` when there is nothing true to say: the server sent no
   *  cycle, or the one it sent has already passed. See [resetLine]. */
  reset: string | null;
}

/** `min(used/limit, 1) × 100`, rounded to 2 decimals. Exported so the width the
 *  browser is handed is the width a test measured — the component only pastes it
 *  into a `style`. */
export function gaugePct(used: number, limit: number): number {
  // A non-positive limit cannot be divided by. "Zero allowance and something used"
  // is a full bar, not NaN%; "zero allowance and nothing used" is an empty one.
  if (!(limit > 0)) return used > 0 ? 100 : 0;
  return Math.round(Math.min(used / limit, 1) * 10_000) / 100;
}

/** ④. The whole gauge, from one live answer.
 *
 *  🔴 A `null` LIMIT DOES NOT RENDER "UNLIMITED", and this is a deliberate
 *  narrowing of the ruling's own wording. The ruling says 「`limit` 为 null（豁免/∞）
 *  ⇒ 该侧文字「不限」」 — its parenthesis names the premise: ∞ crossing the wire as
 *  `null`. **The server retired that premise on 2026-08-07** and says so verbatim
 *  in the field's own contract (apps/server-core/src/billing/billing-service.ts,
 *  `QuotaView`: 「nothing here reaches the wire as `null` any more, and a `null`
 *  that does show up means we failed to compute it」) — an exempt account gets the
 *  MAX tier's finite number like everyone else. There is therefore no exempt-∞ left
 *  to label, and the only thing a `null` can still be is a read we did not manage
 *  ⇒ printing "unlimited" for it would put a boundless claim under a live gate,
 *  which is the exact R11 defect the 2026-08-07 ruling was issued to remove.
 *  ⇒ the gauge is ABSENT instead (same choice the minutes row has made
 *  since 0.2.5x). If a meter is ever genuinely unbounded again it will need a
 *  positive signal on the wire — never an empty field, which cannot tell the two
 *  apart. */
export function quotaGauge<A extends GaugeAccount>(a: A | null, nowMs: number): QuotaGauge | null {
  // Minutes that could not be read ⇒ no gauge at all. ⚠️ A reset instant on its own is
  // NOT a reason to draw one: "your allowance starts over on Thursday" under no numbers
  // is a sentence about a quota we could not read.
  if (a === null || a.used_min === null || a.limit_min === null) return null;
  return {
    minutes: {
      pct: gaugePct(a.used_min, a.limit_min),
      label: (a.quota_exempt ? S.cloud_usage_minutes_exempt : S.cloud_usage_minutes)
        .replace('{used}', String(Math.round(a.used_min)))
        .replace('{limit}', String(Math.round(a.limit_min))),
      over: a.used_min >= a.limit_min,
    },
    reset: resetLine(a.resets_at, nowMs),
  };
}
