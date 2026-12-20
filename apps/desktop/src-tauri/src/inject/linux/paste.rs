// SPEC-REF: Linux L-4. A server-accepted chord is an attempted paste, never a
// target-read receipt. Hold duration and target evidence answer separate facts.
// D-MKT-2 (2026-11-05): the chord is chosen from the target's own identity —
// terminal emulators paste on Ctrl+Shift+V (`inject/x11_paste_chord.rs`) — and
// for them the chord waits until the target has re-read the clipboard.
// DL-1 (2026-12-16): xterm-class and VS Code-family windows get Shift+Insert
// with the text on CLIPBOARD and on PRIMARY; the verdict comes from who read it.
use super::Owner;
use crate::inject::linux::keys::{self, SubmitError};
use crate::inject::readback::LandingEvidence;
use crate::inject::x11_paste_chord::{
    classify_x11_paste_target, same_x_client, x11_paste_chord, TERMINAL_SETTLE_CAP_MS,
    TERMINAL_SETTLE_GRACE_MS,
};
use crate::inject::linux::requestor;
use crate::inject::x11_paste_evidence::{hold_may_end, read_ends_hold_early, some_paste_read, Requestor};
use crate::inject::{ConfirmOutcome, InjectError};
use std::time::{Duration, Instant};

impl Owner {
    pub fn paste(
        &mut self,
        primary: &mut Option<Owner>,
        text: &str,
        hold: Duration,
        expected_target: u64,
    ) -> Result<ConfirmOutcome, InjectError> {
        if expected_target == 0
            || !self
                .connection
                .contains_focus(expected_target)
                .map_err(InjectError::Native)?
        {
            return Err(InjectError::TargetChanged(
                "Stage-1 target lost before clipboard replacement".into(),
            ));
        }
        // Read BEFORE the clipboard is replaced, from the very window the
        // keys are committed to (`keys::send` re-checks that it still holds
        // focus under the server grab). Until D-MKT-2 this was a hard-coded
        // Ctrl+V, which GNOME Terminal hands to bash as quoted-insert: nothing
        // landed, the user's next key was swallowed, and we said `injected`.
        let identity = crate::focus::linux::window_identity_with(&self.connection, expected_target);
        let target = classify_x11_paste_target(&identity);
        let chord = x11_paste_chord(target);
        crate::forensic::record(
            "inject",
            &format!(
                "X11 paste {} WM_CLASS={:?}/{:?} exe={:?}",
                target.forensic_phrase(),
                identity.wm_instance,
                identity.wm_class,
                identity.exe
            ),
        );
        if !target.pastes_both_selections() {
            return self.paste_with(None, text, chord, target, hold, expected_target);
        }
        if primary.is_none() {
            *primary = Some(Owner::open_selection("PRIMARY").map_err(InjectError::Native)?);
        }
        let second = primary.as_mut().expect("PRIMARY owner opened above");
        let snapshot = second.save().map_err(InjectError::Native)?;
        let result = self.paste_with(Some(&mut *second), text, chord, target, hold, expected_target);
        // As for CLIPBOARD (`clipboard_paste.rs`): restored only after the
        // hold, and a failed restore never changes what the paste did.
        if let Err(error) = second.restore(snapshot) {
            crate::forensic::record("inject", &format!("X11 PRIMARY restore failed: {error}"));
        }
        result
    }

    fn paste_with(
        &mut self,
        mut second: Option<&mut Owner>,
        text: &str,
        chord: crate::inject::KeyChord,
        target: crate::inject::x11_paste_chord::X11PasteTarget,
        hold: Duration,
        expected_target: u64,
    ) -> Result<ConfirmOutcome, InjectError> {
        self.begin_paste(text).map_err(InjectError::Native)?;
        if let Some(p) = second.as_deref_mut() {
            p.begin_paste(text).map_err(InjectError::Native)?;
        }
        if target.waits_for_clipboard_reread() {
            self.settle_until_target_rereads(expected_target);
        }
        // Drain requests already queued (a manager reacting to our ownership
        // change) so they carry a time before the keys.
        let _ = self.pump();
        let mut selections = vec![(self.clipboard, self.window)];
        let mut ours = vec![self.window];
        if let Some(p) = second.as_deref_mut() {
            let _ = p.pump();
            selections.push((p.clipboard, p.window));
            ours.push(p.window);
        }
        let keys_at = Instant::now();
        let submitted = keys::send(&self.connection, &[chord], expected_target, &selections);
        let mut uncertain = match submitted {
            Err(SubmitError::Focus(detail)) => return Err(InjectError::TargetChanged(detail)),
            Err(SubmitError::Before(detail)) => return Err(InjectError::Native(detail)),
            Err(SubmitError::Uncertain(detail)) => Some(detail),
            Ok(()) => None,
        };
        let start = Instant::now();
        // Only a complete read by the target's own client, through a toolkit
        // that reads when it pastes, shortens this hold (NR-126, DL-2:
        // `hold_may_end`, `read_ends_hold_early`); a bridge or manager read,
        // or Chromium's browser process reading ahead, never does. Keep
        // responding even after a partially submitted chord: restoring early
        // can paste the user's old clipboard.
        let mut target_served_at: Option<Instant> = None;
        while !hold_may_end(start.elapsed(), hold, target_served_at.map(|at| at.elapsed())) {
            let pumped = self.pump().and_then(|()| second.as_deref_mut().map_or(Ok(()), Owner::pump));
            if let Err(error) = pumped {
                crate::forensic::record("inject", &format!("X11 clipboard hold event: {error}"));
                uncertain.get_or_insert_with(|| format!("clipboard service failed after keys: {error}"));
            }
            if target_served_at.is_none()
                && (self.target_served(keys_at, expected_target)
                    || second.as_deref().is_some_and(|p| p.target_served(keys_at, expected_target)))
            {
                target_served_at = Some(Instant::now());
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        let held_ms = start.elapsed().as_millis().min(u32::MAX as u128) as u32;
        let mut reads = self.content_reads_since(keys_at, expected_target, &ours);
        if let Some(p) = second.as_deref() {
            reads.extend(p.content_reads_since(keys_at, expected_target, &ours));
        }
        crate::forensic::record("inject", &format!("X11 paste hold ended held={held_ms}ms; text reads after keys={reads:?}; submission_uncertain={}", uncertain.is_some()));
        if let Some(detail) = uncertain {
            return Err(InjectError::SubmissionUncertain(detail));
        }
        if !some_paste_read(&reads) {
            // DW-1 (MAIN 2026-12-16): the Windows answer (D-MKT-8) when nothing
            // can have arrived; uncertain only where something still could.
            let unread = format!(
                "no client but ourselves or a clipboard manager read the text within {held_ms}ms \
                 of the paste keys"
            );
            let still_ours = self.still_holds_paste().and_then(|mine| {
                Ok(mine && second.as_deref().map_or(Ok(true), Owner::still_holds_paste)?)
            });
            let unfinished =
                self.read_unfinished() || second.as_deref().is_some_and(Owner::read_unfinished);
            return Err(match still_ours {
                Ok(true) if !unfinished => InjectError::NotTaken(format!(
                    "{unread}, and the selection was still ours when the hold ended: the target \
                     cannot hold it"
                )),
                Ok(true) => InjectError::SubmissionUncertain(format!(
                    "{unread} completely; a read was still unfinished when the hold ended"
                )),
                Ok(false) => InjectError::SubmissionUncertain(format!(
                    "{unread}, but another client took the selection over during the hold and \
                     may have handed our text to the target"
                )),
                Err(error) => InjectError::SubmissionUncertain(format!(
                    "{unread}; who owns the selection could not be read: {error}"
                )),
            });
        }
        Ok(ConfirmOutcome {
            confirmed: false,
            landing: LandingEvidence::Unavailable,
            held_ms,
            requested_format: None,
            dropped_unrendered: false,
        })
    }

    /// DW-1: is the selection still ours exactly as `begin_paste` left it (no
    /// SelectionClear, no XFixes owner change since)? The same test the
    /// restore uses (`selection.rs` `restore`) before it puts the user's copy back.
    fn still_holds_paste(&self) -> Result<bool, String> {
        let Some((generation, revision)) =
            self.saved.as_ref().and_then(|saved| saved.replacement_generation)
        else {
            return Ok(false);
        };
        Ok(self.matches_owner(self.window, generation)
            && self.monitor.current(&self.connection)? == revision)
    }

    /// DW-1: did a transfer of our text start and not finish (still in flight,
    /// or timed out) since our last ownership change?
    fn read_unfinished(&self) -> bool {
        !self.outgoing.is_empty() || self.transfer_abandoned
    }

    /// Has the target's own X client read our text since the keys, through
    /// a toolkit whose read is the paste (`read_ends_hold_early`), with no
    /// INCR transfer to it still in flight?
    fn target_served(&self, keys_at: Instant, target: u64) -> bool {
        self.content_served.iter().any(|(requestor, property, at)| {
            *at >= keys_at
                && same_x_client(*requestor, target)
                && read_ends_hold_early(property)
                && !self.outgoing.keys().any(|(window, _)| window == requestor)
        })
    }

    /// Who read our text after the keys (DL-1), one entry per read.
    fn content_reads_since(&self, keys_at: Instant, target: u64, ours: &[u64]) -> Vec<Requestor> {
        self.content_served
            .iter()
            .filter(|(_, _, at)| *at >= keys_at)
            .map(|(requestor, _, _)| requestor::classify(&self.connection, *requestor, target, ours))
            .collect()
    }

    /// D-MKT-2, second mechanism (`inject/x11_paste_chord.rs`, the block above
    /// `TERMINAL_SETTLE_CAP_MS`): GNOME Terminal ignores its paste key until it
    /// has re-read the clipboard after our ownership change. Serve requests
    /// until one comes from the target's own X client, then a short grace;
    /// capped. A request is NOT a landing receipt, and the cap is not the
    /// verdict: that follows from who reads the text after the keys (DL-1).
    fn settle_until_target_rereads(&mut self, expected_target: u64) {
        let start = Instant::now();
        let cap = Duration::from_millis(TERMINAL_SETTLE_CAP_MS);
        let mut asked_after = None;
        while start.elapsed() < cap {
            if let Err(error) = self.pump() {
                crate::forensic::record("inject", &format!("X11 paste settle event: {error}"));
            }
            if self
                .asked_since_publish
                .iter()
                .any(|requestor| same_x_client(*requestor, expected_target))
            {
                asked_after = Some(start.elapsed().as_millis());
                break;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        if asked_after.is_some() {
            let grace = Instant::now();
            while grace.elapsed() < Duration::from_millis(TERMINAL_SETTLE_GRACE_MS) {
                let _ = self.pump();
                std::thread::sleep(Duration::from_millis(2));
            }
        }
        crate::forensic::record(
            "inject",
            &match asked_after {
                Some(ms) => format!(
                    "X11 paste settle: the target's client re-read the clipboard after {ms}ms; \
                     chord after +{TERMINAL_SETTLE_GRACE_MS}ms grace"
                ),
                None => format!(
                    "X11 paste settle: cap {TERMINAL_SETTLE_CAP_MS}ms reached with no request from \
                     the target's X client; pressing anyway — the verdict follows the reads after the keys"
                ),
            },
        );
    }
}
