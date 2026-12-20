// WP-R4-6 ②/⑦ — SttFinal additive polish fields + AppStrings bilingual face.

import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/session/polish_badge.dart';
import 'package:flowmic/src/stt/stt_stream.dart';
import 'package:flutter_test/flutter_test.dart';

Map<String, Object?> _finalJson({
  Object? polish,
  Object? polishReason,
  bool isSegment = false,
}) =>
    <String, Object?>{
      'text': '大家好。',
      'confidence': 0.95,
      'language': 'zh-CN',
      'segment_idx': 0,
      'is_segment': isSegment,
      'duration_ms': 1200,
      'polish': ?polish,
      'polish_reason': ?polishReason,
    };

void main() {
  test('legacy stt:final without polish fields still parses', () {
    final SttFinal? f = SttFinal.tryFromJson(_finalJson());
    expect(f, isNotNull);
    expect(f!.polish, isNull);
    expect(f.polishReason, isNull);
  });

  test('parses polish:applied', () {
    final SttFinal? f =
        SttFinal.tryFromJson(_finalJson(polish: 'applied'));
    expect(f!.polish, SttPolish.applied);
    expect(f.polishReason, isNull);
  });

  test('parses polish:skipped + frozen reasons', () {
    for (final String reason in kSttPolishReasons) {
      final SttFinal? f = SttFinal.tryFromJson(
        _finalJson(polish: 'skipped', polishReason: reason),
      );
      expect(f!.polish, SttPolish.skipped);
      expect(f.polishReason, reason);
    }
  });

  test('unknown polish / reason values are ignored (final still lands)', () {
    final SttFinal? f = SttFinal.tryFromJson(
      _finalJson(polish: 'weird', polishReason: 'nope'),
    );
    expect(f, isNotNull);
    expect(f!.polish, isNull);
    expect(f.polishReason, isNull);
  });

  test('LAT-3: skipped + not_needed keeps reason and produces same badge as applied', () {
    final SttFinal applied = SttFinal.tryFromJson(
      _finalJson(polish: 'applied'),
    )!;
    final SttFinal notNeeded = SttFinal.tryFromJson(
      _finalJson(polish: 'skipped', polishReason: 'not_needed'),
    )!;
    expect(notNeeded.polish, SttPolish.skipped);
    expect(notNeeded.polishReason, 'not_needed');

    final PolishBadge? appliedBadge = PolishBadge.fromFinal(applied);
    final PolishBadge? notNeededBadge = PolishBadge.fromFinal(notNeeded);
    expect(appliedBadge, isNull);
    expect(notNeededBadge, equals(appliedBadge));
    expect(notNeededBadge?.needsUserFix ?? false, isFalse);
  });

  test('LAT-3 regression pin: skipped + unknown reason still falls back to PolishBadge.skipped', () {
    final SttFinal f = SttFinal.tryFromJson(
      _finalJson(polish: 'skipped', polishReason: 'future_reason'),
    )!;
    expect(f.polish, SttPolish.skipped);
    expect(f.polishReason, isNull);
    final PolishBadge? badge = PolishBadge.fromFinal(f);
    expect(badge, PolishBadge.skipped);
    expect(badge!.needsUserFix, isFalse);
  });

  test('polishSkipped badge matches AppStrings in en and zh-CN', () {
    final AppStrings zhCnStrings = AppStrings.of(AppLocale.zh);
    final AppStrings enStrings = AppStrings.of(AppLocale.en);
    final String zhCn = PolishBadge.skipped.label(zhCnStrings);
    final String en = PolishBadge.skipped.label(enStrings);
    expect(zhCn, zhCnStrings.polishSkipped);
    expect(en, enStrings.polishSkipped);
    expect(zhCn, isNotEmpty);
    expect(en, isNotEmpty);
    expect(zhCn, isNot(en));
  });

  test('polish badge getters never expose development placeholders', () {
    for (final AppLocale locale in AppLocale.values) {
      final AppStrings strings = AppStrings.of(locale);
      for (final String label in <String>[
        strings.polishNotApplied,
        strings.polishTimedOut,
        strings.polishUnavailable,
        strings.polishSkipped,
      ]) {
        expect(
          label,
          isNot(startsWith('DEV:')),
          reason:
              '${locale.name} polish badge copy must not be a DEV placeholder',
        );
      }
    }
  });
}
