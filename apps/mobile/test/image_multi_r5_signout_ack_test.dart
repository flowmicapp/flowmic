import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/auth/account_store.dart';
import 'package:flowmic/src/auth/login_controller.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/connections_controller.dart';
import 'package:flowmic/src/session/image_payload.dart';
import 'package:flowmic/src/session/image_send_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/pc_presence_probe.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/temp_teardown.dart';

final Uint8List _kPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwwZGP6DQAMA'
  'SUkJeJw9PL4AAAAASUVORK5CYII=',
);

class _Ref implements PickedImageRef {
  _Ref(this._bytes);

  final Uint8List _bytes;

  @override
  Future<Uint8List> readBytes() async => _bytes;
}

class _Picker implements ImagePickerPort, ImageMultiPickerPort {
  List<PickedImageRef> nextRefs = const <PickedImageRef>[];

  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async =>
      nextRefs.isEmpty ? null : nextRefs.first.readBytes();

  @override
  Future<List<PickedImageRef>> pickImages(
    ImagePickSpec spec, {
    int limit = kImageMultiPickMax,
  }) async => nextRefs;
}

class _SignoutAckAdapter implements SocketAdapter {
  _SignoutAckAdapter({
    this.audioStopAckDelay = const Duration(milliseconds: 40),
    this.holdAudioStopAck = false,
  });

  final Duration audioStopAckDelay;
  final bool holdAudioStopAck;

  void Function()? _onConnect;
  void Function(dynamic)? _onDisconnect;
  final List<String> eventLog = <String>[];
  final List<Object?> audioStopEvents = <Object?>[];

  bool disconnected = false;
  bool disposed = false;
  bool sentDiscard = false;
  bool ackedBeforeDisconnect = false;
  Completer<void>? pingEntered;
  Completer<Object?>? pingGate;

  @override
  void connect() {
    disconnected = false;
    _onConnect?.call();
  }

  @override
  void disconnect() {
    disconnected = true;
    eventLog.add('disconnect');
  }

  @override
  void dispose() {
    disposed = true;
  }

  @override
  void emit(String event, Object? data) {
    eventLog.add(event);
    if (event == FlowMicEvents.audioStop) {
      audioStopEvents.add(data);
    }
  }

  @override
  void emitWithAck(
    String event,
    Object? data,
    void Function(dynamic) ack,
  ) {
    eventLog.add(event);
    if (event == FlowMicEvents.mobilePair) {
      ack(<String, Object?>{
        'pairing_id': 'p-cloud',
        'mobile_token': 'fm_${'0' * 64}',
        'pc_id': 'pc-cloud',
        'pc_instance_id': 'flowmic-cloud-instance',
        'pc_name': 'FlowMic Cloud',
        'room_uuid': 'room-1',
        'pc_online': true,
        'role': 'active',
      });
      return;
    }
    if (event == FlowMicEvents.heartbeat) {
      if (pingEntered != null && !pingEntered!.isCompleted) {
        pingEntered!.complete();
      }
      if (pingGate != null && !pingGate!.isCompleted) {
        pingGate!.future.then(ack);
        return;
      }
      ack(<String, Object?>{'ok': true});
      return;
    }
    if (event == FlowMicEvents.mobileReconnect) {
      ack(<String, Object?>{'ok': true, 'pc_online': true, 'role': 'active'});
      return;
    }
    if (event == FlowMicEvents.audioStop) {
      audioStopEvents.add(data);
      if (data is Map && data['discard'] == true) {
        sentDiscard = true;
      }
      if (holdAudioStopAck) return;
      Timer(audioStopAckDelay, () {
        if (!disconnected && !disposed) {
          ackedBeforeDisconnect = true;
          eventLog.add('audio:stop_ack');
          ack(<String, Object?>{'ok': true});
        }
      });
      return;
    }
  }

  @override
  void onAny(void Function(String, List<dynamic>) cb) {}

  @override
  void onConnect(void Function() cb) => _onConnect = cb;

  @override
  void onConnectError(void Function(dynamic) cb) {}

  @override
  void onDisconnect(void Function(dynamic) cb) => _onDisconnect = cb;

  @override
  void onReconnect(void Function(int) cb) {}

  @override
  void onReconnectAttempt(void Function(int) cb) {}

  void fireDisconnect([Object? reason = 'io client disconnect']) =>
      _onDisconnect?.call(reason);
}

Future<({
  SocketCore core,
  _SignoutAckAdapter adapter,
  PttSession session,
  LoginController login,
  ChatController controller,
  ConnectionsController connections,
  TimelineStore store,
  DestinationController destination,
  RetainedAudioStore? audioStore,
  RetainedAudioSpill? spill,
  Directory? tmpDir,
  FakeAudioRecorder recorder,
})> _buildRig({
  Duration audioStopAckDelay = const Duration(milliseconds: 40),
  bool holdAudioStopAck = false,
  bool withSpill = false,
  _Picker? picker,
  Future<Uint8List?> Function(Uint8List, int)? downscaler,
}) async {
  final _SignoutAckAdapter adapter = _SignoutAckAdapter(
    audioStopAckDelay: audioStopAckDelay,
    holdAudioStopAck: holdAudioStopAck,
  );
  final SocketCore core = SocketCore(
    adapterFactory: (String _, Map<String, dynamic> _) => adapter,
  );
  Directory? tmpDir;
  RetainedAudioStore? audioStore;
  RetainedAudioSpill? spill;
  if (withSpill) {
    tmpDir = await Directory.systemTemp.createTemp('flowmic-r5-signout-');
    audioStore = RetainedAudioStore(dir: tmpDir, clock: () => 0);
    await audioStore.open();
    spill = RetainedAudioSpill(store: audioStore);
  }
  final FakeAudioRecorder recorder = FakeAudioRecorder();
  final PttSession session = newTestSession(
    transport: core,
    audio: AudioCapture(recorder: recorder, spill: spill),
    stateMachine: FlowmicStateMachine(
      justDoneDuration: Duration.zero,
      sessionDropGrace: const Duration(milliseconds: 50),
    ),
    tokenStorage: InMemoryTokenStorage(),
  );
  final TimelineStore store = newTestStore();
  final DestinationController destination = DestinationController();
  late final LoginController login;
  late final ChatController controller;
  login = LoginController(
    transport: core,
    accountStore: InMemoryAccountStore(
      const CloudAccount(jwt: 'jwt-a', email: 'a@b.co'),
    ),
    saasEndpoint: 'https://saas.test:443',
    onBeforeAccountChange: () => controller.stopRecordingForAccountChange(),
  );
  await login.hydrate();
  spill?.recordingAccount.bind(() => login.email);
  final ConnectionsController connections = ConnectionsController(
    session: session,
    login: login,
    saasEndpoint: 'https://saas.test:443',
    healthReader: (Uri _, Duration _) async =>
        const HealthReading(ok: false, channel: null),
    presenceReader: (Uri _, String _, Duration _) async =>
        PcPresenceReading.unknown,
  );
  controller = ChatController(
    outboxStore: newTestOutboxStore(),
    outboxBlobs: InMemoryOutboxBlobStore(),
    session: session,
    store: store,
    destination: destination,
    syncGate: TimelineSyncGate(transport: core),
    localPrefs: InMemoryLocalPrefs(),
    imagePicker: picker ?? _Picker(),
    accountIdentity: () => login.email,
    deliveryResultTimeout: const Duration(milliseconds: 200),
    imageThumbnailEncoder: (Uint8List _) async => 'dGh1bWI=',
    imageDownscaler: downscaler ?? (Uint8List _, int _) async => null,
  );
  final ConnectOutcome out = await connections.enterCloud();
  expect(out.success, isTrue);
  session.serverChannel.value = ServerChannel.cloudRelay;
  expect(core.currentStatus, SocketStatus.connected);
  return (
    core: core,
    adapter: adapter,
    session: session,
    login: login,
    controller: controller,
    connections: connections,
    store: store,
    destination: destination,
    audioStore: audioStore,
    spill: spill,
    tmpDir: tmpDir,
    recorder: recorder,
  );
}

Future<void> _disposeRig(({
  SocketCore core,
  _SignoutAckAdapter adapter,
  PttSession session,
  LoginController login,
  ChatController controller,
  ConnectionsController connections,
  TimelineStore store,
  DestinationController destination,
  RetainedAudioStore? audioStore,
  RetainedAudioSpill? spill,
  Directory? tmpDir,
  FakeAudioRecorder recorder,
}) rig) async {
  rig.connections.dispose();
  rig.login.dispose();
  await rig.controller.dispose();
  await rig.session.dispose();
  await rig.core.disconnect();
  rig.destination.dispose();
  rig.store.dispose();
  await rig.spill?.dispose();
  await rig.audioStore?.dispose();
  if (rig.tmpDir != null) {
    await removeTempDir(rig.tmpDir!);
  }
}

void main() {
  test(
    'Item 1a: signOutCloud with recovery attempt in flight awaits delayed audio:stop {discard: true} ack before leaveRoom() disconnects SocketCore',
    () async {
      final rig = await _buildRig(
        audioStopAckDelay: const Duration(milliseconds: 40),
      );
      addTearDown(() => _disposeRig(rig));

      rig.session.articles.attempts.openedRecovery(
        attemptId: 'rec-1',
        recordingId: 'r-1',
        rangeStartSample: 0,
        rangeEndSample: 16000,
        rangeMs: 1000,
      );
      expect(rig.session.articles.attempts.wireAttemptInFlight, isTrue);

      await rig.connections.signOutCloud();
      await Future<void>.delayed(Duration.zero);

      expect(rig.adapter.sentDiscard, isTrue);
      expect(
        rig.adapter.ackedBeforeDisconnect,
        isTrue,
        reason: 'audio:stop {discard: true} ack must arrive before SocketCore teardown',
      );
      final int ackAt = rig.adapter.eventLog.indexOf('audio:stop_ack');
      final int dropAt = rig.adapter.eventLog.indexOf('disconnect');
      expect(ackAt, isNonNegative);
      expect(dropAt, greaterThan(ackAt));
      expect(rig.session.articles.attempts.wireYielded, isTrue);
      expect(rig.session.articles.attempts.discardingYieldedFrames, isFalse);
      expect(rig.login.isLoggedIn, isFalse);
      expect(rig.core.currentStatus, SocketStatus.disconnected);
    },
  );

  test(
    'Item 1b: signOutCloud with unacked recovery discard stop respects bounded kAccountChangeAckWait (~2s) and completes sign-out',
    () async {
      final rig = await _buildRig(holdAudioStopAck: true);
      addTearDown(() => _disposeRig(rig));

      rig.session.articles.attempts.openedRecovery(
        attemptId: 'rec-2',
        recordingId: 'r-2',
        rangeStartSample: 0,
        rangeEndSample: 16000,
        rangeMs: 1000,
      );

      final Stopwatch sw = Stopwatch()..start();
      await rig.connections.signOutCloud();
      sw.stop();

      expect(rig.adapter.sentDiscard, isTrue);
      expect(rig.adapter.ackedBeforeDisconnect, isFalse);
      expect(
        sw.elapsed,
        greaterThanOrEqualTo(const Duration(milliseconds: 1800)),
        reason: 'signOutCloud should wait for the bounded kAccountChangeAckWait before disconnecting',
      );
      expect(sw.elapsed, lessThan(const Duration(seconds: 5)));
      expect(rig.login.isLoggedIn, isFalse);
      expect(rig.core.currentStatus, SocketStatus.disconnected);
      expect(rig.session.articles.attempts.discardingYieldedFrames, isFalse);
    },
  );

  test(
    'Item 1c: signOutCloud during live continuous recording disconnects first so capture closes via stopContinuousOffline() without online audio:stop',
    () async {
      final rig = await _buildRig(withSpill: true);
      addTearDown(() => _disposeRig(rig));

      rig.session.continuous.begin();
      expect(await rig.session.pttDown(), isTrue);
      rig.recorder.feed(Uint8List(320));
      await Future<void>.delayed(Duration.zero);
      expect(rig.controller.isRecording, isTrue);

      await rig.connections.signOutCloud();
      await Future<void>.delayed(Duration.zero);

      expect(
        rig.adapter.audioStopEvents,
        isEmpty,
        reason: 'continuous recording stops offline after leaveRoom() instead of emitting audio:stop onto a socket about to disconnect',
      );
      expect(rig.session.audio.currentState, RecorderState.stopped);
      expect(rig.session.continuous.isActive, isFalse);
      expect(rig.login.isLoggedIn, isFalse);
      expect(rig.core.currentStatus, SocketStatus.disconnected);
    },
  );

  test(
    'Item 1d: existing pre-wire SaaS image batch signOutCloud (no recording or recovery) still completes immediately as accountChanged',
    () async {
      final _Picker picker = _Picker()..nextRefs = <_Ref>[_Ref(_kPng), _Ref(_kPng)];
      final rig = await _buildRig(picker: picker);
      addTearDown(() => _disposeRig(rig));
      rig.adapter.pingEntered = Completer<void>();
      rig.adapter.pingGate = Completer<Object?>();

      expect(rig.controller.imageSend.canSend, isTrue);

      final Future<ImageSendFailure?> sendFut = rig.controller.imageSend.pickAndSend();
      await rig.adapter.pingEntered!.future;

      await rig.connections.signOutCloud();
      rig.adapter.pingGate!.complete(<String, Object?>{'ok': true});
      await sendFut;

      expect(rig.login.isLoggedIn, isFalse);
      expect(rig.login.logoutNotice, LogoutNoticeCodes.serverUnconfirmed);
      expect(
        rig.controller.imageSend.batchSummaryForConnections?.abortReason,
        ImageBatchAbortReason.accountChanged,
      );
    },
  );
}
