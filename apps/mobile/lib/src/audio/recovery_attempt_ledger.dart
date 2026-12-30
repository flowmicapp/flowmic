// Card RC-N — WHICH WIRE SESSION A LATE FRAME BELONGS TO, AND WHAT MAY BECOME
// OF IT.
//
// SPEC-REF:
//   docs/strategy/2026-09-24-cr12e-rerun3-root-cause.md §3.3 / §4.2 / §8 RC-N,
//     §11 MAIN ruling 2 (option B)
//   apps/mobile/lib/src/audio/article_scribe.dart (the one owner of this object)
//   apps/mobile/lib/src/session/chat_utterance_owner.dart (the one reader of a
//     frame's owner)
//
// ── THE DEFECT ──────────────────────────────────────────────────────────────
//
// One replay cursor answered 「where does the next row go」 for EVERY row that
// settled while it was open, whoever's frame it was. Two measured shapes:
//   · S5: the phone gave up on a live stop at 15 s, a recovery opened the
//     cursor, and the live terminal final that arrived 585 ms later was placed
//     on the recovery's cursor — 60,714 + 5,000 = 65,714, an offset another row
//     already held;
//   · S6: a recovery attempt the phone had judged failed kept its cursor open,
//     its result arrived 11 s later and was minted anyway; the next attempt
//     minted the same words again — 1:42 of recording read 3:54.
//
// ⇒ every recovery attempt that opens on the wire is registered here with its
// own cursor, and a frame is placed by the session it BELONGS to (the receipt's
// echo on a terminal final; the session open on the wire for the rest).
//
// ── MAIN RULING 2, OPTION B ──────────────────────────────────────────────────
//
// A late, complete result of an attempt judged failed is SETTLED when no newer
// attempt has been opened for the same range — the relay already transcribed
// it and the account already paid for it. When a newer attempt exists the late
// result is DROPPED and writes no row: the newer attempt owns that range now.
//
// ⚠️ IN MEMORY ONLY, AND BOUNDED. A late frame outlives its attempt by seconds
// (the relay's flush), never by a process: after a restart there is no wire
// session it could belong to. [kLedgerCapacity] is far above one sweep's worth.

import 'dart:async';

import 'package:flutter/foundation.dart';

import 'article_replay.dart';
import 'discard_fence.dart';

/// Where a frame of a known attempt goes now. See [RecoveryAttemptLedger.routeOf].
enum AttemptRoute {
  /// The attempt is still waiting on its result: the ordinary path.
  current,

  /// The attempt reached its conclusion and was not judged failed: its rows may
  /// still be landing (the settle runs a microtask after the terminal frame).
  concluded,

  /// The attempt was judged failed, and nothing newer covers its range yet:
  /// ruling 2 option B — its result is settled when it comes.
  lateFailed,

  /// A newer attempt covers the same range: the frame is dropped.
  superseded,
}

/// What a late failed attempt's terminal final brought. [rowIds] are the rows
/// minted for it (empty when it carried no words).
typedef LateAttemptResult = void Function(List<String> rowIds, Object finalFrame);

class _Attempt {
  _Attempt({
    required this.recordingId,
    required this.rangeKey,
    required this.rangeMs,
    required this.cursor,
    required this.recordOnly,
  });

  final String recordingId;
  final String rangeKey;
  final int rangeMs;
  final ArticleReplayCursor? cursor;

  /// Not final: set as soon as another row offers, or has typed, words of the
  /// same recording ([RecoveryAttemptLedger.noteWordsOnRows]).
  bool recordOnly;

  /// One of its own rows can be sent from the page.
  bool offers = false;
  bool concluded = false;
  bool failed = false;
  bool superseded = false;
  LateAttemptResult? onLate;

  /// Codex rc3 ⑥ — the wait ended without a result and the leg has not yet
  /// written its verdict; a late result that lands now is kept for it.
  bool pendingVerdict = false;
  (List<String>, Object)? buffered;
}

/// Bound on remembered attempts. One sweep opens one attempt per owed stretch.
const int kLedgerCapacity = 32;

class RecoveryAttemptLedger {
  final ValueNotifier<String?> _recoveringArticle = ValueNotifier(null);
  ValueListenable<String?> get recoveringArticle => _recoveringArticle;

  void _publishRecovery() {
    _recoveringArticle.value = wireAttemptInFlight
        ? cursorOf(_wireAttemptId!)?.articleId
        : null;
  }

  final Map<String, _Attempt> _attempts = <String, _Attempt>{};

  /// How a late settle is run. `BackfillRunner` installs its single-flight
  /// queue here (`journalLeg`), so a late settle never writes a manifest while
  /// an attempt holds a handle on it; the default runs it at once.
  Future<void> Function(Future<void> Function() work) serialize =
      (Future<void> Function() work) => work();

  /// The recovery attempt whose session is open on the wire — the last
  /// `audio:start` this phone sent — or null when that was not a registered
  /// attempt (see [wireIsLive]).
  String? _wireAttemptId;
  String? get wireAttemptId => _wireAttemptId;

  /// True when the last `audio:start` was a live press; false when it was a
  /// recovery; null before any, and for the legacy segment leg, whose frames
  /// keep the placement they always had (whichever cursor is open).
  bool? _wireIsLive;
  bool? get wireIsLive => _wireIsLive;

  /// A live press opened the wire (`ptt_edges.dart` `pttDown`).
  void openedLive() {
    _wireAttemptId = null;
    _wireIsLive = true;
    _recoveryStartSent = false;
    _discardFence.onOpenedLive();
    _publishRecovery();
  }

  /// A recovery without an identity opened the wire (the legacy segment leg,
  /// `ptt_backfill.dart` `beginBackfill`).
  void openedUntracked() {
    _wireAttemptId = null;
    _wireIsLive = null;
    _wireYielded = false;
    _publishRecovery();
  }

  // ── Follow-up (MAIN 2026-09-24): LIVE SPEECH OWNS THE WIRE ────────────────
  //
  // A recovery attempt and live speech contend for one socket. Live wins, both
  // ways round: a live press or recording that starts while an attempt is on
  // the wire makes it YIELD (`ptt_backfill.dart` `yieldRecoveryForLive`), and
  // no attempt opens from the moment a live press begins until its terminal
  // final has landed (or is given up on) — so a live final can never arrive
  // while a recovery holds the wire, and the live settle stays the live
  // recording's to do.

  bool _liveHold = false;
  bool _heldSweep = false;
  bool _wireYielded = false;
  bool _recoveryStartSent = false;
  final DiscardFence _discardFence = DiscardFence();
  final Set<String> _discardedAttemptIds = <String>{};
  static const Duration kDiscardFenceTimeout = Duration(seconds: 10);

  /// Card RC5 — how many account changes this phone has begun. An attempt
  /// reads it when it starts preparing (`RecoveryJournalLeg._attempt`) and
  /// `_runOnWire` refuses to send `audio:start` when it has moved: the account
  /// the attempt was checked against is no longer the one signed in. Bumped by
  /// the account-change hook (chat_ptt_lifecycle.dart
  /// `stopRecordingForAccountChange`).
  int _accountChanges = 0;
  int get accountChanges => _accountChanges;
  void accountChanging() => _accountChanges += 1;

  /// Card RC6 — an account change is waiting for a yielded attempt's discard
  /// stop to be acknowledged, with the outgoing account still signed in. No
  /// attempt may open meanwhile (`_runOnWire` refuses): the yield's own resume
  /// and the recording-end sweep would otherwise start the stretch again under
  /// the account that is leaving. Opened and lifted by the account-change hook
  /// (chat_ptt_lifecycle.dart `stopRecordingForAccountChange`).
  bool _accountChangeOpen = false;
  bool get accountChangeOpen => _accountChangeOpen;
  void accountChangeOpened() => _accountChangeOpen = true;
  void accountChangeSettled() => _accountChangeOpen = false;

  /// A live press has begun and its terminal final has not landed yet.
  bool get liveHold => _liveHold;
  void liveStarted() => _liveHold = true;
  void liveSettled() {
    _liveHold = false;
    _discardFence.onLiveSettled();
  }

  /// A recovery pass was held (or yielded) for live speech; the pass owed
  /// runs once the live session settles. Read-and-clear.
  ///
  /// [onSweepHeld] is told each time (the chat layer arms the wait for the
  /// live final only then, so a press that owes nothing leaves no timer).
  void noteHeldSweep() {
    _heldSweep = true;
    onSweepHeld?.call();
  }

  void Function()? onSweepHeld;

  /// Whether a held pass is waiting (without taking it).
  bool get hasHeldSweep => _heldSweep;
  bool takeHeldSweep() {
    final bool held = _heldSweep;
    _heldSweep = false;
    return held;
  }

  /// The recovery attempt on the wire yields to live speech: its frames are
  /// dropped from here on (a newer session owns the wire, exactly as a newer
  /// attempt of the same range would), and inbound transcript frames are
  /// discarded until the relay acknowledges the discarding `audio:stop` —
  /// the socket is ordered, so every frame the relay produced for the
  /// attempt precedes that acknowledgement (server-core `audio.handler.ts`:
  /// a `discard` stop disposes the session, which emits nothing further, and
  /// acks at the end of the handler).
  final ValueNotifier<int> _yielded = ValueNotifier<int>(0);

  /// Notifies synchronously when [yieldWire] marks an attempt yielded.
  Listenable get yieldedListenable => _yielded;

  int yieldWire({bool forLive = false}) {
    final String? id = _wireAttemptId;
    final _Attempt? a = id == null ? null : _attempts[id];
    if (a != null) {
      a
        ..superseded = true
        ..concluded = true
        ..onLate = null;
    }
    _rememberDiscardedAttempt(id);
    _wireYielded = true;
    _yieldedAttemptId = id;
    _recoveryStartSent = false;
    final int token = beginDiscardUntilAck(forLive: forLive);
    _heldSweep = true;
    _publishRecovery();
    _yielded.value += 1;
    return token;
  }

  String? _yieldedAttemptId;

  /// A registered recovery attempt holds the wire and is still waiting on its
  /// result (neither concluded nor yielded).
  bool get wireAttemptInFlight {
    final String? id = _wireAttemptId;
    return _wireIsLive == false &&
        id != null &&
        !_wireYielded &&
        routeOf(id) == AttemptRoute.current;
  }

  /// The last recovery attempt opened on the wire has yielded.
  bool get wireYielded => _wireYielded;

  /// Whether [attemptId] is the attempt that yielded (kept across the live
  /// press that follows, which re-points the wire).
  bool wasYielded(String attemptId) =>
      _wireYielded && _yieldedAttemptId == attemptId;

  /// Marks that a recovery session's `audio:start` was emitted on the wire
  /// and has not yet been closed by `endBackfill`, yield, or abort.
  void noteRecoveryStartSent() => _recoveryStartSent = true;

  /// Clears the open-start flag when `endBackfill` stops the session cleanly.
  void clearRecoveryStartAwaitingStop() => _recoveryStartSent = false;

  /// Reads and clears the open-start flag for an abort decision.
  bool takeRecoveryStartAwaitingStop() {
    final bool sent = _recoveryStartSent;
    _recoveryStartSent = false;
    return sent;
  }

  void _rememberDiscardedAttempt(String? attemptId) {
    if (attemptId == null || attemptId.isEmpty) return;
    if (_discardedAttemptIds.length >= kLedgerCapacity) {
      _discardedAttemptIds.remove(_discardedAttemptIds.first);
    }
    _discardedAttemptIds.add(attemptId);
  }

  /// Whether [attemptId] belongs to a recovery attempt whose session was stopped
  /// with discard (`yieldWire` or `abortBackfill`).
  bool isDiscardedAttempt(String? attemptId) =>
      attemptId != null && _discardedAttemptIds.contains(attemptId);

  /// Records [attemptId] as discarded when an aborted recovery stops on the wire.
  void noteDiscardedAttempt(String? attemptId) =>
      _rememberDiscardedAttempt(attemptId);

  /// Registers callbacks to replay held control frames when the discard fence
  /// ends without an ack, and log held frames dropped on ack.
  void bindDiscardFence({
    required void Function(Object frame) onReplay,
    required void Function(List<Object> dropped) onDropHeld,
  }) {
    _discardFence
      ..onReplay = onReplay
      ..onDropHeld = onDropHeld;
  }

  /// Marks that live `audio:start` left the phone while a live-yield fence may
  /// still be up.
  void noteLiveStartSent() => _discardFence.onLiveStartSent();

  /// Holds an inbound control frame if it arrived after live `audio:start`
  /// while the discard fence is still active.
  bool holdControlFrameIfLive(Object frame) =>
      _discardFence.holdControlFrame(frame);

  /// Ends a live discard fence once audio transmits or PTT releases,
  /// handing any held control frames to the normal path in order.
  void noteLiveAudioSent() {
    if (_wireIsLive == true && _discardFence.isActive) {
      _discardFence.releaseAndReplay();
    }
  }

  /// Arms the inbound frame fence until the matching discard stop ack arrives
  /// (bounded by [timeout]) and returns its token so an older ack cannot clear
  /// a newer fence.
  int beginDiscardUntilAck({
    bool forLive = false,
    Duration timeout = kDiscardFenceTimeout,
  }) =>
      _discardFence.arm(forLive: forLive, timeout: timeout);

  /// Inbound transcript frames are the yielded/aborted attempt's until this clears.
  bool get discardingYieldedFrames => _discardFence.isActive;

  /// True only once live `audio:start` has left and held control frames belong
  /// to the opening live utterance.
  bool get holdingLiveControl => _discardFence.isHoldingControl;

  /// Drops held frames ONLY when the matching stop ack actually arrives.
  void yieldedStopAcknowledged([int? token]) => _discardFence.acknowledge(token);

  /// Ends an active discard fence for any non-ack reason (optionally scoped to
  /// [token]) and replays any held control frames in order.
  void releaseDiscardFence([int? token]) => _discardFence.releaseAndReplay(token);

  /// Disposes the discard fence after replaying any held control frames.
  void disposeDiscardFence() => _discardFence.dispose();

  /// A recovery attempt opened the wire (`recovery_leg_wire.dart` `_runOnWire`).
  /// Every earlier attempt of the same range is superseded from here on.
  void openedRecovery({
    required String attemptId,
    required String recordingId,
    required int rangeStartSample,
    required int rangeEndSample,
    required int rangeMs,
    ArticleReplayCursor? cursor,
    bool recordOnly = false,
  }) {
    final String key = '$recordingId@$rangeStartSample-$rangeEndSample';
    for (final _Attempt a in _attempts.values) {
      if (a.rangeKey == key) {
        a.superseded = true;
        a.onLate = null;
      }
    }
    _attempts.remove(attemptId);
    _attempts[attemptId] = _Attempt(
        recordingId: recordingId,
        rangeKey: key,
        rangeMs: rangeMs,
        cursor: cursor,
        recordOnly: recordOnly || _withRows.contains(recordingId));
    while (_attempts.length > kLedgerCapacity) {
      _attempts.remove(_attempts.keys.first);
    }
    _wireAttemptId = attemptId;
    _wireIsLive = false;
    _wireYielded = false;
    _publishRecovery();
  }

  /// The attempt id the session open on the wire answers to — the live
  /// attempt's ([liveAttemptId], stamped on its `audio:start`) or the
  /// registered recovery's — or null when that cannot be said.
  String? wireEchoId({String? liveAttemptId}) => switch (_wireIsLive) {
        true => liveAttemptId,
        false => _wireAttemptId,
        null => null,
      };

  /// A terminal final's receipt [echo] names a session OTHER than the one open
  /// on the wire. Such a frame must not touch the open session's segment
  /// buffer or close its PROCESSING (`ptt_inbound.dart`), and is settled on its
  /// own (`chat_utterance_owner.dart`). A null echo, or a wire that cannot be
  /// named, is never foreign: the frame keeps today's path.
  bool isForeignEcho(String? echo, {String? liveAttemptId}) {
    final String? wire = wireEchoId(liveAttemptId: liveAttemptId);
    return echo != null && wire != null && echo != wire;
  }

  /// Codex rc3 ④ — the live attempts this phone opened, with the article each
  /// was filed under (null for an ordinary press). A late terminal final whose
  /// receipt names one that is no longer the live attempt belongs to THAT
  /// recording, never to the one running now.
  final Map<String, String?> _liveArticles = <String, String?>{};

  /// NR-362 — those of them whose words were meant for the computer.
  final Set<String> _liveForComputer = <String>{};
  bool liveWasForComputer(String attemptId) =>
      _liveArticles.containsKey(attemptId) && _liveForComputer.contains(attemptId);

  void noteLiveAttempt(String attemptId, String? articleId,
      {bool forComputer = false}) {
    if (forComputer) _liveForComputer.add(attemptId);
    _liveArticles.remove(attemptId);
    _liveArticles[attemptId] = articleId;
    while (_liveArticles.length > kLedgerCapacity) {
      _liveForComputer.remove(_liveArticles.keys.first);
      _liveArticles.remove(_liveArticles.keys.first);
    }
  }

  String? articleOfLive(String attemptId) => _liveArticles[attemptId];

  /// Card RC6 (F2 ③) — live attempts whose owed tail was handed to a recovery
  /// WITHOUT their terminal final (the stop wait or its grace ran out). Their
  /// words are the recovery's now: a late final of one of them is dropped,
  /// which is RC-N's rule for a result a newer attempt already covers.
  final Set<String> _supersededLive = <String>{};

  void supersedeLive(String attemptId) {
    _supersededLive.add(attemptId);
    while (_supersededLive.length > kLedgerCapacity) {
      _supersededLive.remove(_supersededLive.first);
    }
  }

  bool isSupersededLive(String attemptId) => _supersededLive.contains(attemptId);

  /// NR-362 — whether the rows of [attemptId] are 「record only」: the user had
  /// chosen that, or words of the same recording stood on a row before it
  /// began. True for an attempt nobody here knows: unknown is never 「not sent」.
  bool isRecordOnly(String attemptId) =>
      _attempts[attemptId]?.recordOnly ?? true;

  String? recordingOf(String attemptId) => _attempts[attemptId]?.recordingId;

  /// NR-362 — a recovery of [recordingId] has put words on a row the user can
  /// send. A late row of the press itself then repeats them. A recovery whose
  /// rows are 「record only」 does not count: nothing of it can be sent.
  bool recoveryOffersWordsOf(String recordingId) => _attempts.values
      .any((_Attempt a) => a.recordingId == recordingId && a.offers);

  /// Whether a recovery of [recordingId] has been opened in this process.
  bool recoveryOpenedFor(String recordingId) =>
      _attempts.values.any((_Attempt a) => a.recordingId == recordingId);

  /// NR-362 — recordings of which words already stand on a row. The recording's
  /// own file says it too (`kConfigSnapshotWordsOnRows`), for after a restart;
  /// this copy is what a recovery that is just being prepared reads.
  final Set<String> _withRows = <String>{};

  /// True the first time for [recordingId]. [by] is the recovery that wrote the
  /// row, null for the press itself. [sendable]: the row was sent, or the user
  /// can send it. Then every OTHER attempt of the recording offers nothing any
  /// more, also one that is already on the line: it repeats these words. A row
  /// that is not sendable takes nothing away from the others, or words could
  /// end up on the page with no button at all.
  bool noteWordsOnRows(String recordingId, {String? by, required bool sendable}) {
    if (sendable) {
      for (final MapEntry<String, _Attempt> a in _attempts.entries) {
        if (a.value.recordingId != recordingId) continue;
        if (a.key == by) {
          a.value.offers = true;
        } else {
          a.value.recordOnly = true;
        }
      }
    }
    if (!_withRows.add(recordingId)) return false;
    while (_withRows.length > kLedgerCapacity) {
      _withRows.remove(_withRows.first);
    }
    return true;
  }

  /// Whether this ledger has ever seen [attemptId].
  bool knows(String attemptId) => _attempts.containsKey(attemptId);

  /// The attempt's wait ended (`_runOnWire` returned).
  ///
  /// Codex rc3 ⑥ — [awaitingVerdict]: it ended WITHOUT its result, so the leg
  /// is about to judge it (`_finish`, which awaits storage before it writes a
  /// failure). Until [failed] or [verdictGiven], the attempt already routes as
  /// a late failed one, and a result that lands in that gap is kept for
  /// [failed]'s hook instead of being minted as an ordinary row that nothing
  /// ever settles.
  void concluded(String attemptId, {bool awaitingVerdict = false}) {
    final _Attempt? a = _attempts[attemptId];
    if (a == null) return;
    a.concluded = true;
    _publishRecovery();
    if (awaitingVerdict && !a.superseded) {
      a
        ..failed = true
        ..pendingVerdict = true;
    }
  }

  /// The attempt was closed as FAILED (`recovery_leg_settle.dart` `_finish`).
  /// [onLate] is called once if its terminal final still arrives while no
  /// newer attempt covers its range — or at once, with a result that already
  /// arrived while the verdict was being written.
  void failed(String attemptId, {LateAttemptResult? onLate}) {
    final _Attempt? a = _attempts[attemptId];
    if (a == null) return;
    a
      ..concluded = true
      ..failed = true
      ..pendingVerdict = false
      ..onLate = a.superseded ? null : onLate;
    _publishRecovery();
    final (List<String>, Object)? b = a.buffered;
    a.buffered = null;
    if (b != null) lateResultLanded(attemptId, b.$1, b.$2);
  }

  /// Codex rc3 ⑥ — the leg wrote a verdict that is not a failure (rows came
  /// back, a shortfall, an empty result…): the provisional late-failed routing
  /// ends and a kept result is dropped (its row, if any, already exists).
  void verdictGiven(String attemptId) {
    final _Attempt? a = _attempts[attemptId];
    if (a == null || !a.pendingVerdict) return;
    a
      ..pendingVerdict = false
      ..failed = false
      ..buffered = null;
  }

  AttemptRoute routeOf(String attemptId) {
    final _Attempt? a = _attempts[attemptId];
    if (a == null) return AttemptRoute.current;
    if (a.superseded) return AttemptRoute.superseded;
    if (!a.concluded) return AttemptRoute.current;
    return a.failed ? AttemptRoute.lateFailed : AttemptRoute.concluded;
  }

  /// The cursor [attemptId] was opened with, or null when its range is not
  /// inside an article (its rows are ordinary rows).
  ArticleReplayCursor? cursorOf(String attemptId) => _attempts[attemptId]?.cursor;

  /// The fed range's length, for a late row that has no buffer to sum.
  int? rangeMsOf(String attemptId) => _attempts[attemptId]?.rangeMs;

  /// A late failed attempt's terminal final settled: hand it to the leg, once.
  void lateResultLanded(String attemptId, List<String> rowIds, Object finalFrame) {
    final _Attempt? a = _attempts[attemptId];
    final LateAttemptResult? f = a?.onLate;
    if (a != null && f == null && a.pendingVerdict) {
      a.buffered ??= (rowIds, finalFrame); // Codex rc3 ⑥ — for [failed]
      return;
    }
    if (a == null || f == null) return;
    a.onLate = null;
    f(rowIds, finalFrame);
  }
}
