// NR-362 — the button of a row that stayed on the phone sends it to the
// computer it was spoken to. The chat screen shows only that computer's rows,
// so nobody can press it with another one connected; the send itself must hold
// as well (doc 15 §2.8): refused, the row says it failed, nothing leaves.
//
// REVERSE CONTROL (seen red): `delivery.reInject(entry)` called straight from
// `reInject` — the first case sends the words to the second computer. Compared
// with the live connection's own id only, the second case refuses.

import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/compose_gate.dart'
    show kRowLinkDownCode;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/recovered_row_rig.dart';

MobileSession _pairing(String instance, String machine) => MobileSession(
  token: 'tok-test-abcdefghijklmnopqrstuvwxyz012',
  endpoint: 'ws://127.0.0.1:41999',
  channel: 'standalone',
  pcInstanceId: instance,
  pairingId: 'pair-$instance',
  pcId: 'pc-$instance',
  pcMachineUid: machine,
  pcName: 'Test PC',
);

Future<RecoveredRowRig> _recovered() async {
  final RecoveredRowRig rig = await RecoveredRowRig.open();
  rig.transport.finalText = 'words';
  await rig.speakAndLoseTheConnection();
  await rig.comeBackAndRecover();
  final TimelineEntry row = rig.timeline.entries.single;
  expect(row.spokenToInstanceId, contains('inst-test-1'), reason: 'premise');
  expect(row.keptUnsent, isTrue, reason: 'premise');
  return rig;
}

void main() {
  test('🔴 another computer is connected: nothing is sent, the row failed',
      () async {
    final RecoveredRowRig rig = await _recovered();
    addTearDown(rig.close);
    rig.session.applyPairedIdentity(_pairing('inst-other', 'machine-other'));
    rig.controller.resendEntry(rig.timeline.entries.single);
    await rig.idle();
    expect(rig.injectFrames, 0);
    expect(rig.controller.outbox.owedEntryIds, isEmpty);
    expect(rig.timeline.entries.single.status, EntryStatus.failed);
    expect(rig.timeline.entries.single.failureReason, kRowLinkDownCode);
  });

  test('the same computer over the other connection is not another one',
      () async {
    final RecoveredRowRig rig = await _recovered();
    addTearDown(rig.close);
    await rig.session.tokenStorage.addOrUpdatePairing(
      _pairing('inst-test-1', 'machine-test-0001'),
    );
    rig.session.applyPairedIdentity(
      _pairing('inst-second-way', 'machine-test-0001'),
    );
    await rig.until(
      () => rig.session.scope.ownerIds.length == 2,
      'the phone knows both are one computer',
    );
    rig.controller.resendEntry(rig.timeline.entries.single);
    await rig.until(() => rig.injectFrames > 0, 'the frame leaves');
    expect(rig.injectFrames, 1);
  });
}
