// PH-5 (independent review R-3, items 2 and 3) — when the 45 s first-attempt
// guard starts. Contract: doc 15 §2.6-a rule 1, the PH-5 additions.
//
// The guard (`outboxArmFirstAttemptGuard`) stands in for the item watchdog a
// frame sent BESIDE the queue does not have. It must be armed before any await
// that an answer could land in, or the answer is followed by a guard for an
// item that is already delivered.

import 'dart:async' show Completer, unawaited;
import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/src/diag/diag_log.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/image_upload.dart' show kImageUploadDeadline;
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show InjectOrigin;
import 'package:flutter_test/flutter_test.dart';

const LiveConnection _onA = LiveConnection(
  machineUid: 'machine-uid-AAAA',
  pairingIdentity: 'standalone|instance:inst-A-lan',
  pcId: 'pc-A-lan',
  channel: ServerChannel.lan,
);

class _Host implements OutboxDrainHost {
  final List<String> sends = <String>[];
  @override
  LiveConnection get liveConnection => _onA;
  @override
  Future<bool> ensureLink() async => true;
  @override
  Future<void> reseedDestination() async {}
  @override
  Future<bool> send(OutboxItem item, String targetPcId,
      {required InjectOrigin origin, Uint8List? imageBytes}) async {
    sends.add(item.requestId);
    return true;
  }

  @override
  void onOutboxChanged() {}
}

/// Holds the next [loadPending] open until [gate] completes (one shot).
class _LoadGatedStore extends InMemoryOutboxStore {
  Completer<void>? gate;
  @override
  Future<List<OutboxItem>> loadPending() async {
    final Completer<void>? g = gate;
    gate = null;
    if (g != null) await g.future;
    return super.loadPending();
  }
}

DeliveryOutbox _box(_Host host, OutboxStore store) => DeliveryOutbox(
      store: store,
      blobs: InMemoryOutboxBlobStore(),
      host: host,
      retryLinkUp: () => true,
      pcAway: (known: () => false, writeRows: (_) {}),
    );

Future<OutboxItem?> _spoken(DeliveryOutbox box, String id, {void Function()? onSend}) =>
    box.enqueueText(
      requestId: id,
      entryId: 'loc_$id',
      wireEntryId: 'loc_$id',
      source: 'stt',
      text: 'hello pc',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
      sendFirstFrame: () {
        onSend?.call();
        return true;
      },
    );

Future<OutboxItem?> _picture(DeliveryOutbox box, String id) => box.enqueueImage(
      requestId: id,
      entryId: 'loc_$id',
      bytes: Uint8List.fromList(<int>[1, 2, 3]),
      imageMime: 'image/png',
      extension: 'png',
      label: '🖼 PNG · 3 B',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
      firstFrameByCaller: true,
    );

bool _logged(String event, String id) => DiagLog.instance
    .snapshot()
    .any((String l) => l.contains('$event request_id=$id'));

bool _retried(String id) => DiagLog.instance
    .snapshot()
    .any((String l) => l.contains('outbox.no_answer_retry request_id=$id '));

void main() {
  setUp(DiagLog.instance.clear);

  group('🔴 item 3 — the guard is armed before the answer can land', () {
    test('an answer landing while _admit waits on its capacity scan leaves no '
        'guard behind: no no-answer retry, no drain', () {
      fakeAsync((FakeAsync async) {
        final _Host host = _Host();
        final _LoadGatedStore store = _LoadGatedStore();
        final DeliveryOutbox box = _box(host, store);
        final Completer<void> hold = Completer<void>();
        store.gate = hold; // the capacity scan's load
        int frames = 0;
        bool admitted = false;
        unawaited(_spoken(box, 'spoken', onSend: () => frames++)
            .then((_) => admitted = true));
        async.flushMicrotasks();
        expect(frames, 1, reason: 'premise: the frame left');
        expect(admitted, isFalse, reason: 'premise: _admit is held in its scan');
        unawaited(box.settle(correlationId: 'spoken', ok: true));
        async.flushMicrotasks();
        hold.complete();
        async.flushMicrotasks();
        expect(admitted, isTrue);
        async.elapse(const Duration(seconds: 60));
        expect(_retried('spoken'), isFalse,
            reason: 'an answered item must not be counted as unanswered');
        expect(host.sends, isEmpty);
        box.dispose();
      });
    });

    test('positive control: no answer ⇒ the guard fires and the queue re-sends', () {
      fakeAsync((FakeAsync async) {
        final _Host host = _Host();
        final DeliveryOutbox box = _box(host, _LoadGatedStore());
        unawaited(_spoken(box, 'spoken'));
        async.elapse(const Duration(seconds: 60));
        expect(_retried('spoken'), isTrue);
        expect(host.sends, <String>['spoken']);
        box.dispose();
      });
    });
  });

  group('🔴 item 2 — the guard starts when the frame leaves, not at enqueue', () {
    test('R3-C: a picture whose caller is still probing / uploading after 50 s '
        'is not sent by the queue; its guard starts when the frame is reported', () {
      fakeAsync((FakeAsync async) {
        final _Host host = _Host();
        final DeliveryOutbox box = _box(host, InMemoryOutboxStore());
        unawaited(_picture(box, 'pic'));
        async.elapse(const Duration(seconds: 60));
        expect(host.sends, isEmpty,
            reason: 'a drain copy now would be followed by the caller\'s own frame');
        expect(_retried('pic'), isFalse);
        box.firstFrameOutcome('pic', out: true); // the slow upload ended, no answer
        async.elapse(const Duration(seconds: 49));
        expect(host.sends, isEmpty, reason: 'the 50 s budget counts from the frame');
        async.elapse(const Duration(seconds: 2));
        expect(host.sends, <String>['pic'], reason: 'positive control: the guard fired');
        box.dispose();
      });
    });

    test('a claim whose caller never reports ends at kFirstFrameClaimLimit and '
        'the queue sends the item', () {
      fakeAsync((FakeAsync async) {
        final _Host host = _Host();
        final DeliveryOutbox box = _box(host, InMemoryOutboxStore());
        unawaited(_picture(box, 'pic'));
        async.elapse(kFirstFrameClaimLimit - const Duration(seconds: 1));
        expect(host.sends, isEmpty);
        async.elapse(const Duration(seconds: 2));
        expect(_logged('outbox.first_frame_claim_expired', 'pic'), isTrue);
        expect(host.sends, <String>['pic']);
        box.dispose();
      });
    });

    test('the claim limit outlasts the slowest honest caller (the picture HTTP '
        'leg: two upload attempts, plus the socket leg\'s link probe)', () {
      expect(kFirstFrameClaimLimit > kImageUploadDeadline * 2 + const Duration(seconds: 20),
          isTrue);
    });

    test('spoken / resend: an emit that throws still ends the claim, so the next '
        'drain sends the item', () {
      fakeAsync((FakeAsync async) {
        final _Host host = _Host();
        final DeliveryOutbox box = _box(host, InMemoryOutboxStore());
        Object? thrown;
        bool attempted = false;
        unawaited(box
            .enqueueText(
              requestId: 'spoken',
              entryId: 'loc_spoken',
              wireEntryId: 'loc_spoken',
              source: 'stt',
              text: 'hello pc',
              mode: 'realtime',
              createdAt: DateTime.now().toUtc(),
              sendFirstFrame: () {
                attempted = true;
                throw StateError('emit blew up');
              },
            )
            .catchError((Object e) {
          thrown = e;
          return null;
        }));
        async.flushMicrotasks();
        expect(attempted, isTrue, reason: 'premise: the emit ran');
        expect(thrown, isNull, reason: 'a throw counts as not sent and finishes _admit');
        expect(box.owedEntryIds, contains('loc_spoken'));
        unawaited(box.drain());
        async.flushMicrotasks();
        expect(host.sends, <String>['spoken']);
        box.dispose();
      });
    });
  });
}
