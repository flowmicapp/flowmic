// NR-378 (doc 08 §8.1): no call in lib/ hands a whole exception, or a value that
// carries somebody's words or names, to the diagnostics.
//
// `DiagLog.note` already withholds sentences at run time, but a withheld value
// says nothing to a maintainer either, and a single word would pass. This reads
// the source, so the mistake is red on the day it is written.
//
// What it cannot see: a map built elsewhere and handed over by name
// (`diag('x', line)`). For those the run-time rule is the only net.

import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

/// The argument text of every `diag(` / `DiagLog.instance.note(` in [source],
/// with its line. Comments are removed and plain string text is blanked;
/// interpolations are kept, they are code.
List<({int line, String args})> _calls(String source) {
  final String code = _codeOnly(source);
  final List<({int line, String args})> out = <({int line, String args})>[];
  for (final Match m
      in RegExp(r'(?<![\w.])(?:\w+\.)?(?:diag|DiagLog\.instance\.note)\(')
          .allMatches(code)) {
    int depth = 1;
    int i = m.end;
    for (; i < code.length && depth > 0; i++) {
      if (code[i] == '(') depth++;
      if (code[i] == ')') depth--;
    }
    out.add((
      line: '\n'.allMatches(code.substring(0, m.start)).length + 1,
      args: code.substring(m.end, i - 1),
    ));
  }
  return out;
}

String _codeOnly(String s) {
  final StringBuffer out = StringBuffer();
  int i = 0;

  void blank(int n) {
    for (int k = 0; k < n && i < s.length; k++, i++) {
      out.write(s[i] == '\n' ? '\n' : ' ');
    }
  }

  late void Function(String? until) code;

  void string(String quote, {required bool raw}) {
    blank(quote.length);
    while (i < s.length && !s.startsWith(quote, i)) {
      if (!raw && s[i] == r'\') {
        blank(2);
      } else if (!raw && s.startsWith(r'${', i)) {
        blank(2);
        code('}');
        blank(1);
      } else if (!raw &&
          s[i] == r'$' &&
          RegExp(r'[A-Za-z_]').matchAsPrefix(s, i + 1) != null) {
        blank(1);
        final Match name = RegExp(r'\w+').matchAsPrefix(s, i)!;
        out.write(name[0]);
        i = name.end;
      } else {
        blank(1);
      }
    }
    blank(quote.length);
  }

  code = (String? until) {
    int depth = 0;
    while (i < s.length) {
      if (until != null && depth == 0 && s[i] == until) return;
      if (s.startsWith('//', i)) {
        while (i < s.length && s[i] != '\n') {
          blank(1);
        }
        continue;
      }
      if (s.startsWith('/*', i)) {
        final int end = s.indexOf('*/', i);
        blank((end < 0 ? s.length : end + 2) - i);
        continue;
      }
      final Match? q = RegExp(r'''(?:'''
              "'''"
              r'''|"""|'|")''')
          .matchAsPrefix(s, i);
      if (q != null) {
        final bool raw = i > 0 &&
            s[i - 1] == 'r' &&
            (i < 2 || !RegExp(r'\w').hasMatch(s[i - 2]));
        string(q[0]!, raw: raw);
        continue;
      }
      if (s[i] == '{') depth++;
      if (s[i] == '}') depth--;
      out.write(s[i]);
      i++;
    }
  };
  code(null);
  return out.toString();
}

/// The names a `catch` or an `onError` in [source] gives to what was thrown.
Set<String> _thrownNames(String source) => _namesIn(_codeOnly(source));

Set<String> _namesIn(String source) {
  final Set<String> names = <String>{
    for (final Match m in RegExp(r'\bcatch\s*\(\s*(\w+)').allMatches(source)) m[1]!,
    for (final Match m in RegExp(r'\((?:Object|Exception|Error) (\w+)[,)]')
        .allMatches(source))
      m[1]!,
    // `catchError((e) …)` and `onError: (e, st) …`, with no type written.
    for (final Match m
        in RegExp(r'\b(?:catchError\(|onError:)\s*\((?:\w+\s+)?(\w+)[,)]')
            .allMatches(source))
      m[1]!,
  }..remove('_');
  // The thing put into a variable first: `final Object? seen = e;`, or its text.
  for (final String name in names.toList()) {
    for (final Match m in RegExp(
      '(?:final|var|Object\\??|String\\??)\\s+(\\w+)\\s*=\\s*'
      '(?:$name\\s*;|$name\\.toString\\()',
    ).allMatches(source)) {
      names.add(m[1]!);
    }
  }
  return names;
}

/// Why [args] may not go to the diagnostics, or null.
String? _objection(String args, Set<String> thrown) {
  final String rest = args.replaceAll(RegExp(r'\bdiagFault\(\w+\)'), '');
  for (final String name in thrown) {
    // The thing itself, or its text. `e.runtimeType`, `e.code` and the like are
    // members with a type of their own and pass.
    if (RegExp('(?<![\\w.])$name(?![\\w.(:])(?!\\s+is\\b)').hasMatch(rest) ||
        RegExp('(?<![\\w.])$name\\.toString\\(').hasMatch(rest)) {
      return 'the whole of `$name`; write diagFault($name)';
    }
    // A format error keeps the text it was given in `.source`. Our own rows
    // have a `.source` too, a fixed word, so only the thrown thing is meant.
    if (RegExp('(?<![\\w.])$name\\.source\\b').hasMatch(rest)) {
      return '`$name.source` is the text itself';
    }
  }
  const String notLeaking =
      r'(?!\s*(?:\?\.|\.)(?:length|isEmpty|isNotEmpty)\b)(?!\s*[!=]= null)';
  final Match? words =
      RegExp(
        r'\.(message|detail|details|body|text|sourceText|transcript|pcName|'
        r'deviceName|deviceLabel|imagePath|thumbB64|token|password|path|'
        r'word|alias|fileName)\b'
        '$notLeaking',
      ).firstMatch(rest) ??
      // The same words as a variable of its own. `text:` and `text(` are not one.
      RegExp(
        r'(?<![\w.])(text|sourceText|transcript|pcName|deviceName|deviceLabel|'
        r'fileName|imagePath|alias|password)\b(?!\s*[:(])'
        '$notLeaking',
      ).firstMatch(rest);
  return words == null ? null : '`${words[0]}` can quote the user';
}

void main() {
  test('the reader finds the calls and objects to the wrong ones', () {
    const String planted = r'''
void f() {
  try { g(); } on Object catch (e, st) {
    // diag('comment', {'error': e});
    final String s = "diag('string', {'error': e})";
    diag('a', <String, Object?>{'error': e});
    diag('b', <String, Object?>{'error': '$e'});
    diag('c', <String, Object?>{'error': 'x ${e} y'});
    diag('d', <String, Object?>{'error': e.toString()});
    diag('e', <String, Object?>{'error': diagFault(e), 'n': 1});
    diag('f', <String, Object?>{'message': r.message});
    diag('g', <String, Object?>{'device': session.pcName});
    diag('ok1', <String, Object?>{'error': diagFault(e), 'e': 1});
    diag('ok2', <String, Object?>{'error': e.runtimeType, 'code': e.code});
    diag('ok3', <String, Object?>{'n': r.text.length, 'has': r.imagePath != null});
    diag('ok4', <String, Object?>{'k': e is A ? e.cause.runtimeType : e.runtimeType});
  }
  h((Object err) => DiagLog.instance.note('h', <String, Object?>{'err': '$err'}));
  p.catchError((er) => diag('i', <String, Object?>{'error': er}));
  try { g(); } on Object catch (ex) {
    final Object seen = ex;
    diag('j', <String, Object?>{'error': seen});
    diag('k', <String, Object?>{'at': ex.source});
    diag('l', <String, Object?>{'at': ex.path});
  }
  final String text = said;
  diag('m', <String, Object?>{'said': text});
  diag('n', <String, Object?>{'said': deviceLabel});
  diag('o', <String, Object?>{'said': row.word});
  d.diag('p', <String, Object?>{'said': row.text});
  diag('ok5', <String, Object?>{'n': text.length, 'has': deviceLabel != null});
}
''';
    final Set<String> thrown = _thrownNames(planted);
    expect(thrown, containsAll(<String>['e', 'err']));
    final List<bool> refused = <bool>[
      for (final ({int line, String args}) c in _calls(planted))
        _objection(c.args, thrown) != null,
    ];
    expect(refused, <bool>[
      true, true, true, true, false, true, true, // a b c d e f g
      false, false, false, false, // ok1 to ok4
      true, // h
      true, true, true, true, true, true, true, true, // i to p
      false, // ok5
    ]);
  });

  test('🔴 no call in lib/ hands over an exception, a message or a name', () {
    final List<String> bad = <String>[];
    int seen = 0;
    for (final FileSystemEntity f in Directory('lib').listSync(recursive: true)) {
      if (f is! File || !f.path.endsWith('.dart')) continue;
      final String source = f.readAsStringSync();
      final Set<String> thrown = _thrownNames(source);
      for (final ({int line, String args}) c in _calls(source)) {
        seen++;
        final String? why = _objection(c.args, thrown);
        if (why != null) bad.add('${f.path}:${c.line}  $why');
      }
    }
    // A reader that went blind would also find nothing wrong.
    expect(seen, greaterThan(300), reason: 'the reader lost the calls');
    expect(bad, isEmpty, reason: bad.join('\n'));
  });
}
