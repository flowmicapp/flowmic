// NR-378 (doc 08 §8.1): what the user said never reaches the diagnostics.
//
// The first test is the defect itself. The queue writes a whole row, the disk is
// full, and the exception SQLite hands back quotes the values of that row. No
// fake store: the production schema, the production store and a real refusal
// (`PRAGMA max_page_count`), because a hand-made exception would only prove what
// its author believed sqflite to print.

import 'dart:io';
import 'dart:typed_data';

import 'package:flowmic/src/diag/diag_log.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/image_upload.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show InjectOrigin;
import 'package:flowmic/src/timeline/timeline_persistence.dart'
    show TimelineLocalStorageError;
import 'package:flowmic/src/timeline/timeline_sqlite.dart';
import 'package:flutter/services.dart' show PlatformException;
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const String _spoken = 'MARKERspoken';
const String _source = 'MARKERsource';
const String _device = 'MARKERdevice';
const String _thumb = 'MARKERthumb';
const String _label = 'MARKERfile';

class _Host implements OutboxDrainHost {
  @override
  LiveConnection get liveConnection => const LiveConnection(
    machineUid: 'machine-uid-AAAA',
    pairingIdentity: 'standalone|instance:inst-A-lan',
    pcId: 'pc-A-lan',
    channel: ServerChannel.lan,
  );
  @override
  Future<bool> ensureLink() async => true;
  @override
  Future<void> reseedDestination() async {}
  @override
  Future<bool> send(OutboxItem item, String targetPcId,
          {required InjectOrigin origin, Uint8List? imageBytes}) async =>
      true;
  @override
  void onOutboxChanged() {}
}

Future<OutboxItem?> _enqueue(DeliveryOutbox box) => box.enqueueText(
  requestId: 'req-1',
  entryId: 'loc_req-1',
  wireEntryId: 'loc_req-1',
  source: 'manual',
  // Long enough to need new pages, so the full disk really refuses it.
  text: '$_spoken ${'x' * 200000}',
  sourceText: '$_source words',
  deviceLabel: '$_device phone',
  mode: 'realtime',
  createdAt: DateTime.utc(2026, 12, 24, 9),
);

void main() {
  late Directory tmp;
  setUpAll(sqfliteFfiInit);
  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    DiagLog.instance.clear();
    tmp = Directory.systemTemp.createTempSync('diag_fault_');
  });
  tearDown(() => tmp.deleteSync(recursive: true));

  test('🔴 a row the full disk refuses leaves its kind and result code in the '
      'diagnostics, and none of its words', () async {
    final String path = '${tmp.path}/t.db';
    final TimelineStorageOpen open = await openTimelinePersistence(
      prefs: await SharedPreferences.getInstance(),
      factory: databaseFactoryFfi,
      path: path,
    );
    expect(open.kind, TimelineStorageKind.sqlite);
    // The factory keeps one connection per path, so this limits the store's own.
    final Database db = await databaseFactoryFfi.openDatabase(path);
    await db.rawQuery('PRAGMA max_page_count = 1');

    // Positive control: this refusal really does quote the row. Without it the
    // assertions below would also hold for an exception that never could leak.
    Object? refused;
    try {
      await db.insert(kOutboxTable, <String, Object?>{
        'request_id': 'control',
        'text': '$_spoken ${'x' * 200000}',
      });
    } on DatabaseException catch (e) {
      refused = e;
    }
    expect('$refused', contains(_spoken));

    final DeliveryOutbox box = DeliveryOutbox(
      store: open.outbox!,
      blobs: InMemoryOutboxBlobStore(),
      host: _Host(),
      retryLinkUp: () => false,
      pcAway: (known: () => false, writeRows: (_) {}),
    );
    expect(await _enqueue(box), isNotNull);
    expect(
      await box.enqueueImage(
        requestId: 'req-2',
        entryId: 'loc_req-2',
        bytes: Uint8List(8),
        imageMime: 'image/png',
        extension: 'png',
        label: '$_label holiday.png',
        mode: 'realtime',
        thumbB64: '$_thumb${'A' * 200000}',
        createdAt: DateTime.utc(2026, 12, 24, 9),
      ),
      isNotNull,
    );

    final String trail = DiagLog.instance.snapshot().join('\n');
    expect('outbox.persist_degraded'.allMatches(trail), hasLength(2));
    for (final String marker in <String>[
      _spoken, _source, _device, _thumb, _label,
    ]) {
      expect(trail, isNot(contains(marker)));
    }
    // SQLITE_FULL: what a maintainer needs is still there.
    expect(trail, contains('error=SqfliteFfiException(13)'));
    await db.close();
  });

  test('diagFault: the kind and the platform\'s own number, never the words', () {
    expect(
      diagFault(const FileSystemException(
          'MARKER cannot open', '/x/MARKER.png', OSError('MARKER', 28))),
      'FileSystemException(28)',
    );
    expect(
      diagFault(const SocketException('MARKER', osError: OSError('MARKER', 111))),
      'SocketException(111)',
    );
    expect(diagFault(PlatformException(code: 'io_error', message: 'MARKER')),
        'PlatformException(io_error)');
    expect(diagFault(PlatformException(code: 'the MARKER failed')),
        'PlatformException');
    expect(diagFault(StateError('MARKER')), 'StateError');
    expect(diagFault('MARKER thrown as a string'), 'String');
  });

  test('NR-423: a refused certificate keeps its number, a wrapped error names '
      'the one inside', () {
    expect(
      diagFault(const HandshakeException('MARKER', OSError('MARKER', 268435581))),
      'HandshakeException(268435581)',
    );
    expect(diagFault(const TlsException('MARKER')), 'TlsException');
    expect(
      diagFault(TimelineLocalStorageError(
          const FileSystemException('MARKER', 'MARKER', OSError('MARKER', 28)))),
      'TimelineLocalStorageError(FileSystemException(28))',
    );
  });

  test('NR-423: a fault of our own code says where, and nothing it was given',
      () {
    Object? thrown;
    try {
      SocketCore().emit('MARKER', const <String, Object?>{});
    } on Object catch (e) {
      thrown = e;
    }
    expect('$thrown', contains('MARKER'), reason: 'positive control');
    final String said = diagFault(thrown!);
    expect(said, matches(r'^\w+Error@src/signaling/socket_core\.dart:\d+$'));
    expect(said, isNot(contains('MARKER')));
  });

  test('the trail itself refuses sentences and objects, and keeps scalars', () {
    diag('probe', <String, Object?>{
      'said': 'two words',
      'zh': '你好',
      'fault': StateError('MARKER'),
      'map': <String, Object?>{'text': 'MARKER'},
      'code': 'INJECT_PC_OFFLINE',
      'n': 3,
      'ok': true,
      'none': null,
    });
    final String line = DiagLog.instance.snapshot().single;
    expect(line, contains('said=withheld(9) zh=withheld(2) fault=StateError map='));
    expect(line, endsWith('code=INJECT_PC_OFFLINE n=3 ok=true none=null'));
    expect(line, isNot(contains('MARKER')));
  });

  test('a failed picture upload carries its kind for the diagnostics, apart '
      'from the detail', () async {
    Future<ImageUploadResult> run(ImageUploadPoster poster) => uploadImageInject(
      endpoint: 'http://10.0.0.2:41879',
      token: 't',
      item: const <String, Object?>{},
      request: const <String, Object?>{},
      poster: poster,
    );
    final ImageUploadResult threw = await run(
        (_, _, _, _) async => throw const SocketException('MARKER',
            osError: OSError('MARKER', 113)));
    expect(threw.fault, 'SocketException(113)');
    expect(threw.detail, contains('MARKER'), reason: 'positive control');
    final ImageUploadResult refused =
        await run((_, _, _, _) async => (status: 413, body: 'MARKER'));
    expect(refused.fault, 'http_413');
    expect(refused.detail, contains('MARKER'), reason: 'positive control');
  });

  test('a dropped socket is named from the closed vocabulary only', () {
    expect(socketDropReason('io server disconnect'), 'io_server_disconnect');
    expect(socketDropReason('ws://MARKER failed'), 'other:String');
    expect(socketDropReason(null), 'other:Null');
  });
}
