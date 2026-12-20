import 'package:flowmic/src/session/image_payload.dart';
import 'package:flowmic/src/session/image_send_vocabulary.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flutter_test/flutter_test.dart';

void _expectCleanCopy(
  String value, {
  required String enValue,
  required AppLocale locale,
  List<String> mustContain = const <String>[],
}) {
  expect(value.trim(), isNotEmpty, reason: '$locale produced empty copy');
  expect(
    value.contains('—') || value.contains('–'),
    isFalse,
    reason: '$locale copy must not contain decorative dashes: $value',
  );
  expect(
    RegExp(r'\$[A-Za-z_]').hasMatch(value),
    isFalse,
    reason: '$locale copy contains an unexpanded placeholder: $value',
  );
  for (final String needle in mustContain) {
    expect(
      value.contains(needle),
      isTrue,
      reason: '$locale copy "$value" missing "$needle"',
    );
  }
  if (locale != AppLocale.en) {
    expect(
      value,
      isNot(equals(enValue)),
      reason: '$locale copy was not translated from en: $value',
    );
  }
}

void main() {
  test('all 9 locales provide multi-image strings with valid interpolation', () {
    final AppStrings en = AppStrings(AppLocale.en);
    const ImageSendOutcome tooMany = ImageSendOutcome(
      reason: ImageSendFailure.tooManyPicked,
    );

    const ImageBatchSummary summaryFailed = ImageBatchSummary(
      total: 3,
      succeeded: 2,
      failed: 1,
      inFlight: 0,
      unstarted: 0,
      abortReason: ImageBatchAbortReason.none,
    );
    const ImageBatchSummary summaryFocusLost = ImageBatchSummary(
      total: 3,
      succeeded: 1,
      failed: 1,
      inFlight: 0,
      unstarted: 1,
      abortReason: ImageBatchAbortReason.focusLostLeft,
    );
    const ImageBatchSummary summaryTargetChanged = ImageBatchSummary(
      total: 4,
      succeeded: 1,
      failed: 0,
      inFlight: 0,
      unstarted: 3,
      abortReason: ImageBatchAbortReason.targetChanged,
    );
    const ImageBatchSummary summaryAccountChanged = ImageBatchSummary(
      total: 4,
      succeeded: 1,
      failed: 0,
      inFlight: 0,
      unstarted: 3,
      abortReason: ImageBatchAbortReason.accountChanged,
    );
    const ImageBatchSummary summaryScreenClosed = ImageBatchSummary(
      total: 3,
      succeeded: 1,
      failed: 0,
      inFlight: 0,
      unstarted: 2,
      abortReason: ImageBatchAbortReason.screenClosed,
    );
    const ImageBatchSummary summaryScreenClosedInFlight = ImageBatchSummary(
      total: 4,
      succeeded: 1,
      failed: 0,
      inFlight: 1,
      unstarted: 2,
      abortReason: ImageBatchAbortReason.screenClosed,
    );

    for (final AppLocale locale in AppLocale.values) {
      final AppStrings s = AppStrings(locale);

      _expectCleanCopy(
        s.imageTileSub,
        enValue: en.imageTileSub,
        locale: locale,
        mustContain: const <String>['5'],
      );
      _expectCleanCopy(
        s.imageTileSubLocal,
        enValue: en.imageTileSubLocal,
        locale: locale,
        mustContain: const <String>['5'],
      );
      _expectCleanCopy(
        s.imageSendError(tooMany),
        enValue: en.imageSendError(tooMany),
        locale: locale,
        mustContain: <String>['$kImageMultiPickMax'],
      );
      _expectCleanCopy(
        s.imageBatchProgressLabel(2, 5, 'Uploading'),
        enValue: en.imageBatchProgressLabel(2, 5, 'Uploading'),
        locale: locale,
        mustContain: const <String>['2', '5', 'Uploading'],
      );
      _expectCleanCopy(
        s.imageBatchFocusLostTitle,
        enValue: en.imageBatchFocusLostTitle,
        locale: locale,
      );
      _expectCleanCopy(
        s.imageBatchFocusLostBody(2, 5),
        enValue: en.imageBatchFocusLostBody(2, 5),
        locale: locale,
        mustContain: const <String>['2', '5'],
      );
      _expectCleanCopy(
        s.imageBatchFocusLostBody(1, 3),
        enValue: en.imageBatchFocusLostBody(1, 3),
        locale: locale,
        mustContain: const <String>['1', '3'],
      );
      _expectCleanCopy(
        s.imageBatchFocusLostContinue,
        enValue: en.imageBatchFocusLostContinue,
        locale: locale,
      );
      _expectCleanCopy(
        s.imageBatchFocusLostLeave,
        enValue: en.imageBatchFocusLostLeave,
        locale: locale,
      );
      _expectCleanCopy(
        s.imageBatchSummaryMessage(summaryFailed),
        enValue: en.imageBatchSummaryMessage(summaryFailed),
        locale: locale,
        mustContain: const <String>['2', '3', '1'],
      );
      _expectCleanCopy(
        s.imageBatchSummaryMessage(summaryFocusLost),
        enValue: en.imageBatchSummaryMessage(summaryFocusLost),
        locale: locale,
        mustContain: const <String>['1', '3'],
      );
      _expectCleanCopy(
        s.imageBatchSummaryMessage(summaryTargetChanged),
        enValue: en.imageBatchSummaryMessage(summaryTargetChanged),
        locale: locale,
        mustContain: const <String>['1', '4', '3'],
      );
      _expectCleanCopy(
        s.imageBatchSummaryMessage(summaryAccountChanged),
        enValue: en.imageBatchSummaryMessage(summaryAccountChanged),
        locale: locale,
        mustContain: const <String>['1', '4', '3'],
      );
      _expectCleanCopy(
        s.imageBatchSummaryMessage(summaryScreenClosed),
        enValue: en.imageBatchSummaryMessage(summaryScreenClosed),
        locale: locale,
        mustContain: const <String>['1', '3', '2'],
      );
      _expectCleanCopy(
        s.imageBatchSummaryMessage(summaryScreenClosedInFlight),
        enValue: en.imageBatchSummaryMessage(summaryScreenClosedInFlight),
        locale: locale,
        mustContain: const <String>['1', '4', '2'],
      );

      const ImageBatchSummary summaryNotesAbort = ImageBatchSummary(
        total: 3,
        succeeded: 1,
        failed: 0,
        inFlight: 0,
        unstarted: 2,
        abortReason: ImageBatchAbortReason.screenClosed,
        localOnly: true,
      );
      const ImageBatchSummary summarySingleTarget = ImageBatchSummary(
        total: 1,
        succeeded: 0,
        failed: 0,
        inFlight: 0,
        unstarted: 1,
        abortReason: ImageBatchAbortReason.targetChanged,
      );
      const ImageBatchSummary summarySingleAccount = ImageBatchSummary(
        total: 1,
        succeeded: 0,
        failed: 0,
        inFlight: 0,
        unstarted: 1,
        abortReason: ImageBatchAbortReason.accountChanged,
      );
      const ImageBatchSummary summarySingleScreen = ImageBatchSummary(
        total: 1,
        succeeded: 0,
        failed: 0,
        inFlight: 0,
        unstarted: 1,
        abortReason: ImageBatchAbortReason.screenClosed,
      );
      _expectCleanCopy(
        s.imageBatchSummaryMessage(summaryNotesAbort),
        enValue: en.imageBatchSummaryMessage(summaryNotesAbort),
        locale: locale,
        mustContain: const <String>['1', '3', '2'],
      );
      _expectCleanCopy(
        s.imageBatchSummaryMessage(summarySingleTarget),
        enValue: en.imageBatchSummaryMessage(summarySingleTarget),
        locale: locale,
      );
      _expectCleanCopy(
        s.imageBatchSummaryMessage(summarySingleAccount),
        enValue: en.imageBatchSummaryMessage(summarySingleAccount),
        locale: locale,
      );
      _expectCleanCopy(
        s.imageBatchSummaryMessage(summarySingleScreen),
        enValue: en.imageBatchSummaryMessage(summarySingleScreen),
        locale: locale,
      );
    }

    // Round 2 grammar, math completeness, Notes verb, and native button copy.
    expect(en.imageBatchFocusLostBody(1, 3), contains('has not been sent'));
    expect(AppStrings(AppLocale.fr).imageBatchFocusLostLeave, 'Arrêter');
    expect(AppStrings(AppLocale.ru).imageBatchFocusLostLeave, 'Остановить');

    expect(en.imageBatchSummaryMessage(summaryFocusLost), contains('failed'));
    const ImageBatchSummary summaryAccountInFlightFailed = ImageBatchSummary(
      total: 4,
      succeeded: 1,
      failed: 1,
      inFlight: 1,
      unstarted: 1,
      abortReason: ImageBatchAbortReason.accountChanged,
    );
    final String accMsg = en.imageBatchSummaryMessage(summaryAccountInFlightFailed);
    expect(accMsg, contains('1 failed'));
    expect(accMsg, contains('1 still on the way'));

    const ImageBatchSummary summaryZeroUnstarted = ImageBatchSummary(
      total: 2,
      succeeded: 1,
      failed: 0,
      inFlight: 1,
      unstarted: 0,
      abortReason: ImageBatchAbortReason.screenClosed,
    );
    final String zeroUnstartedMsg = en.imageBatchSummaryMessage(summaryZeroUnstarted);
    expect(zeroUnstartedMsg, isNot(contains('0 not started')));
    expect(zeroUnstartedMsg, contains('1 still on the way'));

    const ImageBatchSummary summaryNotes = ImageBatchSummary(
      total: 3,
      succeeded: 1,
      failed: 0,
      inFlight: 0,
      unstarted: 2,
      abortReason: ImageBatchAbortReason.screenClosed,
      localOnly: true,
    );
    final String notesMsg = en.imageBatchSummaryMessage(summaryNotes);
    expect(notesMsg, contains('Saved'));
    expect(notesMsg.contains('Sent'), isFalse);

    const ImageBatchSummary summarySingle = ImageBatchSummary(
      total: 1,
      succeeded: 0,
      failed: 0,
      inFlight: 0,
      unstarted: 1,
      abortReason: ImageBatchAbortReason.targetChanged,
    );
    final String singleMsg = en.imageBatchSummaryMessage(summarySingle);
    expect(singleMsg.contains('photos'), isFalse);
    expect(singleMsg.contains('0 of 1'), isFalse);

    const ImageBatchSummary summarySingleAccEn = ImageBatchSummary(
      total: 1,
      succeeded: 0,
      failed: 0,
      inFlight: 0,
      unstarted: 1,
      abortReason: ImageBatchAbortReason.accountChanged,
    );
    expect(en.imageBatchSummaryMessage(summarySingleAccEn).contains('0 of 1'), isFalse);
    const ImageBatchSummary summarySingleScreenEn = ImageBatchSummary(
      total: 1,
      succeeded: 0,
      failed: 0,
      inFlight: 0,
      unstarted: 1,
      abortReason: ImageBatchAbortReason.screenClosed,
    );
    expect(en.imageBatchSummaryMessage(summarySingleScreenEn).contains('0 of 1'), isFalse);
  });
}
