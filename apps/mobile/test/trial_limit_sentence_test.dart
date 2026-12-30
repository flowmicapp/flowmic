// A visitor of the website trial who used it up must not read the sentence about
// abuse and support@flowmic.app.
//
// Contract: book 04 §3.4-b (`trial_limit` on `compose:error`), book 22 §4.3 (which
// rule is which value), 15-RECEIPT-STATES §2.0.1-c (what the row keeps).
//
// The deliverable is the chat screen, so every case mounts `ChatFlowPage` and goes
// through the production chain: speak in Translate, `compose:error` comes in, the red
// strip and the note under the row are read as painted. The restart case writes the
// row through its own JSON and opens a second screen on it.
//
// Reverse controls (2026-12-29, this file only, each measured red, restored, green):
//   · the row keeps the bare code → 6 red, first in the live row and after the restart;
//   · `trial_limit` not read from the frame → 9 red;
//   · an unknown value read as `day_spent` → 3 red;
//   · two of the sentences swapped → 3 red;
//   · the typed run drops the case → 3 red;
//   · the row's stored case ignored when the note is drawn → 6 red;
//   · the row note capped at 8 lines again → `ru` red (nine lines at text size 1.3).

import 'dart:convert';
import 'dart:io';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show ComposeTask, FlowMode, SendPolicy;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_persistence.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/banner_slot.dart';
import 'package:flowmic/src/ui/chat_flow_page.dart';
import 'package:flutter/material.dart' hide ConnectionState;
import 'package:flutter/rendering.dart' show RenderParagraph;
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/article_rig.dart' show SessionOwnerProbe;
import 'support/di.dart';
import 'support/fakes.dart';
import 'support/real_latin_font.dart';
import 'support/square_fallback_font.dart';

const String _code = 'QUOTA_EXCEEDED';
const String _said = 'the words that were spoken';
const String _address = 'support@flowmic.app';

const List<String> _limits = <String>['text_too_long', 'visitor_spent', 'day_spent'];

/// The one sentence each value stands for, read from the catalogue file itself (the
/// getters are private), so a value wired to a neighbour's sentence is red.
String _own(AppLocale locale, String limit) {
  final String file = switch (locale) {
    AppLocale.zh => 'zh-CN',
    AppLocale.zhTw => 'zh-TW',
    _ => locale.name,
  };
  final Map<String, dynamic> strings =
      (jsonDecode(File('../../i18n/mobile/$file.json').readAsStringSync())
          as Map<String, dynamic>)['strings'] as Map<String, dynamic>;
  // A leaf is a Dart string literal.
  final String literal = strings[switch (limit) {
    'text_too_long' => 'aiTrialTextTooLong',
    'visitor_spent' => 'aiTrialVisitorSpent',
    'day_spent' => 'aiTrialDaySpent',
    _ => throw StateError(limit),
  }] as String;
  expect(literal, isNot(contains(r'\')), reason: 'an escape would need decoding here');
  return literal.substring(1, literal.length - 1);
}

class _Rig {
  _Rig({bool lightRecord = false, SendPolicy policy = SendPolicy.direct, this.persistence}) {
    transport = FakeSocketTransport();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    store = newTestStore(owner: SessionOwnerProbe(session), persistence: persistence);
    destination = DestinationController(fixedRecordOnly: lightRecord);
    controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: store,
      destination: destination,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: policy),
    );
    transport.pushStatus(SocketStatus.connected);
  }

  final TimelinePersistence? persistence;
  late final FakeSocketTransport transport;
  late final PttSession session;
  late final TimelineStore store;
  late final DestinationController destination;
  late final ChatController controller;

  /// One Translate utterance through the production chain; returns its row.
  Future<TimelineEntry> speak(WidgetTester tester) async {
    controller.setMode(FlowMode.translate);
    await _step(tester, () async {
      await controller.pttDown();
      await controller.pttUp();
    });
    await _step(tester, _final);
    return store.entries.firstWhere((TimelineEntry e) => e.sourceText == _said);
  }

  Future<void> _final() async {
    transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
      'text': _said,
      'confidence': 0.95,
      'language': 'en',
      'segment_idx': 0,
      'is_segment': false,
      'duration_ms': 1200,
    });
    await pumpEventQueue();
  }

  /// The frame as the relay sends it; [limit] null leaves the field out.
  Future<void> refuse(String requestId, Object? limit) async {
    transport.pushIncoming(FlowMicEvents.composeError, <String, Object?>{
      'code': _code,
      'message': 'trial translate/organize limit reached',
      'request_id': requestId,
      'trial_limit': ?limit,
    });
    await pumpEventQueue();
  }

  Future<void> dispose() async {
    debugCancelAsrHealthTicker(controller);
    await controller.dispose();
    store.dispose();
    destination.dispose();
    await session.dispose();
  }
}

Future<AppSettingsController> _settings(AppLocale locale) async {
  SharedPreferences.setMockInitialValues(<String, Object>{});
  final AppSettingsController c =
      AppSettingsController(prefs: await SharedPreferences.getInstance());
  c.setLocale(locale);
  return c;
}

Future<void> _mount(
  WidgetTester tester,
  _Rig r,
  AppSettingsController settings, {
  Size size = const Size(800, 2400),
  double textScale = 1,
}) async {
  tester.view.physicalSize = size * 3;
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      theme: ThemeData(
        fontFamily: kRealLatinFamily,
        fontFamilyFallback: const <String>[kSquareFallbackFamily],
      ),
      builder: (BuildContext context, Widget? child) => MediaQuery(
        data: MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(textScale)),
        child: child!,
      ),
      home: ChatFlowPage(controller: r.controller, appSettings: settings),
    ),
  );
  await _settle(tester);
}

Future<void> _settle(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
}

Future<void> _step(WidgetTester tester, Future<void> Function() f) async {
  await tester.runAsync(f);
  await _settle(tester);
}

Future<void> _finish(WidgetTester tester, _Rig r) async {
  await tester.pumpWidget(const SizedBox());
  await tester.runAsync(r.dispose);
  await tester.pump(const Duration(minutes: 2));
}

Finder _strip(String sentence) =>
    find.descendant(of: find.byType(BannerSlot), matching: find.textContaining(sentence));

Finder _noteOf(TimelineEntry row) =>
    find.byKey(ValueKey<String>('entry.reasonNote.${row.id}'));

RenderParagraph _paragraph(WidgetTester tester, Finder text) => tester
    .renderObject<RenderParagraph>(find.descendant(of: text, matching: find.byType(RichText)));

String _painted(WidgetTester tester) => tester
    .widgetList<Text>(find.byType(Text))
    .map((Text t) => t.data ?? t.textSpan?.toPlainText() ?? '')
    .join('\n');

void main() {
  setUpAll(() async {
    await loadRealLatinFace();
    await loadSquareFallbackFace();
  });

  test('premise: four different sentences in every language, and only the old one '
      'names the address', () {
    for (final AppLocale l in AppLocale.values) {
      final AppStrings s = AppStrings.of(l);
      final Set<String> all = <String>{
        s.aiErrorCode(_code),
        for (final String limit in _limits) _own(l, limit),
      };
      expect(all, hasLength(4), reason: l.name);
      expect(s.aiErrorCode(_code), contains(_address), reason: l.name);
      for (final String limit in _limits) {
        expect(_own(l, limit), isNot(contains(_address)), reason: '${l.name} $limit');
      }
    }
  });

  for (final bool lightRecord in <bool>[false, true]) {
    final String where = lightRecord ? 'light record' : 'paired with a computer';
    for (final String limit in _limits) {
      testWidgets('🔴 $where · $limit: the strip and the row say it, and after a restart '
          'the row still does', (WidgetTester tester) async {
        final AppSettingsController settings = await _settings(AppLocale.en);
        final _Rig r = _Rig(lightRecord: lightRecord);
        await _mount(tester, r, settings);
        final TimelineEntry row = await r.speak(tester);
        await _step(tester, () => r.refuse(row.clientId, limit));

        final String own = _own(AppLocale.en, limit);
        expect(_strip(own), findsOneWidget, reason: 'the red strip');
        expect(tester.widget<Text>(_noteOf(row)).data, contains(own), reason: 'the row');
        expect(_painted(tester), isNot(contains(_address)));
        expect(_painted(tester), isNot(contains(limit)), reason: 'no wire word is shown');

        // Restart: what is on the disk is all the second screen has.
        final TimelineEntry failed = r.store.findById(row.id)!;
        final TimelineEntry stored = TimelineEntry.fromJson(
          jsonDecode(jsonEncode(failed.toJson())) as Map<String, Object?>,
        )!;
        await _finish(tester, r);
        final InMemoryTimelinePersistence disk = InMemoryTimelinePersistence();
        final _Rig again = _Rig(lightRecord: lightRecord, persistence: disk);
        await tester.runAsync(() async {
          await disk.upsert(stored);
          await again.store.load();
        });
        await _mount(tester, again, settings);
        expect(find.text(_said), findsWidgets, reason: 'positive control: the row is there');
        expect(tester.widget<Text>(_noteOf(row)).data, contains(own));
        expect(_strip(own), findsNothing, reason: 'premise: only the row is left to say it');
        expect(_painted(tester), isNot(contains(_address)));
        await _finish(tester, again);
      });
    }
  }

  for (final (String name, Object? limit) in <(String, Object?)>[
    ('no field (an account at its own limit, or an older relay)', null),
    ('a value this version does not know', 'week_spent'),
    ('not even a string', 7),
  ]) {
    testWidgets('$name: today\'s sentence, on the strip and on the row',
        (WidgetTester tester) async {
      final AppSettingsController settings = await _settings(AppLocale.en);
      final AppStrings s = AppStrings.of(AppLocale.en);
      final _Rig r = _Rig();
      await _mount(tester, r, settings);
      final TimelineEntry row = await r.speak(tester);
      await _step(tester, () => r.refuse(row.clientId, limit));
      final String today = s.aiErrorCode(_code);
      expect(_strip(today), findsOneWidget);
      expect(tester.widget<Text>(_noteOf(row)).data, contains(today));
      expect(r.store.findById(row.id)!.failureReason, _code,
          reason: 'the row keeps the plain code, as before');
      await _finish(tester, r);
    });
  }

  testWidgets('a row whose stored case a later version wrote reads today\'s sentence',
      (WidgetTester tester) async {
    final AppSettingsController settings = await _settings(AppLocale.en);
    final AppStrings s = AppStrings.of(AppLocale.en);
    final _Rig r = _Rig();
    await _mount(tester, r, settings);
    final TimelineEntry row = await r.speak(tester);
    await _step(tester, () async {
      r.store.applyInjectResult(
        correlationId: row.id,
        ok: false,
        failureReason: '$_code:week_spent',
      );
    });
    expect(tester.widget<Text>(_noteOf(row)).data, contains(s.aiErrorCode(_code)));
    expect(_painted(tester), isNot(contains('week_spent')));
    await _finish(tester, r);
  });

  for (final String limit in _limits) {
    testWidgets('typed text · $limit: the strip says it and the text stays',
        (WidgetTester tester) async {
      final AppSettingsController settings = await _settings(AppLocale.en);
      final _Rig r = _Rig(policy: SendPolicy.manual);
      await _mount(tester, r, settings);
      r.controller.setBuffer(_said);
      expect(r.controller.startAiCompose(ComposeTask.organize), isNull, reason: 'premise');
      final String requestId = Map<String, Object?>.from(
        r.transport.emittedWhere(FlowMicEvents.composeStart).last.data! as Map,
      )['request_id']! as String;
      await _step(tester, () => r.refuse(requestId, limit));
      expect(_strip(_own(AppLocale.en, limit)), findsOneWidget);
      expect(_painted(tester), isNot(contains(_address)));
      expect(r.controller.buffer, _said);
      await _finish(tester, r);
    });
  }

  // The visitor's phone: 360 dp wide, a real Latin / Cyrillic face, one em for a CJK
  // character, at the normal text size and at 1.3.
  group('360 dp, every language: nothing is cut', () {
    for (final AppLocale locale in AppLocale.values) {
      testWidgets(locale.name, (WidgetTester tester) async {
        final AppSettingsController settings = await _settings(locale);
        for (final double scale in <double>[1, 1.3]) {
          for (final bool lightRecord in <bool>[false, true]) {
            for (final String limit in _limits) {
              final String at = '${locale.name} $limit x$scale light=$lightRecord';
              final _Rig r = _Rig(lightRecord: lightRecord);
              await _mount(tester, r, settings,
                  size: const Size(360, 780), textScale: scale);
              final TimelineEntry row = await r.speak(tester);
              await _step(tester, () => r.refuse(row.clientId, limit));

              final Finder strip = _strip(_own(locale, limit));
              expect(strip, findsOneWidget, reason: at);
              final Rect box = tester.getRect(strip);
              final RenderParagraph onStrip = _paragraph(tester, strip);
              expect(onStrip.didExceedMaxLines, isFalse, reason: 'strip: $at');
              expect(box.top >= 0 && box.bottom <= 780, isTrue, reason: 'on screen: $at');
              expect(box.left >= 0 && box.right <= 360, isTrue, reason: 'on screen: $at');

              // A tall strip leaves the list only a few dp, so the row is read once
              // the strip is closed.
              await tester.tap(find.descendant(
                of: find.byType(BannerSlot),
                matching: find.byIcon(Icons.close),
              ));
              await _settle(tester);
              expect(strip, findsNothing, reason: at);
              final RenderParagraph onRow = _paragraph(tester, _noteOf(row));
              expect(onRow.didExceedMaxLines, isFalse, reason: 'row: $at');
              // ignore: avoid_print
              print('FIT $at strip=${box.height.round()}dp note=${onRow.size.height.round()}dp');
              expect(tester.takeException(), isNull, reason: 'no layout overflow: $at');
              await _finish(tester, r);
            }
          }
        }
      });
    }
  });
}
