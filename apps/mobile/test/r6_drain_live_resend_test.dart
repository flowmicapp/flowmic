import 'dart:async';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart'
    show EventEnvelope, SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show Delivery, FlowMode, InjectOrigin, SendPolicy;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';

class _GatedStore extends InMemoryOutboxStore {
  Completer<void>? loadEntered;
  Completer<void>? loadRelease;
  bool holdNextLoad = false;

  @override
  Future<List<OutboxItem>> loadPending() async {
    if (holdNextLoad) {
      holdNextLoad = false;
      loadEntered?.complete();
      loadEntered = null;
      await loadRelease?.future;
      loadRelease = null;
    }
    return super.loadPending();
  }
}

class _RecordedSend {
  _RecordedSend({
    required this.item,
    required this.origin,
    required this.userResend,
  });

  final OutboxItem item;
  final InjectOrigin origin;
  final bool userResend;
}

class _GatedHost implements OutboxDrainHost {
  DeliveryOutbox? box;
  final List<_RecordedSend> sends = <_RecordedSend>[];
  Completer<void>? ensureLinkEntered;
  Completer<bool>? ensureLinkRelease;
  final Map<String, ({Completer<void> entered, Completer<bool> release})>
      sendGates =
      <String, ({Completer<void> entered, Completer<bool> release})>{};

  @override
  LiveConnection get liveConnection => const LiveConnection(
        machineUid: 'mach-A',
        pairingIdentity: 'standalone|instance:inst-A',
        pcId: 'pc-A',
        channel: ServerChannel.lan,
      );

  @override
  Future<bool> ensureLink() async {
    final Completer<bool>? g = ensureLinkRelease;
    if (g != null) {
      ensureLinkRelease = null;
      ensureLinkEntered?.complete();
      ensureLinkEntered = null;
      return g.future;
    }
    return true;
  }

  @override
  Future<void> reseedDestination() async {}

  @override
  Future<bool> send(
    OutboxItem item,
    String targetPcId, {
    required InjectOrigin origin,
    Uint8List? imageBytes,
  }) async {
    final bool userResend = box!.consumeUserResend(item.requestId);
    sends.add(_RecordedSend(item: item, origin: origin, userResend: userResend));
    final ({Completer<void> entered, Completer<bool> release})? gate =
        sendGates.remove(item.requestId);
    if (gate != null) {
      gate.entered.complete();
      return gate.release.future;
    }
    return true;
  }

  @override
  void onOutboxChanged() {}
}

class _HookTransport extends FakeSocketTransport {
  void Function(String event, Object? data)? onAnyEmit;

  @override
  void emit(String event, Object? data) {
    super.emit(event, data);
    onAnyEmit?.call(event, data);
  }
}

void main() {
  for (final String pauseAt in <String>[
    'loadPending',
    'ensureLink',
    'earlierSend',
  ]) {
    for (final bool aged in <bool>[true, false]) {
      final String kind =
          aged ? 'item >60s old' : 'item refused seconds ago (<60s)';
      test(
          'R6 #2 ($pauseAt, $kind): pressing Resend while automatic drain is running '
          'sends single live frame with user_resend=true', () async {
        final _GatedStore store = _GatedStore();
        final _GatedHost host = _GatedHost();
        final DeliveryOutbox box = DeliveryOutbox(
          store: store,
          blobs: InMemoryOutboxBlobStore(),
          host: host,
          retryLinkUp: () => true,
          pcAway: (known: () => false, writeRows: (_) {}),
        );
        host.box = box;
        addTearDown(box.dispose);
        await box.load();

        final DateTime targetCreatedAt = aged
            ? DateTime.now().toUtc().subtract(const Duration(minutes: 5))
            : DateTime.now().toUtc().subtract(const Duration(seconds: 5));

        if (pauseAt == 'earlierSend') {
          await box.enqueueText(
            requestId: 'req-first',
            entryId: 'e-first',
            wireEntryId: 'e-first',
            source: 'stt',
            text: 'earlier item',
            mode: 'realtime',
            createdAt: targetCreatedAt.subtract(const Duration(seconds: 10)),
            sendFirstFrame: () => false,
          );
        }

        await box.enqueueText(
          requestId: 'req-target',
          entryId: 'e-target',
          wireEntryId: 'e-target',
          source: 'stt',
          text: 'target sentence',
          mode: 'realtime',
          createdAt: targetCreatedAt,
          sendFirstFrame: () => false,
        );

        if (!aged) {
          // Put req-target through an initial refused attempt so it sits queued
          // with INJECT_SECURE_INPUT_ACTIVE.
          await box.drain();
          await box.settle(
            correlationId: 'e-target',
            requestId: 'req-target',
            ok: false,
            code: 'INJECT_SECURE_INPUT_ACTIVE',
          );
          if (pauseAt == 'earlierSend') {
            await box.settle(
              correlationId: 'e-first',
              requestId: 'req-first',
              ok: false,
              code: 'INJECT_ERROR',
            );
          }
          host.sends.clear();
        }

        final Completer<void> paused = Completer<void>();
        final Completer<void> resumeLoad = Completer<void>();
        final Completer<bool> resumeLink = Completer<bool>();
        final Completer<bool> resumeSend = Completer<bool>();
        if (pauseAt == 'loadPending') {
          store.holdNextLoad = true;
          store.loadEntered = paused;
          store.loadRelease = resumeLoad;
        } else if (pauseAt == 'ensureLink') {
          host.ensureLinkEntered = paused;
          host.ensureLinkRelease = resumeLink;
        } else {
          host.sendGates['req-first'] = (entered: paused, release: resumeSend);
        }

        // Start automatic drain first.
        final Future<OutboxDrainReport> autoDrain = box.drain();
        await paused.future;

        // User presses Resend on e-target while automatic drain is paused.
        unawaited(
          box.drain(
            userRequestedEntryIds: const <String>{'e-target'},
            userResend: true,
          ),
        );

        if (pauseAt == 'loadPending') {
          resumeLoad.complete();
        } else if (pauseAt == 'ensureLink') {
          resumeLink.complete(true);
        } else {
          resumeSend.complete(true);
        }
        await autoDrain;
        await pumpEventQueue();

        final List<_RecordedSend> targetSends = host.sends
            .where((_RecordedSend s) => s.item.requestId == 'req-target')
            .toList();
        expect(targetSends, hasLength(1));
        expect(
          targetSends.single.origin,
          InjectOrigin.live,
          reason: 'user Resend during $pauseAt must override deferred/age',
        );
        expect(
          targetSends.single.userResend,
          isTrue,
          reason: 'user Resend during $pauseAt must carry user_resend=true',
        );
      });
    }
  }

  test(
      'R6 #2b: one press on a two-row item (and rapid double-tap) with fast refusal '
      'during _refreshDerived emits at most one frame with user_resend and no second automatic frame',
      () async {
    Future<void> runScenario({required bool twoRow}) async {
      final _GatedStore store = _GatedStore();
      final _HookTransport transport = _HookTransport()..connectSucceeds = true;
      final PttSession session = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(session);
      final TimelineStore timeline = newTestStore();
      final DestinationController dest = DestinationController();
      final ChatController controller = ChatController(
        outboxStore: store,
        outboxBlobs: InMemoryOutboxBlobStore(),
        session: session,
        store: timeline,
        destination: dest,
        syncGate: TimelineSyncGate(transport: transport),
        localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.direct),
      );
      addTearDown(() async {
        await controller.dispose();
        dest.dispose();
        timeline.dispose();
        await session.dispose();
        await transport.close();
      });

      await controller.outbox.load();
      transport.pushStatus(SocketStatus.connected);
      session.noteRoomJoined(atHomeNode: true);
      await pumpEventQueue();

      final TimelineEntry e1 = timeline.buildFromUtterance(
        clientId: 'm-1',
        mode: FlowMode.realtime,
        delivery: Delivery.inject,
        text: 'row one',
      );
      final TimelineEntry e2 = twoRow
          ? timeline.buildFromUtterance(
              clientId: 'm-2',
              mode: FlowMode.realtime,
              delivery: Delivery.inject,
              text: 'row two',
            )
          : e1;

      // Initial first-frame delivery beside the queue (attempts == 0) is refused
      // INJECT_SECURE_INPUT_ACTIVE, leaving multi-rid queued with attempts == 0.
      await controller.outbox.enqueueText(
        requestId: 'multi-rid',
        entryId: e1.id,
        wireEntryId: e1.id,
        coveredEntryIds: twoRow ? <String>[e1.id, e2.id] : <String>[e1.id],
        source: 'manual',
        text: twoRow ? 'row one\nrow two' : 'row one',
        mode: 'realtime',
        createdAt: DateTime.now().toUtc(),
        sendFirstFrameWithTarget: (String? pcId) {
          transport.emit(FlowMicEvents.injectRequest, <String, Object?>{
            'request_id': 'multi-rid',
            'entry_id': e1.id,
            'text': twoRow ? 'row one\nrow two' : 'row one',
            'source': 'manual',
            'target_pc_id': ?pcId,
          });
          return true;
        },
      );
      transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
        'ok': false,
        'mode': 'cached',
        'error': 'INJECT_SECURE_INPUT_ACTIVE',
        'entry_id': e1.id,
        'request_id': 'multi-rid',
      });
      await pumpEventQueue();
      final int baseline = transport.emittedWhere(FlowMicEvents.injectRequest).length;

      // Pause _refreshDerived right when pass 1's resend frame hits the wire.
      final Completer<void> refreshEntered = Completer<void>();
      final Completer<void> refreshRelease = Completer<void>();
      transport.onAnyEmit = (String event, Object? _) {
        if (event == FlowMicEvents.injectRequest &&
            !refreshEntered.isCompleted) {
          store.holdNextLoad = true;
          store.loadEntered = refreshEntered;
          store.loadRelease = refreshRelease;
        }
      };

      // Simulate one multi-row banner press (resendEntry per row) or rapid double-tap.
      controller.resendEntry(timeline.findById(e1.id)!);
      controller.resendEntry(timeline.findById(twoRow ? e2.id : e1.id)!);

      await refreshEntered.future;
      // Fast LAN refusal arrives while pass 1 awaits _refreshDerived().
      transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
        'ok': false,
        'mode': 'cached',
        'error': 'INJECT_SECURE_INPUT_ACTIVE',
        'entry_id': e1.id,
        'request_id': 'multi-rid',
      });
      await pumpEventQueue();
      refreshRelease.complete();
      await pumpEventQueue();

      final List<Map<String, Object?>> emits = transport
          .emittedWhere(FlowMicEvents.injectRequest)
          .skip(baseline)
          .map((EventEnvelope e) => Map<String, Object?>.from(e.data! as Map))
          .toList();
      expect(
        emits,
        hasLength(1),
        reason:
            '${twoRow ? 'two-row press' : 'double-tap'} must emit at most one frame when quickly refused',
      );
      expect(emits.single['user_resend'], isTrue);
    }

    await runScenario(twoRow: true);
    await runScenario(twoRow: false);
  });
}
