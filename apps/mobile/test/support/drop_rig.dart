// NR-478 / NR-479 / NR-480 - one press on the real phone chain (Rc3Rig) against
// a relay that behaves like the real one where these three faults live:
//   - a socket that dropped and came back is in NO room until `mobile:reconnect`
//     is answered, and audio frames sent before that reach no recording;
//   - the recording outlives the drop, the ack says how far it was heard, and an
//     `audio:stop` closes it with what was heard BY THEN;
//   - a frame sent into a dead socket is accepted and gone. FakeSocketTransport
//     throws there, which the real SocketCore does not (ptt_capture_pump.dart
//     `_noteUplinkStatus` has the measurement), and the difference matters: the
//     phone believes such a stop has left.
//
// Used under `tester.runAsync`, like Rc3Rig.

import 'dart:async';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/session/instance_probe.dart' show HealthReading;
import 'package:flowmic/src/signaling/server_capabilities.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/timeline/timeline_entry.dart';

import 'rc3_rig.dart';

const String kDropToken = 'tok-drop-abcdefghijklmnopqrstuvwxyz0123456';

class DropRelay extends Rc3Relay {
  /// What left the phone, in order. `LOST:` = into a dead socket, `NOROOM:` =
  /// into a live one the relay had not let in yet.
  final List<String> wire = <String>[];

  /// The recording the relay holds: the sequence numbers it heard.
  bool open = false;
  final Set<int> heard = <int>{};
  bool _inRoom = true;
  int _socket = 0;

  /// Recordings the relay threw away on a `discard` stop.
  int discarded = 0;

  /// Final frames wait this long after the stop, like a real engine's flush.
  Duration flush = const Duration(milliseconds: 60);

  /// False: a stop is taken, the sentence never comes back.
  bool answersStop = true;
  String Function(int pieces) textOf = (int n) => 'heard $n pieces';

  Completer<void>? holdDial;
  Completer<void>? holdRejoin;

  /// What [holdRejoin] holds up: the relay's answer, on its way back (true), or
  /// the question, on its way there. In the first case the relay has let the
  /// phone in already, and an early `audio:stop` really closes the recording.
  bool letInBeforeAnswer = true;

  /// The next this many `mobile:reconnect` answers are lost on the way back.
  int loseAcks = 0;

  /// Error codes the next asks are refused with.
  final List<Map<String, Object?>> refusals = <Map<String, Object?>>[];

  /// True: the ask of the first socket stays unanswered after a redial, instead
  /// of being given up as SocketCore does when it replaces its adapter.
  bool askSurvivesRedial = false;
  void Function()? _failPendingAsk;

  /// The line died after [last] was heard and nobody has noticed: what was sent
  /// since is taken back, and what is sent from now on goes nowhere.
  void deadFrom(Set<int> last) {
    heard
      ..clear()
      ..addAll(last);
    _dead = true;
  }

  bool _dead = false;

  void drop() {
    _inRoom = false;
    _dead = false;
    _socket++;
    wire.add('drop');
    pushStatus(SocketStatus.disconnected);
  }

  @override
  Future<void> connect({
    required String url,
    String? token,
    String? jwt,
    String? pinFingerprint,
  }) async {
    connectCalls++;
    final int socket = ++_socket;
    _inRoom = false;
    // SocketCore gives up on the asks of the socket it replaces.
    if (!askSurvivesRedial) _failPendingAsk?.call();
    pushStatus(SocketStatus.connecting);
    wire.add('dialling');
    await holdDial?.future;
    if (socket != _socket) throw StateError('superseded');
    pushStatus(SocketStatus.connected);
  }

  @override
  void emit(String event, Object? payload) {
    final bool audio = event.startsWith('audio:');
    final String name = event == FlowMicEvents.audioChunk
        ? 'chunk${(payload! as Map<String, Object?>)['seq']}'
        : event == FlowMicEvents.audioStop &&
                (payload as Map<String, Object?>?)?['discard'] == true
            ? 'discard'
            : event;
    if (_dead || currentStatus != SocketStatus.connected) {
      if (audio) wire.add('LOST:$name');
      return;
    }
    if (!_inRoom) {
      if (audio) wire.add('NOROOM:$name');
      return;
    }
    if (audio) wire.add(name);
    if (event == FlowMicEvents.audioChunk) {
      if (open) heard.add((payload! as Map<String, Object?>)['seq']! as int);
      if (Rc3Relay.isRecovery(starts.last)) super.emit(event, payload);
      return;
    }
    super.emit(event, payload);
    if (event == FlowMicEvents.audioStart) {
      open = true;
      heard.clear();
    } else if (event == FlowMicEvents.audioStop && open) {
      open = false;
      if (name == 'discard') {
        discarded++;
        return;
      }
      if (!answersStop) return;
      final Map<String, Object?> f = sentence(Rc3Stop(starts.last, heard.length));
      final int socket = _socket;
      Timer(flush, () {
        if (socket == _socket) pushIncoming(FlowMicEvents.sttFinal, f);
      });
    }
  }

  Map<String, Object?> sentence(Rc3Stop stop, {String? text}) =>
      terminal(stop, text: text ?? textOf(stop.fed), durationMs: 200 * stop.fed)
        ..removeWhere((String _, Object? v) => v == null);

  @override
  Future<R> emitWithAck<R>(
    String event,
    Object? payload, {
    Duration timeout = const Duration(seconds: 3),
  }) async {
    if (event != FlowMicEvents.mobileReconnect) {
      return super.emitWithAck<R>(event, payload, timeout: timeout);
    }
    wire.add('rejoin asked');
    final int socket = _socket;
    final Completer<void> dead = Completer<void>();
    _failPendingAsk = () {
      if (!dead.isCompleted) dead.completeError(StateError('Socket torn down'));
    };
    final Completer<void>? hold = holdRejoin;
    if (hold != null && letInBeforeAnswer) _inRoom = true;
    final int? before = hold != null && letInBeforeAnswer ? _watermark : null;
    if (hold != null) {
      await Future.any<void>(<Future<void>>[hold.future, dead.future]);
    }
    if (socket != _socket) throw StateError('Socket torn down');
    _failPendingAsk = null;
    if (refusals.isNotEmpty) return refusals.removeAt(0) as R;
    if (loseAcks > 0) {
      loseAcks--;
      wire.add('ack lost');
      throw TimeoutException('ack timeout');
    }
    _inRoom = true;
    wire.add('rejoin answered');
    final int? last = hold != null && letInBeforeAnswer ? before : _watermark;
    return <String, Object?>{
      'pairing_id': 'pair-test-1',
      'pc_name': 'Test PC',
      'pc_online': true,
      // What the real relay says, or the phone rightly never recovers anything.
      'capabilities': <String>[
        kCapabilityCoverageReceipt,
        kCapabilityDeliveryNoneSafe,
        kCapabilityIdempotentOperation,
      ],
      'audio_last_contiguous_seq': ?last,
    } as R;
  }

  int? get _watermark {
    if (!open) return null;
    int last = -1;
    while (heard.contains(last + 1)) {
      last++;
    }
    return last;
  }
}

class DropRig {
  DropRig._(this.r, this.relay);
  final Rc3Rig r;
  final DropRelay relay;

  static Future<DropRig> open({
    bool journal = true,
    Duration processingTimeout = const Duration(seconds: 15),
  }) async {
    final DropRelay relay = DropRelay();
    final Rc3Rig r = await Rc3Rig.open(
      relay: relay,
      fixedRecordOnly: false,
      retainAudio: journal,
      processingTimeout: processingTimeout,
    );
    r.session.healthReader = (Uri u, Duration d) async => HealthReading.offline;
    r.session.reconnect.configure(url: 'ws://x', token: kDropToken, replaceToken: true);
    r.session.reconnect.start();
    return DropRig._(r, relay);
  }

  /// Dial now instead of after the ladder's first second.
  void dialNow() => r.session.reconnect.kickNow(reason: 'test');

  Future<void> settle([int ms = 20]) async {
    await Future<void>.delayed(Duration(milliseconds: ms));
    await pumpEventQueueOnce();
  }

  static Future<void> pumpEventQueueOnce() async {
    for (int i = 0; i < 20; i++) {
      await Future<void>.delayed(Duration.zero);
    }
  }

  Future<void> until(bool Function() done, {int seconds = 6}) =>
      r.until(done, max: Duration(seconds: seconds));

  Future<void> feed(int ms) => r.feedMs(ms);

  /// The sentences this phone put on the wire for the computer to type.
  List<Object?> get typed => <Object?>[
        for (final EventEnvelope e in r.relay.emittedWhere(FlowMicEvents.injectRequest))
          (e.data! as Map<Object?, Object?>)['text'],
      ];

  List<String> get rows => <String>[
        for (final TimelineEntry e in r.timeline.entries)
          if (!e.deleted) '${e.sourceText} / ${e.delivery.name}',
      ];

  Future<void> dispose() => r.dispose();
}
