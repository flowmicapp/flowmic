// NR-293 taken back (PH-5): the no-answer pill names no count. The phone does
// not know how many frames left it (a sentence spoken while the link was down
// counted a first frame that never left; a wire failure still bumps
// `OutboxItem.attempts`), so a number on the row would be a guess. Contract:
// doc 15 §2.6-a 「仍开着」, the PH-5 correction. Read off the MOUNTED chat
// screen after the queue has really re-sent twice.

import 'dart:async' show unawaited;

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/app_settings.dart' show AppLocale;
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show SendPolicy;
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/chat_flow_page.dart';
import 'package:flutter/material.dart' hide ConnectionState;
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';

class _SessionOwner implements InstanceOwnerProbe {
  const _SessionOwner(this._session);
  final PttSession _session;
  @override
  String? get instanceId => _session.connectedInstanceId;
  @override
  String? get instanceName => _session.pcDisplayName;
}

Future<void> _flush(WidgetTester tester) async {
  for (int i = 0; i < 12; i++) {
    await tester.pump();
  }
}

Future<void> _elapse(WidgetTester tester, Duration span) async {
  for (Duration t = Duration.zero; t < span; t += const Duration(seconds: 1)) {
    await tester.pump(const Duration(seconds: 1));
  }
  await _flush(tester);
}

Future<void> _scenario(WidgetTester tester, {required bool spoken}) async {
  final AppStrings zh = AppStrings.of(AppLocale.zh); // ChatFlowPage's default
  final FakeSocketTransport transport = FakeSocketTransport();
  final PttSession session = newTestSession(
    transport: transport,
    audio: AudioCapture(recorder: FakeAudioRecorder()),
    stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
  );
  giveSessionAPairedIdentity(session);
  final TimelineStore timeline = newTestStore(owner: _SessionOwner(session));
  final ChatController controller = ChatController(
    outboxStore: newTestOutboxStore(),
    outboxBlobs: newTestOutboxBlobs(),
    session: session,
    store: timeline,
    destination: DestinationController(),
    syncGate: TimelineSyncGate(transport: transport),
    localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.direct),
  );
  await controller.outbox.load();
  transport.pushStatus(SocketStatus.connected);
  session.noteRoomJoined(atHomeNode: true);
  await _flush(tester);

  int frames() => transport.emittedWhere(FlowMicEvents.injectRequest).length;
  Future<void> expectPill(String pill, String reason) async {
    await tester.pumpWidget(MaterialApp(home: ChatFlowPage(controller: controller)));
    await _flush(tester);
    expect(find.text(pill), findsOneWidget, reason: reason);
    await tester.pumpWidget(const SizedBox());
    await _flush(tester);
  }

  if (spoken) {
    session.segments.clear();
    unawaited(controller.pttDown());
    unawaited(controller.pttUp());
    transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
      'text': '电脑卡住了一会儿', 'confidence': 0.95, 'language': 'zh',
      'segment_idx': 0, 'is_segment': false, 'duration_ms': 1200,
    });
  } else {
    unawaited(controller.sendFavorite('电脑卡住了一会儿'));
  }
  await _flush(tester);
  expect(frames(), 1, reason: 'premise: the first attempt went out');

  // First automatic re-send ≈ 50 s, second ≈ 110 s (doc 15 §2.6-a rule 2).
  await _elapse(tester, const Duration(seconds: 75));
  expect(frames(), 2, reason: 'premise: the queue re-sent it once');
  await expectPill('⏳ ${zh.statusNoAnswerYet}',
      'sent twice: the plain no-answer pill, no number');
  await _elapse(tester, const Duration(seconds: 40));
  expect(frames(), 3, reason: 'premise: the queue re-sent it again');
  await expectPill('⏳ ${zh.statusNoAnswerYet}',
      'sent three times: still the plain no-answer pill');

  controller.session.debugStopIdlePresencePoll();
  controller.outbox.debugCancelNoAnswerRetries();
  bool disposed = false;
  unawaited(() async {
    await controller.dispose();
    await session.dispose();
    timeline.dispose();
    await transport.close();
  }().then((_) => disposed = true));
  for (int i = 0; i < 200 && !disposed; i++) {
    await tester.pump(const Duration(seconds: 1));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 5)));
  }
  expect(disposed, isTrue, reason: 'fixture: teardown finished');
}

void main() {
  testWidgets('🔴 spoken (first frame beside the queue): the pill names no count',
      (WidgetTester tester) => _scenario(tester, spoken: true),
      timeout: const Timeout(Duration(minutes: 2)));
  testWidgets('🔴 typed (first frame through a drain): the pill names no count',
      (WidgetTester tester) => _scenario(tester, spoken: false),
      timeout: const Timeout(Duration(minutes: 2)));
}
