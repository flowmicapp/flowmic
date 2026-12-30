// The account card on the REAL settings page (owner 2026-12-28: only minutes are
// promised, and no screen shows how much AI processing an account has used).
//
// quota_gauge_test.dart measures the gauge on its own. What the reader sees is the
// gauge inside the account card, between the account row and 「Enter Notes」, so this
// file pumps `SettingsPage` with a server answer that goes through the production
// parser, at 320dp, in every language.

import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/account_store.dart';
import 'package:flowmic/src/auth/cloud_summary.dart';
import 'package:flowmic/src/auth/login_controller.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/scenario_card_controller.dart';
import 'package:flowmic/src/settings/settings_client.dart';
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/ui/quota_gauge.dart';
import 'package:flowmic/src/ui/settings_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/cloud_summary_fakes.dart';
import 'support/di.dart';
import 'support/fakes.dart';
import 'support/portable_fakes.dart';
import 'support/settings_fakes.dart';
import 'support/update_fakes.dart';

const CloudAccount _account = CloudAccount(
  jwt: 'jwt-minutes-only-test',
  email: 'reader@example.com',
  plan: 'pro',
);

/// What the relay answers. The AI pair is still on the wire (published phones draw
/// it); its figures are loud on purpose, so a card that read them would show them.
Map<String, Object?> _body({Object? usedMin = 300}) => <String, Object?>{
  'plan': <String, Object?>{'plan': 'pro'},
  'quota': <String, Object?>{
    'stt': <String, Object?>{'used_min': usedMin, 'limit_min': 1200},
    'llm': <String, Object?>{'used': 7770000, 'used_in': 999999999, 'limit': 8880000},
    'month': '2026-12',
  },
  'devices': <String, Object?>{'pc_count': 1, 'mobile_count': 1},
  'continuous_minutes': 30,
};

class _Rig {
  late final AppSettingsController appSettings;
  late final ScenarioCardController scenario;
  late final PttSession session;
  late final LoginController login;
  late final DestinationController destination;
  late final SettingsClient settingsClient;

  static Future<_Rig> create() async {
    final _Rig r = _Rig();
    SharedPreferences.setMockInitialValues(<String, Object>{});
    final SharedPreferences prefs = await SharedPreferences.getInstance();
    r.appSettings = AppSettingsController(prefs: prefs);
    await r.appSettings.load();
    final FakeSocketTransport transport = FakeSocketTransport();
    r.settingsClient =
        SettingsClient(transport: transport, roomJoins: ValueNotifier<int>(0));
    r.scenario = ScenarioCardController(
      cache: InMemoryScenarioCardCache(),
    );
    await r.scenario.load();
    r.session = newTestSession(
      transport: FakeSocketTransport(),
      audio: AudioCapture(recorder: FakeAudioRecorder()),
    );
    r.login = newTestLogin(
      transport: r.session.transport,
      accountStore: InMemoryAccountStore(_account),
    );
    await r.login.hydrate();
    r.destination = DestinationController();
    return r;
  }

  Widget widget(Object? body) => MaterialApp(
        home: SettingsPage(
          notesAction: SettingsNotesAction.enter,
          scenario: scenario,
          appSettings: appSettings,
          login: login,
          destination: destination,
          session: session,
          portable: newTestPortableController(),
          prefs: newTestPrefsController(),
          backup: newTestSettingsBackup(),
          inventory: newTestInventory(
            rows: const <TimelineEntry>[],
            images: InMemoryOutboxBlobStore(),
          ),
          timeline: newTestStore(),
          version: const FixedAppVersion('0.0.0-test'),
          update: newTestUpdateController(),
          cloudSummary: newTestCloudSummary(
            login: login,
            fetcher: (Uri url, String bearer, Duration budget) async =>
                CloudSummaryRead(summary: parseCloudSummary(body)),
          ),
        ),
      );

  Future<void> dispose() async {
    await settingsClient.dispose();
    login.dispose();
    scenario.dispose();
    appSettings.dispose();
    destination.dispose();
    await session.dispose();
  }
}

/// Every text painted on the page.
List<String> _texts(WidgetTester tester) => <String>[
  for (final RichText t in tester.widgetList<RichText>(find.byType(RichText)))
    t.text.toPlainText(),
];

void main() {
  final Finder cta = find.byKey(const ValueKey<String>('settings.notes.cta'));
  final Finder gauge = find.byKey(const ValueKey<String>('settings.quota.gauge'));

  void narrow(WidgetTester tester) {
    tester.view.physicalSize = const Size(320, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
  }

  for (final AppLocale locale in AppLocale.values) {
    testWidgets('minutes, and nothing about AI processing — ${locale.name}', (
      WidgetTester tester,
    ) async {
      narrow(tester);
      final _Rig rig = await _Rig.create();
      addTearDown(rig.dispose);
      rig.appSettings.setLocale(locale);
      await tester.pumpWidget(rig.widget(_body()));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);

      // Positive control: this account's minutes are on the page.
      final AppStrings s = AppStrings.of(locale);
      expect(find.text(s.quotaVoiceUsed('300', '1200')), findsOneWidget);

      // None of the AI figures, in any rounding, anywhere on the page.
      for (final String t in _texts(tester)) {
        expect(t, isNot(matches(RegExp(r'7[.,]8|7770000|8[.,]9|8880000|999999999'))));
      }

      // The bar is a quarter of the track.
      final Rect track = tester.getRect(find.byKey(QuotaGauge.trackKey));
      final Rect fill = tester.getRect(find.byKey(QuotaGauge.minutesFillKey));
      expect(fill.width, closeTo(track.width * 0.25, 0.5));

      // One label and one bar are inside the gauge, and nothing else is.
      expect(
        find.descendant(of: gauge, matching: find.byType(RichText)),
        findsOneWidget,
      );
      expect(
        find.descendant(of: gauge, matching: find.byType(DecoratedBox)),
        findsNWidgets(2),
      );
      // The button follows at the card's own 10dp, with no empty line between.
      expect(tester.getTopLeft(cta).dy - tester.getBottomLeft(gauge).dy, closeTo(10, 0.5));
      expect(tester.getBottomLeft(gauge).dy, closeTo(track.bottom, 0.5));
    });
  }

  testWidgets('minutes that could not be read leave no gap on the card', (
    WidgetTester tester,
  ) async {
    narrow(tester);
    // The same page with an answer nobody could read at all: no gauge section.
    final _Rig none = await _Rig.create();
    addTearDown(none.dispose);
    await tester.pumpWidget(none.widget(null));
    await tester.pumpAndSettle();
    final double withoutGauge = tester.getTopLeft(cta).dy;
    await tester.pumpWidget(const SizedBox.shrink());

    final _Rig rig = await _Rig.create();
    addTearDown(rig.dispose);
    await tester.pumpWidget(rig.widget(_body(usedMin: 'x')));
    await tester.pumpAndSettle();
    expect(gauge, findsNothing);
    expect(tester.getTopLeft(cta).dy, withoutGauge);
  });
}
