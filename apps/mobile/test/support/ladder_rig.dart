// NR-354 — the REAL [SocketCore] under a REAL [PttSession], with only the socket.io
// adapter scripted. That is the layer the fault lived in: `FakeSocketTransport
// .connect` never throws, so a refused handshake could not be produced with it.

import 'dart:async';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/ptt/mic_permission.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/instance_probe.dart' show HealthReading;
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show PairEntry;

import 'di.dart';
import 'fakes.dart';

enum DialOutcome { connectOk, connectError, hang }

class DialRecord {
  DialRecord({required this.url, required this.auth});
  final String url;
  final Map<String, dynamic> auth;
}

class ScriptedSocketAdapter implements SocketAdapter {
  ScriptedSocketAdapter({required this.onConnectAttempt});

  final void Function(ScriptedSocketAdapter adapter) onConnectAttempt;
  void Function()? _onConnect;
  void Function(dynamic reason)? _onDisconnect;
  void Function(dynamic err)? _onConnectError;
  Object? pairAck;
  Object? reconnectAck;

  void fireConnect() => _onConnect?.call();
  void fireConnectError(Object err) => _onConnectError?.call(err);
  void fireDisconnect(String reason) => _onDisconnect?.call(reason);

  @override
  void connect() => onConnectAttempt(this);

  @override
  void disconnect() {}

  @override
  void dispose() {}

  @override
  void onConnect(void Function() cb) => _onConnect = cb;

  @override
  void onDisconnect(void Function(dynamic reason) cb) => _onDisconnect = cb;

  @override
  void onConnectError(void Function(dynamic err) cb) => _onConnectError = cb;

  @override
  void onReconnectAttempt(void Function(int attempt) cb) {}

  @override
  void onReconnect(void Function(int attempt) cb) {}

  @override
  void onAny(void Function(String event, List<dynamic> args) cb) {}

  @override
  void emit(String event, Object? data) {}

  @override
  void emitWithAck(String event, Object? data, void Function(dynamic resp) ack) {
    if (event == FlowMicEvents.mobilePair) {
      ack(pairAck ?? <String, Object?>{'error': 'NO_PAIR_ACK'});
    } else if (event == FlowMicEvents.mobileReconnect) {
      ack(reconnectAck ?? <String, Object?>{'ok': true});
    } else {
      ack(<String, Object?>{'ok': true});
    }
  }
}

class LadderRig {
  LadderRig({
    DateTime Function()? clock,
    MicPermissionFlow? micPermission,
    RetainedAudioSpill? spill,
  }) {
    core = SocketCore(
      adapterFactory: (String url, Map<String, dynamic> opts) {
        final Map<String, dynamic> auth =
            Map<String, dynamic>.from(opts['auth'] as Map<dynamic, dynamic>);
        dials.add(DialRecord(url: url, auth: auth));
        final ScriptedSocketAdapter a = ScriptedSocketAdapter(
          onConnectAttempt: (ScriptedSocketAdapter adapter) {
            adapters.add(adapter);
            adapter.pairAck = nextPairAck;
            adapter.reconnectAck = nextReconnectAck;
            switch (nextOutcome) {
              case DialOutcome.connectOk:
                adapter.fireConnect();
              case DialOutcome.connectError:
                adapter.fireConnectError(nextConnectError);
              case DialOutcome.hang:
                break;
            }
          },
        );
        return a;
      },
    );
    session = newTestSession(
      transport: core,
      audio: AudioCapture(recorder: recorder, spill: spill),
      micPermission: micPermission,
    );
    if (clock != null) {
      session.reconnect.lagWindow.clock = clock;
    }
    session.healthReader =
        (Uri url, Duration timeout) async => HealthReading.offline;
  }

  final FakeAudioRecorder recorder = FakeAudioRecorder();
  late final SocketCore core;
  late final PttSession session;
  final List<DialRecord> dials = <DialRecord>[];
  final List<ScriptedSocketAdapter> adapters = <ScriptedSocketAdapter>[];

  DialOutcome nextOutcome = DialOutcome.connectOk;
  Object nextConnectError = 'Error: AUTH_TOKEN_INVALID';
  Object? nextPairAck;
  Object? nextReconnectAck = const <String, Object?>{
    'pairing_id': 'pair-1',
    'pc_name': 'Study PC',
    'pc_id': 'pc-1',
    'pc_machine_uid': 'mach-1',
    'pc_online': true,
  };

  /// Pairs with a LAN computer; the ladder is running when this completes.
  Future<void> pair({String token = 'tok-first-00000000000000000000000'}) {
    nextOutcome = DialOutcome.connectOk;
    nextPairAck = <String, Object?>{
      'token': token,
      'pc_name': 'Study PC',
      'pc_instance_id': 'inst-1',
      'pc_id': 'pc-1',
      'pc_machine_uid': 'mach-1',
      'channel': 'standalone',
    };
    return session.pair(PairEntry.parse('1234'), endpoint: 'ws://192.0.2.5:41879');
  }

  void pairSync(
    FakeAsync async, {
    String token = 'tok-first-00000000000000000000000',
  }) {
    unawaited(pair(token: token));
    async.flushMicrotasks();
  }

  void disposeSync(FakeAsync async) {
    session.debugStopIdlePresencePoll();
    unawaited(session.dispose());
    async.flushMicrotasks();
    unawaited(core.close());
    async.flushMicrotasks();
  }
}
