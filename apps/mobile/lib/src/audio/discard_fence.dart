import 'dart:async';

/// State of the single wire discard fence guarding transitions across
/// `audio:stop {discard: true}`.
enum DiscardFencePhase {
  idle,

  /// Armed by an aborted recovery or account change; cleared on next live press.
  preLiveAbort,

  /// Armed by `yieldRecoveryForLive`; belongs to the opening live press until
  /// live `audio:start` leaves or the open aborts.
  yieldingToLive,

  /// Live `audio:start` has left while the stop's ack has not arrived yet;
  /// `stt:error` and `stt:engine-status` frames are held in arrival order.
  holdingLive,
}

/// Single owner for inbound discard-fence phase, timeout timer, and held
/// control frames across recovery-to-live transitions.
class DiscardFence {
  DiscardFencePhase _phase = DiscardFencePhase.idle;
  int _seq = 0;
  int _token = 0;
  Timer? _timer;
  final List<Object> _held = <Object>[];

  /// Invoked in arrival order when the fence ends without an ack or explicit
  /// cancel/teardown.
  void Function(Object frame)? onReplay;

  /// Invoked when the matching discard stop ack arrives with held frames from
  /// the stopped stream.
  void Function(List<Object> dropped)? onDropHeld;

  bool get isActive => _phase != DiscardFencePhase.idle;
  bool get isHoldingControl => _phase == DiscardFencePhase.holdingLive;

  int arm({
    required bool forLive,
    required Duration timeout,
  }) {
    releaseAndReplay();
    _seq += 1;
    final int token = _seq;
    _token = token;
    _phase = forLive
        ? DiscardFencePhase.yieldingToLive
        : DiscardFencePhase.preLiveAbort;
    _timer = Timer(timeout, () => releaseAndReplay(token));
    return token;
  }

  /// A new live press opened: only a fence armed for a live yield survives;
  /// any other lingering fence replays its held frames before the press sends.
  void onOpenedLive() {
    if (_phase != DiscardFencePhase.yieldingToLive) {
      releaseAndReplay();
    }
  }

  /// Live `audio:start` left the phone: hold arriving control frames in order.
  void onLiveStartSent() {
    if (_phase == DiscardFencePhase.yieldingToLive) {
      _phase = DiscardFencePhase.holdingLive;
    }
  }

  /// Live open aborted before `audio:start` (or live press settled): do not let
  /// a later press inherit an unstarted yield, and replay if still holding.
  void onLiveSettled() {
    if (_phase == DiscardFencePhase.yieldingToLive) {
      _phase = DiscardFencePhase.preLiveAbort;
    } else if (_phase == DiscardFencePhase.holdingLive) {
      releaseAndReplay();
    }
  }

  bool holdControlFrame(Object frame) {
    if (_phase != DiscardFencePhase.holdingLive) return false;
    _held.add(frame);
    return true;
  }

  /// The ONLY dropping method on [DiscardFence]: called strictly when the ack
  /// of the matching discarding `audio:stop` actually arrives.
  void acknowledge([int? token]) {
    if (token != null && token != _token) return;
    final List<Object> dropped = _takeHeldAndReset();
    if (dropped.isNotEmpty) {
      onDropHeld?.call(dropped);
    }
  }

  /// The ONE non-ack release path: ends an active fence (if [token] matches
  /// when given) and replays any held control frames in arrival order before
  /// the next frame is processed.
  void releaseAndReplay([int? token]) {
    if (token != null && token != _token) return;
    if (_phase == DiscardFencePhase.idle) return;
    final List<Object> replay = _takeHeldAndReset();
    final void Function(Object frame)? handler = onReplay;
    if (handler == null) return;
    for (final Object frame in replay) {
      handler(frame);
    }
  }

  /// Sole exception to the round-6 rule ("only acknowledge drops"): on session
  /// teardown, drop held frames silently without replaying and without touching
  /// [onReplay] / [onDropHeld] listeners, because sibling controllers (such as
  /// `ChatController`) may already be half-disposed.
  void dispose() {
    _takeHeldAndReset();
    onReplay = null;
    onDropHeld = null;
  }

  List<Object> _takeHeldAndReset() {
    _timer?.cancel();
    _timer = null;
    _token = 0;
    _phase = DiscardFencePhase.idle;
    if (_held.isEmpty) return const <Object>[];
    final List<Object> copy = List<Object>.of(_held);
    _held.clear();
    return copy;
  }
}
