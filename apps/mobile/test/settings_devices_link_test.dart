// NR-272 ① — Settings' 「manage on the devices page」 link, opened from inside
// a PC session, must lead to the devices page, not back to the chat page.
//
// SPEC-REF: lib/src/ui/settings_page.dart (`settings.notes.manage`),
//   lib/src/ui/settings_route.dart (`openSettingsFromSession`, the chat
//   host's push in main_page_builders.dart `onOpenSettings`).
//
// The two pages under Settings are stand-ins; Settings and the push/pop rule
// are production.

import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/account_store.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/scenario_card_controller.dart';
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/ui/settings_page.dart';
import 'package:flowmic/src/ui/settings_route.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/cloud_summary_fakes.dart';
import 'support/di.dart';
import 'support/fakes.dart';
import 'support/portable_fakes.dart';
import 'support/settings_fakes.dart';
import 'support/update_fakes.dart';

void main() {
  testWidgets('from a PC session, 「manage on the devices page」 leads to the '
      'devices page', (WidgetTester tester) async {
    tester.view.physicalSize = const Size(1080, 2400);
    tester.view.devicePixelRatio = 3.0;
    addTearDown(tester.view.reset);
    SharedPreferences.setMockInitialValues(<String, Object>{});
    final SharedPreferences prefs = await SharedPreferences.getInstance();
    final AppSettingsController appSettings = AppSettingsController(prefs: prefs);
    await appSettings.load();
    final ScenarioCardController scenario =
        ScenarioCardController(cache: InMemoryScenarioCardCache());
    await scenario.load();
    final session = newTestSession(
      transport: FakeSocketTransport(),
      audio: AudioCapture(recorder: FakeAudioRecorder()),
    );
    final login = newTestLogin(
      transport: session.transport,
      accountStore: InMemoryAccountStore(null),
    );
    final DestinationController destination = DestinationController();
    addTearDown(() async {
      login.dispose();
      scenario.dispose();
      appSettings.dispose();
      destination.dispose();
      await session.dispose();
    });

    Widget settings(BuildContext _) => SettingsPage(
          notesAction: SettingsNotesAction.none, // opened from a PC session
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
          cloudSummary: newTestCloudSummary(login: login),
        );

    await tester.pumpWidget(MaterialApp(
      home: Builder(
        builder: (BuildContext devices) => Scaffold(
          body: TextButton(
            onPressed: () => Navigator.of(devices).push<void>(
              MaterialPageRoute<void>(
                builder: (BuildContext chat) => Scaffold(
                  body: TextButton(
                    onPressed: () =>
                        openSettingsFromSession(Navigator.of(chat), settings),
                    child: const Text('CHAT PAGE'),
                  ),
                ),
              ),
            ),
            child: const Text('DEVICES PAGE'),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('DEVICES PAGE'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('CHAT PAGE'));
    await tester.pumpAndSettle();
    final Finder manage = find.byKey(const ValueKey<String>('settings.notes.manage'));
    await tester.scrollUntilVisible(manage, 200);
    expect(manage, findsOneWidget, reason: 'control: the link is on Settings');
    await tester.tap(manage);
    await tester.pumpAndSettle();

    expect(find.byType(SettingsPage), findsNothing);
    expect(find.text('CHAT PAGE'), findsNothing, reason: 'not back to the chat page');
    expect(find.text('DEVICES PAGE'), findsOneWidget);
  });
}
