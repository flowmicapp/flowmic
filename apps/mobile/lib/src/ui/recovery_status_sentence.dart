import '../session/pending_recovery.dart';
import '../settings/app_strings.dart';

/// Complete recording status, including overrides above the state mapping.
/// All surfaces must call this rather than select a state sentence themselves.
/// EXHAUSTIVE, NO DEFAULT: a new recovery state must name its own sentence.
/// A default would silently borrow another state's claim about what happened
/// to the recording, defeating the pending screen's purpose and R11.
String recoveryStatusSentence(
  PendingRecoveryState state,
  AppStrings s, {
  bool otherAccount = false,
  // NR-137 — `PendingRecoveryItem.retranscribable`: the unverified sentence
  // that also says what the card's Re-transcribe does.
  bool retranscribable = false,
  // NR-137 round 2 — the press makes a new note (earlier rows untouched).
  bool asNote = false,
  // NR-137 round 2 — kept words the server would refuse: say why (tier C).
  bool blockedByServer = false,
  // D-MKT-22 — `PendingRecoveryItem.routeHold`: the automatic route will not
  // run this recording, so the waiting / stopped sentence says why instead.
  RecordingRouteHold routeHold = RecordingRouteHold.none,
  // PH-3 (b) — `PendingRecoveryItem.wordsElsewhere`.
  bool wordsElsewhere = false,
  // PH-5 — `PendingRecoveryItem.engineNoAnswer`.
  bool engineNoAnswer = false,
}) {
  if (otherAccount) return s.pendingRecoveryOtherAccount;
  switch (routeHold) {
    case RecordingRouteHold.routeChanged:
      return s.pendingRecoveryRouteChanged;
    case RecordingRouteHold.engineSetup:
      return s.pendingRecoveryEngineSetup;
    case RecordingRouteHold.engineChanged:
      return s.pendingRecoveryEngineChanged;
    case RecordingRouteHold.none:
      break;
  }
  if (state == PendingRecoveryState.settledUnverified) {
    if (blockedByServer) return s.pendingRecoveryStateServerUnsupported;
    if (retranscribable) {
      return asNote
          ? s.pendingRecoveryStateUnverifiedRetranscribeNote
          : s.pendingRecoveryStateUnverifiedRetranscribe;
    }
  }
  return switch (state) {
    PendingRecoveryState.waitingAuto => engineNoAnswer
        ? s.pendingRecoveryEngineNoAnswer
        : s.pendingRecoveryStateWaiting,
    PendingRecoveryState.needsManual => s.pendingRecoveryStateNeedsManual,
    PendingRecoveryState.shortfall => s.pendingRecoveryStateShortfall,
    PendingRecoveryState.settledUnverified => s.pendingRecoveryStateUnverified,
    PendingRecoveryState.settledServerKeepsAudio =>
      s.pendingRecoveryStateServerKeepsAudio,
    PendingRecoveryState.emptyResult => wordsElsewhere
        ? s.pendingRecoveryStateEmptyPart
        : s.pendingRecoveryStateEmptyResult,
    PendingRecoveryState.emptyConfirmed => s.pendingRecoveryStateEmptyConfirmed,
    PendingRecoveryState.serverUnsupported =>
      s.pendingRecoveryStateServerUnsupported,
    PendingRecoveryState.cancelled => s.pendingRecoveryStateCancelled,
    PendingRecoveryState.unreadable => s.pendingRecoveryStateUnreadable,
  };
}
