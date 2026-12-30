// SPEC-REF:
//   apps/server-core/src/http/diag-routes.ts (POST /api/diag/mobile)
//   CLAUDE.md red line: no silent failures / no live production data enters this repo
//
// owner 2026-07-29:「对于手机侧你可以增加远程同步手机日志的功能，以便诊断，手机拿
// 日志不方便」("For the phone side you could add a feature to remotely sync the
// phone's logs, for diagnostics — getting logs off the phone by hand is inconvenient").
//
// Every hard bug this window cost a day had the same shape: the PC's half of the
// story was on disk and the PHONE's half existed only on a device that needs a
// USB cable and a laptop to read. 「电脑没有回应」("The computer isn't responding")
// is exactly the case where the
// missing half is the one that decides the answer — did the frame ever leave?
//
// WHAT GOES IN HERE, and what must never:
//   · IN — connection edges, emit outcomes, sizes, request ids, error codes,
//     watchdog firings: the mechanical trail of a delivery.
//   · NEVER — transcript text, typed text, image bytes, thumbnails, tokens,
//     names the user gave a computer or a file.
//     The log is uploaded to the PC on request, so anything written here leaves
//     the phone. Three things hold that (doc 08 §8.1, ledger NR-378):
//       1. an exception is recorded through [diagFault], never as itself: a
//          failed SQLite write quotes the values of the row it could not store;
//       2. [DiagLog.note] withholds what is not a token or a plain scalar;
//       3. test/diag_call_site_guard_test.dart reads every call in lib/.
//
// The buffer is bounded and in-memory: a diagnostic trail that survives reboots
// is a data-retention decision nobody made.

import 'dart:collection';
import 'dart:io';

import 'package:flutter/services.dart' show PlatformException;
import 'package:sqflite/sqflite.dart' show DatabaseException;

/// How many lines to keep. A single send is ~10 lines; 400 covers a long
/// session's worth of edges without holding a transcript's worth of memory.
const int kDiagCapacity = 400;

/// One process-wide trail. A singleton because the point is that every layer
/// (socket, compose gate, delivery, image) writes into the SAME sequence — an
/// ordering across layers is most of what makes a trail readable.
class DiagLog {
  DiagLog._();

  static final DiagLog instance = DiagLog._();

  final Queue<String> _lines = Queue<String>();

  /// Wall-clock stamp source; injectable so tests are deterministic.
  DateTime Function() clock = DateTime.now;

  /// Record one mechanical event. [event] is a fixed name (`emit.inject`,
  /// `socket.connect`, `watchdog.fire`…) and [fields] carries scalars only —
  /// they are rendered `k=v`, so a value with whitespace (a sentence, a name, a
  /// newline) breaks the line format, and it is what the user said that looks
  /// like that. Such a value is written as its length, see [_scalar].
  void note(String event, [Map<String, Object?> fields = const <String, Object?>{}]) {
    final String stamp = clock().toUtc().toIso8601String();
    final String tail = fields.entries
        .map((MapEntry<String, Object?> e) => '${e.key}=${_scalar(e.value)}')
        .join(' ');
    _push(tail.isEmpty ? '$stamp $event' : '$stamp $event $tail');
  }

  /// Codes, ids, addresses and paths have no whitespace and are plain ASCII;
  /// sentences do not look like that. A single English word does, so this is the
  /// second net and not a licence to pass user text.
  static final RegExp _token = RegExp(r'^[\x21-\x7e]*$');

  static String _scalar(Object? v) => switch (v) {
    null || num() || bool() || Enum() || Type() => '$v',
    DateTime() => v.toUtc().toIso8601String(),
    String() => _token.hasMatch(v) ? v : 'withheld(${v.length})',
    _ => diagFault(v),
  };

  void _push(String line) {
    _lines.addLast(line);
    while (_lines.length > kDiagCapacity) {
      _lines.removeFirst();
    }
  }

  /// A snapshot for upload. Oldest first — the order things happened.
  List<String> snapshot() => List<String>.unmodifiable(_lines);

  int get length => _lines.length;

  void clear() => _lines.clear();
}

/// Shorthand used at call sites.
void diag(String event, [Map<String, Object?> fields = const <String, Object?>{}]) =>
    DiagLog.instance.note(event, fields);

/// An error that only wraps another one; [diagFault] names both.
abstract interface class DiagWrapped {
  Object get cause;
}

/// What the trail may say about a failure: the KIND of [error] and the number or
/// fixed code its platform gave it, e.g. `SqfliteDatabaseException(13)`. An
/// [Error] is a fault of our own code and has no number; it says where instead,
/// e.g. `StateError@src/session/<file>.dart:<line>`.
///
/// 🔴 Never its message. sqflite puts the values of the refused row into the
/// text of the exception (the first 50 characters of each, so the opening of
/// what the user said), and file, socket and platform exceptions quote names
/// and addresses.
String diagFault(Object error) {
  if (error is DiagWrapped) {
    return '${error.runtimeType}(${diagFault(error.cause)})';
  }
  final Object? code = switch (error) {
    DatabaseException() => _resultCode(error),
    FileSystemException() => error.osError?.errorCode,
    SocketException() => error.osError?.errorCode,
    // HandshakeException and CertificateException are both of this kind.
    TlsException() => error.osError?.errorCode,
    PlatformException() =>
      RegExp(r'^[A-Za-z0-9_.\-]{1,64}$').hasMatch(error.code) ? error.code : null,
    _ => null,
  };
  if (code != null) return '${error.runtimeType}($code)';
  final String? at = error is Error ? _ownLine(error.stackTrace) : null;
  return at == null ? '${error.runtimeType}' : '${error.runtimeType}@$at';
}

/// The first place in [stack] that is this app's own code: file and line.
String? _ownLine(StackTrace? stack) {
  final Match? m = RegExp(
    r'package:flowmic/([\w./-]+\.dart):(\d+)',
  ).firstMatch('${stack ?? ''}');
  return m == null ? null : '${m[1]}:${m[2]}';
}

/// sqflite may PARSE the code out of the message: keep it only when it can be a
/// SQLite result code (extended ones are below 2^16), and never throw from here,
/// this runs inside the `catch` that is reporting the failure.
int? _resultCode(DatabaseException e) {
  try {
    final int? code = e.getResultCode();
    return code != null && code > 0 && code < 0x10000 ? code : null;
  } on Object {
    return null;
  }
}

/// Bound identifiers per forensic event; never accept row payloads here.
String boundedDiagnosticIds(Iterable<String> ids) => ids.take(12).map((id) =>
    id.length > 96 ? id.substring(0, 96) : id).join(',');
