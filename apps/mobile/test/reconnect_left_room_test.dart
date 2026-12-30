// An answer to `mobile:reconnect` that arrives after this phone has left that
// computer must not send the buffered sound, or a stop, into the next room.

import 'dart:async';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/src/signaling/reconnect.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/fakes.dart';

void main() {
  test('the answer of a room this phone has left sends nothing', () {
    fakeAsync((FakeAsync async) {
      final FakeSocketTransport t = FakeSocketTransport()..connectSucceeds = true;
      final Completer<void> ask = Completer<void>();
      final ReconnectCoordinator coord = ReconnectCoordinator(
        transport: t,
        bufferedChunksProvider: () => <Map<String, Object?>>[
          <String, Object?>{'seq': 0, 'ts_ms': 1, 'data_b64': 'AA=='},
        ],
        url: 'ws://x',
        onReconnected: () => ask.future,
      )..start();
      int closed = 0;
      coord.onReplayed = () => closed++;
      t.pushStatus(SocketStatus.disconnected);
      async.elapse(const Duration(seconds: 1));
      async.flushMicrotasks();
      expect(coord.rejoinPending, isTrue, reason: 'positive control');
      coord.stop();
      coord.start(); // the next computer
      expect(coord.rejoinPending, isFalse);
      ask.complete();
      async.flushMicrotasks();
      expect(coord.replayed, isEmpty);
      expect(t.emittedWhere('audio:chunk'), isEmpty);
      expect(closed, 0);
      coord.stop();
    });
  });
}
