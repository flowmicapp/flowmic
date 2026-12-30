// NR-354 — what the USER sees when the computer removed this phone's pairing while
// the phone was away. The deliverable is the talk screen, so the talk screen is
// mounted, over the real SocketCore and session (support/ladder_rig.dart).

import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/float/float_bubble_channel.dart';
import 'package:flowmic/src/float/float_surface.dart';
import 'package:flowmic/src/permission/os_permission.dart';
import 'package:flowmic/src/ptt/mic_permission.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/chat_flow_page.dart';

import 'support/article_rig.dart' show SessionOwnerProbe;
import 'support/di.dart';
import 'support/ladder_rig.dart';
import 'support/mic_permission_fakes.dart';
import 'support/temp_teardown.dart';

class _Bubble extends FloatBubblePlatform {
  bool shown = false;

  @override
  Stream<FloatBubbleEvent> get events => const Stream<FloatBubbleEvent>.empty();
  @override
  Future<FloatCapabilities> capabilities() async => const FloatCapabilities(
    sdkInt: 34,
    overlaySupported: true,
    overlayGranted: true,
    notificationsGranted: true,
    running: false,
  );
  @override
  Future<void> openOverlaySettings() async {}
  @override
  Future<FloatStartResult> start(FloatStartConfig config) async {
    shown = true;
    return const FloatStartResult.ok();
  }

  @override
  Future<void> stop() async => shown = false;
  @override
  Future<void> render(FloatRenderState state) async {}
  @override
  Future<void> dispose() async {}
}

class _Notifications implements OsPermissionPort {
  @override
  Future<OsPermissionProbe> status() async => OsPermissionProbe.granted;
  @override
  Future<OsPermissionProbe> request() async => OsPermissionProbe.granted;
  @override
  Future<void> openSettings() async {}
}

class _Screen {
  _Screen(this.ladder, this.store, this.controller, this.bubble, this.surface);
  final LadderRig ladder;
  final TimelineStore store;
  final ChatController controller;
  final _Bubble bubble;
  final FloatSurface surface;

  static Future<_Screen> open(WidgetTester tester, {RetainedAudioSpill? spill}) async {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    final AppSettingsController settings =
        AppSettingsController(prefs: await SharedPreferences.getInstance());
    settings.setLocale(AppLocale.en);
    final LadderRig ladder = LadderRig(
      spill: spill,
      micPermission: MicPermissionFlow(
        port: FakeMicPermissionPort(MicPermissionProbe.granted),
        asked: InMemoryMicAskedStore(),
      ),
    );
    final TimelineStore store = newTestStore(owner: SessionOwnerProbe(ladder.session));
    final ChatController controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: newTestOutboxBlobs(),
      session: ladder.session,
      store: store,
      destination: DestinationController(),
      syncGate: TimelineSyncGate(transport: ladder.core),
      localPrefs: InMemoryLocalPrefs(),
      appSettings: settings,
    );
    final _Bubble bubble = _Bubble();
    final FloatSurface surface = FloatSurface(
      controller: controller,
      platform: bubble,
      notificationPermission: _Notifications(),
    );
    await ladder.pair();
    ladder.session.reconnect.lagWindow.close(); // paired long ago

    tester.view.physicalSize = const Size(800, 2400);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(
      home: Builder(
        builder: (BuildContext context) => Scaffold(
          body: TextButton(
            onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(
              builder: (_) => ChatFlowPage(
                controller: controller,
                appSettings: settings,
                floatSurface: surface,
              ),
            )),
            child: const Text('the list'),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('the list'));
    await tester.pumpAndSettle();
    expect(find.byType(ChatFlowPage), findsOneWidget);
    return _Screen(ladder, store, controller, bubble, surface);
  }

  /// The link drops, and from now on every handshake is answered with [error].
  void dropAndAnswer(String error) {
    ladder.nextOutcome = DialOutcome.connectError;
    ladder.nextConnectError = error;
    ladder.adapters.last.fireDisconnect('transport close');
  }

  Future<List<MobileSession>> stored() => ladder.session.tokenStorage.readPairings();

  Future<void> close(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox());
    ladder.session.debugStopIdlePresencePoll();
    unawaited(ladder.session.reconnect.stop());
    debugCancelBannerAutoHideTimers(controller);
    surface.dispose();
    unawaited(controller.dispose());
    store.dispose();
    unawaited(ladder.session.dispose());
    unawaited(ladder.core.close());
    await tester.pump(const Duration(seconds: 20));
  }
}

/// What the snack bar says now, or null.
String? _said(WidgetTester tester) => find.byType(SnackBar).evaluate().isEmpty
    ? null
    : (tester.widget<SnackBar>(find.byType(SnackBar)).content as Text).data;

Future<void> _wait(WidgetTester tester, Duration d) async {
  await tester.pump(d);
  for (int i = 0; i < 10; i++) {
    await tester.pump(const Duration(milliseconds: 100)); // the pop's own animation
  }
}

void main() {
  final AppStrings strings = AppStrings.of(AppLocale.en);

  testWidgets('talk screen open: it leaves at once and says the computer removed the pairing',
      (WidgetTester tester) async {
    final _Screen s = await _Screen.open(tester);
    s.dropAndAnswer('{message: AUTH_TOKEN_INVALID}');
    await _wait(tester, const Duration(seconds: 1)); // the first rung

    expect(find.byType(ChatFlowPage), findsNothing);
    expect(_said(tester), strings.pairError('AUTH_TOKEN_INVALID'));
    expect(await s.stored(), isEmpty);
    final int dials = s.ladder.dials.length;
    await _wait(tester, const Duration(minutes: 5));
    expect(s.ladder.dials.length, dials);
    await s.close(tester);
  });

  testWidgets('floating button on, link lost for minutes: the next refusal closes the button, '
      'ends the dialling and says it once', (WidgetTester tester) async {
    final _Screen s = await _Screen.open(tester);
    expect(await s.surface.enter(), isTrue);
    expect(s.bubble.shown, isTrue);
    s.dropAndAnswer('SocketException: Connection refused');
    await _wait(tester, const Duration(minutes: 4));
    expect(s.controller.linkRetry.ladderHeld, isTrue);
    expect(find.byType(ChatFlowPage), findsOneWidget);

    s.ladder.nextConnectError = 'AUTH_TOKEN_INVALID';
    await _wait(tester, const Duration(seconds: 31));
    expect(s.bubble.shown, isFalse);
    expect(s.surface.active, isFalse);
    expect(find.byType(ChatFlowPage), findsNothing);
    expect(_said(tester), strings.pairError('AUTH_TOKEN_INVALID'));
    final int dials = s.ladder.dials.length;
    await tester.pump(const Duration(seconds: 5)); // a second bar would be queued here
    await tester.pump(const Duration(seconds: 1));
    expect(_said(tester), isNull);
    await _wait(tester, const Duration(minutes: 5));
    expect(s.ladder.dials.length, dials);
    await s.close(tester);
  });

  testWidgets('a server that could not check leaves the button on and the pairing alone',
      (WidgetTester tester) async {
    final _Screen s = await _Screen.open(tester);
    expect(await s.surface.enter(), isTrue);
    s.dropAndAnswer('{message: AUTH_TOKEN_UNVERIFIABLE}');
    await _wait(tester, const Duration(minutes: 4));
    expect(s.bubble.shown, isTrue);
    expect(find.byType(ChatFlowPage), findsOneWidget);
    expect(_said(tester), isNull);
    expect(await s.stored(), hasLength(1));

    s.ladder.nextOutcome = DialOutcome.connectOk;
    await _wait(tester, const Duration(seconds: 31));
    expect(s.controller.canPtt, isTrue);
    expect(s.bubble.shown, isTrue);
    await s.close(tester);
  });

  testWidgets('a long recording keeps running; the sentence waits until it is over',
      (WidgetTester tester) async {
    // Without the retention layer a dead link ends a long recording, by design
    // (ptt_link_loss.dart), so this one runs on a real spill in a real folder.
    late final Directory dir;
    late final RetainedAudioSpill spill;
    await tester.runAsync(() async {
      dir = await Directory.systemTemp.createTemp('flowmic-nr354-');
      final RetainedAudioStore kept = RetainedAudioStore(dir: dir);
      await kept.open();
      spill = RetainedAudioSpill(store: kept, retainFromFirstFrame: true);
    });
    final _Screen s = await _Screen.open(tester, spill: spill);
    s.ladder.session.beginContinuous(cap: const Duration(minutes: 60), onWarning: () {});
    expect(await s.controller.pttDown(), isTrue);
    s.ladder.recorder.feed(Uint8List(6400)); // a microphone that hears nothing is stopped
    await tester.pump(const Duration(milliseconds: 200));
    expect(s.ladder.session.continuousStillCapturing, isTrue);

    s.dropAndAnswer('AUTH_TOKEN_INVALID');
    await _wait(tester, const Duration(seconds: 2));
    expect(s.ladder.session.reconnect.isRunning, isFalse);
    expect(s.ladder.session.continuousStillCapturing, isTrue);
    expect(find.byType(ChatFlowPage), findsOneWidget);
    final int dials = s.ladder.dials.length;
    await _wait(tester, const Duration(minutes: 2));
    expect(s.ladder.dials.length, dials);
    expect(s.ladder.session.continuousStillCapturing, isTrue);

    expect(s.ladder.session.stopContinuousOffline(), isTrue);
    for (int i = 0; i < 20; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 10)));
      await tester.pump(const Duration(milliseconds: 100));
    }
    expect(find.byType(ChatFlowPage), findsNothing);
    expect(_said(tester), strings.pairError('AUTH_TOKEN_INVALID'));
    await s.close(tester);
    // Its queue was started in the test's own zone, so that zone and the real
    // disk take turns until it is empty.
    bool closed = false;
    unawaited(spill.dispose().then((_) => closed = true));
    for (int i = 0; i < 200 && !closed; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 5)));
      await tester.pump(const Duration(milliseconds: 10));
    }
    expect(closed, isTrue);
    await tester.runAsync(() => removeTempDir(dir));
  });
}
