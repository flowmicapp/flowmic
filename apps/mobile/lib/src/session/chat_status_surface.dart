// Part of chat_controller.dart — the truths this controller is REQUIRED to put
// in front of the user, and the ✕ that closes each one (lane K, 2026-08-05).
//
// ── WHY THIS SPLIT, AND WHAT IT IS NOT ───────────────────────────────────────
// chat_controller.dart sat at 799 against `verify/lint/file-size.mjs`'s
// SRC_MAX = 800; see chat_ptt_lifecycle.dart's header for the full reason and
// for why the mechanism here is an `extension` rather than an eighth
// `xxxRouted` top-level function, plus the price that choice carries.
//
// 🔴 NOTHING HERE CHANGED BEHAVIOUR. Every member below — declaration, doc
// comment and body — is byte-for-byte what it was in chat_controller.dart.
// Unlike chat_ptt_lifecycle.dart this file needed NOT EVEN the `notifyUi`
// edit: every body here delegates, so none of them touches `notifyListeners`.
// **Any diff at all is a bug.**
//
// WHY THIS SET AND NOT SOME OTHER SET: this is the complete set of exits
// through which 「没有静默失败」 ("no silent failure", 13 册 §7 F2) and R11
// 「转录消息的状态一定要对」 ("the transcript message's status must be correct")
// reach the screen from this controller. They come in pairs — a value and a ✕ —
// and that shape is not a coincidence: a red line says a thing that did not
// happen must stay visible AND must be dismissed by the user, never by a timer
// deciding on its own. The set moves as one because it is already listed as one
// TWICE elsewhere: chat_banner_sources.dart (lines 55/61/64/66/68/71/80/89 and
// the onDismiss* block at 93-99) and chat_transient_banner_timers.dart
// (95/97/100/103/107/110). Adding one banner means editing those two tables and
// this file together.
//
// ⚠️ THE THREE FIELDS BEHIND THESE GETTERS STAYED IN THE CLASS
// (`_autoStopped` / `_sttStalled` / `_utteranceFailure`), together with the long
// comments above them. A `part of` file cannot reopen a class, and those
// comments belong to the fields — moving a comment away from what it documents
// is a rewrite, not a move.
//
// ⚠️ TWO MOVED COMMENTS CARRY POSITIONAL WORDS FROM THEIR OLD HOME: the queue
// section says 「repaint through `onOutboxChanged` above」 and one line says
// 「Before this card」. They are moved VERBATIM (this card does not rewrite
// existing prose), so read those two words against chat_controller.dart, where
// `onOutboxChanged` still is.

part of 'chat_controller.dart';

extension ChatStatusSurface on ChatController {
  /// A local disk failure concerns this phone, regardless of the active PC.
  int? get timelineWriteFailure => store.writeFailures.noticeTicket;

  void dismissTimelineWriteFailure() => dismissTimelineWriteFailureRouted(this);

  /// The last ComposeBand failure, held until the user dismisses it. A delivery
  /// that did not happen must stay visible (没有静默失败 — "no silent failure"). Owned by
  /// [ManualDelivery]; re-exposed here so the page keeps reading one object.
  ComposeSendFailure? get sendFailure => delivery.failure;

  void dismissSendFailure() => delivery.dismissFailure();

  /// The last image-send failure (R6 T-4). A SEPARATE banner from
  /// [sendFailure] because the fixes differ: a denied photo permission is
  /// resolved in the OS settings, an over-budget picture by picking another.
  ImageSendOutcome? get imageFailure => imageSend.failure;

  void dismissImageFailure() => imageSend.dismissFailure();

  /// End-of-batch failure/stop summary for the current instance, if any.
  ImageBatchSummary? get imageBatchSummary => imageSend.batchSummaryOnScreen;

  void dismissImageBatchSummary() => imageSend.dismissBatchSummary();

  /// Active focus-lost pause question for the current instance, if any.
  ImageBatchFocusLostPrompt? get imageBatchFocusLostPrompt =>
      imageSend.focusLostPromptOnScreen;

  void resolveImageBatchFocusLost({required bool continueBatch}) =>
      imageSend.resolveFocusLostStop(continueBatch: continueBatch);

  /// Entry ids whose bubbles show the polish-skipped corner mark. In-memory for
  /// the session; cleared only on dispose (app restart drops it naturally).
  Map<String, PolishBadge> get polishBadges => Map<String, PolishBadge>.unmodifiable(_polishBadges);

  /// NR-123 — whether the one-time 「set an AI model up on the computer」 hint is
  /// up for the instance whose screen is asking (G-20 scope, hidden not dropped).
  /// Consumer: chat_banner_sources.dart → `buildChatBanners(polishNoModelHint:)`.
  bool get polishNoModelHint =>
      _polishNoModelHint == PolishBadge.noModel && _noticeOnScreen(_polishNoModelHintInstanceId);

  /// Put the hint away (✕ or tap). Body: chat_notices.dart.
  void dismissPolishNoModelHint() => dismissPolishNoModelHintRouted(this);

  /// NR-130 — the one-time "the model set up on the computer was refused"
  /// hint, same slot and scope as [polishNoModelHint].
  /// Consumer: chat_banner_sources.dart → `buildChatBanners(polishModelRejectedHint:)`.
  bool get polishModelRejectedHint =>
      _polishNoModelHint == PolishBadge.modelRejected && _noticeOnScreen(_polishNoModelHintInstanceId);

  /// Put the NR-130 hint away (✕ or tap). Same body as [dismissPolishNoModelHint].
  void dismissPolishModelRejectedHint() => dismissPolishNoModelHintRouted(this);

  /// True while the fail-loud "recording auto-stopped at the 5-min cap" banner
  /// should show. Transient UI signal only — never touches the timeline schema.
  ///
  /// 🔴 G-20 ① — **for the instance whose screen is asking**. A notice parked
  /// on another instance is hidden here, not dropped: switching back shows it
  /// again (§2.5.1 是「藏」不是「丢」 — "it is HIDDEN, not DROPPED"). Gate shared with `autoStopReason`.
  bool get autoStopped => _autoStoppedOnScreen;

  /// Dismiss the auto-stop banner (user tapped ✕). Body: chat_notices.dart.
  void dismissAutoStopped() => dismissAutoStoppedRouted(this);

  /// Non-null while the fail-loud "no transcript came back" banner should show,
  /// carrying WHY (timeout vs engine error — and, for a terminal `stt:error`,
  /// the wire code, ENG-3). Cleared by a fresh PTT-down or ✕.
  ///
  /// 🔴 G-20 ② — scoped like [autoStopped]; hidden while parked elsewhere.
  SttStall? get sttStalled =>
      _noticeOnScreen(_sttStalledInstanceId) ? _sttStalled : null;

  /// Dismiss the stall banner (user tapped ✕). Body: chat_notices.dart.
  void dismissSttStalled() => dismissSttStalledRouted(this);

  /// 🔴 G-20 ③ — scoped like [autoStopped]; hidden while parked elsewhere.
  AiComposeOutcome? get utteranceFailure =>
      _noticeOnScreen(_utteranceFailureInstanceId) ? _utteranceFailure : null;

  /// Card RC-I — whether [utteranceFailure]'s utterance is never sent (a light
  /// record or a record-only row). Read with [utteranceFailure] by
  /// `chat_banner_sources.dart`; meaningless while that is null.
  bool get utteranceFailureNeverSent => _utteranceFailureNeverSent;

  void dismissUtteranceFailure() => dismissUtteranceFailureRouted(this);

  /// Card MP-14 — non-null while the 「the computer could not use that key」
  /// notice should show. Null on success: `ok:true` draws nothing at all, and
  /// that is deliberate rather than an omission (a receipt the user sees only
  /// when it fails teaches them that silence means success, which is exactly the
  /// belief this card removes from the product).
  ///
  /// 🔴 G-20 — scoped like [sttStalled]; hidden, not dropped, while parked on
  /// another instance's screen.
  ControlKeyRefusal? get controlKeyRefusal =>
      _noticeOnScreen(_controlKeyRefusalInstanceId) ? _controlKeyRefusal : null;

  /// Dismiss it (the ✕, or the auto-hide reconciler firing the same callback).
  /// Body: chat_notices.dart.
  void dismissControlKeyRefusal() => dismissControlKeyRefusalRouted(this);

  /// AUD-D F6 / P1-6 (2026-09-02) — the stable [RetainedAudioNotice.code] of
  /// the most recent retention event nobody has dismissed yet, or null for
  /// none. Deliberately NOT gated on [_noticeOnScreen] like the three above:
  /// see the field's own doc in chat_controller.dart for why this one is not
  /// per-instance.
  String? get retainedAudioNotice => _retainedAudioNoticeCode;

  /// Dismiss the retained-audio banner (user tapped ✕, or the auto-hide
  /// reconciler fires it — same callback either way). Body: chat_notices.dart.
  void dismissRetainedAudioNotice() => dismissRetainedAudioNoticeRouted(this);

  // ── window B3-2b: the queue's USER-VISIBLE surface ───────────────────────────
  // Re-exposed here (not reached into from the page) for the same reason
  // `sendFailure` / `imageFailure` are: the page reads ONE object, and all of
  // these repaint through `onOutboxChanged` above.
  //
  // 🔴 EVERY MEMBER BELOW NAMES ITS PRODUCTION CONSUMER. Before this card,
  // `pendingCountFor` / `terminalNotice` / `dismissTerminalNotice` /
  // `canResendImage` had ZERO readers between them. If a named consumer greps
  // empty, that member is a façade again and must go, not wait 「for later」.

  /// 「还有 N 条待投递」 ("N still pending delivery") on THIS instance (RV-91;
  /// card L7 only changed the wording, not the counting, 15 册 §2.0.1).
  int get outboxPending => outbox.pendingCountFor(session.connectedInstanceId);

  /// Card UX2-2 - the same count, carrying the two facts that decide whether
  /// the banner is worth showing at all (`outbox_notice_gate.dart`). Consumer:
  /// `chatBannerSources` -> `BannerIds.outboxPending`. [outboxPending] remains
  /// the plain number for everything that only needs a number.
  OutboxPendingNotice get outboxPendingNotice =>
      outbox.noticeFor(session.connectedInstanceId);

  /// The queue's own most recent terminal — **for the instance whose screen is
  /// asking** (G-20 ⑤; same scope as [outboxPending], same hide-not-drop rule
  /// as [autoStopped]). Consumer: `BannerIds.outboxTerminal`.
  OutboxTerminal? get outboxTerminal =>
      outbox.terminalNoticeFor(session.connectedInstanceId);

  /// The ✕ on that banner. Consumer: `chatBannerSources.onDismissOutboxTerminal`.
  void dismissOutboxTerminal() => outbox.dismissTerminalNotice();

  /// Rows whose delivery is still ON DISK and has never been on the wire.
  /// Consumer: `chat_flow_page._scroll` → `ChatMessageTile.queued` → 「排队中」 ("queued").
  Set<String> get queuedEntryIds => outbox.queuedEntryIds;

  /// NR-279 — rows the queue still owes (queued OR inflight). Consumer:
  /// `chat_flow_scroll.dart` → `ChatMessageTile.owed` → `noAnswerYet` face.
  Set<String> get owedEntryIds => outbox.owedEntryIds;

  /// Whether [requestId] currently has an active first frame claimed or in flight.
  bool hasFirstFrameOut(String requestId) => outbox.hasFirstFrameOut(requestId);

  /// NR-284 — the same two reads for a screen that does not hold this
  /// controller; repaints through `onOutboxChanged` above. Consumer:
  /// `main_page_builders.dart` `_buildHistory` → `HistoryPage.queue`.
  OutboxRowFacts get outboxRowFacts => OutboxRowFacts(
    changes: this,
    queuedEntryIds: () => outbox.queuedEntryIds,
    owedEntryIds: () => outbox.owedEntryIds,
  );

  /// Image rows whose compressed copy is still on disk. Consumer:
  /// `ChatMessageTile.canResendImage` — whether the resend affordance exists at
  /// all (owner's two-stage model / R8).
  Set<String> get resendableImageEntryIds => outbox.resendableImageEntryIds;

  /// The last AI failure, held until dismissed (fail-loud, carries the raw
  /// server code).
  AiComposeOutcome? get aiFailure => aiCompose.failure;

  void dismissAiFailure() => aiCompose.dismissFailure();
}
