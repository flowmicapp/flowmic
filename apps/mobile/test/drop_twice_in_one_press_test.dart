// Two drops in one press: the second has its own 3 s, or the phone would go on
// saying "recording" for as long as the line stays away.

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('the second drop of one press ends the hold after 3 s as well', () {
    fakeAsync((FakeAsync async) {
      final FlowmicStateMachine fsm = FlowmicStateMachine();
      fsm.onSocketStatus(SocketStatus.connected);
      fsm.onPttDown();
      fsm.onSocketStatus(SocketStatus.disconnected);
      async.elapse(const Duration(seconds: 2));
      fsm.onSocketStatus(SocketStatus.connected);
      expect(fsm.session, SessionState.recording);
      fsm.onSocketStatus(SocketStatus.disconnected);
      async.elapse(const Duration(seconds: 2));
      expect(fsm.session, SessionState.recording);
      async.elapse(const Duration(seconds: 2));
      expect(fsm.session, SessionState.disconnected);
      fsm.dispose();
      async.flushTimers();
    });
  });
}
