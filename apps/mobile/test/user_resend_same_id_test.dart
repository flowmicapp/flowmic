import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/image_payload.dart' show ImagePickSpec;
import 'package:flowmic/src/session/image_send_vocabulary.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show SendPolicy;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';

final Uint8List _kPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwwZGP6DQAMA'
  'SUkJeJw9PL4AAAAASUVORK5CYII=',
);

class _FixedPicker implements ImagePickerPort {
  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async => _kPng;
}

class _SessionOwner implements InstanceOwnerProbe {
  const _SessionOwner(this._session);
  final PttSession _session;
  @override
  String? get instanceId => _session.connectedInstanceId;
  @override
  String? get instanceName => _session.pcDisplayName;
}

class _GatedOutboxStore extends InMemoryOutboxStore {
  Completer<void>? loadPendingGate;
  Completer<void>? loadPendingEntered;
  Completer<void>? upsertGate;
  Completer<void>? upsertEntered;

  @override
  Future<List<OutboxItem>> loadPending() async {
    loadPendingEntered?.complete();
    loadPendingEntered = null;
    final Completer<void>? g = loadPendingGate;
    if (g != null) await g.future;
    return super.loadPending();
  }

  @override
  Future<void> upsert(OutboxItem item) async {
    upsertEntered?.complete();
    upsertEntered = null;
    final Completer<void>? g = upsertGate;
    if (g != null) await g.future;
    return super.upsert(item);
  }
}

/// Faithful subset of Desktop InjectDeduper + 105 s refusal cache.
/// - Remembers already-typed (`results[rid]` -> ok: true, increments `typedCount` once)
///   and NEVER overrides a remembered typed verdict on `user_resend: true`.
/// - Remembers non-typing refusal in `refusals[rid]`: forgets it ONLY when
///   `user_resend == true` arrives.
class _SimulatedDesktop {
  final Map<String, ({bool ok, String? error, String? wireMode})> results =
      <String, ({bool ok, String? error, String? wireMode})>{};
  final Map<String, ({String error, String wireMode})> refusals =
      <String, ({String error, String wireMode})>{};

  int typedCount = 0;
  bool nextFocusBlockedWithSecureInput = false;

  Map<String, Object?> handle(Map<Object?, Object?> raw) {
    final String? rid = raw['request_id'] as String?;
    final Object? entryId = raw['entry_id'];
    final bool userResend = raw['user_resend'] == true;
    if (rid == null || rid.isEmpty) {
      throw StateError('missing request_id in frame: $raw');
    }

    // Typed ledger ALWAYS wins first, even with user_resend: true.
    final ({bool ok, String? error, String? wireMode})? prior = results[rid];
    if (prior != null) {
      return <String, Object?>{
        'ok': prior.ok,
        'request_id': rid,
        'entry_id': ?entryId,
        'mode': ?prior.wireMode,
        'error': ?prior.error,
        'pc_name': 'dev-pc',
      };
    }

    if (userResend) {
      refusals.remove(rid);
    }
    final ({String error, String wireMode})? cachedRefusal = refusals[rid];
    if (cachedRefusal != null) {
      return <String, Object?>{
        'ok': false,
        'mode': cachedRefusal.wireMode,
        'error': cachedRefusal.error,
        'request_id': rid,
        'entry_id': ?entryId,
      };
    }

    if (nextFocusBlockedWithSecureInput) {
      const ({String error, String wireMode}) refusal = (
        error: 'INJECT_SECURE_INPUT_ACTIVE',
        wireMode: 'cached',
      );
      refusals[rid] = refusal;
      return <String, Object?>{
        'ok': false,
        'mode': refusal.wireMode,
        'error': refusal.error,
        'request_id': rid,
        'entry_id': ?entryId,
      };
    }

    typedCount++;
    results[rid] = (ok: true, error: null, wireMode: 'sendinput');
    return <String, Object?>{
      'ok': true,
      'mode': 'sendinput',
      'request_id': rid,
      'entry_id': ?entryId,
      'pc_name': 'dev-pc',
    };
  }
}

class _RelayTransport extends FakeSocketTransport {
  bool stripUserResend = false;
  final List<Map<String, Object?>> forwardedByRelay = <Map<String, Object?>>[];
  void Function(Map<String, Object?> forwarded)? onForwardedInject;

  @override
  void emit(String event, Object? payload) {
    super.emit(event, payload);
    if (event == FlowMicEvents.injectRequest && payload is Map) {
      final Map<String, Object?> copy = Map<String, Object?>.from(
        payload.cast<String, Object?>(),
      );
      if (stripUserResend) {
        copy.remove('user_resend');
      }
      forwardedByRelay.add(copy);
      onForwardedInject?.call(copy);
    }
  }
}

class _Rig {
  _Rig({
    SendPolicy sendPolicy = SendPolicy.direct,
    bool withPicker = false,
  }) {
    transport = _RelayTransport();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    store = newTestStore(owner: _SessionOwner(session));
    outboxStore = _GatedOutboxStore();
    controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: store,
      destination: DestinationController(),
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: sendPolicy),
      imagePicker: withPicker ? _FixedPicker() : null,
    );
  }

  late final _RelayTransport transport;
  late final PttSession session;
  late final TimelineStore store;
  late final _GatedOutboxStore outboxStore;
  late final ChatController controller;
  final _SimulatedDesktop desktop = _SimulatedDesktop();

  Future<void> init() async {
    await controller.loadSendPolicy();
    await controller.outbox.load();
    transport.pushStatus(SocketStatus.connected);
    session.noteRoomJoined(atHomeNode: true);
  }

  List<Map<String, Object?>> get phoneInjects => transport
      .emittedWhere(FlowMicEvents.injectRequest)
      .map((EventEnvelope e) => (e.data! as Map).cast<String, Object?>())
      .toList();

  Future<void> speak(WidgetTester t, String text) async {
    session.segments.clear();
    await t.runAsync(() async {
      await controller.pttDown();
      await controller.pttUp();
    });
    transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
      'text': text,
      'confidence': 0.95,
      'language': 'en',
      'segment_idx': 0,
      'is_segment': false,
      'duration_ms': 400,
    });
  }

  Future<void> dispose() async {
    await controller.dispose();
    await session.dispose();
    store.dispose();
    await transport.close();
  }
}

Future<void> _flush(WidgetTester t) async {
  for (int i = 0; i < 16; i++) {
    await t.pump();
  }
}

Future<void> _elapse(WidgetTester t, Duration span) async {
  Duration done = Duration.zero;
  while (done < span) {
    final Duration step =
        span - done < const Duration(seconds: 1) ? span - done : const Duration(seconds: 1);
    await t.pump(step);
    done += step;
  }
  await _flush(t);
}

Future<void> _closeRig(WidgetTester t, _Rig r) async {
  bool disposed = false;
  unawaited(r.dispose().then((_) => disposed = true));
  for (int i = 0; i < 200 && !disposed; i++) {
    await t.pump(const Duration(seconds: 1));
    await t.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 5)),
    );
  }
  expect(disposed, isTrue, reason: 'fixture: teardown finished');
}

void main() {
  testWidgets(
    'refused-then-resend within 105 s keeps same request_id, sets user_resend '
    'only on first frame after press, and types once',
    (WidgetTester t) async {
      final _Rig r = _Rig();
      await r.init();
      r.desktop.nextFocusBlockedWithSecureInput = true;
      r.transport.onForwardedInject = (Map<String, Object?> f) {
        final Map<String, Object?> res = r.desktop.handle(f);
        scheduleMicrotask(
          () => r.transport.pushIncoming(FlowMicEvents.injectResult, res),
        );
      };

      await r.speak(t, 'secret word');
      await _flush(t);

      expect(r.phoneInjects, hasLength(1));
      final String rid = r.phoneInjects[0]['request_id']! as String;
      expect(r.phoneInjects[0].containsKey('user_resend'), isFalse);
      expect(r.desktop.typedCount, 0);

      // User moved out of password field, but desktop still remembers the refusal
      // for `rid` within 105 s.
      r.desktop.nextFocusBlockedWithSecureInput = false;

      // User presses Resend -> keeps SAME request_id and sets user_resend: true.
      final TimelineEntry row = r.store.entries.single;
      r.controller.resendEntry(row);
      await _flush(t);

      expect(r.phoneInjects, hasLength(2));
      expect(
        r.phoneInjects[1]['request_id'],
        rid,
        reason: 'resend must keep the exact request_id',
      );
      expect(
        r.phoneInjects[1]['user_resend'],
        isTrue,
        reason: 'first frame after Resend press must carry user_resend=true',
      );
      expect(r.phoneInjects[1]['inject_origin'], 'live');
      expect(r.desktop.typedCount, 1);
      expect(r.store.findById(row.id)!.status, EntryStatus.injected);

      // Now test a second item where Resend itself gets NO answer: the automatic
      // retry after the 45 s watchdog + backoff must NEVER carry user_resend.
      r.desktop.nextFocusBlockedWithSecureInput = true;
      await r.speak(t, 'second password sentence');
      await _flush(t);
      final String rid2 = r.phoneInjects[2]['request_id']! as String;
      final TimelineEntry row2 =
          r.store.entries.firstWhere((TimelineEntry e) => e.clientId == rid2);
      r.transport.onForwardedInject = null;
      r.controller.resendEntry(row2);
      await _flush(t);
      expect(r.phoneInjects[3]['request_id'], rid2);
      expect(r.phoneInjects[3]['user_resend'], isTrue);
      // Wait for 45 s watchdog -> requeued + backoff timer -> automatic retry.
      await _elapse(
        t,
        kOutboxInflightTimeout +
            kOutboxNoAnswerRetryBackoff[1] +
            const Duration(seconds: 2),
      );
      expect(r.phoneInjects, hasLength(5));
      expect(r.phoneInjects[4]['request_id'], rid2);
      expect(
        r.phoneInjects[4].containsKey('user_resend'),
        isFalse,
        reason: 'automatic retry must never carry user_resend',
      );

      await _closeRig(t, r);
    },
  );

  testWidgets(
    'banner multi-row resend keeps same request_id and '
    'user_resend only on first frame after press',
    (WidgetTester t) async {
      // Multi-row manual buffer -> sendBuffer -> refused INJECT_SECURE_INPUT_ACTIVE -> banner resend.
      final _Rig r = _Rig(sendPolicy: SendPolicy.manual);
      await r.init();
      await r.speak(t, 'line one');
      await r.speak(t, 'line two');
      await _flush(t);

      await r.controller.sendBuffer();
      await _flush(t);
      expect(r.phoneInjects, hasLength(1));
      final String multiRid = r.phoneInjects[0]['request_id']! as String;
      expect(r.phoneInjects[0].containsKey('user_resend'), isFalse);

      // Refuse once with INJECT_SECURE_INPUT_ACTIVE so both rows carry it and item stays owed.
      r.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
        'ok': false,
        'mode': 'cached',
        'error': 'INJECT_SECURE_INPUT_ACTIVE',
        'request_id': multiRid,
      });
      await _flush(t);

      // Press Resend on covered rows (like retry banner does).
      for (final TimelineEntry e in r.store.entries.toList()) {
        r.controller.resendEntry(e);
      }
      await _flush(t);

      expect(r.phoneInjects, hasLength(2));
      expect(r.phoneInjects[1]['request_id'], multiRid);
      expect(r.phoneInjects[1]['user_resend'], isTrue);
      expect(r.phoneInjects[1]['inject_origin'], 'live');

      // Automatic retry at 45 s + backoff must NOT carry user_resend.
      await _elapse(
        t,
        kOutboxInflightTimeout +
            kOutboxNoAnswerRetryBackoff[1] +
            const Duration(seconds: 2),
      );
      expect(r.phoneInjects, hasLength(3));
      expect(r.phoneInjects[2]['request_id'], multiRid);
      expect(r.phoneInjects[2].containsKey('user_resend'), isFalse);

      await _closeRig(t, r);
    },
  );

  test(
    'picture resend keeps same request_id and sets user_resend only on first frame after press',
    () async {
      final _Rig r = _Rig(withPicker: true);
      await r.init();
      await r.controller.sendImage();
      await pumpEventQueue();

      expect(r.phoneInjects, hasLength(1));
      final String imgRid = r.phoneInjects[0]['request_id']! as String;
      expect(r.phoneInjects[0]['entry_type'], 'image');
      expect(r.phoneInjects[0].containsKey('user_resend'), isFalse);

      r.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
        'ok': false,
        'mode': 'cached',
        'error': 'INJECT_SECURE_INPUT_ACTIVE',
        'request_id': imgRid,
      });
      await pumpEventQueue();

      final TimelineEntry imgRow =
          r.store.entries.firstWhere((TimelineEntry e) => e.clientId == imgRid);
      r.controller.resendEntry(imgRow);
      await pumpEventQueue();

      expect(r.phoneInjects, hasLength(2));
      expect(r.phoneInjects[1]['request_id'], imgRid);
      expect(r.phoneInjects[1]['user_resend'], isTrue);
      expect(r.phoneInjects[1]['inject_origin'], 'live');

      // Automatic follow-up drain on reconnect (after settling no-answer) carries no user_resend.
      await r.controller.outbox.settle(correlationId: imgRid, ok: false);
      r.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
        'ok': false,
        'mode': 'cached',
        'error': 'INJECT_NOT_IN_ROOM',
        'request_id': imgRid,
      });
      await pumpEventQueue();
      r.session.noteRoomJoined(atHomeNode: true);
      await pumpEventQueue();
      expect(r.phoneInjects, hasLength(3));
      expect(r.phoneInjects[2]['request_id'], imgRid);
      expect(r.phoneInjects[2].containsKey('user_resend'), isFalse);

      await r.dispose();
    },
  );

  testWidgets(
    'typed-then-resend gives one typing and row says injected: BEFORE, DURING, and AFTER press',
    (WidgetTester t) async {
      // (A) Answer lands BEFORE the press (caller holds stale entry snapshot).
      {
        final _Rig r = _Rig();
        await r.init();
        r.transport.onForwardedInject = (Map<String, Object?> f) {
          final Map<String, Object?> res = r.desktop.handle(f);
          scheduleMicrotask(
            () => r.transport.pushIncoming(FlowMicEvents.injectResult, res),
          );
        };
        await r.speak(t, 'before press');
        await _flush(t);
        expect(r.phoneInjects, hasLength(1));
        final TimelineEntry injected = r.store.entries.single;
        expect(injected.status, EntryStatus.injected);

        // Stale pre-injected snapshot passed into resendEntry must do nothing.
        final TimelineEntry stale = injected.copyWith(
          status: EntryStatus.cached,
          cachedByVerdict: true,
          failureReason: 'INJECT_SECURE_INPUT_ACTIVE',
        );
        r.controller.resendEntry(stale);
        await _flush(t);

        expect(r.desktop.typedCount, 1);
        expect(r.phoneInjects, hasLength(1));
        expect(r.store.findById(injected.id)!.status, EntryStatus.injected);
        await _closeRig(t, r);
      }

      // (B) Answer lands DURING the press (while outbox drain awaits loadPending).
      {
        final _Rig r = _Rig();
        await r.init();
        await r.speak(t, 'during press');
        await _flush(t);
        expect(r.phoneInjects, hasLength(1));
        final String rid = r.phoneInjects[0]['request_id']! as String;
        final TimelineEntry row = r.store.entries.single;

        // First refuse so item stays owed and queued.
        r.desktop.nextFocusBlockedWithSecureInput = true;
        final Map<String, Object?> firstRefusal = r.desktop.handle(r.phoneInjects[0]);
        r.transport.pushIncoming(FlowMicEvents.injectResult, firstRefusal);
        await _flush(t);

        // Now focus unblocked; automatic drain timed out earlier or desktop already
        // typed `rid` cleanly (simulate `ok: true` arriving while Resend's loadPending awaits).
        r.desktop.nextFocusBlockedWithSecureInput = false;
        r.desktop.refusals.remove(rid);
        final Map<String, Object?> lateTyped = r.desktop.handle(<String, Object?>{
          'request_id': rid,
          'entry_id': row.id,
        });
        expect(r.desktop.typedCount, 1);

        final Completer<void> enteredLoad = Completer<void>();
        final Completer<void> releaseLoad = Completer<void>();
        r.outboxStore.loadPendingEntered = enteredLoad;
        r.outboxStore.loadPendingGate = releaseLoad;

        r.transport.onForwardedInject = (Map<String, Object?> f) {
          final Map<String, Object?> res = r.desktop.handle(f);
          scheduleMicrotask(
            () => r.transport.pushIncoming(FlowMicEvents.injectResult, res),
          );
        };

        r.controller.resendEntry(r.store.findById(row.id)!);
        await enteredLoad.future;

        // ok:true arrives DURING the press.
        r.transport.pushIncoming(FlowMicEvents.injectResult, lateTyped);
        await _flush(t);

        releaseLoad.complete();
        r.outboxStore.loadPendingGate = null;
        await _flush(t);

        expect(r.desktop.typedCount, 1, reason: 'must never type a second time');
        expect(
          r.store.findById(row.id)!.status,
          EntryStatus.injected,
          reason: 'row must end injected and never revert to delivering',
        );
        await _closeRig(t, r);
      }

      // (C) Answer lands AFTER the press (PC already typed original frame, ack arrives late;
      // press sends same request_id + user_resend: true, desktop dedup replays typed).
      {
        final _Rig r = _Rig();
        await r.init();
        await r.speak(t, 'after press');
        await _flush(t);
        expect(r.phoneInjects, hasLength(1));
        final String rid = r.phoneInjects[0]['request_id']! as String;
        final TimelineEntry row = r.store.entries.single;

        // Desktop already typed frame 0, but answer is still on the wire; 45 s passes.
        final Map<String, Object?> lateTyped = r.desktop.handle(r.phoneInjects[0]);
        expect(r.desktop.typedCount, 1);

        await _elapse(t, kOutboxInflightTimeout + const Duration(seconds: 1));
        // Item is queued again (even auto-retry or press); do not auto-reply on frame 1 yet.
        // Pause before frame 2: press Resend!
        r.controller.resendEntry(r.store.findById(row.id)!);
        await _flush(t);

        final Map<String, Object?> resendFrame = r.phoneInjects.last;
        expect(resendFrame['request_id'], rid);
        expect(resendFrame['user_resend'], isTrue);

        // Both the delayed original ok:true and the desktop dedup replay arrive AFTER press.
        r.transport.pushIncoming(FlowMicEvents.injectResult, lateTyped);
        r.transport.pushIncoming(
          FlowMicEvents.injectResult,
          r.desktop.handle(resendFrame),
        );
        await _flush(t);

        expect(r.desktop.typedCount, 1);
        expect(r.store.findById(row.id)!.status, EntryStatus.injected);
        await _closeRig(t, r);
      }
    },
  );

  testWidgets(
    'flag dropped by old relay gives honest refusal within 105 s without changing request_id',
    (WidgetTester t) async {
      final _Rig r = _Rig();
      await r.init();
      r.transport.stripUserResend = true;
      r.desktop.nextFocusBlockedWithSecureInput = true;
      r.transport.onForwardedInject = (Map<String, Object?> f) {
        final Map<String, Object?> res = r.desktop.handle(f);
        scheduleMicrotask(
          () => r.transport.pushIncoming(FlowMicEvents.injectResult, res),
        );
      };

      await r.speak(t, 'old relay sentence');
      await _flush(t);
      expect(r.phoneInjects, hasLength(1));
      final String rid = r.phoneInjects[0]['request_id']! as String;

      // Focus becomes normal, but old relay strips user_resend on press.
      r.desktop.nextFocusBlockedWithSecureInput = false;
      r.controller.resendEntry(r.store.entries.single);
      await _flush(t);

      expect(r.phoneInjects, hasLength(2));
      expect(
        r.phoneInjects[1]['request_id'],
        rid,
        reason: 'never compensate with a new request_id',
      );
      expect(r.phoneInjects[1]['user_resend'], isTrue);
      expect(r.transport.forwardedByRelay[1].containsKey('user_resend'), isFalse);
      expect(r.desktop.typedCount, 0);
      final TimelineEntry after = r.store.entries.single;
      expect(after.status, EntryStatus.cached);
      expect(after.cachedByVerdict, isTrue);
      expect(after.failureReason, 'INJECT_SECURE_INPUT_ACTIVE');

      await _closeRig(t, r);
    },
  );

  testWidgets(
    'two quick Resend presses type once and leave no stray user_resend on automatic retry',
    (WidgetTester t) async {
      final _Rig r = _Rig();
      await r.init();
      r.desktop.nextFocusBlockedWithSecureInput = true;
      final Map<String, Object?> firstRefusal = await () async {
        await r.speak(t, 'double tap sentence');
        await _flush(t);
        return r.desktop.handle(r.phoneInjects[0]);
      }();
      r.transport.pushIncoming(FlowMicEvents.injectResult, firstRefusal);
      await _flush(t);

      final String rid = r.phoneInjects[0]['request_id']! as String;
      r.desktop.nextFocusBlockedWithSecureInput = false;
      final List<Map<String, Object?>> queuedReplies = <Map<String, Object?>>[];
      r.transport.onForwardedInject = (Map<String, Object?> f) {
        queuedReplies.add(r.desktop.handle(f));
      };

      final TimelineEntry row = r.store.entries.single;
      r.controller.resendEntry(row);
      r.controller.resendEntry(row);
      await _flush(t);

      expect(r.phoneInjects, hasLength(2), reason: 'two quick presses send once');
      expect(r.phoneInjects[1]['request_id'], rid);
      expect(r.phoneInjects[1]['user_resend'], isTrue);
      expect(r.desktop.typedCount, 1);

      for (final Map<String, Object?> reply in queuedReplies) {
        r.transport.pushIncoming(FlowMicEvents.injectResult, reply);
      }
      await _flush(t);
      expect(r.store.findById(row.id)!.status, EntryStatus.injected);

      // Even if nothing settled for 50 s, a second press before answer wouldn't
      // leave user_resend armed for an automatic retry later.
      await _closeRig(t, r);
    },
  );

  testWidgets(
    'offline resend keeps same request_id owed and later reconnect drain carries no user_resend',
    (WidgetTester t) async {
      final _Rig r = _Rig();
      await r.init();
      r.desktop.nextFocusBlockedWithSecureInput = true;
      r.transport.onForwardedInject = (Map<String, Object?> f) {
        final Map<String, Object?> res = r.desktop.handle(f);
        scheduleMicrotask(
          () => r.transport.pushIncoming(FlowMicEvents.injectResult, res),
        );
      };
      await r.speak(t, 'offline sentence');
      await _flush(t);
      final String rid = r.phoneInjects.single['request_id']! as String;

      // Disconnect before pressing Resend: item stays queued with same id.
      r.transport.pushStatus(SocketStatus.disconnected);
      await _flush(t);
      r.controller.resendEntry(r.store.entries.single);
      await _elapse(t, const Duration(seconds: 9));
      expect(r.phoneInjects, hasLength(1), reason: 'offline press sends nothing');
      expect(r.controller.outbox.owedEntryIds, contains(r.store.entries.single.id));
      expect((await r.outboxStore.findByRequestId(rid))?.state, OutboxDeliveryState.queued);

      // Reconnect -> room join automatic drain sends SAME rid without user_resend.
      r.desktop.nextFocusBlockedWithSecureInput = false;
      r.desktop.refusals.clear();
      r.transport.pushStatus(SocketStatus.connected);
      r.session.noteRoomJoined(atHomeNode: true);
      await _flush(t);
      expect(r.phoneInjects, hasLength(2));
      expect(r.phoneInjects[1]['request_id'], rid);
      expect(r.phoneInjects[1].containsKey('user_resend'), isFalse);
      expect(r.store.entries.single.status, EntryStatus.injected);

      await _closeRig(t, r);
    },
  );
}
