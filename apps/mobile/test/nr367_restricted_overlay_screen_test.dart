// NR-367 — on Android 15 and later a copy installed from a downloaded file may
// not get the permission for the floating button until restricted settings are
// allowed. The app says so, on the real chat screen, only for such copies.
// Contract: docs/strategy/2026-12-19-phone-floating-button-design.md §3.7.
//
// REVERSE CONTROLS (seen red):
//  ① no dialog branch in chat_flow_float.dart — both 🔴 screen cases red.
//  ② `overlayMayBeRestricted` without the version or without the source test —
//    the matrix red.
//  ③ `openAppInfoForOverlay` without `_awaitingOverlayResume = true` — coming
//    back from the info page starts nothing: the second screen case red.
//  ④ the connection asked for before the permission (as it was) — the three
//    cases with a cut connection red; without `onAppHidden` or without the
//    refusal at the end of the wait — one red each.
//  ⑤ the permission not asked again, the wait not ended with the screen, or
//    `canPtt` not asked again before the start — one 「waiting, and …」 case
//    red each.

import 'dart:async';

import 'package:flowmic/src/float/float_bubble_channel.dart';
import 'package:flowmic/src/float/float_surface.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart' show SessionState;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/float_screen_rig.dart';

FloatCapabilities _caps({
  int sdk = 35,
  int source = 4,
  bool granted = false,
}) => FloatCapabilities(
  sdkInt: sdk,
  overlaySupported: true,
  overlayGranted: granted,
  notificationsGranted: true,
  running: false,
  packageSource: source,
);

void main() {
  const ValueKey<String> button = ValueKey<String>('chat.floatBubble');
  final AppStrings s = AppStrings.of(AppLocale.en);

  Future<FloatScreenRig> open(
    WidgetTester tester,
    FloatCapabilities c, {
    Duration reconnectWait = kFloatReconnectWait,
  }) async {
    late FloatScreenRig rig;
    await tester.runAsync(
      () async => rig = await FloatScreenRig.create(
        caps: c,
        reconnectWait: reconnectWait,
      ),
    );
    addTearDown(() => tester.runAsync(rig.dispose));
    await mountFloatChatScreen(tester, rig);
    return rig;
  }

  Future<void> tap(WidgetTester tester, Finder what) async {
    await tester.runAsync(() async {
      await tester.tap(what);
      await pumpEventQueue();
    });
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
  }

  /// Away in the system settings and back again.
  Future<void> awayAndBack(WidgetTester tester, FloatScreenRig rig) async {
    await tester.runAsync(() async {
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await pumpEventQueue();
      await rig.coordinator.settled;
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await pumpEventQueue();
      await rig.coordinator.settled;
    });
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
  }

  testWidgets('🔴 a downloaded copy on Android 15: back from the settings with '
      'the switch still off, the steps are explained and stay on the screen', (
    WidgetTester tester,
  ) async {
    final FloatScreenRig rig = await open(tester, _caps());
    await tap(tester, find.byKey(button));
    expect(rig.platform.openOverlaySettingsCalls, 1);
    expect(find.text(s.floatRefusalOverlayRestricted), findsNothing,
        reason: 'the system page comes first; only a refusal there unlocks '
            'the menu item the text names');

    await awayAndBack(tester, rig);
    expect(find.text(s.floatRefusalOverlayRestricted), findsOneWidget);
    expect(find.text(s.floatRefusalOverlay), findsNothing,
        reason: 'the first refusal is not left behind it');
    await tester.pump(const Duration(seconds: 30));
    expect(find.text(s.floatRefusalOverlayRestricted), findsOneWidget);

    await tap(tester, find.text(s.onboardingClose));
    expect(find.text(s.floatRefusalOverlayRestricted), findsNothing);
    expect(rig.notificationPort.openSettingsCalls, 0);
    expect(rig.surface.active, isFalse);
  });

  testWidgets('🔴 its button opens the app info page, and coming back with the '
      'switch on starts the floating button', (WidgetTester tester) async {
    final FloatScreenRig rig = await open(tester, _caps());
    await tap(tester, find.byKey(button));
    await awayAndBack(tester, rig);
    await tap(tester, find.text(s.micOpenSettingsAction));
    expect(rig.notificationPort.openSettingsCalls, 1);
    expect(find.text(s.floatRefusalOverlayRestricted), findsNothing);

    rig.platform.caps = _caps(granted: true);
    await awayAndBack(tester, rig);
    expect(rig.platform.startCalls, 1);
    expect(rig.surface.active, isTrue);
  });

  // Measured on an Android 15 emulator: about five seconds after the app goes to
  // the back, the system cuts its connection. The steps above take longer.
  Future<void> link(
    WidgetTester tester,
    FloatScreenRig rig,
    SocketStatus status,
  ) async {
    await tester.runAsync(() async {
      rig.transport.pushStatus(status);
      await pumpEventQueue();
    });
    await tester.pump();
  }

  testWidgets('🔴 the connection was cut meanwhile: the steps are explained all '
      'the same', (WidgetTester tester) async {
    final FloatScreenRig rig = await open(tester, _caps());
    await tap(tester, find.byKey(button));
    await link(tester, rig, SocketStatus.disconnected);
    expect(rig.controller.canPtt, isFalse);
    await awayAndBack(tester, rig);
    expect(find.text(s.floatRefusalOverlayRestricted), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('🔴 switched on, but the connection was cut meanwhile: the '
      'floating button starts once it is back', (WidgetTester tester) async {
    final FloatScreenRig rig = await open(tester, _caps());
    await tap(tester, find.byKey(button));
    await link(tester, rig, SocketStatus.disconnected);
    rig.platform.caps = _caps(granted: true);
    await awayAndBack(tester, rig);
    expect(rig.platform.startCalls, 0);
    expect(rig.surface.lastRefusal, isNull);

    // Left once more: nothing may start behind another app.
    await tester.runAsync(() async {
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await pumpEventQueue();
    });
    await link(tester, rig, SocketStatus.connected);
    expect(rig.platform.startCalls, 0);
    await link(tester, rig, SocketStatus.disconnected);
    await tester.runAsync(() async {
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await pumpEventQueue();
      await rig.coordinator.settled;
    });
    await link(tester, rig, SocketStatus.connected);
    await tester.runAsync(() => pumpEventQueue());
    expect(rig.platform.startCalls, 1);
    expect(rig.surface.active, isTrue);
    await tester.runAsync(rig.surface.exit);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('🔴 the connection does not come back: the reason is said', (
    WidgetTester tester,
  ) async {
    final FloatScreenRig rig = await open(
      tester,
      _caps(),
      reconnectWait: const Duration(milliseconds: 300),
    );
    await tap(tester, find.byKey(button));
    await link(tester, rig, SocketStatus.disconnected);
    rig.platform.caps = _caps(granted: true);
    await awayAndBack(tester, rig);
    expect(rig.surface.lastRefusal, isNull);
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 500)),
    );
    await tester.pump();
    expect(rig.surface.lastRefusal, FloatRefusal.pttUnavailable);
    expect(
      find.text(rig.surface.refusalMessage(FloatRefusal.pttUnavailable, s)),
      findsWidgets,
    );
    expect(rig.platform.startCalls, 0);
    await tester.pumpWidget(const SizedBox());
  });

  // What the user does while the app waits for the connection decides.
  Future<FloatScreenRig> waiting(WidgetTester tester) async {
    final FloatScreenRig rig = await open(tester, _caps());
    await tap(tester, find.byKey(button));
    await link(tester, rig, SocketStatus.disconnected);
    rig.platform.caps = _caps(granted: true);
    await awayAndBack(tester, rig);
    expect(rig.surface.lastRefusal, isNull);
    return rig;
  }

  testWidgets('🔴 waiting, and the switch was turned off again: nothing starts, '
      'the reason is said', (WidgetTester tester) async {
    final FloatScreenRig rig = await waiting(tester);
    rig.platform.caps = _caps();
    await link(tester, rig, SocketStatus.connected);
    await tester.runAsync(() => pumpEventQueue());
    await tester.pump(const Duration(milliseconds: 400));
    expect(rig.platform.startCalls, 0);
    expect(find.text(s.floatRefusalOverlayRestricted), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('🔴 waiting, and the computer\'s screen is left: nothing starts', (
    WidgetTester tester,
  ) async {
    final FloatScreenRig rig = await waiting(tester);
    await tester.pumpWidget(const SizedBox());
    await link(tester, rig, SocketStatus.connected);
    await tester.runAsync(() => pumpEventQueue());
    expect(rig.platform.startCalls, 0);
    expect(rig.surface.active, isFalse);
  });

  testWidgets('🔴 waiting, and a recording begins as soon as the connection is '
      'back: it goes on, the floating button stays away', (
    WidgetTester tester,
  ) async {
    final FloatScreenRig rig = await waiting(tester);
    final Completer<FloatCapabilities> answer = Completer<FloatCapabilities>();
    rig.platform.capabilitiesCompleter = answer;
    await link(tester, rig, SocketStatus.connected);
    await tester.runAsync(() async {
      expect(await rig.controller.pttDown(), isTrue);
      answer.complete(rig.platform.caps);
      await pumpEventQueue();
    });
    for (int i = 0; i < 20 && rig.surface.entering; i++) {
      await tester.pump(const Duration(milliseconds: 20));
      await tester.runAsync(() => pumpEventQueue());
    }
    expect(rig.surface.entering, isFalse);
    expect(rig.platform.startCalls, 0);
    expect(rig.surface.lastRefusal, FloatRefusal.pttUnavailable);
    expect(rig.controller.sessionState, SessionState.recording);

    // And it does not come up behind the user's back once they let go.
    await tester.runAsync(() async {
      await rig.controller.pttCancel();
      await pumpEventQueue();
    });
    expect(rig.platform.startCalls, 0);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('a copy from a store keeps the short sentence', (
    WidgetTester tester,
  ) async {
    final FloatScreenRig rig = await open(tester, _caps(source: 2));
    await tap(tester, find.byKey(button));
    await tester.pump(const Duration(seconds: 3));
    await tester.pumpAndSettle();
    await awayAndBack(tester, rig);
    expect(find.text(s.floatRefusalOverlay), findsOneWidget);
    expect(find.byType(AlertDialog), findsNothing);
  });

  test('which copies: Android 15 and later, installed from a file, permission '
      'still off', () {
    expect(_caps(source: 3).overlayMayBeRestricted, isTrue);
    expect(_caps().overlayMayBeRestricted, isTrue);
    expect(_caps(sdk: 36).overlayMayBeRestricted, isTrue);
    expect(_caps(sdk: 34).overlayMayBeRestricted, isFalse);
    expect(_caps(granted: true).overlayMayBeRestricted, isFalse);
    for (final int store in <int>[0, 1, 2]) {
      expect(_caps(source: store).overlayMayBeRestricted, isFalse);
    }
  });

  test('the install source crosses the channel', () async {
    TestWidgetsFlutterBinding.ensureInitialized();
    const MethodChannel channel = MethodChannel(kFloatBubbleChannel);
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(
      channel,
      (_) async => <String, Object?>{'sdkInt': 35, 'packageSource': 4},
    );
    addTearDown(() => messenger.setMockMethodCallHandler(channel, null));
    final FloatCapabilities got = await MethodChannelFloatBubblePlatform(
      channel: channel,
      isAndroid: () => true,
    ).capabilities();
    expect(got.packageSource, 4);
    expect(got.overlayMayBeRestricted, isTrue);
  });
}
