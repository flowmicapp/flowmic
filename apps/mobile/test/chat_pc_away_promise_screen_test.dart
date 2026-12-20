// NR-298 — the MOUNTED chat screen, through a real ChatController (real outbox,
// real first-attempt guard, real presence tracker, the `pcAway:` wiring in
// chat_controller_wiring.dart). Contract: doc 15 §2.6-a rule 3, 2026-12-16
// addition. Queue rules alone: test/outbox_pc_away_promise_test.dart.
//
// Case: a spoken sentence leaves in Direct send, the computer goes away without
// answering, and the phone learns it is away (the relay refuses another
// delivery). Before
// NR-298 the row stayed 「Pending · queued」 for the whole outage; now, past the
// live window, it carries the existing computer-away sentence, and no frame is
// sent for it. When the computer answers later, its answer wins.

import 'dart:async' show unawaited;

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/pc_presence.dart';
import 'package:flowmic/src/settings/app_settings.dart' show AppLocale;
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show SendPolicy;
import 'package:flowmic/src/timeline/timeline_entry.dart';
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

void main() {
  testWidgets(
    '🔴 computer measured away: past the live window the chat row says the computer-away '
    'sentence, no frame is sent, and a later answer from the computer wins',
    (WidgetTester tester) async {
      final AppStrings zh = AppStrings.of(AppLocale.zh); // ChatFlowPage's default
      final String awaySentence = zh.deliveryRefusalNote('INJECT_PC_OFFLINE')!;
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
      int injectFrames() =>
          transport.emitted.where((EventEnvelope e) => e.name == FlowMicEvents.injectRequest).length;

      await controller.outbox.load();
      transport.pushStatus(SocketStatus.connected);
      session.noteRoomJoined(atHomeNode: true);
      await _flush(tester);

      // ── speech in Direct send: the live frame leaves, nothing answers ──────
      session.segments.clear();
      unawaited(controller.pttDown());
      unawaited(controller.pttUp());
      transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
        'text': '电脑走开了', 'confidence': 0.95, 'language': 'zh',
        'segment_idx': 0, 'is_segment': false, 'duration_ms': 1200,
      });
      await _flush(tester);
      expect(injectFrames(), 1, reason: 'premise: the live frame went out');
      final String rid = timeline.entries.single.clientId;

      // ── 12 s: the relay refuses another delivery with no computer in the
      // room (`relay.handler.ts` `answerReject('INJECT_PC_OFFLINE', …)`, always
      // `mode:'cached'`). One of the wire facts that writes PcPresence; it
      // correlates with nothing on this phone, so this row learns nothing
      // from it directly.
      await _elapse(tester, const Duration(seconds: 12));
      transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
        'ok': false,
        'mode': 'cached',
        'error': 'INJECT_PC_OFFLINE',
        'request_id': 'another-delivery',
      });
      await _flush(tester);
      expect(session.pcPresence.value, PcPresence.offline, reason: 'premise: measured away');
      expect(timeline.entries.single.failureReason, isNull,
          reason: 'premise: the refusal did not land on this row');

      // ── 65 s: past the live window ──────────────────────────────────────
      await _elapse(tester, const Duration(seconds: 53));
      await tester.pumpWidget(MaterialApp(home: ChatFlowPage(controller: controller)));
      await _flush(tester);
      final TimelineEntry row = timeline.entries.single;
      final Finder note = find.byKey(ValueKey<String>('entry.reasonNote.${row.id}'));
      expect(note, findsOneWidget,
          reason: 'the computer is known away and the row explains nothing');
      expect((tester.widget(note) as Text).data, contains(awaySentence));
      expect(injectFrames(), 1, reason: 'the promise is a local fact, never a frame');

      // ── the rest of a 160 s outage: still one frame ──────────────────────
      await tester.pumpWidget(const SizedBox());
      await _elapse(tester, const Duration(seconds: 95));
      expect(injectFrames(), 1);

      // ── the computer answers the live frame after all: its answer wins ───
      transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
        'ok': true,
        'mode': 'sendinput',
        'request_id': rid,
        'entry_id': row.id,
      });
      await _flush(tester);
      expect(timeline.entries.single.status, EntryStatus.injected);
      await tester.pumpWidget(MaterialApp(home: ChatFlowPage(controller: controller)));
      await _flush(tester);
      expect(find.textContaining(awaySentence), findsNothing);
      await tester.pumpWidget(const SizedBox());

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
    },
    timeout: const Timeout(Duration(minutes: 3)),
  );
}
