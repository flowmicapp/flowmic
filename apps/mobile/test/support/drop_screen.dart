// The real talk screen and the real floating-button surface on a DropRig, driven
// with a finger on the button. Moved out of drop_around_release_screen_test.dart
// so that a second file can use it.

import 'dart:async';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/float/float_bubble_channel.dart';
import 'package:flowmic/src/float/float_surface.dart';
import 'package:flowmic/src/permission/os_permission.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/ui/banner_slot.dart';
import 'package:flowmic/src/ui/chat_flow_page.dart';
import 'package:flowmic/src/ui/hold_to_talk_surface.dart';
import 'package:flowmic/src/ui/ptt_bar.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'drop_rig.dart';
import 'rc3_rig.dart' show Rc3Stop;

class FakeBubble extends FloatBubblePlatform {
  final StreamController<FloatBubbleEvent> _events =
      StreamController<FloatBubbleEvent>.broadcast();
  final List<FloatRenderState> renders = <FloatRenderState>[];
  FloatRenderState get shown => renders.last;
  void press() => _events.add(const FloatPressDownEvent());
  void release() => _events.add(const FloatPressUpEvent());

  @override
  Stream<FloatBubbleEvent> get events => _events.stream;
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
  Future<FloatStartResult> start(FloatStartConfig config) async =>
      const FloatStartResult.ok();
  @override
  Future<void> stop() async {}
  @override
  Future<void> render(FloatRenderState state) async => renders.add(state);
}

class GrantedNotifications implements OsPermissionPort {
  @override
  Future<OsPermissionProbe> status() async => OsPermissionProbe.granted;
  @override
  Future<OsPermissionProbe> request() async => OsPermissionProbe.granted;
  @override
  Future<void> openSettings() async {}
}

// No settings are handed in: the page then speaks Chinese, the card English.
final AppStrings kPageCopy = AppStrings.of(AppLocale.zh);
final AppStrings kCardCopy = AppStrings.of(AppLocale.en);

class DropScreen {
  DropScreen(this.t, this.d, this.bubble, this.surface);
  final WidgetTester t;
  final DropRig d;
  final FakeBubble bubble;
  final FloatSurface surface;

  static Future<DropScreen> open(WidgetTester t,
      {bool journal = true, bool page = true}) async {
    final DropRig d = await DropRig.open(journal: journal);
    final FakeBubble bubble = FakeBubble();
    final FloatSurface surface = FloatSurface(
      controller: d.r.controller,
      platform: bubble,
      notificationPermission: GrantedNotifications(),
    );
    t.view.physicalSize = const Size(800, 2400);
    t.view.devicePixelRatio = 1.0;
    addTearDown(t.view.reset);
    // [page] false: the app is behind another one and only the button is there.
    await t.pumpWidget(MaterialApp(
        home: page
            ? ChatFlowPage(controller: d.r.controller, floatSurface: surface)
            : const SizedBox()));
    final DropScreen s = DropScreen(t, d, bubble, surface);
    await s.pump();
    if (page) {
      expect(s.bar, PttVisual.idle, reason: 'positive control: a button that works');
    }
    return s;
  }

  Future<void> pump([int ms = 30]) async {
    await d.settle(ms);
    await t.pump();
    await t.pump(const Duration(milliseconds: 20));
  }

  Future<void> until(bool Function() done) async {
    await d.until(done);
    await pump();
  }

  PttVisual get bar => t.widget<PttBar>(find.byType(PttBar)).visual;

  /// A finger goes down on the button and stays there.
  Future<TestGesture> hold() async {
    final TestGesture g = await t.startGesture(t.getCenter(find.byType(PttBar)));
    await pump(HoldToTalkSurface.acceptHold.inMilliseconds + 60);
    return g;
  }

  Finder said(String sentence) =>
      find.descendant(of: find.byType(BannerSlot), matching: find.text(sentence));

  Finder get notice => said(kPageCopy.sttStallSegmentNotTranscribed);

  /// The next press opens the microphone again.
  Future<void> nextPressWorks() async {
    await until(() => d.r.controller.canPtt);
    final int starts = d.relay.starts.length;
    final TestGesture g = await hold();
    expect(bar, PttVisual.recording);
    expect(d.relay.starts.length, starts + 1);
    await g.moveBy(const Offset(0, -200));
    await g.up();
    await pump();
    expect(bar, PttVisual.idle);
  }

  Future<void> error() => d.r.push(FlowMicEvents.sttError, <String, Object?>{
        'code': 'STT_SEGMENT_NOT_TRANSCRIBED', 'message': 'x', 'retryable': false,
      });

  Future<void> sentence(String text) => d.r.push(FlowMicEvents.sttFinal,
      d.relay.sentence(Rc3Stop(d.relay.starts.last, 5), text: text));

  Future<void> close() async {
    await t.pumpWidget(const SizedBox());
    surface.dispose();
    await d.dispose();
  }
}

void dropScreen(String name, Future<void> Function(DropScreen s) body,
    {bool journal = true, bool page = true, ZoneSpecification? zone}) {
  testWidgets(name, (WidgetTester t) async {
    await t.runAsync(() => runZoned(zoneSpecification: zone, () async {
      final DropScreen s = await DropScreen.open(t, journal: journal, page: page);
      await body(s);
      await s.close();
    }));
  });
}
