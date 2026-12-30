// The longest sentences a row can carry, at the largest system text size (200 %)
// on narrow phones, in all nine languages: read to the end, nothing overflows.
// What used to be cut was the last part, which says what to do next.
//
// REVERSE CONTROL (seen red): `maxLines: 10` in chat_message_tile.dart.

import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/ui/chat_message_tile.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/real_latin_font.dart';
import 'support/square_fallback_font.dart';

void main() {
  setUpAll(() async {
    await loadRealLatinFace();
    await loadSquareFallbackFace();
  });

  for (final String? reason in <String?>[
    null,
    'QUOTA_EXCEEDED',
    'QUOTA_EXCEEDED:day_spent',
    'QUOTA_EXCEEDED:visitor_spent',
    'QUOTA_EXCEEDED:text_too_long',
  ]) {
    testWidgets('row with ${reason ?? 'the send button'}', (
      WidgetTester tester,
    ) async {
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final List<String> bad = <String>[];
      for (final AppLocale locale in AppLocale.values) {
        for (final double width in <double>[320, 360]) {
          final Size size = Size(width, 1600);
          tester.view.physicalSize = size;
          final TimelineStore store = newTestStore();
          final String id = store
              .buildFromUtterance(
                clientId: 'c',
                mode: FlowMode.realtime,
                delivery: Delivery.none,
                text: 'words',
                origin: 'paired',
                segmentsCount: 1,
                durationMs: 63000,
                keptUnsent: true,
              )
              .id;
          if (reason != null) {
            store.applyInjectResult(
              correlationId: id,
              ok: false,
              failureReason: reason,
            );
          }
          await tester.pumpWidget(
            MaterialApp(
              theme: ThemeData(
                fontFamily: usesRealLatinFace(locale) ? kRealLatinFamily : null,
              ),
              home: MediaQuery(
                data: MediaQueryData(
                  size: size,
                  textScaler: const TextScaler.linear(2),
                ),
                child: Scaffold(
                  body: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 14),
                    child: ChatMessageTile(
                      entry: store.entries.single,
                      strings: AppStrings.of(locale),
                      queued: false,
                      canResendImage: false,
                      onRetry: (_) {},
                    ),
                  ),
                ),
              ),
            ),
          );
          final Object? error = tester.takeException();
          if (error != null) {
            bad.add('${locale.name} $width: ${'$error'.split('\n').first}');
          }
          if (reason != null) {
            expect(
              find.byKey(ValueKey<String>('entry.reasonNote.$id')),
              findsOneWidget,
              reason: 'premise: the sentence is on the row',
            );
          }
          for (final RenderParagraph p
              in tester.renderObjectList<RenderParagraph>(
                find.byType(RichText),
              )) {
            if (p.didExceedMaxLines) {
              bad.add('${locale.name} $width cut: ${p.text.toPlainText()}');
            }
          }
          await tester.pumpWidget(const SizedBox());
          store.dispose();
        }
      }
      expect(bad, isEmpty);
    });
  }
}
