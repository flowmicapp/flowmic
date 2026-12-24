// NR-385 — A CONTROLLER THAT IS BEING DISPOSED ARMS NO MORE TIMERS.
//
// SPEC-REF:
//   lib/src/session/chat_transient_banner_timers.dart `disposeRouted`,
//     `reconcileBannerAutoHideRouted`
//   lib/src/session/chat_link_watch.dart `_watchSessionLoss`
//
// The fault: `disposeRouted` cleared every timer first and cancelled the
// session's streams last, one await after another. An event already queued when
// dispose began was still handled in that window and armed a new timer; it fired
// seconds later into the disposed controller ("A ChatController was used after
// being disposed"). In a debug build that throws; in a release build the timer
// is only wasted, and production disposes this controller only with the app's
// root widget. It showed as retained_audio_cancel_tombstone_test.dart going red
// on a loaded machine: the link-loss stop is announced after a disk write
// (`_announceConfirmedLinkLoss`), so whether it fell into the window was luck.
//
// Here the event is queued on purpose, in the same turn as the dispose, and the
// clock is fake: nothing depends on how fast the machine is.
//
// REVERSE CONTROL (2026-12-22): with `disposeRouted` as it was before NR-385
// (the cancellations at its end, one await each) ①, ② and ③ are red; with only
// the `_disposed` guard removed, ③ is red.

import 'dart:async';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';

({FakeSocketTransport transport, ChatController controller}) _rig() {
  final FakeSocketTransport transport = FakeSocketTransport();
  final PttSession session = newTestSession(
    transport: transport,
    audio: AudioCapture(recorder: FakeAudioRecorder()),
  );
  final ChatController controller = ChatController(
    outboxStore: newTestOutboxStore(),
    outboxBlobs: newTestOutboxBlobs(),
    session: session,
    store: newTestStore(),
    destination: DestinationController(),
    syncGate: TimelineSyncGate(transport: transport),
    localPrefs: InMemoryLocalPrefs(),
  );
  transport.pushStatus(SocketStatus.connected);
  return (transport: transport, controller: controller);
}

void _autoStop(FakeSocketTransport transport) => transport.pushIncoming(
      FlowMicEvents.audioAutoStopped,
      const <String, Object?>{'reason': 'hard_limit'},
    );

/// Dispose, let everything queued run, and return the one-shot timers that were
/// armed after dispose began.
///
/// ⚠️ The TIMER is asserted, not the exception it ends in: a broadcast stream's
/// `cancel()` answers with a future of the root zone, so under the fake clock
/// `dispose()` never reaches `super.dispose()` and nothing would throw.
List<String> _armedByDispose(FakeAsync async, ChatController controller,
    {void Function()? thenRun}) {
  unawaited(controller.dispose());
  final Set<FakeTimer> before = async.pendingTimers.toSet();
  thenRun?.call();
  async.flushMicrotasks();
  return <String>[
    for (final FakeTimer t in async.pendingTimers)
      if (!t.isPeriodic && !before.contains(t)) '${t.duration}\n${t.creationStackTrace}',
  ];
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('positive control: on a live controller the auto-stop notice is raised '
      'and its own timer takes it down', () {
    fakeAsync((FakeAsync async) {
      final ({FakeSocketTransport transport, ChatController controller}) r = _rig();
      async.flushMicrotasks();
      _autoStop(r.transport);
      async.flushMicrotasks();
      expect(r.controller.autoStopped, isTrue);
      async.elapse(kBannerAutoHideAfter);
      expect(r.controller.autoStopped, isFalse);
      unawaited(r.controller.dispose());
      async.flushMicrotasks();
    });
  });

  test('① an auto-stop still queued when dispose begins arms no banner timer', () {
    fakeAsync((FakeAsync async) {
      final ({FakeSocketTransport transport, ChatController controller}) r = _rig();
      async.flushMicrotasks();
      _autoStop(r.transport);
      expect(r.controller.autoStopped, isFalse,
          reason: 'precondition: the event is queued, not yet handled');
      expect(_armedByDispose(async, r.controller), isEmpty);
      expect(r.controller.autoStopped, isFalse,
          reason: 'a controller going away handles no more events');
    });
  });

  test('② a link drop that arrives while dispose is still running arms no '
      'session-lost timer', () {
    fakeAsync((FakeAsync async) {
      final ({FakeSocketTransport transport, ChatController controller}) r = _rig();
      async.flushMicrotasks();
      expect(
          _armedByDispose(async, r.controller,
              thenRun: () => r.transport.pushStatus(SocketStatus.disconnected)),
          isEmpty);
    });
  });

  test('③ a repaint asked for by work still in flight at dispose arms no '
      'banner timer', () {
    fakeAsync((FakeAsync async) {
      final ({FakeSocketTransport transport, ChatController controller}) r = _rig();
      async.flushMicrotasks();
      _autoStop(r.transport);
      async.flushMicrotasks();
      expect(r.controller.autoStopped, isTrue,
          reason: 'precondition: a notice is standing, so a repaint would arm');
      expect(
          _armedByDispose(async, r.controller, thenRun: r.controller.notifyUi),
          isEmpty);
    });
  });
}
