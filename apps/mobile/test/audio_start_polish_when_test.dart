// Card LAT-3 — `audio:start` sets `polish_when: 'needed'` only on live
// realtime push-to-talk presses (not translate/organize, not continuous, not
// recovery backfill).
//
// Asserts directly on the emitted `audio:start` frame maps via FakeSocketTransport
// as well as pinning the pure decision function `polishWhenForAudioStart`.

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/float/float_bubble_channel.dart';
import 'package:flowmic/src/float/float_surface.dart';
import 'package:flowmic/src/permission/os_permission.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/recovery_identity.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart'
    show EventEnvelope, SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show
        Delivery,
        FlowMode,
        SendPolicy,
        kAudioStartPolishWhenKey,
        kAudioStartPolishWhenNeeded;
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/article_rig.dart';
import 'support/di.dart';
import 'support/fakes.dart';

class _TestFloatPlatform extends FloatBubblePlatform {
  final FloatCapabilities _caps = const FloatCapabilities(
    sdkInt: 34,
    overlaySupported: true,
    overlayGranted: true,
    notificationsGranted: true,
    running: false,
  );
  @override
  Stream<FloatBubbleEvent> get events => const Stream<FloatBubbleEvent>.empty();
  @override
  Future<FloatCapabilities> capabilities() async => _caps;
  @override
  Future<void> openOverlaySettings() async {}
  @override
  Future<FloatStartResult> start(FloatStartConfig config) async =>
      const FloatStartResult.ok();
  @override
  Future<void> stop() async {}
  @override
  Future<void> render(FloatRenderState state) async {}
  @override
  Future<void> dispose() async {}
}

class _GrantedPermission implements OsPermissionPort {
  @override
  Future<OsPermissionProbe> status() async => OsPermissionProbe.granted;
  @override
  Future<OsPermissionProbe> request() async => OsPermissionProbe.granted;
  @override
  Future<void> openSettings() async {}
}

Map<String, Object?> _lastAudioStart(FakeSocketTransport transport) {
  final List<EventEnvelope> starts =
      transport.emittedWhere(FlowMicEvents.audioStart);
  expect(starts, isNotEmpty, reason: 'positive control: audio:start emitted');
  return starts.last.data! as Map<String, Object?>;
}

void main() {
  test('polishWhenForAudioStart pins all mode x isLivePress x isContinuous', () {
    for (final FlowMode mode in FlowMode.values) {
      for (final bool isLive in <bool>[false, true]) {
        for (final bool isContinuous in <bool>[false, true]) {
          final String? expected =
              (mode == FlowMode.realtime && isLive && !isContinuous)
                  ? kAudioStartPolishWhenNeeded
                  : null;
          expect(
            polishWhenForAudioStart(
              mode: mode,
              isLivePress: isLive,
              isContinuous: isContinuous,
            ),
            expected,
            reason:
                'mode=${mode.name} isLive=$isLive isContinuous=$isContinuous',
          );
        }
      }
    }
  });

  test('PttSession.pttDown emits polish_when=needed on live realtime press',
      () async {
    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    addTearDown(() async {
      await session.dispose();
      await transport.close();
    });
    giveSessionAPairedIdentity(session);
    transport.pushStatus(SocketStatus.connected);

    expect(
      await session.pttDown(mode: FlowMode.realtime, sourceLang: 'zh'),
      isTrue,
    );
    final Map<String, Object?> frame = _lastAudioStart(transport);
    expect(frame[kAudioStartPolishWhenKey], kAudioStartPolishWhenNeeded);

    await session.pttUp();
  });

  test('realtime live press sends polish_when=needed across policies, channels, '
      'and both in-app and floating buttons', () async {
    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    final TimelineStore store = newTestStore(owner: SessionOwnerProbe(session));
    final DestinationController destination = DestinationController();
    final ChatController controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: store,
      destination: destination,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(),
    );
    final FloatSurface floatSurface = FloatSurface(
      controller: controller,
      platform: _TestFloatPlatform(),
      notificationPermission: _GrantedPermission(),
    );
    addTearDown(() async {
      floatSurface.dispose();
      await controller.dispose();
      destination.dispose();
      store.dispose();
      await session.dispose();
      await transport.close();
    });
    giveSessionAPairedIdentity(session);
    transport.pushStatus(SocketStatus.connected);
    await pumpEventQueue();

    // Direct policy on LAN channel (in-app button).
    session.serverChannel.value = ServerChannel.lan;
    await controller.setSendPolicy(SendPolicy.direct);
    expect(await controller.pttDown(), isTrue);
    expect(_lastAudioStart(transport)['polish_when'], 'needed');
    await controller.pttCancel();

    // Manual policy on cloud relay channel (in-app button).
    session.serverChannel.value = ServerChannel.cloudRelay;
    await controller.setSendPolicy(SendPolicy.manual);
    expect(await controller.pttDown(), isTrue);
    expect(_lastAudioStart(transport)['send_policy'], 'manual');
    expect(_lastAudioStart(transport)['polish_when'], 'needed');
    await controller.pttCancel();

    // Edit-sheet append (foldIntoBuffer: true).
    expect(await controller.pttDown(foldIntoBuffer: true), isTrue);
    expect(_lastAudioStart(transport)['send_policy'], 'manual');
    expect(_lastAudioStart(transport)['polish_when'], 'needed');
    await controller.pttCancel();

    // Floating talk button (forceDirect: true via FloatSurface.pressDown).
    expect(await floatSurface.enter(), isTrue);
    expect(await floatSurface.pressDown(), isTrue);
    expect(_lastAudioStart(transport)['send_policy'], 'direct');
    expect(_lastAudioStart(transport)['polish_when'], 'needed');
    await floatSurface.pressCancel();
  });

  test('translate, organize, continuous, and beginBackfill omit polish_when',
      () async {
    final ArticleRig r = ArticleRig();
    addTearDown(r.dispose);
    await pumpEventQueue();

    // Translate press -> key absent.
    r.controller.setMode(FlowMode.translate);
    expect(await r.controller.pttDown(), isTrue);
    expect(_lastAudioStart(r.transport).containsKey('polish_when'), isFalse);
    await r.controller.pttCancel();

    // Organize press -> key absent.
    r.controller.setMode(FlowMode.organize);
    expect(await r.controller.pttDown(), isTrue);
    expect(_lastAudioStart(r.transport).containsKey('polish_when'), isFalse);
    await r.controller.pttCancel();
    await pumpEventQueue();

    // Continuous recording in realtime -> key absent.
    r.controller.setMode(FlowMode.realtime);
    await r.startRecording();
    final Map<String, Object?> contFrame = _lastAudioStart(r.transport);
    expect(contFrame['continuous'], isTrue);
    expect(contFrame.containsKey('polish_when'), isFalse);
    await r.controller.pttUp();
    await r.say('continuous done', 0, isSegment: false);
    r.session.endContinuous();
    await pumpEventQueue();

    // Backfill / recovery leg -> key absent (bare and with RecoveryIdentity).
    expect(
      r.session.beginBackfill(mode: FlowMode.realtime, sourceLang: 'zh'),
      BackfillStart.started,
    );
    final Map<String, Object?> bareBackfill = _lastAudioStart(r.transport);
    expect(bareBackfill['delivery'], Delivery.none.name);
    expect(bareBackfill.containsKey('polish_when'), isFalse);
    r.session.abortBackfill();

    const RecoveryIdentity identity = RecoveryIdentity(
      recordingId: 'rec-1',
      jobId: 'job-1',
      attemptId: 'att-1',
      operationId: 'op-1',
      attemptKind: RecoveryAttemptKind.autoRetry,
      range: RecoverySampleRange(0, 16000),
      audioFormatVersion: 1,
    );
    expect(
      r.session.beginBackfill(
        mode: FlowMode.realtime,
        sourceLang: 'zh',
        identity: identity,
      ),
      BackfillStart.started,
    );
    final Map<String, Object?> journalBackfill = _lastAudioStart(r.transport);
    expect(journalBackfill['delivery'], Delivery.none.name);
    expect(journalBackfill.containsKey('polish_when'), isFalse);
    r.session.abortBackfill();
  });
}
