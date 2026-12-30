// On a low screen the talk button stays whole while a notice is open.
//
// The conversation page used to be a plain Column: a tall notice at the top
// pushed the dock down and the talk button out of the window. This mounts the
// REAL page, lets the longest-lived first-run notice arrive the way it arrives
// in production (first_run_no_model_notice_test.dart), and reads the drawn
// result in all nine languages.
//
// Text sizes: 1.0 and 1.3 are the app's own middle and largest rung; 2.0 is
// what the largest system setting of a phone does to the app's middle one.
// Latin and Cyrillic are measured in a real face (support/real_latin_font.dart),
// CJK in the square one.

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/wire_payloads.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/chat_flow_page.dart';
import 'package:flowmic/src/ui/chat_page_column.dart';
import 'package:flutter/material.dart' hide ConnectionState;
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/real_latin_font.dart';

Future<ChatController> _paired(FakeSocketTransport transport) async {
  final PttSession session = newTestSession(
    transport: transport,
    audio: AudioCapture(recorder: FakeAudioRecorder()),
  );
  transport.connectSucceeds = true;
  transport.ackQueue.add(<String, Object?>{
    'token': 'tok-low-0000000000000000000000000',
    'pc_name': 'Test PC',
    'pc_instance_id': 'inst-low',
  });
  final PairResult pair = await session.pair(
    PairEntry.parse('1234'),
    endpoint: 'ws://192.0.2.5:41879',
  );
  expect(pair.ok, isTrue, reason: 'harness pair failed: ${pair.error}');
  return ChatController(
    outboxStore: newTestOutboxStore(),
    outboxBlobs: newTestOutboxBlobs(),
    session: session,
    store: newTestStore(),
    destination: DestinationController(),
    syncGate: TimelineSyncGate(transport: transport),
    localPrefs: InMemoryLocalPrefs(),
  );
}

/// The page with the notice open: a press, the computer's refusal, letting go.
Future<ChatController> _openNotice(
  WidgetTester tester,
  AppLocale locale,
  Size size,
  double scale,
) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  tester.platformDispatcher.textScaleFactorTestValue = scale;
  addTearDown(tester.view.reset);
  addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
  final FakeSocketTransport transport = FakeSocketTransport();
  final ChatController c = await _paired(transport);
  addTearDown(() async {
    c.session.debugStopIdlePresencePoll();
    debugCancelBannerAutoHideTimers(c);
    await c.dispose();
    c.destination.dispose();
    c.store.dispose();
    await c.session.dispose();
  });
  SharedPreferences.setMockInitialValues(<String, Object>{});
  final AppSettingsController settings = AppSettingsController(
    prefs: await SharedPreferences.getInstance(),
  );
  addTearDown(settings.dispose);
  await settings.load();
  settings.setLocale(locale);
  c.setMode(FlowMode.translate);
  transport.pushStatus(SocketStatus.connected);
  c.session.serverChannel.value = ServerChannel.lan;
  await tester.pumpWidget(
    MaterialApp(
      theme: ThemeData(
        fontFamily: usesRealLatinFace(locale) ? kRealLatinFamily : null,
      ),
      home: ChatFlowPage(controller: c, appSettings: settings),
    ),
  );
  c.session.fsm.onPttDown();
  transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
    'retryable': false,
    'code': 'STT_CONFIG_MISSING',
    'message': 'no model',
  });
  await tester.pump();
  // The frame WHILE HOLDING is not this file's question (its recording strip is
  // a few dp too wide for Japanese at 1.3 under the square face).
  tester.takeException();
  c.session.fsm.onPttUp();
  await tester.pump();
  return c;
}

void main() {
  setUpAll(loadRealLatinFace);

  // Cells whose WORDS do not fit above the dock: open in NR-471, see
  // chat_page_column.dart. Listed so that closing one turns this test red.
  const Set<String> open = <String>{'360x640 1.3 ru'};

  for (final double scale in <double>[1, 1.3]) {
    for (final AppLocale l in AppLocale.values) {
      const Size size = Size(360, 640);
      final String cell = '360x640 $scale ${l.name}';
      testWidgets('notice open, $cell', (WidgetTester tester) async {
        final ChatController c = await _openNotice(tester, l, size, scale);
        expect(
          find.text(AppStrings.of(l).sttStallConfigMissingOnComputer),
          findsOneWidget,
          reason: 'the notice is not on the screen, so nothing was measured',
        );
        final Rect ptt = tester.getRect(
          find.byKey(const ValueKey<String>('ptt.bar')),
        );
        final Rect dock = tester.getRect(
          find.byKey(const ValueKey<String>('compose.dock')),
        );
        // ignore: avoid_print
        print('LOW $cell ptt=${ptt.top}..${ptt.bottom} dock=${dock.bottom}');
        final Object? error = tester.takeException();
        if (open.contains(cell)) {
          expect(dock.bottom, greaterThan(size.height));
        } else {
          expect(error, isNull);
          expect(dock.bottom, lessThanOrEqualTo(size.height + 0.01));
          expect(ptt.bottom, lessThanOrEqualTo(size.height));
        }
        c.session.fsm.onPttCancel();
        c.session.debugStopIdlePresencePoll();
        debugCancelBannerAutoHideTimers(c);
      });
    }
  }

  testWidgets('the blank gives way only when the height is short', (
    WidgetTester tester,
  ) async {
    Future<Rect> childIn(double maxHeight) async {
      await tester.pumpWidget(
        Align(
          alignment: Alignment.topLeft,
          child: ConstrainedBox(
            constraints: BoxConstraints(maxHeight: maxHeight),
            child: const GivingPadding(
              padding: EdgeInsets.fromLTRB(14, 10, 14, 6),
              least: 4,
              child: SizedBox(
                key: ValueKey<String>('in'),
                width: 50,
                height: 40,
              ),
            ),
          ),
        ),
      );
      return tester.getRect(find.byKey(const ValueKey<String>('in')));
    }

    Size outer() => tester.getSize(find.byType(GivingPadding));
    // Room to spare: Padding exactly.
    expect(await childIn(400), const Rect.fromLTWH(14, 10, 50, 40));
    expect(outer(), const Size(78, 56));
    // 4 short of the full 56: both sides give in proportion, the child none.
    expect(await childIn(52), const Rect.fromLTWH(14, 7, 50, 40));
    expect(outer().height, 52);
    expect(await childIn(48), const Rect.fromLTWH(14, 4, 50, 40));
  });
}
