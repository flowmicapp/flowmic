// SPEC-REF:
//   docs/archive/strategy/2026-07-31-mobile-outbox-design-draft.md §3 (mechanism, full text)
//   docs/decisions/2026-07-31-queue-destination-is-a-machine-not-a-connection.md
//   docs/decisions/2026-07-31-owner-two-channels-transit-not-storage.md ④⑤⑨
//   docs/decisions/2026-07-31-owner-b2-outbox-rulings.md ①⑤
//   CLAUDE.md red line: no silent failure (banned in both directions) / a
//     remote latch must have a local watchdog / cross-wiring IDs is absolutely forbidden
//
// ── THIS PROJECT'S FIRST STORE-AND-FORWARD QUEUE ─────────────────────────────
//
// Before this file, not one line of delivery survived a process death. What was
// mistaken for a retry queue (`pendingSync` / `reflushPending` / `syncState` /
// `markSynced`) only ever pushed rows into the server's `transcript_history`
// table — it never delivered a single thing to a PC, and that table is gone.
//
// 🔴 THOSE NAMES ARE BANNED HERE, and the ban is not stylistic. 「did this go
// out」 and 「does the server have this row」 are different questions; reusing
// the names would rebuild this repo's #1 bug (one value answering two
// questions) on purpose, in the one place where getting it wrong types a
// stranger's sentence into your document.
//
// ── THE SHAPE: ENQUEUE-FIRST, ONE FUNNEL ─────────────────────────────────────
//
// Every delivery lands on disk BEFORE any emit; the emit is merely 「an
// attempt」. This ordering is the whole point and cannot be weakened to 「only
// enqueue after it fails」: the failure this queue exists for (RV-60 — the
// photo picker backgrounds the app, the OS severs the TCP, and the send falls
// into a 「dead but undetected」 window) can kill the process between the emit
// and the receipt. Only what is already on disk survives that, so 「only
// enqueue after it fails」 is not a weaker fix, it is no fix.
//
// WHAT THIS CLASS DOES NOT REPLACE. The existing `_InFlightSend` registry, the
// 20 s result watchdog and the failure banner all stay exactly as they are and
// keep being driven by the send paths; this queue sits IN FRONT of the two exits
// (ComposeGate.emitInject and the LAN http ingress) and decides WHAT goes out
// and WHEN. Two watchdogs is not duplication: theirs settles the ROW's delivery
// truth, [_armItemWatchdog] below settles the ITEM's queue state, and the red
// line forbids either latch from having no local timer.

import 'dart:async';
import 'dart:typed_data';

import 'package:clock/clock.dart';
import 'package:flutter/foundation.dart' show visibleForTesting;

import '../diag/diag_log.dart';
import '../signaling/wire_payloads.dart' show InjectOrigin;
import 'outbox_blob_store.dart';
// 卡 F2 — the phone-side mirror of 「who made this ruling」 (single source of
// truth is in packages/protocol).
import 'outbox_inject_authorship.dart';
import 'outbox_inject_origin.dart';
import 'outbox_cloud_image_policy.dart';
import 'outbox_destination.dart';
import 'outbox_drain_host.dart';
import 'outbox_drain_report.dart';
import 'outbox_failure_text.dart';
import 'outbox_item.dart';
import 'outbox_notice_gate.dart';
import 'outbox_pending_view.dart';
import 'outbox_store.dart';

// 窗口B3-2b: [OutboxDrainHost] and [OutboxDrainReport] moved to their own files
// for the 800-line cap and are re-exported HERE so the move stays invisible —
// every existing `import 'delivery_outbox.dart'` keeps resolving them, in
// production and in the whole outbox suite. A structural split that forces its
// callers to be edited is not 「move only, no behavior change」.
export 'outbox_drain_host.dart';
export 'outbox_drain_report.dart';
// 窗口B4-7: same rule for the derived-state projection — the move must not force
// a single caller to be edited, or it is not 「move only, no behavior change」.
export 'outbox_pending_view.dart';

// 卡 B4-17 — this file's THREE top-level declarations (the two bounds and
// `_Attempt`) live in the part below, same cap, same rule. A `part` and not
// another library so `_Attempt` stays library-private and both constants stay
// exported from HERE: not one caller had to be edited.
part 'delivery_outbox_terms.dart';
// 卡 L8 — the SETTLE half (verdict → terminal state + the item watchdog). Same
// library, same reason as the part above (800-line cap), and the same rule:
// nothing moved changed behaviour, and no caller had to be edited.
part 'delivery_outbox_settle.dart';
// 卡 D9 ② — the DISK-DEGRADATION seam (`_persistItem` / `_loadPendingMerged` /
// `_findItemByRequestId` and the rationale that goes with them). Same library,
// same reason as the two parts above (800-line cap: this file hit 827), and the
// same rule — the class kept one-line delegates under the original names, so
// the move edited zero call sites.
part 'delivery_outbox_degraded.dart';
// 800-line cap (this file stood at 798/800): the ATTEMPT half of the drain —
// address ONE item, then send it, hold it with a reason, or settle it
// terminally. Same library, same reason as the three parts above, and the same
// rule: nothing moved changed behaviour, and no caller had to be edited.
part 'delivery_outbox_attempt.dart';
// 2026-09-09, 800-line cap (this file was back at 800/800): the ENQUEUE half —
// build the item, refuse one born with no redeemable destination, persist it,
// and enforce the overflow cap. Same library, same rule as the four parts
// above: nothing moved changed behaviour, and no caller had to be edited.
part 'delivery_outbox_enqueue.dart';
// NR-286 — the RETRY-WHILE-CONNECTED half: an item the 45 s watchdog put back
// to `queued` is re-drained on a capped backoff while the link stays up (doc 15
// §2.6-a). A part for the same 800-line reason as the five above.
part 'delivery_outbox_retry.dart';
// NR-292 — first frames sent beside the queue (same 800-line reason).
part 'delivery_outbox_first_frame.dart';

class DeliveryOutbox {
  final void Function(String requestId)? onPersisted;
  DeliveryOutbox({
    required OutboxStore store,
    required OutboxBlobStore blobs,
    required OutboxDrainHost host,
    this.onPersisted,
    required bool Function() retryLinkUp,
    required OutboxPcAway pcAway,
    int capacity = kOutboxCapacity,
    Duration inflightTimeout = kOutboxInflightTimeout,
    List<Duration> noAnswerBackoff = kOutboxNoAnswerRetryBackoff,
  }) : _store = store,
       _blobs = blobs,
       _host = host,
       _retryLinkUp = retryLinkUp,
       _pcAway = pcAway,
       _capacity = capacity,
       _inflightTimeout = inflightTimeout,
       _noAnswerBackoff = noAnswerBackoff;

  final OutboxStore _store;
  final OutboxBlobStore _blobs;
  final OutboxDrainHost _host;
  final int _capacity;
  final Duration _inflightTimeout;

  final Map<String, Timer> _watchdogs = <String, Timer>{};

  /// 🔴 NR-286 (doc 15 §2.6-a rule 3) — 「is the link to the computer up RIGHT
  /// NOW」, asked when a no-answer retry comes due. REQUIRED, no default: a
  /// friendly `() => false` default would be the 「queue silently does not
  /// retry」 façade this card removes (CLAUDE.md anti-façade ②). Production
  /// passes `ChatController`'s socket-connected ∧ computer-not-known-away
  /// (chat_controller_wiring.dart); a suite that does not exercise retries
  /// says `() => false` out loud.
  final bool Function() _retryLinkUp;

  /// 🔴 NR-298 (doc 15 §2.6-a rule 3, 2026-12-16 addition) — when a due retry
  /// is skipped because the computer is known away, the row must stop saying
  /// 「no answer」. REQUIRED for the same reason as [_retryLinkUp].
  final OutboxPcAway _pcAway;

  /// NR-286 rule 2 — the backoff table ([kOutboxNoAnswerRetryBackoff] in
  /// production; injectable so a suite can run minutes in milliseconds).
  final List<Duration> _noAnswerBackoff;

  /// NR-286 — consecutive unanswered attempts per `requestId` (rule 2), and the
  /// one pending retry timer per item (rule 6). In memory on purpose, like
  /// [_holdOutUntil]: a process restart revives the item on boot and the next
  /// link-up edge drains it, so nothing persisted is needed to keep the
  /// promise; the worst a restart does is start the backoff over.
  final Map<String, int> _noAnswerStreak = <String, int>{};
  final Map<String, Timer> _retryTimers = <String, Timer>{};

  /// 🔴 NR-292 (doc 15 §2.6-a 「仍开着」) — items whose first frame a caller
  /// sends beside the queue and that have had no answer yet; whole-queue
  /// drains skip them (delivery_outbox_first_frame.dart). [_firstFrameUnsent]
  /// is the subset whose caller has not sent yet. In memory: after a restart
  /// nothing is in flight.
  final Map<String, bool> _firstFrames = <String, bool>{};

  /// NR-292 — this phone joined its room again; see [outboxForgetFramesOut].
  void forgetFramesOut() => outboxForgetFramesOut(this);

  /// NR-292 — the picture station reports its own first frame
  /// ([outboxFirstFrameOutcome]); pairs with `enqueueImage(firstFrameByCaller:)`.
  Future<void> firstFrameOutcome(String requestId, {required bool out}) =>
      outboxFirstFrameOutcome(this, requestId, out: out);

  /// Whether [requestId] currently has an active first frame claimed or in flight.
  bool hasFirstFrameOut(String requestId) => outboxHasFirstFrameOut(this, requestId);

  /// 🔴 Card F12/F1-d (2026-09-02) — a retryable refusal (never terminal:
  /// `isTerminalRefusalCode` says stop, this says merely "not yet") whose
  /// answer NAMED a wait (`retry_after_ms`), keyed by `requestId`. Without
  /// this, `INJECT_CLOUD_IMAGE_QUOTA_EXCEEDED` — a code the server itself
  /// measures a 24h-window remainder for — was retried and refused again on
  /// EVERY room join, same as a code with no measured wait at all.
  ///
  /// In-memory, not persisted: the worst a process restart can do is retry
  /// once more before the window is up, the same cost the code already paid
  /// before this card, and adding a DB column for a courtesy this cheap would
  /// be the wrong side of that trade. Cleared opportunistically wherever it is
  /// read (`_drainOnePass`), so it cannot outlive its own deadline.
  final Map<String, DateTime> _holdOutUntil = <String, DateTime>{};

  /// Everything the UI reads synchronously, refreshed on every mutation.
  /// 窗口B4-7: the three fields and their one-pass recompute moved to
  /// outbox_pending_view.dart (800-line src cap) — see that file's header.
  OutboxPendingView _derived = OutboxPendingView.empty;

  /// 🔴 「N items still not delivered」 FOR ONE INSTANCE (RV-91). Rendered by
  /// `BannerIds.outboxPending`, fed through `ChatController.outboxPending`,
  /// scoped by `session.connectedInstanceId` — the same scope the transcript
  /// screen already filters its ROWS by. owner ruled the banner is NON-BLOCKING
  /// observability — 「no matter how long it takes, everything must be
  /// delivered」 — so it is `info` and gates nothing. Reasoning for
  /// instance-vs-machine: [OutboxPendingView.countFor].
  ///
  /// 卡 F2 (2026-08-05): the scope is now the MACHINE behind [instanceId] when
  /// there is one (ruling ④) — see [OutboxPendingView.countFor]'s correction
  /// block.
  ///
  /// 🔴 THE UID IS ONLY BORROWED FOR THE LIVE SCREEN. `instanceId` names WHICH
  /// screen is asking; the phone only knows which machine that is when the
  /// screen is the connection it is on. Attributing the live uid to some OTHER
  /// pairing would answer 「how many items should another computer's instance
  /// count」 with THIS computer's queue — the crosstalk shape, arrived at
  /// through a count instead of an address. A non-live identity therefore
  /// falls back to instance scope, i.e. exactly the pre-F2 answer. (Phase 2's
  /// `instance_machine_map` is what would let this be answered for a screen
  /// the phone is not currently on; nothing today asks —
  /// `ChatController.outboxPending` passes `connectedInstanceId`.)
  int pendingCountFor(String? instanceId) => noticeFor(instanceId).count;

  /// Card UX2-2 - the same question plus the two facts that decide whether the
  /// banner says it out loud (`outbox_notice_gate.dart`). [pendingCountFor] is
  /// this call's `.count`, so the count and the gate can never be taken from
  /// two different reads of the queue.
  OutboxPendingNotice noticeFor(String? instanceId) {
    final String asked = (instanceId ?? '').trim();
    final LiveConnection live = _host.liveConnection;
    final bool isLiveScreen =
        asked.isNotEmpty && asked == (live.pairingIdentity ?? '').trim();
    return _derived.noticeFor(
      machineUid: isLiveScreen ? live.machineUid : null,
      pairingIdentity: asked,
    );
  }

  /// ⚠️ FORENSICS ONLY — consumer is the `outbox.loaded` diag below, plus
  /// `onDeliveryLinkUpRouted`'s 「is there anything to drain at all」 check.
  /// Never a banner: a screen-wide number on a per-instance screen IS the RV-91
  /// defect.
  int get pendingCountTotal => _derived.totalCount;

  /// True when an active in-memory item exists before `_refreshDerived` runs.
  bool get hasMemoryPending => _memory.values.any((OutboxItem i) => !i.isTerminal);

  bool _loadedOnce = false;

  /// 🔴 Whether [pendingCountTotal] is an ANSWER yet. Before [load] returns it
  /// is merely the initial value of a derived view, and `0` there means 「not
  /// asked」, not 「nothing owed」 — a caller that treats the two as the same
  /// thing would skip the drain that the boot revive exists to feed. Any caller
  /// deciding whether to act on the count has to consult this first.
  bool get pendingCountIsKnown => _loadedOnce;

  Set<String> get queuedEntryIds => _derived.queuedEntryIds;

  /// 卡 F7 — 「is this row's delivery still owed」 (queued OR inflight). See
  /// [OutboxPendingView.owedEntryIds] for why this is NOT [queuedEntryIds].
  Set<String> get owedEntryIds => _derived.owedEntryIds;

  Set<String> get resendableImageEntryIds => _derived.resendableImageEntryIds;

  /// Live-memory-aware check for [outboxResendText]; see [outboxIsEntryOwed].
  bool isEntryOwed(String entryId) => outboxIsEntryOwed(this, entryId);

  /// Live-memory-aware check for [outboxResendImage]; see [outboxIsImageResendable].
  bool isImageResendable(String entryId) =>
      outboxIsImageResendable(this, entryId);

  /// True when an ongoing image send still holds an unsent first-frame claim.
  bool hasUnsentImageClaim(String entryId) =>
      outboxHasUnsentImageClaim(this, entryId);

  /// True when [requestId] is already in-flight or settled terminally.
  bool isInflightOrTerminal(String requestId) =>
      outboxIsInflightOrTerminal(this, requestId);

  Future<void> _refreshDerived() async {
    _derived = OutboxPendingView.of(await _loadPendingMerged());
    // Card UX2-2 - the grace in `outbox_notice_gate.dart` is the ONE condition
    // that becomes true with no mutation behind it, so nothing else would ever
    // repaint the screen at the moment it does. Armed off the LIVE screen's
    // scope because that is the only scope the banner is drawn for.
    // 🔴 AND NOT AFTER [dispose]: this method is async, so a recompute
    // already past its `await` would arm a FRESH timer after `dispose()`
    // cancelled the old one - a wake-up into a torn-down host, reachable by
    // nothing, because its handle was written after the cancel.
    if (_disposed) return;
    _noticeGrace = armOutboxNoticeTimer(
      existing: _noticeGrace,
      notice: noticeFor(_host.liveConnection.pairingIdentity),
      onDue: _host.onOutboxChanged,
    );
  }

  /// The wake-up above; at most one ([armOutboxNoticeTimer] cancels the one it
  /// replaces). Cancelled in [dispose], which latches [_disposed] too.
  Timer? _noticeGrace;
  bool _disposed = false;

  // ── D9 ② — a broken disk must not abort a delivery ─────────────────────────
  //
  // The shadow of every item whose LATEST state could not be written to disk:
  // a failed write parks the item here (loudly) and every read merges it over
  // the stored rows, so a persistence failure degrades DURABILITY and never
  // delivery — the contract all four enqueue call sites already stated while
  // this class was still throwing out of them.
  //
  // 🔴 THE MECHANISM, THE CONTRACT QUOTES AND WHAT IS HONESTLY LOST all moved
  // VERBATIM to delivery_outbox_degraded.dart (800-line cap) together with the
  // three functions that maintain this map. The three delegates below keep the
  // original names so no call site moved with them.
  final Map<String, OutboxItem> _unpersisted = <String, OutboxItem>{};
  final Map<String, OutboxItem> _memory = <String, OutboxItem>{};
  final Map<String, Completer<void>> _itemSections =
      <String, Completer<void>>{};

  Future<T> _withItemSection<T>(
    String requestId,
    Future<T> Function() work,
  ) =>
      outboxWithItemSection(this, requestId, work);

  Future<void> _persistItem(OutboxItem item, {required String op}) =>
      outboxPersistItem(this, item, op: op);

  Future<List<OutboxItem>> _loadPendingMerged() => outboxLoadPendingMerged(this);

  Future<OutboxItem?> _findItemByRequestId(
    String requestId, {
    bool cache = true,
  }) =>
      outboxFindItemByRequestId(this, requestId, cache: cache);

  /// Overflow that has happened in this install and has NOT been acknowledged.
  ///
  /// 🔴 「it got cleared」 must not degrade after a restart into 「there was
  /// never anything there」: the dropped items are NOT
  /// deleted — they stay in the table as terminal `refused('OUTBOX_OVERFLOW')`
  /// rows, so the fact survives a restart in the only place that cannot be lost.
  ///
  /// ⚠️⚠️ Correction (卡 G-9, ruling 2026-08-05, landed 2026-08-07). This line
  /// used to read 「This counter is merely the fast path for a banner.」 ——
  /// **anti-façade ④: there is no such banner and there never was.** The banner comes from
  /// [_noteTerminal] (called beside the `++` below) off [_terminalNotice], never
  /// off this int ⇒ no 「silent failure」 is at stake and no new face is wanted. This int
  /// feeds one thing: `overflowed_total` on the `outbox.overflow` diag line.
  /// **Grep it — sole consumer; no hits ⇒ this comment has rotted too.**
  ///
  /// 🔴 PROCESS-SCOPED, ZERO AFTER A RESTART, while the dropped deliveries stay
  /// in the table. Hence the public getter that sat here was DELETED, not wired
  /// to a face (production consumers: none; sole reader was one line of
  /// outbox_test.dart, now re-pointed at the diag key — the real consumer): on a
  /// face it would say 0 with those `OUTBOX_OVERFLOW` rows still present, **a
  /// second answer to 「how many were lost」 and the new one wrong.** The durable answer is
  /// already on the rows.
  int _overflowed = 0;

  /// 🔴 The most recent terminal the QUEUE ITSELF decided
  /// (`OUTBOX_IMAGE_BYTES_GONE` / `OUTBOX_OVERFLOW`), held until read. Neither
  /// crosses a wire, so neither is a protocol code (reasoning in
  /// outbox_failure_text.dart); both still owe the user a sentence, because a
  /// delivery that stops for good with nothing saying why is 「silent failure」.
  ///
  /// ✅ 窗口B3-2b — IT NOW HAS A RENDERER, and the note that used to sit here is
  /// kept as a correction rather than deleted (anti-façade ④). It read: 「⚠️
  /// before B3-2b landed, this sentence was produced and nobody displayed
  /// it」 and ended 「if that card ships
  /// without reading this, delete the sentence and its producer」. That card is
  /// this one, and it read it: the consumer is `BannerIds.outboxTerminal`
  /// (banner_queue.dart), reached through `ChatController.outboxTerminal` and
  /// `chatBannerSources` (ui/chat_banner_sources.dart). **Grep either symbol —
  /// if the hits are gone, this comment is lying and the façade is back.**
  ///
  /// It holds the FACT, not the words: an [OutboxTerminal], resolved to one of
  /// four languages at render time. See outbox_failure_text.dart for why a
  /// sentence frozen down here was the wrong layer as well as the wrong locale.
  OutboxTerminal? _terminalNotice;

  /// ⚠️ RAW, FORENSICS/TESTS ONLY — the screen reads [terminalNoticeFor]: an
  /// unscoped notice drawn on a per-instance screen is the RV-91 defect (same
  /// stance as [pendingCountTotal] and `PcBusyTracker.raw`).
  OutboxTerminal? get terminalNotice => _terminalNotice;

  /// 🔴 G-20 ⑤ — WHICH INSTANCE'S SCREEN [_terminalNotice] is news for, stamped
  /// by the one writer ([_noteTerminal]) from the LIVE connection at the moment
  /// the queue decided the terminal (§2.5.1 fourth rule). Same vocabulary
  /// [pendingCountFor] compares its `asked` against.
  String? _terminalNoticeInstanceId;

  /// The queue's own terminal **for the instance whose screen is asking** —
  /// hidden while parked on another instance, never dropped (§2.5.1 is
  /// 「hidden」 not 「lost」). Blank-vs-null normalised exactly like [pendingCountFor]'s
  /// `asked`, so 「no connection」 stamped as null and asked as null is a REAL
  /// match, not a wildcard.
  OutboxTerminal? terminalNoticeFor(String? instanceId) {
    if (_terminalNotice == null) return null;
    final String asked = (instanceId ?? '').trim();
    final String stamped = (_terminalNoticeInstanceId ?? '').trim();
    return stamped == asked ? _terminalNotice : null;
  }

  /// Record a queue-owned terminal. Server codes are ignored: the PC's refusals
  /// are the PC's to phrase, and they are already carried on the ROW by name.
  void _noteTerminal(String code) {
    final OutboxTerminal? terminal = outboxTerminalOf(code);
    if (terminal == null) return;
    _terminalNotice = terminal;
    // G-20 ⑤: both terminals are decided during an action taken on the LIVE
    // screen (an admit that overflowed / a drain that found bytes gone), so the
    // live connection's identity IS the screen the news belongs to.
    _terminalNoticeInstanceId = _host.liveConnection.pairingIdentity;
    diag('outbox.terminal_notice', <String, Object?>{
      'code': code,
      'terminal': terminal.name,
    });
  }

  /// Shown already; stop re-showing. Separate from the counters: 「an overflow
  /// happened」 and 「whether the user has seen that sentence」 are different facts.
  void dismissTerminalNotice() {
    if (_terminalNotice == null) return;
    _terminalNotice = null;
    _terminalNoticeInstanceId = null;
    if (!_disposed) _host.onOutboxChanged();
  }

  /// Load the durable state at boot. Anything left at `inflight` from a previous
  /// process is returned to `queued`: the process that was waiting for its
  /// verdict is gone, so nothing will ever answer it, and leaving it inflight
  /// would strand it forever — the exact 「never park at inflight」 red line, in its
  /// across-restarts form.
  Future<void> load() => outboxLoad(this);

  // ── enqueue ────────────────────────────────────────────────────────────────
  //
  // 800-line cap: the BODIES moved VERBATIM to delivery_outbox_enqueue.dart (a
  // `part` of this library — see that file's header for the cut and why the
  // receiver became explicit, same shape as `settle` / the disk-degradation
  // trio below). The METHODS stay here, so every one of the four external
  // callers (chat_utterance.dart / manual_delivery.dart /
  // manual_delivery_reinject.dart / image_send_controller.dart) is
  // byte-for-byte unchanged.

  Future<OutboxItem?> enqueueText({
    required String requestId,
    required String entryId,
    required String? wireEntryId,
    List<String>? coveredEntryIds,
    required String source,
    required String text,
    required String mode,
    required DateTime createdAt,
    String? sourceText,
    String? deviceLabel, int? durationMs,
    bool Function()? sendFirstFrame,
    bool Function(String? targetPcId)? sendFirstFrameWithTarget,
  }) =>
      outboxEnqueueText(
        this,
        requestId: requestId,
        entryId: entryId,
        wireEntryId: wireEntryId,
        coveredEntryIds: coveredEntryIds,
        source: source,
        text: text,
        mode: mode,
        createdAt: createdAt,
        sourceText: sourceText,
        deviceLabel: deviceLabel,
        durationMs: durationMs,
        sendFirstFrame: sendFirstFrame,
        sendFirstFrameWithTarget: sendFirstFrameWithTarget,
      );

  Future<OutboxItem?> enqueueImage({
    required String requestId,
    required String entryId,
    required Uint8List bytes,
    required String imageMime,
    required String extension,
    required String label,
    required String mode,
    required DateTime createdAt,
    String? thumbB64,
    String? deviceLabel,
    bool firstFrameByCaller = false,
    OutboxDestination? destination,
    bool Function()? cancelIf,
  }) => outboxEnqueueImage(
    this, requestId: requestId, entryId: entryId, bytes: bytes,
    imageMime: imageMime, extension: extension, label: label, mode: mode,
    createdAt: createdAt, thumbB64: thumbB64, deviceLabel: deviceLabel,
    firstFrameByCaller: firstFrameByCaller, destination: destination,
    cancelIf: cancelIf,
  );

  Future<void> cancelBeforeSend(String requestId) =>
      outboxCancelBeforeSend(this, requestId);

  // ── drain ──────────────────────────────────────────────────────────────────

  bool _draining = false;

  /// Card F2 (2026-09-02) — ids named by [drain] calls that arrived WHILE a
  /// pass was already running. They used to be answered `linkOk:false` and
  /// left to whatever the NEXT background drain decided (an automatic
  /// backfill judgment, not L8's user-requested one) — the request was not
  /// lost from disk (`enqueueText` already persisted it), only its "a person
  /// just pressed this" fact was. Folding the id in here means the drain
  /// that is already in flight does one more pass for it before it hands
  /// back control, so the fact survives.
  int _userRequestSeq = 0;
  final Map<String, ({int seq, bool userResend})> _pendingUserRequestedIds =
      <String, ({int seq, bool userResend})>{};
  bool _pendingFollowupDrain = false;
  final Set<String> _pendingFollowupRequestIds = <String>{};
  String? _activeDrainOnlyRequestId;
  String? _sendingUserResendRequestId;

  bool consumeUserResend(String requestId) {
    if (_sendingUserResendRequestId != requestId) return false;
    _sendingUserResendRequestId = null;
    return true;
  }

  /// Attempt every pending item, oldest first.
  ///
  /// ORDER OF OPERATIONS IS THE CONTRACT (design draft §3.5 then §3.3):
  ///   1. re-seed the destination — or the queue flies out with no target;
  ///   2. prove the link with an ACKED round trip — or every item is marked
  ///      inflight into a dead pipe and the whole queue is lost at once;
  ///   3. only then, address and send each item.
  ///
  /// 🔴 [userRequestedEntryIds] — L8 (owner 2026-08-02). The rows the USER just
  /// asked for, by pressing something (➤ / frequently-used / inline resend).
  /// owner: 「manual user action … the user pressed a key, there is
  /// readiness」 ⇒ those may be injected, unconditionally and without
  /// looking at the clock; everything ELSE this drain carries is an automatic
  /// backfill delivery and must not be.
  ///
  /// ⚠️ IT IS A SET OF ROWS AND NOT A FLAG ON THE DRAIN, because a drain is never
  /// only about one item: `ManualDelivery.deliverText` enqueues the sentence the
  /// user just sent and then drains THE WHOLE QUEUE, so one pass routinely carries
  /// 「the one the user just pressed」 next to 「three that piled up after last
  /// night's disconnect」. A per-drain flag would stamp
  /// them all alike — and it would stamp them alike in the dangerous direction.
  Future<OutboxDrainReport> drain({
    Set<String> userRequestedEntryIds = const <String>{},
    bool userResend = false,
  }) =>
      _drainGuarded(userRequestedEntryIds, userResend: userResend);

  /// [drain], optionally narrowed to ONE item. 🔴 NR-286 S1 (doc 15 §2.6-a
  /// rule 6): a no-answer retry passes [onlyRequestId] — it re-sends the item
  /// that came due and nothing else. Unscoped, one item's timer re-sent every
  /// `queued` item, including a spoken sentence whose live frame was still on
  /// the wire (`_deliverDirect` enqueues, then emits beside the queue).
  Future<OutboxDrainReport> _drainGuarded(
    Set<String> userRequestedEntryIds, {
    String? onlyRequestId,
    bool userResend = false,
  }) async {
    _recordPendingUserRequested(userRequestedEntryIds, userResend: userResend);
    if (_draining) {
      if (onlyRequestId != null) {
        _pendingFollowupRequestIds.add(onlyRequestId);
      } else if (userRequestedEntryIds.isEmpty) {
        _pendingFollowupDrain = true;
      }
      diag('outbox.drain_busy', <String, Object?>{
        'merged_ids': userRequestedEntryIds.length,
      });
      return const OutboxDrainReport(
        attempted: 0,
        sent: 0,
        held: <String, OutboxAddressRefusal>{},
        refused: <String, String>{},
        linkOk: null,
        busy: true,
      );
    }
    _draining = true;
    try {
      _activeDrainOnlyRequestId = onlyRequestId;
      final OutboxDrainReport report = await _drainOnePass(
        onlyRequestId: onlyRequestId,
      );
      while (_pendingUserRequestedIds.isNotEmpty ||
          _pendingFollowupDrain ||
          _pendingFollowupRequestIds.isNotEmpty) {
        final bool wholeQueue = _pendingFollowupDrain ||
            (_pendingUserRequestedIds.isNotEmpty &&
                _pendingFollowupRequestIds.isEmpty);
        final List<String> scopedIds = _pendingFollowupRequestIds.toList();
        _pendingFollowupDrain = false;
        _pendingFollowupRequestIds.clear();
        if (wholeQueue) {
          _activeDrainOnlyRequestId = null;
          await _drainOnePass();
        } else {
          for (final String reqId in scopedIds) {
            _activeDrainOnlyRequestId = reqId;
            await _drainOnePass(onlyRequestId: reqId);
          }
        }
      }
      return report;
    } finally {
      _activeDrainOnlyRequestId = null;
      _draining = false;
      // NR-286 N4 — the next pass may log its own 「retry waited on a busy
      // drain」 line (delivery_outbox_retry.dart).
      _retryBusyLogged = false;
    }
  }

  /// NR-286 N4 — one `drain_busy` retry diag per drain pass, not one per due
  /// item every 2 s while a long pass runs.
  bool _retryBusyLogged = false;

  /// One full attempt over everything currently `queued`, reading L8 user
  /// requests directly from [_pendingUserRequestedIds] at the moment each item
  /// is sent so presses arriving mid-pass are never lost or repeated.
  Future<OutboxDrainReport> _drainOnePass({String? onlyRequestId}) async {
    final Map<String, int> activeAtStart = _snapshotUserRequestSeqs();
    final List<OutboxItem> pending = await _loadPendingMerged();
    final DateTime now = DateTime.now().toUtc();
    // Card F12/F1-d — a hold-out named BY THE SERVER (`_holdOutUntil`) skips an
    // item this pass UNLESS the user just pressed something covering it: L8
    // (owner 2026-08-02) makes a manual action count as expected regardless of
    // timing, and a resend button that silently does nothing while a hold-out
    // is live would be the exact "control that changes nothing" red line.
    // Expired entries are dropped here so the map cannot grow forever.
    _holdOutUntil.removeWhere((String id, DateTime until) => !until.isAfter(now));
    final List<OutboxItem> queued = pending
        .where((OutboxItem i) => i.state == OutboxDeliveryState.queued)
        .where((OutboxItem i) =>
            onlyRequestId == null || i.requestId == onlyRequestId)
        .where((OutboxItem i) =>
            !_holdOutUntil.containsKey(i.requestId) ||
            i.coveredEntryIds.any(_pendingUserRequestedIds.containsKey))
        .toList();
    // NR-292 — never a second copy of a frame that is still out (L8 aside).
    outboxSkipFramesOut(this, queued, _pendingUserRequestedIds.keys.toSet());
    if (onlyRequestId == null) {
      _consumeUserRequestSeqs(<String, int>{
        for (final MapEntry<String, int> e in activeAtStart.entries)
          if (!queued.any((OutboxItem i) => i.coveredEntryIds.contains(e.key)))
            e.key: e.value,
      });
    }
    if (queued.isEmpty) {
      return const OutboxDrainReport(
        attempted: 0,
        sent: 0,
        held: <String, OutboxAddressRefusal>{},
        refused: <String, String>{},
        linkOk: true,
      );
    }
    await _host.reseedDestination();
    final bool linkOk = await _host.ensureLink();
    diag('outbox.drain_begin', <String, Object?>{
      'queued': queued.length,
      'link_ok': linkOk,
    });
    if (!linkOk) {
      if (onlyRequestId == null) {
        _consumeUserRequestSeqs(activeAtStart);
      }
      // Only skip arming live retries when _drainGuarded's next iteration is
      // guaranteed to run a whole-queue follow-up pass over all queued items.
      final bool willFollowWithWholeQueue = _pendingFollowupDrain ||
          (_pendingUserRequestedIds.isNotEmpty &&
              _pendingFollowupRequestIds.isEmpty);
      if (!willFollowWithWholeQueue || onlyRequestId != null) {
        await outboxArmLiveRetryIfStillQueued(this, queued);
      }
      // Nothing moves. Not a failure of any item — the pipe is not there, and
      // owner ruled these wait however long it takes.
      return OutboxDrainReport(
        attempted: 0,
        sent: 0,
        held: <String, OutboxAddressRefusal>{
          for (final OutboxItem i in queued)
            i.requestId: OutboxAddressRefusal.noConnection,
        },
        refused: <String, String>{},
        linkOk: false,
      );
    }
    int sent = 0;
    final Map<String, OutboxAddressRefusal> held =
        <String, OutboxAddressRefusal>{};
    final Map<String, String> refused = <String, String>{};
    for (final OutboxItem item in queued) {
      final _Attempt outcome = await _attempt(item);
      if (outcome.skipped) {
        continue; // NR-286 N2 — settled/moved while this pass waited.
      } else if (outcome.held != null) {
        held[item.requestId] = outcome.held!;
      } else if (outcome.refusedCode != null) {
        refused[item.requestId] = outcome.refusedCode!;
      } else {
        sent++;
      }
    }
    await _refreshDerived();
    if (!_disposed) _host.onOutboxChanged();
    return OutboxDrainReport(
      attempted: queued.length,
      sent: sent,
      held: held,
      refused: refused,
      linkOk: true,
    );
  }

  // ── attempt ────────────────────────────────────────────────────────────────
  //
  // 800-line cap: `_attempt` moved VERBATIM to delivery_outbox_attempt.dart (a
  // `part` of this library — see that file's header for the cut). It stayed an
  // INSTANCE member rather than becoming a `outboxX(box, …)` top-level like the
  // three parts above, so the body needed no receiver edits at all and the call
  // site in [drain] above is byte-for-byte what it was.

  // ── settle ─────────────────────────────────────────────────────────────────
  //
  // 卡 L8 800-line cap: the BODY moved VERBATIM to delivery_outbox_settle.dart
  // (a `part` of this library — see that file's header for the cut and why the
  // receiver became explicit). The METHOD stays here, so every caller and every
  // test double is byte-for-byte unchanged: a structural split that forces its
  // callers to be edited is not 「move only, no behavior change」.

  /// The PC answered. See [outboxSettle] for the whole rule.
  ///
  /// 🔴 `inflight → delivered` is flipped by the PC's own `inject:result` and by
  /// nothing else — not a timer, not an emit returning true.
  Future<void> settle({
    required String correlationId,
    String? requestId,
    required bool ok,
    String? code,
    int? retryAfterMs,
  }) => outboxSettle(
    this, correlationId: correlationId, requestId: requestId, ok: ok, code: code,
    retryAfterMs: retryAfterMs,
  );

  /// The derived-state recompute, reachable from the settle part file.
  ///
  /// ⚠️ Named rather than left as `_refreshDerived` because a `part` may reach a
  /// private member but a READER should not have to prove that to themselves —
  /// and because 「who is allowed to recompute derived state」 is worth one grep-able name. Same one-pass
  /// projection ([OutboxPendingView]); there is no second implementation.
  Future<void> refreshDerivedForSettle() => _refreshDerived();

  /// Load a queued picture's bytes for a send. Null ⇒ the bytes are gone and the
  /// item must be settled `OUTBOX_IMAGE_BYTES_GONE` rather than sent empty.
  Future<Uint8List?> imageBytes(OutboxItem item) {
    final String? path = item.imagePath;
    if (path == null || path.isEmpty) return Future<Uint8List?>.value();
    return _blobs.read(path);
  }

  /// NR-286 — test escape hatch, the same family as
  /// `debugCancelBannerAutoHideTimers` / `PttSession.debugStopIdlePresencePoll`:
  /// a `testWidgets` body that leaves an enqueued delivery unanswered at its end
  /// now leaves this queue's 45 s first-attempt guard pending, and the binding
  /// checks for pending timers before `addTearDown` disposes anything. Cancels
  /// the retry timers only; the items and every other timer are untouched.
  @visibleForTesting
  void debugCancelNoAnswerRetries() {
    for (final Timer t in _retryTimers.values) {
      t.cancel();
    }
    _retryTimers.clear();
  }

  void dispose() {
    _disposed = true;
    _noticeGrace?.cancel();
    _noticeGrace = null;
    for (final Timer t in _watchdogs.values) {
      t.cancel();
    }
    _watchdogs.clear();
    for (final Timer t in _retryTimers.values) {
      t.cancel();
    }
    _retryTimers.clear();
    _noAnswerStreak.clear();
    _firstFrames.clear();
  }
}
