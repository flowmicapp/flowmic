// SPEC-REF:
//   docs/strategy/2026-10-16-uipi-silent-inject-design.md §5 (incl. its correction block)
//   docs/strategy/2026-10-18-open-items-advance-plan.md row A (NR-267-A)
//   docs/strategy/2026-08-27-next-release-feature-and-optimization-ledger.md NR-267, audit (d)
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// NR-267-A / DW-2 — a SHORT-LIVED memory of `INJECT_TARGET_ELEVATED` (UIPI) and
// Windows `field_check` `INJECT_SECURE_INPUT_ACTIVE` (password box) refusals,
// keyed by `request_id`, living on the same machine-wide `InjectDeduper` as INJ-3.
//
// ── THE HOLE ────────────────────────────────────────────────────────────────
// Two refusals share this table:
//   · `INJECT_TARGET_ELEVATED`: old phones (0.3.107 and older) did not know the
//     code and filed it as retryable, while newer phones put it outside
//     `kTransientInjectionVerdictCodes` and settle terminal.
//   · Windows `field_check` `INJECT_SECURE_INPUT_ACTIVE`: IS in
//     `kTransientInjectionVerdictCodes` (`apps/mobile/lib/src/session/
//     outbox_inject_authorship.dart`, `kTransientVerdictAttemptCap = 2`). While
//     within the 60 s `kLiveDeliveryWindow` and under the attempt cap,
//     `delivery_outbox_settle.dart` keeps the item in `OutboxDeliveryState.queued`
//     (`settle_transient_verdict_requeued`) under the SAME `request_id` and
//     re-sends it on its next drain (reconnect, ➤, or inline resend).
// Within 60 s of speaking that frame is stamped `live` (`outbox_inject_origin.dart`
// `kLiveDeliveryWindow`; a negative age counts as live too). Both refusals are
// `mode: Cached`, and `inject_ops::run_inject` only records non-cached outcomes in
// INJ-3, so without this memory the re-send is judged afresh against the window
// in front NOW. If the user has moved on to an ordinary window, the sentence
// would be typed THERE — into a window they never spoke to (or into another app
// after leaving a password box). Release order cannot close it: the desktop
// self-updates without waiting for the phone's store review (audit (d)).
//
// ── WHY NOT INJ-3 ITSELF (design §5, rejected there and still rejected) ─────
// INJ-3 is permanent for the life of the process (LRU 256). A manual resend that
// reuses the same id would keep hitting INJ-3 until the PC restarts. This memory
// covers only the dangerous stretch.
//
// ── THE WINDOW: 60 s + 45 s = 105 s, measured from this PC's refusal ────────
//   · 60 s = `kLiveDeliveryWindow` (`apps/mobile/lib/src/session/outbox_inject_origin.dart`).
//     The phone measures it on its OWN clock from `createdAt` (the moment of speaking)
//     to `attemptAt` (the stamp of this attempt). Speaking precedes our first refusal,
//     so every automatically re-sent frame stamped `live` was stamped less than 60 s
//     after the instant recorded here.
//   · 45 s = `kOutboxInflightTimeout` (`apps/mobile/lib/src/session/delivery_outbox_terms.dart`):
//     the longest the phone keeps one attempt outstanding before its watchdog gives up on
//     it and re-stamps on the next drain (which, past 60 s, is `deferred`). That is the
//     longest a `live`-stamped frame can plausibly still be on its way here, so it is
//     the margin between "stamped" and "arrives".
//   Not covered, named so nobody reads silence as safety: a phone clock that moves
//   BACKWARDS keeps re-stamping `live` (negative age) for as long as the jump; and a frame
//   held in transit past the phone's own watchdog. Both are outside 105 s by construction.
//
// ── THE MANUAL RESEND TRADE-OFF ─────────────────────────────────────────────
// When `user_resend` is absent or false (automatic retries, published phones
// prior to `user_resend`, or frames whose `user_resend` flag was stripped by an
// older relay), a manual resend within the 105 s window hits this memory if the
// phone reuses the queued item's `request_id` (`userRequested` stamps it `live`
// in `outbox_inject_origin.dart`). Safety wins over immediate retry when no
// explicit `user_resend: true` arrives; the PC's own local timeline "insert again"
// is untouched because it carries no `request_id` (`wire.rs` `local_reinject_request`).
// What phones send on Resend:
//   · `INJECT_TARGET_ELEVATED`: old phones (0.3.107 and older) reuse the queued
//     `request_id`; newer phones settle terminal (outside
//     `kTransientInjectionVerdictCodes`) and mint a fresh `request_id` via `reInject`.
//   · `INJECT_SECURE_INPUT_ACTIVE` (Windows `field_check`): published phones
//     before `user_resend` keep it in `OutboxDeliveryState.queued` on attempt 1
//     within 60 s, and `chat_outbox_host.dart::outboxResendText` only skips
//     `owedEntryIds` for `INJECT_SUBMISSION_UNCERTAIN` — so pressing Resend keeps
//     sending the SAME `request_id` without `user_resend: true`. Within 105 s it
//     is refused once or twice until `attempts >= 2` (`kTransientVerdictAttemptCap`)
//     settles the item `delivered`, after which Resend takes `reInject` with a
//     fresh `request_id`.
//   · Phones with `user_resend: true` (`outboxResendText`): keep the SAME
//     `request_id` while owed and stamp `user_resend: true` on the first frame
//     after the press. `check_or_clear_elevated_refusal` clears ONLY a remembered
//     non-typing refusal so that press tries once against the live window now,
//     while already-typed (`results` / disk ledger) and in-flight entries are
//     never overridden.
//
// ── SCOPE ───────────────────────────────────────────────────────────────────
// Keyed exactly like INJ-3: `request_id` alone, on the one machine-wide table (dedup.rs
// SCOPE block) — both channels and the local re-inject decide on the same object, so a
// re-send that comes back over the other link is still recognised. A collision between
// two phones' ids (mint shape `'{prefix}{seq}-{micros}'`) can only REFUSE a frame, never
// type one, so it fails in the safe direction.
// Control keys are not here: each press mints a fresh id (`chat_control_keys.dart`
// `mintRequestId('k')`) and is never queued or re-sent, and NR-267-F1 judges every press
// against the window in front at that moment (`inject_ops_control.rs` `run_control_key_with`).

use std::collections::VecDeque;

use serde_json::Value;

use super::InjectDeduper;

/// `kLiveDeliveryWindow` on the phone. A mirror, not a shared constant: the two ends
/// live in two languages. If the phone's number changes, this must follow.
pub(crate) const PHONE_LIVE_WINDOW_MS: u64 = 60_000;
/// `kOutboxInflightTimeout` on the phone — the in-flight margin (see the block above).
pub(crate) const PHONE_INFLIGHT_TIMEOUT_MS: u64 = 45_000;
/// How long a refusal is replayed for, measured from the refusal on this PC.
pub(crate) const ELEVATED_MEMORY_MS: u64 = PHONE_LIVE_WINDOW_MS + PHONE_INFLIGHT_TIMEOUT_MS;
/// Not a new number: INJ-3's own bound. Filling it needs more than two refusals a
/// second for 105 s; an eviction is logged because it reopens the hole for that id.
pub(crate) const ELEVATED_MEMORY_CAP: usize = InjectDeduper::LRU_CAP;

/// One remembered refusal: the id, when this PC refused it, and the exact result frame
/// it answered with (replayed verbatim, the way an INJ-3 in-memory hit is).
#[derive(Default)]
pub(super) struct ElevatedRefusals {
    entries: VecDeque<(String, u64, Value)>,
}

/// Symmetric on purpose: a wall clock that jumps BACKWARDS must not keep an entry
/// alive (and the old phone's resend dead) for as long as the jump.
fn alive(recorded_at_ms: u64, now_ms: u64) -> bool {
    recorded_at_ms.abs_diff(now_ms) <= ELEVATED_MEMORY_MS
}

/// Outcome of checking short-lived refusal memory under [`InjectDeduper`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ElevatedRefusalAction {
    None,
    Replay(Value, u64),
    ClearedByUserResend,
}

impl InjectDeduper {
    /// Remember a refusal this PC just answered (`INJECT_TARGET_ELEVATED` or Windows
    /// `field_check` `INJECT_SECURE_INPUT_ACTIVE`). No id ⇒ nothing to key on ⇒ nothing
    /// remembered (a frame without one is never re-sent under one).
    pub(crate) fn remember_elevated_refusal(&mut self, request_id: Option<&str>, result: &Value, now_ms: u64) {
        let Some(rid) = request_id else { return };
        self.elevated.entries.retain(|(id, at, _)| id != rid && alive(*at, now_ms));
        while self.elevated.entries.len() >= ELEVATED_MEMORY_CAP {
            if let Some((evicted, at, _)) = self.elevated.entries.pop_front() {
                crate::forensic::record("dedup", &format!(
                    "elevated-refusal memory full: evicted request_id={evicted:?} age_ms={}; \
                     a live re-send of it would be judged afresh",
                    now_ms.saturating_sub(at),
                ));
            }
        }
        self.elevated.entries.push_back((rid.to_string(), now_ms, result.clone()));
    }

    /// Check the remembered refusal memory (`INJECT_TARGET_ELEVATED` or Windows
    /// `field_check` `INJECT_SECURE_INPUT_ACTIVE`) within [`ELEVATED_MEMORY_MS`] on
    /// behalf of `run_inject`. When `user_resend` is `true`, any remembered refusal
    /// (where nothing was typed) is cleared so this request can try once against the
    /// live window; otherwise a living entry is returned to replay verbatim without
    /// refreshing its timestamp.
    pub(crate) fn check_or_clear_elevated_refusal(
        &mut self,
        request_id: Option<&str>,
        now_ms: u64,
        user_resend: bool,
    ) -> ElevatedRefusalAction {
        let Some(rid) = request_id else {
            return ElevatedRefusalAction::None;
        };
        self.elevated.entries.retain(|(_, at, _)| alive(*at, now_ms));
        if user_resend {
            let before = self.elevated.entries.len();
            self.elevated.entries.retain(|(id, _, _)| id != rid);
            if self.elevated.entries.len() != before {
                return ElevatedRefusalAction::ClearedByUserResend;
            }
            return ElevatedRefusalAction::None;
        }
        match self
            .elevated
            .entries
            .iter()
            .find(|(id, _, _)| id == rid)
            .map(|(_, at, v)| (v.clone(), now_ms.saturating_sub(*at)))
        {
            Some((result, age_ms)) => ElevatedRefusalAction::Replay(result, age_ms),
            None => ElevatedRefusalAction::None,
        }
    }

    #[cfg(test)]
    pub(crate) fn elevated_refusal_count(&self) -> usize {
        self.elevated.entries.len()
    }
}
