// NR-98 — the recording strip's link and segment chips at 296 dp, in all
// nine locales, with the longer link face. They used to sit in a plain Row
// with no flex or wrap.
//
// D-15: flutter_test's Ahem font is wider than any real font, so a layout
// that fits here fits on a device (not the reverse). Assertions are on the
// render result: no overflow error, every chip label inside the screen.
//
// SPEC-REF: lib/src/ui/recording_panel.dart (the MD-3 honesty line).

import 'package:flowmic/src/settings/app_settings.dart' show AppLocale;
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/ui/recording_panel.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const double _width = 296;

void main() {
  testWidgets('link + segment chips fit 296 dp in every locale', (WidgetTester tester) async {
    tester.view.devicePixelRatio = 3.0;
    tester.view.physicalSize = const Size(_width * 3, 780 * 3);
    addTearDown(tester.view.reset);

    for (final AppLocale locale in AppLocale.values) {
      final AppStrings s = AppStrings.of(locale);
      final (RecordingLink link, String label) =
          s.recLinkDegraded.length >= s.recLinkDown.length
              ? (RecordingLink.degraded, s.recLinkDegraded)
              : (RecordingLink.down, s.recLinkDown);
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: RecordingPanel(
            elapsed: const Duration(seconds: 42),
            amplitudeWindow: const <double>[-20, -14, -9, -25],
            segmentCount: 12,
            link: link,
            strings: s,
          ),
        ),
      ));
      expect(tester.takeException(), isNull, reason: '$locale: no overflow');
      for (final String text in <String>[label, s.recSegments(12)]) {
        final Finder f = find.text(text);
        expect(f, findsOneWidget, reason: '$locale: "$text" is drawn');
        final Rect r = tester.getRect(f);
        expect(r.left, greaterThanOrEqualTo(0), reason: '$locale: "$text"');
        expect(r.right, lessThanOrEqualTo(_width), reason: '$locale: "$text"');
      }
    }
  });
}
