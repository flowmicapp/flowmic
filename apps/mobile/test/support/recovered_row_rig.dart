// The chat screen a paired phone really shows, over a real recording that
// lost its connection: journal on a real directory, real recovery queue, real
// ChatController, mounted ChatFlowPage. Shared by the tests of a sentence that
// is written out after the connection came back (NR-362, NR-363).
//
// Everything below touches real files, so it runs inside `tester.runAsync`:
// in the fake-async zone those awaits never return, and the test hangs without
// a word instead of failing.

import 'dart:async';
import 'dart:io';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/diag/diag_log.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show SendPolicy;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_persistence.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/chat_flow_page.dart';
import 'package:flutter/material.dart' hide ConnectionState;
import 'package:flutter_test/flutter_test.dart';

import 'di.dart';
import 'fakes.dart';
import 'live_settle_rig.dart' show EchoTransport, tierA;
import 'temp_teardown.dart';

/// Who the rows belong to, the way `main.dart` answers it.
class SessionOwner implements InstanceOwnerProbe {
  const SessionOwner(this._session);
  final PttSession _session;
  @override
  String? get instanceId => _session.connectedInstanceId;
  @override
  String? get instanceName => _session.pcDisplayName;
}

/// A store whose next page read can be held between the moment storage answers
/// and the moment the answer is handed back: a slow disk, made to order.
class HeldPagePersistence extends InMemoryTimelinePersistence {
  Completer<void>? _gate;
  Completer<void>? _held;
  Completer<void>? _reached;

  Future<void> holdNextPage() {
    _gate = _held = Completer<void>();
    return (_reached = Completer<void>()).future;
  }

  void letPageGo() => _held?.complete();

  @override
  Future<List<TimelineEntry>> loadPage({
    DateTime? before,
    required int limit,
  }) async {
    final List<TimelineEntry> page = await super.loadPage(
      before: before,
      limit: limit,
    );
    final Completer<void>? gate = _gate;
    if (gate != null) {
      _gate = null;
      _reached!.complete();
      await gate.future;
    }
    return page;
  }
}

class RecoveredRowRig {
  RecoveredRowRig._(this.tmp, this.store, this.spill, this.rows);

  static Future<RecoveredRowRig> open({
    SendPolicy sendPolicy = SendPolicy.direct,
  }) async {
    final Directory tmp = await Directory.systemTemp.createTemp('flowmic-rec-');
    final RetainedAudioStore store = RetainedAudioStore(
      dir: tmp,
      clock: () => 0,
    );
    await store.open();
    final RecoveredRowRig r = RecoveredRowRig._(
      tmp,
      store,
      RetainedAudioSpill(store: store, retainFromFirstFrame: true),
      HeldPagePersistence(),
    );
    r._build(sendPolicy);
    await r.idle();
    return r;
  }

  final Directory tmp;
  final RetainedAudioStore store;
  final RetainedAudioSpill spill;
  final HeldPagePersistence rows;
  final FakeAudioRecorder recorder = FakeAudioRecorder();
  late final EchoTransport transport;
  late final PttSession session;
  late final TimelineStore timeline;
  late final ChatController controller;

  void _build(SendPolicy sendPolicy) {
    transport = EchoTransport();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: recorder, spill: spill),
      stateMachine: FlowmicStateMachine(
        justDoneDuration: Duration.zero,
        sessionDropGrace: const Duration(milliseconds: 60),
      ),
    );
    giveSessionAPairedIdentity(session);
    session.reconnect.noteServerCapabilities(<String, Object?>{
      'capabilities': tierA,
    });
    timeline = newTestStore(owner: SessionOwner(session), persistence: rows);
    controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: timeline,
      destination: DestinationController(),
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: sendPolicy),
    );
    transport.pushStatus(SocketStatus.connected);
    session.noteRoomJoined(atHomeNode: true);
  }

  Future<void> idle() async {
    await until(() => !controller.backfill.isBusy, 'the recovery queue idles');
    await pumpEventQueue();
  }

  Future<void> until(bool Function() ready, String what) async {
    final DateTime end = DateTime.now().add(const Duration(seconds: 20));
    while (!ready()) {
      if (DateTime.now().isAfter(end)) {
        throw StateError(
          'gave up waiting: $what\n${DiagLog.instance.snapshot().join('\n')}',
        );
      }
      await Future<void>.delayed(const Duration(milliseconds: 5));
    }
  }

  /// Press, speak for [frames] × 200 ms, lose the connection, let go.
  Future<void> speakAndLoseTheConnection({int frames = 5}) async {
    await controller.pttDown();
    for (int i = 0; i < frames; i++) {
      recorder.feed(makePcm(6400));
      await Future<void>.delayed(const Duration(milliseconds: 2));
    }
    // Coming back before the phone has ended the recording by itself would ask
    // for the recovery while the press is still open, and nothing asks twice.
    final Future<String> ended = session.autoStopped.first;
    await loseTheConnection();
    await ended.timeout(const Duration(seconds: 20));
    await controller.pttUp();
    await spill.flush();
    await idle();
  }

  Future<void> loseTheConnection() async {
    transport.pushStatus(SocketStatus.disconnected);
    await Future<void>.delayed(const Duration(milliseconds: 120));
  }

  /// The connection is back and the queue has written the sentence out.
  ///
  /// The two middle lines are what the phone's own timer does 45 s later
  /// (`_armLiveGrace`, chat_utterance_owner.dart): it stops waiting for the
  /// lost press's own final and runs the pass it had held.
  Future<void> comeBackAndRecover() async {
    final int before = timeline.entries.length;
    transport.pushStatus(SocketStatus.connected);
    session.noteRoomJoined(atHomeNode: true);
    await idle();
    session.articles.attempts.liveSettled();
    await controller.backfill.sweep(sourceLang: 'zh');
    await until(() => timeline.entries.length > before, 'the row is born');
    await idle();
  }

  Iterable<Map<String, Object?>> get recoveries => transport.starts.where(
    (Map<String, Object?> s) => s['attempt_kind'] == 'auto_retry',
  );

  int get injectFrames =>
      transport.emittedWhere(FlowMicEvents.injectRequest).length;

  Future<void> close() async {
    session.debugStopIdlePresencePoll();
    controller.outbox.debugCancelNoAnswerRetries();
    await idle();
    await controller.dispose();
    timeline.dispose();
    await session.dispose();
    await spill.dispose();
    await store.dispose();
    await transport.close();
    await removeTempDir(tmp);
  }
}

/// Mount the real chat screen over [rig].
Future<void> mountChat(WidgetTester tester, RecoveredRowRig rig) async {
  await tester.pumpWidget(
    MaterialApp(home: ChatFlowPage(controller: rig.controller)),
  );
  await flush(tester);
}

Future<void> flush(WidgetTester tester) async {
  for (int i = 0; i < 12; i++) {
    await tester.pump(const Duration(milliseconds: 20));
  }
}
