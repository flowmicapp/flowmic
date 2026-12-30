// NR-425 — on the narrowest phone (320 dp) with the largest text the app
// offers, in nine languages: the buttons that choose how to pair show their
// whole label, and the notice that a pairing was refused stays long enough to
// be read. The real sheet and the real computer list are mounted.
//
// REVERSE CONTROL (seen red, then restored):
//   · `add_pairing_sheet.dart` as it was → all nine red: the row of a
//     channel button overflows by 17 px in ko and by 12 and 16 px in ru, in
//     the other seven the label had no width of its own to be held to;
//   · `noticeDuration` out of `_toast` → the notice is gone after 4 s, nine red.

import 'dart:async';

import 'package:flowmic/src/auth/login_controller.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/link/pair_link_router.dart';
import 'package:flowmic/src/session/connections_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart';
import 'package:flowmic/src/session/pc_presence_probe.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/ui/add_pairing_sheet.dart';
import 'package:flowmic/src/ui/connections_page.dart';
import 'package:flowmic/src/ui/notice_duration.dart';
import 'package:flowmic/src/ui/scan_payload.dart';
import 'package:flowmic/src/ui/text_scale_scope.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/legibility.dart';
import 'support/mic_permission_fakes.dart';
import 'support/mobile_scanner_fake.dart';
import 'support/real_latin_font.dart';

class _Links implements IncomingLinks {
  final StreamController<Uri> ctl = StreamController<Uri>.broadcast();
  @override
  Stream<Uri> get stream => ctl.stream;
  @override
  Future<Uri?> initialLink() async => null;
}

/// The label is whole, and no word of it is broken in the middle. Chinese,
/// Japanese and Korean text turns the line between any two characters in
/// Flutter: [words] is false for them.
void _expectWhole(WidgetTester tester, String label, {required bool words}) {
  final RenderParagraph p = tester.renderObject<RenderParagraph>(
    find.descendant(of: find.text(label), matching: find.byType(RichText)),
  );
  expectParagraphLegible(p, reason: label);
  if (!words) return;
  int at = 0;
  for (final String word in label.split(' ')) {
    final Set<double> lines = <double>{
      for (final TextBox b in p.getBoxesForSelection(
        TextSelection(baseOffset: at, extentOffset: at + word.length),
      ))
        b.top,
    };
    expect(lines, hasLength(1), reason: '"$word" of "$label" is broken');
    at += word.length + 1;
  }
}

void main() {
  late AppSettingsController settings;
  late LoginController login;
  late ConnectionsController controller;

  setUpAll(loadRealLatinFace);

  Future<void> boot(WidgetTester tester, AppLocale locale) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(320, 568);
    tester.platformDispatcher.textScaleFactorTestValue = 1.0;
    addTearDown(tester.view.reset);
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    MobileScannerPlatform.instance = FakeMobileScannerPlatform();
    SharedPreferences.setMockInitialValues(<String, Object>{});
    settings = AppSettingsController(
      prefs: await SharedPreferences.getInstance(),
    );
    await settings.load();
    settings.setLocale(locale);
    settings.setTextScale(AppTextScale.xxlarge);
    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true
      ..defaultAck = <String, Object?>{
        'error': 'QUOTA_EXCEEDED',
        'message': 'trial limit: global_daily',
      };
    login = newTestLogin(transport: transport);
    controller = ConnectionsController(
      session: newTestSession(transport: transport),
      login: login,
      healthReader: (Uri _, Duration _) async => HealthReading.offline,
      presenceReader: (Uri _, String _, Duration _) async =>
          PcPresenceReading.unknown,
    );
  }

  Widget app(AppLocale locale, Widget home) => MaterialApp(
    theme: ThemeData(
      useMaterial3: true,
      fontFamily: usesRealLatinFace(locale) ? kRealLatinFamily : null,
    ),
    builder: (BuildContext context, Widget? page) =>
        TextScaleScope(appSettings: settings, child: page!),
    home: home,
  );

  for (final AppLocale locale in AppLocale.values) {
    final AppStrings s = AppStrings.of(locale);

    testWidgets('🔴 the four buttons show their whole label — $locale', (
      WidgetTester tester,
    ) async {
      await boot(tester, locale);
      await tester.pumpWidget(
        app(
          locale,
          Scaffold(
            body: Builder(
              builder: (BuildContext context) => TextButton(
                onPressed: () => unawaited(
                  showAddPairingSheet(
                    context,
                    cameraPermission: newTestCameraPermission(),
                    controller: controller,
                    strings: s,
                  ),
                ),
                child: const Text('open'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      await tester.tap(find.text(s.pairTabManual));
      await tester.pumpAndSettle();

      expect(tester.takeException(), isNull);
      for (final String label in <String>[
        s.pairTabScan,
        s.pairTabManual,
        s.localLan,
        s.cloudRelay,
      ]) {
        _expectWhole(
          tester,
          label,
          words: usesRealLatinFace(locale),
        );
      }
      final Size lan = tester.getSize(
        find.byKey(const ValueKey<String>('pair.channel.lan')),
      );
      final Size cloud = tester.getSize(
        find.byKey(const ValueKey<String>('pair.channel.cloud')),
      );
      expect(lan.height, cloud.height);
      expect(lan.height, greaterThanOrEqualTo(36));
    });

    testWidgets('🔴 the reason of a refused pairing stays until it can be read '
        '— $locale', (WidgetTester tester) async {
      await boot(tester, locale);
      final _Links links = _Links();
      addTearDown(links.ctl.close);
      await tester.pumpWidget(
        app(
          locale,
          ConnectionsPage(
            connections: controller,
            appSettings: settings,
            login: login,
            destination: DestinationController(),
            chatPageBuilder: () => const Scaffold(body: Text('CHAT')),
            settingsPageBuilder: () => const Scaffold(),
            historyPageBuilder: () => const Scaffold(),
            updateListenable: ValueNotifier<bool>(false),
            hasUpdate: () => false,
            incomingLinks: links,
          ),
        ),
      );
      await tester.pumpAndSettle();
      links.ctl.add(
        Uri.parse(
          '$kPairLinkPrefixHttps?endpoint=ws://192.168.1.5:41879&code=1234',
        ),
      );
      await tester.pumpAndSettle();
      final Finder notice = find.descendant(
        of: find.byType(SnackBar),
        matching: find.text(s.pairError('QUOTA_EXCEEDED')),
      );
      expect(notice, findsOneWidget);

      await tester.pump(const Duration(seconds: 6));
      await tester.pumpAndSettle();
      expect(notice, findsOneWidget, reason: 'gone before it could be read');
      await tester.pump(const Duration(seconds: 15));
      await tester.pumpAndSettle();
      expect(notice, findsNothing, reason: 'it does not stay for good');
    });
  }

  testWidgets('the notice can be closed', (WidgetTester tester) async {
    await boot(tester, AppLocale.en);
    final _Links links = _Links();
    addTearDown(links.ctl.close);
    await tester.pumpWidget(
      app(
        AppLocale.en,
        ConnectionsPage(
          connections: controller,
          appSettings: settings,
          login: login,
          destination: DestinationController(),
          chatPageBuilder: () => const Scaffold(body: Text('CHAT')),
          settingsPageBuilder: () => const Scaffold(),
          historyPageBuilder: () => const Scaffold(),
          updateListenable: ValueNotifier<bool>(false),
          hasUpdate: () => false,
          incomingLinks: links,
        ),
      ),
    );
    await tester.pumpAndSettle();
    links.ctl.add(
      Uri.parse(
        '$kPairLinkPrefixHttps?endpoint=ws://192.168.1.5:41879&code=1234',
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(
      find.descendant(
        of: find.byType(SnackBar),
        matching: find.byIcon(Icons.close),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byType(SnackBar), findsNothing);
  });

  test('a few words keep the four seconds, a long reason stops at twenty', () {
    expect(noticeDuration('Copied'), const Duration(seconds: 4));
    expect(noticeDuration('a' * 120), const Duration(seconds: 12));
    expect(noticeDuration('字' * 40), const Duration(seconds: 10));
    expect(noticeDuration('a' * 900), const Duration(seconds: 20));
  });
}
