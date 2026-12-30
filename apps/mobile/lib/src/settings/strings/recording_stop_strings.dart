// AppStrings copy-catalogue shard: which sentence a stopped recording gets.
//
// Split out of `recording_strings.dart` for the file-size cap, the same way
// SttStallStrings was: the selector below moved VERBATIM, and the sentences it
// chooses between stayed where they are. It is still the ONE place that turns a
// stop reason into words.
part of '../app_strings.dart';

mixin RecordingStopStrings on AppStringsLeaves, RecordingStrings {
  // Lives in PendingRecoveryStrings, later in the `with` order; declared here
  // the way RecordingStrings declares `recordOnly`.
  String pendingRecoveryEntryWaiting(int n);

  /// The auto-stop banner's text for a wire `reason`.
  ///
  /// 🔴 CORRECTION (lead, 2026-08-10, hours after the paragraph below was
  /// written). What stood here read: 「NO PRODUCTION CALLER YET … `ptt_session.dart`
  /// exposes `Stream<void> get autoStopped`, `ptt_inbound.dart` pushes `null` …
  /// Until that lands, the phone shows the 5-minute sentence for EVERY
  /// auto-stop」. **Every clause of that is now false**, and it credited the
  /// widening to the wrong card (fix-016 instrumented this path for W8-3;
  /// **fix-026** widened it).
  ///
  /// Today: `autoStopped` is a `Stream<String>` carrying the wire `reason`
  /// verbatim, `ptt_inbound.dart` passes it through (absent or non-String
  /// becomes `''`, never `'hard_limit'`), and `banner_queue.dart` calls this
  /// selector. Wire-level tests drive a real frame to the rendered glyphs for
  /// every reason, and the reverse control — reverting the point of use — turns
  /// eight of them red with the five-minute sentence as the actual value.
  ///
  /// ⚠️ It is quoted rather than deleted for the reason this repo keeps saying:
  /// this doc is what the next person reads to decide whether the phone can hear
  /// the server, and an unmarked rewrite lets a retracted claim be re-derived.
  /// A doc that says 「not wired yet」 about something wired is worse than no doc —
  /// it is authoritative and wrong, and it stops the question being asked.
  ///
  /// ⚠️ ONE THING THE OLD PARAGRAPH WAS RIGHT ABOUT, and it still stands: none of
  /// this means a user sees the right sentence. Until `fix-025` landed, the
  /// server labelled a quota stop `hard_limit`, and this chain would have
  /// faithfully rendered the five-minute sentence for it. The phone renders what
  /// it is told; whether it is told the truth is the origin's question, and the
  /// end-to-end proof is device-line.
  ///
  /// Keyed on the WIRE string, not on a mirrored Dart enum: a second enum would
  /// be another hand-maintained copy of the protocol's list, and nothing binds
  /// such a copy to the registry (the open account behind the 0.2.53 defect).
  String recordingAutoStoppedMessage(String reason) {
    switch (reason) {
      case 'hard_limit':
        return recordingAutoStopped;
      case 'quota_exhausted':
        return recordingAutoStoppedQuota;
      // SEG-2 — the two LOCAL reasons (never on the wire; the `local:` prefix
      // is the collision guard, see audio/local_stop_reasons.dart). Matched on
      // the shared constants, not re-typed literals.
      case kLocalStopReasonLinkLossKept:
        return recordingStoppedLinkLossKept;
      case kLocalStopReasonLinkLoss:
        return recordingStoppedLinkLoss;
      // NR-480 — let go, and then the line stayed away. Two sentences that
      // already existed, chosen by what is true about THIS recording.
      case kLocalStopReasonReleasedLineLost:
        return sttStallNetworkDrop;
      case kLocalStopReasonReleasedLineLostWaiting:
        return pendingRecoveryEntryWaiting(1);
      // Card CR-6 — the per-session ceiling. Its own sentence rather than a
      // reworded quota one: this ceiling resets with the next press and that
      // one does not, so the two lead the user somewhere opposite.
      case kLocalStopReasonContinuousCap:
        return recordingStoppedContinuousCap;
      // `mobile_disconnect` / `engine_failed` / `auth_expired` are in the schema
      // and have ZERO emitters anywhere in the server (measured 2026-08-10), so
      // they land here rather than getting invented copy — a sentence written
      // for a frame nobody sends is a façade with a translation budget.
      default:
        return recordingAutoStoppedUnknown(reason);
    }
  }
}
