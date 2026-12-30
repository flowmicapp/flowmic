// Part of reconnect.dart - back into the room, then the sound it missed.
//
// Moved out VERBATIM for the 800-line cap ([D-14]: a file at the cap is split
// before the next card touches it). Nothing else changed in the move.

part of 'reconnect.dart';

extension ReconnectRejoin on ReconnectCoordinator {
  /// NR-479 — sound this phone has recorded may still be missing at the relay: the
  /// link is down, or it is back and the relay has not answered the rejoin yet. An
  /// `audio:stop` sent now would arrive before that sound. False on a stopped
  /// ladder: nothing will ever be re-sent there, so there is nothing to wait for.
  bool get rejoinPending =>
      _running && (_droppedSinceConnect || _rejoinOf == _generation);

  /// The same steps as the reconnect edge, for the caller that asks again on a
  /// socket which never dropped (`_recheckHoldOut`, ptt/ptt_reconnect_ack.dart).
  Future<void> rejoinNow() => _fireRejoin();

  /// Fire the rejoin callback at most once per in-flight span, THEN replay the
  /// ring buffer. If a rapid flap re-enters before the prior re-join future
  /// resolves, skip — otherwise stacked callbacks emit `mobile:reconnect`
  /// repeatedly while a single ack is still pending.
  /// Correction (NR-479): 「skip」 lost the NEW socket. It was never asked
  /// for, so it stayed outside the room and the sound was replayed into nothing.
  /// Still one ask at a time, but the second follows as soon as the first is over.
  ///
  /// GA-04M — the ORDER is the whole point. The server only (re)establishes this
  /// socket's auth + roomUuid inside its `mobile:reconnect` handler, so buffered
  /// chunks emitted before that ack land on a room-less socket and are dropped
  /// server-side without a trace. The rejoin future completes when the ack has
  /// round-tripped (mobile_reconnect_flow awaits it with a 5 s timeout), so
  /// replaying in its continuation is the earliest moment a chunk has a host.
  /// A rejected rejoin does not throw — it completes false — so the ladder's
  /// next rung retries; the ring buffer holds 30 s and nothing is discarded.
  ///
  /// 🔴 NOTHING IS AWAITED BETWEEN CLEARING [_rejoinOf] AND [onReplayed]. A release
  /// that lands in such a gap would either wait for a hook that has already run,
  /// or put its stop in front of the sound.
  Future<void> _fireRejoin() async {
    final RejoinCallback? rejoin = _onReconnected;
    if (rejoin == null) {
      // No rejoin configured (the socket never left a room, or a unit harness):
      // there is no ack to wait for, so the ordering constraint is vacuous.
      _replayBuffered();
      onReplayed?.call();
      return;
    }
    if (_rejoinOf == _generation) {
      _rejoinAgain = true;
      return;
    }
    final int generation = _generation;
    _rejoinOf = generation;
    bool answered = true;
    try {
      await rejoin();
    } on Object {
      answered = false;
    }
    if (_rejoinOf == generation) _rejoinOf = null;
    // stop() (or stop() and start()) happened meanwhile: this answer is about a
    // ladder that no longer exists.
    if (!_running || generation != _generation) return;
    if (_rejoinAgain) {
      _rejoinAgain = false;
      if (transport.currentStatus == SocketStatus.connected) {
        return _fireRejoin();
      }
      return; // down again: the next connected edge asks
    }
    if (!answered || _droppedSinceConnect) return;
    _replayBuffered();
    onReplayed?.call();
  }

  /// Re-emit the 30 s ring buffer as `audio:chunk` frames. GA-04M: no
  /// `audio:start` is re-sent — the server session survived the drop inside its
  /// grace window (06 §2 resumeFromGrace), so a second start would dispose the
  /// very session these chunks belong to and lose everything said before the
  /// drop. seq stays monotonic, so the server's SeqTracker de-dupes.
  void _replayBuffered() {
    // 🔴 CARD RC-1a / AUDIT P1-2 - SOMEBODY ELSE MAY ALREADY BE SENDING THESE
    // SAMPLES, or there may be no session left to send them to. The gate is
    // supplied by `ptt_session.dart` and answers null (allowed) on every build
    // where the journal storage face is off, which is all of them today - so
    // this line is inert until card RC-1 turns that flag on.
    // 🔴 REFUSING IS NOT DELETING AND NOT SETTLING: the bytes stay in the ring
    // and in the journal, and the recovery leg is the party that sends them
    // under a proper attempt id.
    final ReplayRefusal? refusal = replayGate?.call();
    if (refusal != null) {
      debugPrint('[flowmic.reconnect] ring replay skipped: ${refusal.name}');
      return;
    }
    final chunks = bufferedChunksProvider();
    for (final c in chunks) {
      try {
        AudioEmitter.emitReplayChunk(transport, c);
        replayed.add(c);
      } catch (_) {
        // Wire dropped mid-replay: leave the rest for the next reconnect — the
        // ring buffer holds 30 s.
        return;
      }
    }
  }
}
