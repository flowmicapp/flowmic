// NR-354 — the computer removed this phone's pairing while the phone was away. The
// ladder's next dial is then refused at the socket.io HANDSHAKE, where no
// `mobile:reconnect` ack exists; before this the refusal was swallowed and the
// phone dialled that token every 30 s with no end. Contract: 08-MOBILE-SPEC §4.
//
// The other half is just as much the point: every answer that is NOT that verdict
// keeps the pairing and keeps dialling.

import 'dart:async';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/replica_lag_window.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/reconnect.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/ladder_rig.dart';

class _CountingTransport extends FakeSocketTransport {
  int listeners = 0;

  @override
  Stream<SocketStatus> get status => Stream<SocketStatus>.multi((
        MultiStreamController<SocketStatus> c) {
        listeners++;
        c.onCancel = () => listeners--;
      });
}

void main() {
  test(
    '(1) handshake refusal classified as rejected login outside the lag window '
    'stops the ladder, clears authValid/paired/token, and makes no dial after 30 s or 5 min',
    () {
      fakeAsync((FakeAsync async) {
        final LadderRig h = LadderRig();
        h.pairSync(async);
        expect(h.session.authValid.value, isTrue);
        expect(h.session.paired.value, isTrue);
        expect(h.session.reconnect.isRunning, isTrue);

        // Record notifier transition order so authValid drops before paired.
        final List<String> order = <String>[];
        h.session.authValid.addListener(() {
          if (!h.session.authValid.value) order.add('authValid:false');
        });
        h.session.paired.addListener(() {
          if (!h.session.paired.value) order.add('paired:false');
        });

        h.session.reconnect.lagWindow.close();
        h.nextOutcome = DialOutcome.connectError;
        h.nextConnectError = 'Error: AUTH_TOKEN_INVALID';

        final int dialsBeforeDrop = h.dials.length;
        h.adapters.last.fireDisconnect('transport close');
        async.flushMicrotasks();

        // Rung 1 fires at 1 s and gets refused at handshake.
        async.elapse(const Duration(seconds: 1));
        async.flushMicrotasks();

        expect(h.dials.length, dialsBeforeDrop + 1);
        expect(h.session.reconnect.isRunning, isFalse);
        expect(h.session.reconnect.reconnecting.value, isFalse);
        expect(h.session.authValid.value, isFalse);
        expect(h.session.paired.value, isFalse);
        expect(order, <String>['authValid:false', 'paired:false']);
        expect(h.session.lastReconnectRefusal?.code, 'AUTH_TOKEN_INVALID');
        expect(h.session.pcBusyListenable.value, isFalse);
        expect(h.session.holdOutArmed, isFalse);

        List<MobileSession> stored = const <MobileSession>[];
        unawaited(
          h.session.tokenStorage.readPairings().then((v) => stored = v),
        );
        async.flushMicrotasks();
        expect(stored, isEmpty);

        // No further dial after 30 s and after 5 minutes of fake time.
        async.elapse(const Duration(seconds: 30));
        expect(h.dials.length, dialsBeforeDrop + 1);
        async.elapse(const Duration(minutes: 5));
        expect(h.dials.length, dialsBeforeDrop + 1);

        h.disposeSync(async);
      });
    },
  );

  test(
    '(1b) floating button ladderHeld=true also stops dialing when handshake '
    'refuses with AUTH_TOKEN_INVALID outside lag window',
    () {
      fakeAsync((FakeAsync async) {
        final LadderRig h = LadderRig();
        final TimelineStore store = newTestStore();
        final ChatController controller = ChatController(
          outboxStore: newTestOutboxStore(),
          outboxBlobs: newTestOutboxBlobs(),
          session: h.session,
          store: store,
          destination: DestinationController(),
          syncGate: TimelineSyncGate(transport: h.core),
          localPrefs: InMemoryLocalPrefs(),
          sessionLostAfter: const Duration(seconds: 10),
        );
        controller.setFloatBubbleActive(true);
        h.pairSync(async);
        h.session.reconnect.lagWindow.close();

        // Climb past the 10 s give-up window + 5 budget attempts with 502s so ladderHeld=true.
        h.nextOutcome = DialOutcome.connectError;
        h.nextConnectError = '502 Bad Gateway';
        h.adapters.last.fireDisconnect('transport close');
        async.elapse(const Duration(seconds: 10));
        for (int i = 0; i < 6 && !controller.sessionLost; i++) {
          async.elapse(const Duration(seconds: 30));
        }
        expect(controller.sessionLost, isTrue);
        expect(controller.linkRetry.ladderHeld, isTrue);
        expect(h.session.reconnect.isRunning, isTrue);

        // Next 30 s rung hits AUTH_TOKEN_INVALID at handshake: storm must stop.
        h.nextConnectError = 'AUTH_TOKEN_INVALID';
        final int dialsBeforeRevoke = h.dials.length;
        async.elapse(const Duration(seconds: 30));
        async.flushMicrotasks();

        expect(h.dials.length, dialsBeforeRevoke + 1);
        expect(h.session.authValid.value, isFalse);
        expect(h.session.paired.value, isFalse);
        expect(h.session.reconnect.isRunning, isFalse);

        async.elapse(const Duration(minutes: 5));
        expect(h.dials.length, dialsBeforeRevoke + 1);

        debugCancelBannerAutoHideTimers(controller);
        unawaited(controller.dispose());
        store.dispose();
        h.disposeSync(async);
      });
    },
  );

  test(
    '(2) same handshake refusal inside the lag window keeps pairing and '
    'continues the reconnect ladder',
    () {
      fakeAsync((FakeAsync async) {
        DateTime now = DateTime.utc(2026, 12, 19, 12);
        final LadderRig h = LadderRig(clock: () => now);
        h.pairSync(async);
        expect(h.session.reconnect.lagWindow.open, isTrue);

        h.nextOutcome = DialOutcome.connectError;
        h.nextConnectError = 'Error: AUTH_TOKEN_INVALID';
        final int dialsBefore = h.dials.length;

        h.adapters.last.fireDisconnect('transport close');
        async.flushMicrotasks();

        // Rung 1 (1 s) and rung 2 (2 s) inside lag window: keep pairing & keep dialing.
        async.elapse(const Duration(seconds: 1));
        async.flushMicrotasks();
        expect(h.dials.length, dialsBefore + 1);
        expect(h.session.authValid.value, isTrue);
        expect(h.session.paired.value, isTrue);
        expect(h.session.reconnect.isRunning, isTrue);

        List<MobileSession> stored = const <MobileSession>[];
        unawaited(
          h.session.tokenStorage.readPairings().then((v) => stored = v),
        );
        async.flushMicrotasks();
        expect(stored, hasLength(1));

        async.elapse(const Duration(seconds: 2));
        async.flushMicrotasks();
        expect(h.dials.length, dialsBefore + 2);
        expect(h.session.authValid.value, isTrue);
        expect(h.session.reconnect.isRunning, isTrue);

        // Once the lag window closes, the next refusal unpairs and stops.
        now = now.add(kReplicaLagWindow + const Duration(seconds: 1));
        expect(h.session.reconnect.lagWindow.open, isFalse);
        async.elapse(const Duration(seconds: 4));
        async.flushMicrotasks();
        expect(h.dials.length, dialsBefore + 3);
        expect(h.session.authValid.value, isFalse);
        expect(h.session.paired.value, isFalse);
        expect(h.session.reconnect.isRunning, isFalse);

        h.disposeSync(async);
      });
    },
  );

  test(
    '(3) transient handshake failures (timeout, DNS, TLS, 5xx, '
    'AUTH_TOKEN_UNVERIFIABLE) leave authValid true and keep the ladder dialing',
    () {
      const List<String> transientErrors = <String>[
        'timeout',
        'SocketException: Failed host lookup',
        'HandshakeException: CERTIFICATE_VERIFY_FAILED',
        '502 Bad Gateway',
        'AUTH_TOKEN_UNVERIFIABLE',
      ];
      for (final String err in transientErrors) {
        fakeAsync((FakeAsync async) {
          final LadderRig h = LadderRig();
          h.pairSync(async);
          h.session.reconnect.lagWindow.close();
          h.nextOutcome = DialOutcome.connectError;
          h.nextConnectError = err;

          final int dialsBefore = h.dials.length;
          h.adapters.last.fireDisconnect('transport close');
          async.flushMicrotasks();

          async.elapse(const Duration(seconds: 1));
          async.flushMicrotasks();
          async.elapse(const Duration(seconds: 2));
          async.flushMicrotasks();

          expect(h.dials.length, dialsBefore + 2, reason: err);
          expect(h.session.authValid.value, isTrue, reason: err);
          expect(h.session.paired.value, isTrue, reason: err);
          expect(h.session.reconnect.isRunning, isTrue, reason: err);

          List<MobileSession> stored = const <MobileSession>[];
          unawaited(
            h.session.tokenStorage.readPairings().then((v) => stored = v),
          );
          async.flushMicrotasks();
          expect(stored, hasLength(1), reason: err);

          h.disposeSync(async);
        });
      }

      // Also verify a wedged handshake that hits SocketCore's 12 s timeout
      // leaves authValid true and the stored pairing untouched.
      fakeAsync((FakeAsync async) {
        final LadderRig h = LadderRig();
        h.pairSync(async);
        h.session.reconnect.lagWindow.close();
        h.nextOutcome = DialOutcome.hang;
        h.adapters.last.fireDisconnect('transport close');
        async.elapse(const Duration(seconds: 14));
        async.flushMicrotasks();

        expect(h.session.authValid.value, isTrue);
        expect(h.session.paired.value, isTrue);
        List<MobileSession> stored = const <MobileSession>[];
        unawaited(
          h.session.tokenStorage.readPairings().then((v) => stored = v),
        );
        async.flushMicrotasks();
        expect(stored, hasLength(1));

        h.disposeSync(async);
      });
    },
  );

  test(
    '(4) after a fresh successful pairing, the ladder dials again on a drop',
    () {
      fakeAsync((FakeAsync async) {
        final LadderRig h = LadderRig();
        h.pairSync(async, token: 'tok-old-0000000000000000000000000');
        h.session.reconnect.lagWindow.close();

        // First pairing revoked at handshake -> ladder stops.
        h.nextOutcome = DialOutcome.connectError;
        h.nextConnectError = 'AUTH_TOKEN_INVALID';
        h.adapters.last.fireDisconnect('transport close');
        async.elapse(const Duration(seconds: 1));
        async.flushMicrotasks();
        expect(h.session.reconnect.isRunning, isFalse);
        expect(h.session.authValid.value, isFalse);

        // Fresh successful pairing restores authValid and starts the ladder.
        const String freshToken = 'tok-fresh-00000000000000000000000';
        h.pairSync(async, token: freshToken);
        expect(h.session.authValid.value, isTrue);
        expect(h.session.paired.value, isTrue);
        expect(h.session.reconnect.isRunning, isTrue);

        // Subsequent link drop dials again using the fresh token.
        final int dialsBeforeDrop = h.dials.length;
        h.nextOutcome = DialOutcome.connectOk;
        h.adapters.last.fireDisconnect('transport close');
        async.flushMicrotasks();

        async.elapse(const Duration(seconds: 1));
        async.flushMicrotasks();
        expect(h.dials.length, dialsBeforeDrop + 1);
        expect(h.dials.last.auth['token'], freshToken);
        expect(h.session.reconnect.isRunning, isTrue);

        h.disposeSync(async);
      });
    },
  );

  List<MobileSession> storedNow(FakeAsync async, LadderRig h) {
    List<MobileSession> stored = const <MobileSession>[];
    unawaited(h.session.tokenStorage.readPairings().then((v) => stored = v));
    async.flushMicrotasks();
    return stored;
  }

  test('(5) a server that cannot check for ten minutes costs nothing: the phone keeps '
      'asking, keeps the pairing, and is back in the room afterwards', () {
    fakeAsync((FakeAsync async) {
      final LadderRig h = LadderRig();
      h.pairSync(async);
      h.session.reconnect.lagWindow.close();
      final int joins = h.session.roomJoins.value;
      h.nextOutcome = DialOutcome.connectError;
      h.nextConnectError = '{message: AUTH_TOKEN_UNVERIFIABLE}';
      final int before = h.dials.length;
      h.adapters.last.fireDisconnect('transport close');
      async.elapse(const Duration(minutes: 10));

      expect(h.dials.length, greaterThan(before + 15));
      expect(h.session.authValid.value, isTrue);
      expect(storedNow(async, h), hasLength(1));

      h.nextOutcome = DialOutcome.connectOk;
      async.elapse(const Duration(seconds: 31));
      expect(h.session.roomJoins.value, joins + 1);
      h.disposeSync(async);
    });
  });

  test('(6) stop() and start() in one turn leave exactly one listener, and stop() ends it', () {
    fakeAsync((FakeAsync async) {
      final _CountingTransport t = _CountingTransport();
      final ReconnectCoordinator r = ReconnectCoordinator(
        transport: t,
        bufferedChunksProvider: () => const <Map<String, Object?>>[],
        url: 'ws://192.0.2.5:41879',
        token: 'tok',
      );
      r.start();
      unawaited(r.stop());
      r.start();
      async.flushMicrotasks();
      expect(t.listeners, 1);
      unawaited(r.stop());
      async.flushMicrotasks();
      expect(t.listeners, 0);
    });
  });

  test('(7) a ladder that stopped itself and was started again hears each edge once', () {
    fakeAsync((FakeAsync async) {
      final LadderRig h = LadderRig();
      h.pairSync(async, token: 'tok-old-0000000000000000000000000');
      h.session.reconnect.lagWindow.close();
      h.nextOutcome = DialOutcome.connectError;
      h.adapters.last.fireDisconnect('transport close');
      async.elapse(const Duration(seconds: 1));
      expect(h.session.reconnect.isRunning, isFalse);

      h.pairSync(async, token: 'tok-new-0000000000000000000000000');
      final int joins = h.session.roomJoins.value;
      h.nextOutcome = DialOutcome.connectOk;
      h.adapters.last.fireDisconnect('transport close');
      async.elapse(const Duration(seconds: 1));
      expect(h.session.roomJoins.value, joins + 1);
      h.disposeSync(async);
    });
  });

  test('(8) a refusal that belongs to an earlier dial cannot remove the pairing in use', () {
    fakeAsync((FakeAsync async) {
      final LadderRig h = LadderRig();
      h.pairSync(async, token: 'tok-old-0000000000000000000000000');
      h.session.reconnect.lagWindow.close();
      h.nextOutcome = DialOutcome.hang;
      h.adapters.last.fireDisconnect('transport close');
      async.elapse(const Duration(seconds: 1));
      final ScriptedSocketAdapter late = h.adapters.last; // dialled with the old token

      // The credential is replaced while that dial is still on its way.
      const String fresh = 'tok-new-0000000000000000000000000';
      h.session.reconnect.configure(token: fresh, replaceToken: true);
      late.fireConnectError('AUTH_TOKEN_INVALID');
      async.flushMicrotasks();
      expect(h.session.authValid.value, isTrue);
      expect(h.session.reconnect.isRunning, isTrue);
      expect(storedNow(async, h), hasLength(1));

      // Same token, but the ladder was stopped and started in between.
      h.session.reconnect.configure(
        token: 'tok-old-0000000000000000000000000', replaceToken: true);
      async.elapse(const Duration(seconds: 2));
      final ScriptedSocketAdapter older = h.adapters.last;
      expect(older, isNot(same(late)));
      unawaited(h.session.reconnect.stop());
      h.session.reconnect.start();
      older.fireConnectError('AUTH_TOKEN_INVALID');
      async.flushMicrotasks();
      expect(h.session.authValid.value, isTrue);
      expect(h.session.reconnect.isRunning, isTrue);
      expect(storedNow(async, h), hasLength(1));
      h.disposeSync(async);
    });
  });
}
