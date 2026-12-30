import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/float/float_bubble_channel.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/ui/app_lifecycle_bridge.dart';
import 'package:flowmic/src/ui/chat_flow_page.dart';

import 'support/float_screen_rig.dart';

void main() {
  const ValueKey<String> floatButtonKey = ValueKey<String>('chat.floatBubble');
  final AppStrings strings = AppStrings.of(AppLocale.en);

  testWidgets('float entry button is absent when overlaySupported is false',
      (WidgetTester tester) async {
    late FloatScreenRig rig;
    await tester.runAsync(() async {
      rig = await FloatScreenRig.create(caps: const FloatCapabilities.unsupported());
    });
    addTearDown(() => tester.runAsync(rig.dispose));

    await mountFloatChatScreen(tester, rig);

    // Tall surface builds the entire header; assert zero matching widgets.
    expect(find.byKey(const ValueKey<String>('chat.settings')), findsOneWidget);
    expect(find.byKey(floatButtonKey), findsNothing);
    expect(
      tester.widgetList(find.byKey(floatButtonKey)).length,
      0,
    );
  });

  testWidgets(
    'float entry button follows PTT usability, opens settings & shows refusal on missing overlay, auto-continues on resume, and exits on second tap',
    (WidgetTester tester) async {
      late FloatScreenRig rig;
      await tester.runAsync(() async {
        rig = await FloatScreenRig.create(
          caps: const FloatCapabilities(
            sdkInt: 34,
            overlaySupported: true,
            overlayGranted: false,
            notificationsGranted: true,
            running: false,
          ),
        );
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await mountFloatChatScreen(tester, rig);

      // Present and enabled while connected (canPtt == true).
      expect(find.byKey(floatButtonKey), findsOneWidget);
      InkWell button = tester.widget<InkWell>(find.byKey(floatButtonKey));
      expect(button.onTap, isNotNull);

      // Disabled when hold-to-talk is unusable (disconnected).
      await tester.runAsync(() async {
        rig.transport.pushStatus(SocketStatus.disconnected);
        await pumpEventQueue();
      });
      await tester.pump();
      button = tester.widget<InkWell>(find.byKey(floatButtonKey));
      expect(button.onTap, isNull);

      // Re-enabled when connected again.
      await tester.runAsync(() async {
        rig.transport.pushStatus(SocketStatus.connected);
        await pumpEventQueue();
      });
      await tester.pump();
      button = tester.widget<InkWell>(find.byKey(floatButtonKey));
      expect(button.onTap, isNotNull);

      // Tap while overlay permission missing -> openOverlaySettings + refusal notice.
      await tester.runAsync(() async {
        await tester.tap(find.byKey(floatButtonKey));
        await pumpEventQueue();
      });
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      expect(rig.platform.openOverlaySettingsCalls, 1);
      expect(rig.surface.active, isFalse);
      expect(find.text(strings.floatRefusalOverlay), findsOneWidget);

      // User grants overlay permission in Settings and returns -> auto-continues
      // strictly AFTER resumeCapture finishes (single continuation, no race).
      rig.platform.caps = const FloatCapabilities(
        sdkInt: 34,
        overlaySupported: true,
        overlayGranted: true,
        notificationsGranted: true,
        running: false,
      );
      rig.resumeCaptureGate = Completer<void>();
      await tester.runAsync(() async {
        tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
        await pumpEventQueue();
        await rig.coordinator.settled;
        tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
        await pumpEventQueue();
      });
      await tester.pump();
      expect(
        rig.platform.startCalls,
        0,
        reason: 'onAppResumed must wait for resumeCapture via FloatLifecycleCoordinator',
      );
      await tester.runAsync(() async {
        rig.resumeCaptureGate!.complete();
        await rig.coordinator.settled;
        await pumpEventQueue();
      });
      await tester.pump();

      expect(rig.platform.startCalls, 1);
      expect(rig.surface.active, isTrue);

      // While active, tapping the same button turns the bubble off.
      await tester.runAsync(() async {
        await tester.tap(find.byKey(floatButtonKey));
        await pumpEventQueue();
      });
      await tester.pump();

      expect(rig.platform.stopCalls, 1);
      expect(rig.surface.active, isFalse);
    },
  );

  testWidgets(
    'returning from overlay settings without granting shows refusal notice and double tap while entering shows no stale refusal',
    (WidgetTester tester) async {
      late FloatScreenRig rig;
      await tester.runAsync(() async {
        rig = await FloatScreenRig.create(
          caps: const FloatCapabilities(
            sdkInt: 34,
            overlaySupported: true,
            overlayGranted: false,
            notificationsGranted: true,
            running: false,
          ),
        );
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await mountFloatChatScreen(tester, rig);

      // 1. Tap with overlay missing -> opens settings + initial toast.
      await tester.runAsync(() async {
        await tester.tap(find.byKey(floatButtonKey));
        await pumpEventQueue();
      });
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.text(strings.floatRefusalOverlay), findsOneWidget);

      // Let the 2-second SnackBar animate in, time out, and exit while in Settings.
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump(const Duration(seconds: 2));
      await tester.pumpAndSettle();
      expect(find.text(strings.floatRefusalOverlay), findsNothing);

      // Return from Settings with overlay STILL denied -> must surface refusal notice.
      await tester.runAsync(() async {
        tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
        await pumpEventQueue();
        await rig.coordinator.settled;
        tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
        await pumpEventQueue();
        await rig.coordinator.settled;
      });
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(
        find.text(strings.floatRefusalOverlay),
        findsOneWidget,
        reason: 'returning from overlay settings without permission must show refusal toast',
      );

      // Let toast animate in, time out, and exit; then grant overlay and double-tap while entering.
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump(const Duration(seconds: 2));
      await tester.pumpAndSettle();
      expect(find.byType(SnackBar), findsNothing);

      rig.platform.capabilitiesCompleter = Completer<FloatCapabilities>();
      await tester.runAsync(() async {
        await tester.tap(find.byKey(floatButtonKey));
        await tester.tap(find.byKey(floatButtonKey));
        await pumpEventQueue();
      });
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(
        find.byType(SnackBar),
        findsNothing,
        reason: 'double tap while entering must never flash a stale refusal toast',
      );

      await tester.runAsync(() async {
        rig.platform.capabilitiesCompleter!.complete(
          const FloatCapabilities(
            sdkInt: 34,
            overlaySupported: true,
            overlayGranted: true,
            notificationsGranted: true,
            running: false,
          ),
        );
        await pumpEventQueue();
      });
      await tester.pump();
      expect(rig.surface.active, isTrue);
      expect(find.byType(SnackBar), findsNothing);
    },
  );

  test('composition root constructs real MethodChannelFloatBubblePlatform and wires FloatSurface',
      () {
    final File mainFile = File('lib/main.dart');
    final File buildersFile = File('lib/main_page_builders.dart');
    expect(mainFile.existsSync() && buildersFile.existsSync(), isTrue);

    final String src = <File>[mainFile, buildersFile]
        .expand((File f) => f.readAsLinesSync())
        .where((String l) => !l.trimLeft().startsWith('//'))
        .join('\n');

    expect(src, contains('MethodChannelFloatBubblePlatform()'));
    expect(src, contains('FloatSurface('));
    expect(src, contains('FloatLifecycleCoordinator('));
    expect(src, contains('floatSurface: _floatSurface'));

    // D4: _mcp.background() / _mcp.foreground() live inside FloatLifecycleCoordinator,
    // not unconditionally inside AppLifecycleBridge.
    final String mainSrc = mainFile
        .readAsLinesSync()
        .where((String l) => !l.trimLeft().startsWith('//'))
        .join('\n');
    expect(mainSrc, contains('onBackground: _floatLifecycle.onAppBackground'));
    expect(mainSrc, contains('onForeground: _floatLifecycle.onAppForeground'));
    expect(
      RegExp(
        r'FloatLifecycleCoordinator\([\s\S]*?_mcp\.background\(\)[\s\S]*?_mcp\.foreground\(\)',
      ).hasMatch(mainSrc),
      isTrue,
      reason: 'D4: _mcp.background/_mcp.foreground must ride FloatLifecycleCoordinator',
    );
  });

  testWidgets(
    'D8: float entry button is disabled during a long recording on mounted ChatFlowPage',
    (WidgetTester tester) async {
      late FloatScreenRig rig;
      await tester.runAsync(() async {
        rig = await FloatScreenRig.create(
          caps: const FloatCapabilities(
            sdkInt: 34,
            overlaySupported: true,
            overlayGranted: true,
            notificationsGranted: true,
            running: false,
          ),
        );
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await mountFloatChatScreen(tester, rig);
      expect(tester.widget<InkWell>(find.byKey(floatButtonKey)).onTap, isNotNull);

      await tester.runAsync(() async {
        rig.session.beginContinuous(
          cap: const Duration(minutes: 10),
          onWarning: () {},
        );
        expect(await rig.controller.pttDown(), isTrue);
        await pumpEventQueue();
      });
      await tester.pump();

      final InkWell disabledButton = tester.widget<InkWell>(
        find.byKey(floatButtonKey),
      );
      expect(
        disabledButton.onTap,
        isNull,
        reason: 'D8: entry control must be disabled during continuous recording',
      );
      expect(rig.surface.active, isFalse);

      await tester.runAsync(() async {
        await rig.controller.pttUp();
        rig.transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
          'text': 'long recording done',
          'confidence': 0.95,
          'language': 'en',
          'segment_idx': 0,
          'is_segment': false,
          'duration_ms': 400,
        });
        await pumpEventQueue();
      });
      await tester.pump();
      expect(tester.widget<InkWell>(find.byKey(floatButtonKey)).onTap, isNotNull);
    },
  );

  testWidgets(
    'D6: returning from overlay settings after ChatFlowPage is disposed or disconnected does not start bubble',
    (WidgetTester tester) async {
      late FloatScreenRig rig;
      await tester.runAsync(() async {
        rig = await FloatScreenRig.create(
          caps: const FloatCapabilities(
            sdkInt: 34,
            overlaySupported: true,
            overlayGranted: false,
            notificationsGranted: true,
            running: false,
          ),
        );
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      tester.view.physicalSize = const Size(800, 2400);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      await tester.pumpWidget(
        AppLifecycleBridge(
          onBackground: rig.coordinator.onAppBackground,
          onForeground: rig.coordinator.onAppForeground,
          child: MaterialApp(
            home: Builder(
              builder: (BuildContext context) => Scaffold(
                key: const Key('test.list'),
                body: TextButton(
                  onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute<void>(
                      builder: (_) => ChatFlowPage(
                        controller: rig.controller,
                        appSettings: rig.appSettings,
                        floatSurface: rig.surface,
                      ),
                    ),
                  ),
                  child: const Text('open'),
                ),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();

      // Tap float -> opens overlay settings (pending resume armed).
      await tester.runAsync(() async {
        await tester.tap(find.byKey(floatButtonKey));
        await pumpEventQueue();
      });
      await tester.pump();
      expect(rig.platform.openOverlaySettingsCalls, 1);

      // Leave ChatFlowPage (disposes page) before returning from Settings.
      await tester.runAsync(() async {
        tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
        await pumpEventQueue();
        await rig.coordinator.settled;
      });
      await tester.pumpWidget(
        AppLifecycleBridge(
          onBackground: rig.coordinator.onAppBackground,
          onForeground: rig.coordinator.onAppForeground,
          child: const MaterialApp(
            key: ValueKey<String>('left-chat'),
            home: Scaffold(key: Key('test.list')),
          ),
        ),
      );
      expect(find.byType(ChatFlowPage), findsNothing);

      // Grant overlay permission and return from Settings -> must NOT start bubble.
      rig.platform.caps = const FloatCapabilities(
        sdkInt: 34,
        overlaySupported: true,
        overlayGranted: true,
        notificationsGranted: true,
        running: false,
      );
      await tester.runAsync(() async {
        tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
        await pumpEventQueue();
        await rig.coordinator.settled;
      });
      await tester.pump();
      expect(rig.platform.startCalls, 0);
      expect(rig.surface.active, isFalse);
    },
  );

  testWidgets(
    'D1 (screen): ChatFlowPage stays mounted on sessionLost while bubble is active and pays exit when bubble closes',
    (WidgetTester tester) async {
      late FloatScreenRig rig;
      await tester.runAsync(() async {
        rig = await FloatScreenRig.create(
          caps: const FloatCapabilities(
            sdkInt: 34,
            overlaySupported: true,
            overlayGranted: true,
            notificationsGranted: true,
            running: false,
          ),
          sessionLostAfter: const Duration(milliseconds: 30),
          pairSession: true,
        );
      });
      addTearDown(() => tester.runAsync(() async {
        rig.session.debugStopIdlePresencePoll();
        await rig.dispose();
      }));

      tester.view.physicalSize = const Size(800, 2400);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      await tester.pumpWidget(
        AppLifecycleBridge(
          onBackground: rig.coordinator.onAppBackground,
          onForeground: rig.coordinator.onAppForeground,
          child: MaterialApp(
            home: Builder(
              builder: (BuildContext context) => Scaffold(
                key: const Key('test.rootList'),
                body: TextButton(
                  onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute<void>(
                      builder: (_) => ChatFlowPage(
                        controller: rig.controller,
                        appSettings: rig.appSettings,
                        floatSurface: rig.surface,
                      ),
                    ),
                  ),
                  child: const Text('open'),
                ),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();

      await tester.runAsync(() async {
        expect(await rig.surface.enter(), isTrue);
        rig.transport.pushStatus(SocketStatus.disconnected);
        await Future<void>.delayed(const Duration(milliseconds: 60));
        for (int i = 0; i < kLinkRetryBudget; i++) {
          rig.transport.pushStatus(SocketStatus.connecting);
          await pumpEventQueue();
          rig.transport.pushStatus(SocketStatus.disconnected);
          await pumpEventQueue();
        }
      });
      await tester.pump();
      await tester.pump();

      expect(rig.controller.sessionLost, isTrue);
      expect(rig.session.reconnect.isRunning, isTrue,
          reason: 'D1: reconnect coordinator must stay running while bubble is active');
      expect(find.byType(ChatFlowPage), findsOneWidget,
          reason: 'D1: ChatFlowPage must not pop while bubble is active');

      // Closing bubble while link is still lost pays postponed stop and postponed exit.
      await tester.runAsync(() async {
        await rig.surface.exit();
        await pumpEventQueue();
      });
      await tester.pump();
      await tester.pumpAndSettle();

      expect(rig.session.reconnect.isRunning, isFalse);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(find.byKey(const Key('test.rootList')), findsOneWidget);
      expect(find.text(strings.sessionLostToast), findsOneWidget);
    },
  );
}
