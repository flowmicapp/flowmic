// The same update lists the relay and the desktop are asked about
// (verify/fixtures/update-list-cases.json names the other two readers). The relay
// may not serve a list this parser refuses or drops a file from.
import 'dart:convert';
import 'dart:io';

import 'package:flowmic/src/update/update_manifest.dart';
import 'package:flutter_test/flutter_test.dart';

bool accepts(String body) {
  final ManifestParse parsed = parseUpdateManifest(body);
  return parsed is ManifestParsed &&
      parsed.manifest.platforms.values.every((UpdatePlatform p) => p.droppedArtifacts == 0);
}

void main() {
  test('this parser answers the shared update lists as recorded', () {
    final Map<String, Object?> doc = jsonDecode(
        File('../../verify/fixtures/update-list-cases.json').readAsStringSync()) as Map<String, Object?>;
    final List<Object?> parts = doc['parts']! as List<Object?>;
    final List<Object?> cases = doc['cases']! as List<Object?>;
    expect(cases.length, greaterThan(100));
    final List<String> wrong = <String>[];
    for (final Object? raw in cases) {
      final Map<String, Object?> c = raw! as Map<String, Object?>;
      String text = '@list@';
      for (final Object? p in parts) {
        final List<Object?> part = p! as List<Object?>;
        final String put = (part[0] == c['part'] ? c['json'] : part[1])! as String;
        text = text.replaceFirst('@${part[0]}@', put);
      }
      if (accepts(text) != c['phone']) wrong.add('${c['part']} = ${c['json']}: expected ${c['phone']}');
    }
    expect(wrong, isEmpty);
    expect(accepts(File('../../verify/fixtures/update-list-0.5.6.json').readAsStringSync()), isTrue);
  });
}
