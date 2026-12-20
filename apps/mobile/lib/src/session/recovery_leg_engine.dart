// KL-3 — AN AUTOMATIC ATTEMPT FEEDS ONLY THE ENGINE ITS RECORDING WAS MADE FOR.
//
// A `part` of recovery_journal_leg.dart. The relay names the engine of every
// session it opens, before any audio reaches it (route_engine_watch.dart says
// where), so an automatic attempt whose recording names an engine
// (`recordedEngineOf`) waits for that frame after its `audio:start` and
// before its first byte. Another engine, or no named engine within
// [RecoveryTimeouts.engineStatus] ⇒ the attempt is refused like a busy
// session: nothing fed, no failure counted, the range stays owed. A `failed`
// frame is not a hold: the attempt goes on and fails with the relay's own
// code, as before KL-3. A press does not wait (it is the user's consent to
// the route that is up). Contract: docs/rebuild/15-DELIVERY-CHANNELS-STATES-
// AND-FAILURES.md §2.7, KL-3.
//
// PH-5 (the KL-3 corrections in the same section) — a refusal of the open
// (a terminal `stt:error`: no engine set up, quota, sign-in) arrives instead
// of an engine-status frame; it counts as a `failed` frame, so the relay's
// code reaches the manifest and the card as before KL-3. No engine named and
// no refusal within the bound is no longer a hold: the attempt fails with
// [kEngineNoAnswerCode], nothing fed, and the automatic budget and backoff
// apply.

part of 'recovery_journal_leg.dart';

/// Listens from before the `audio:start`, so the frame cannot be missed.
class _EngineWait {
  _EngineWait(
    this.recorded,
    this.attemptId,
    Stream<RouteEngineFrame> frames,
    Stream<SttStall> refusals,
    this._attempts,
  ) {
    _sub = frames.listen((RouteEngineFrame f) {
      _sawEngineStatus = true;
      if (f.failed) {
        if (!_failed.isCompleted) _failed.complete();
        return;
      }
      if (!_named.isCompleted && f.provider != null) {
        _named.complete(f);
      }
    });
    _refusals = refusals.listen((SttStall s) {
      refusalCode ??= s.code;
      if (!_refused.isCompleted) _refused.complete();
    });
    _attempts.yieldedListenable.addListener(_onYielded);
  }

  final String recorded;
  final String attemptId;
  final RecoveryAttemptLedger _attempts;
  final Completer<RouteEngineFrame> _named = Completer<RouteEngineFrame>();
  final Completer<void> _failed = Completer<void>();
  final Completer<void> _refused = Completer<void>();
  final Completer<void> _yielded = Completer<void>();
  late final StreamSubscription<RouteEngineFrame> _sub;
  late final StreamSubscription<SttStall> _refusals;

  bool _sawEngineStatus = false;

  /// PH-5 — the relay refused the open before naming an engine.
  String? refusalCode;

  /// True when `audio:start` was refused directly via `stt:error` before any
  /// `stt:engine-status` frame opened a server session.
  bool get refusedBeforeOpen => _refused.isCompleted && !_sawEngineStatus;

  void _onYielded() {
    if (_attempts.wasYielded(attemptId) && !_yielded.isCompleted) {
      _yielded.complete();
    }
  }

  Future<void> cancel() async {
    _attempts.yieldedListenable.removeListener(_onYielded);
    await _sub.cancel();
    await _refusals.cancel();
  }
}

/// What the wait decided. [noAnswer]: neither an engine nor a refusal came;
/// [refused]: the relay refused the open (`failed` / terminal `stt:error`);
/// [yielded]: live speech or account change yielded this attempt during wait.
enum _EngineCheck { feed, hold, noAnswer, refused, yielded }

extension RecoveryJournalLegEngine on RecoveryJournalLeg {
  _EngineWait? _engineWaitFor(_Candidate c, RecoveryIdentity identity) {
    if (identity.attemptKind != RecoveryAttemptKind.autoRetry) return null;
    final String? recorded = recordedEngineOf(c.manifest);
    return recorded == null
        ? null
        : _EngineWait(
            recorded,
            identity.attemptId,
            _session.routeEngine.frames,
            _session.fsm.sttErrorImmediate,
            _session.articles.attempts,
          );
  }

  /// [_EngineCheck.hold] and [_EngineCheck.noAnswer] ⇒ feed nothing.
  Future<_EngineCheck> _engineCheck(
      _EngineWait w, RecoveryIdentity identity) async {
    try {
      await Future.any<void>(<Future<void>>[
        w._named.future,
        w._failed.future,
        w._refused.future,
        w._yielded.future,
      ]).timeout(_timeouts.engineStatus, onTimeout: () {});
      if (w._yielded.isCompleted ||
          _session.articles.attempts.wasYielded(identity.attemptId)) {
        diag('audio.recovery.engine_check', <String, Object?>{
          'recording_id': identity.recordingId,
          'attempt_id': identity.attemptId,
          'recorded': w.recorded,
          'answered': null,
          'failed': w._failed.isCompleted,
          'refusal_code': w.refusalCode,
          'check': _EngineCheck.yielded.name,
        });
        return _EngineCheck.yielded;
      }
      // After `stt:engine-status {status: failed}`, the relay sends `stt:error
      // {code}` directly after it as a second frame; wait a short bounded time
      // for that code without feeding anything meanwhile.
      if (w._failed.isCompleted && !w._refused.isCompleted) {
        await Future.any<void>(<Future<void>>[
          w._refused.future,
          w._yielded.future,
        ]).timeout(_timeouts.failedOpenError, onTimeout: () {});
      }
      final RouteEngineFrame? f = w._named.isCompleted ? await w._named.future : null;
      final bool yielded = w._yielded.isCompleted ||
          _session.articles.attempts.wasYielded(identity.attemptId);
      final _EngineCheck check = yielded
          ? _EngineCheck.yielded
          : (w._refused.isCompleted || w._failed.isCompleted)
              ? _EngineCheck.refused
              : f == null
                  ? _EngineCheck.noAnswer
                  : f.provider != w.recorded
                      ? _EngineCheck.hold
                      : _EngineCheck.feed;
      diag('audio.recovery.engine_check', <String, Object?>{
        'recording_id': identity.recordingId,
        'attempt_id': identity.attemptId,
        'recorded': w.recorded,
        'answered': f?.provider,
        'failed': w._failed.isCompleted,
        'refusal_code': w.refusalCode,
        'check': check.name,
      });
      return check;
    } finally {
      await w.cancel();
    }
  }

  /// The engine the current route last answered with (pre-wire hold and the
  /// pending list's sentence).
  String? get _engineNow => _session.routeEngine.providerNow(
      channel: routeChannelWire(_session.serverChannel.value),
      pc: _session.pcMachineUid);
}
