// The mode row never cuts a word (card MODE-STRIP; owner, 2026-12-29: the three
// mode words were sometimes not shown completely).
//
// compose_row_one_fit_test.dart holds realtime at 360dp. The words that were
// still being cut were the ones under TRANSLATE, where the target language
// shares the row, and at the other phone widths. So this mounts the REAL chat
// screen and walks every UI locale through width x text size x mode x send
// policy with the widest target selected, and judges the PAINTED paragraphs:
// the width each one was given against the width it needs, on one line, inside
// its own control and inside the window.
//
// The ruler (Roboto for Latin and Cyrillic, the conservative square face for
// CJK) and what it cannot prove are described at the head of
// compose_row_one_fit_test.dart. The same walk under other faces is the page's
// half of the card (flowmic-web, e2e/mode-strip-fit.spec.ts).

import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/app_settings.dart'
    show AppLocale, AppSettingsController, AppTextScale;
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/wire_payloads.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/chat_flow_page.dart';
import 'package:flowmic/src/ui/compose_band.dart'
    show kDockPaddingTop, kModePolicyRowKey;
import 'package:flowmic/src/ui/mode_chip.dart'
    show ModeSegmentedControl, TranslateTargetChip, kModeOrder;
import 'package:flowmic/src/ui/ptt_bar.dart' show PttBar;
import 'package:flowmic/src/ui/text_scale_scope.dart' show TextScaleScope;
import 'package:flutter/material.dart' hide ConnectionState;
import 'package:flutter/rendering.dart' show RenderParagraph;
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/legibility.dart';
import 'support/real_latin_font.dart';

const List<double> _widths = <double>[320, 360, 390, 393, 412];
const List<AppTextScale> _rungs = <AppTextScale>[
  AppTextScale.large, // 1.00, the default
  AppTextScale.xxlarge, // 1.30, the largest the app offers
];
const double _height = 640;

final Finder _policy = find.byKey(const ValueKey<String>('compose.policy'));
Finder _segment(FlowMode m) =>
    find.byKey(ValueKey<String>('compose.mode.${m.name}'));
Finder _textIn(Finder f) =>
    find.descendant(of: f, matching: find.byType(RichText));

Future<(ChatController, AppSettingsController)> _pumpChat(
  WidgetTester tester,
  AppLocale locale,
) async {
  tester.view.devicePixelRatio = 3.0;
  tester.view.physicalSize = Size(_widths.first * 3, _height * 3);
  addTearDown(tester.view.reset);
  tester.platformDispatcher.textScaleFactorTestValue = 1.0;
  addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);

  SharedPreferences.setMockInitialValues(<String, Object>{});
  final SharedPreferences prefs = await SharedPreferences.getInstance();
  final AppSettingsController appSettings = AppSettingsController(prefs: prefs);
  await appSettings.load();
  appSettings.setLocale(locale);
  addTearDown(appSettings.dispose);

  final FakeSocketTransport transport = FakeSocketTransport();
  final PttSession session = newTestSession(
    transport: transport,
    audio: AudioCapture(recorder: FakeAudioRecorder()),
  );
  giveSessionAPairedIdentity(session);
  final ChatController controller = ChatController(
    outboxStore: newTestOutboxStore(),
    outboxBlobs: newTestOutboxBlobs(),
    session: session,
    store: newTestStore(),
    destination: DestinationController(),
    syncGate: TimelineSyncGate(transport: transport),
    localPrefs: InMemoryLocalPrefs(),
  );
  addTearDown(() async {
    await controller.dispose();
    controller.destination.dispose();
    controller.store.dispose();
    await controller.session.dispose();
  });
  await controller.loadSendPolicy();
  transport.pushStatus(SocketStatus.connected);
  await tester.pumpWidget(
    ListenableBuilder(
      listenable: appSettings,
      builder: (BuildContext context, _) => MaterialApp(
        theme: usesRealLatinFace(locale)
            ? ThemeData(fontFamily: kRealLatinFamily)
            : null,
        builder: (BuildContext context, Widget? page) =>
            TextScaleScope(appSettings: appSettings, child: page!),
        home: ChatFlowPage(controller: controller, appSettings: appSettings),
      ),
    ),
  );
  await tester.pump();
  return (controller, appSettings);
}

/// Null when every glyph of [text] is painted, on one line, inside [control]
/// and the window; otherwise what is wrong with it.
String? _notWhole(WidgetTester tester, Finder text, Finder control) {
  final RenderParagraph p = tester.renderObject<RenderParagraph>(text);
  final String word = p.text.toPlainText();
  final double lost = neededWidthOf(p) - p.size.width;
  if (p.didExceedMaxLines || lost > 0.5) {
    return '"$word" loses ${lost.toStringAsFixed(1)}dp';
  }
  if (p.size.height > p.getMaxIntrinsicHeight(double.infinity) * 1.5) {
    return '"$word" broke over two lines';
  }
  final Rect painted = p.localToGlobal(Offset.zero) & p.size;
  final Rect own = tester.getRect(control);
  final double window =
      tester.view.physicalSize.width / tester.view.devicePixelRatio;
  if (painted.left < own.left - 0.5 ||
      painted.right > own.right + 0.5 ||
      painted.left < 0 ||
      painted.right > window) {
    return '"$word" is painted outside its control';
  }
  return null;
}

void main() {
  setUpAll(loadRealLatinFace);

  for (final AppLocale locale in AppLocale.values) {
    testWidgets('${locale.name}: every word of the mode row is painted whole', (
      WidgetTester tester,
    ) async {
      final (ChatController c, AppSettingsController settings) =
          await _pumpChat(tester, locale);

      // The widest target there is, measured rather than guessed.
      String widest = kTranslateTargets.first;
      double widestWidth = 0;
      for (final String tag in kTranslateTargets) {
        final double w = TranslateTargetChip.naturalWidth(
          tester.element(find.byType(ModeSegmentedControl)),
          AppStrings.of(locale),
          tag,
        );
        if (w > widestWidth) (widest, widestWidth) = (tag, w);
      }
      await c.setTranslateTarget(widest);

      final List<String> failures = <String>[];
      for (final SendPolicy policy in SendPolicy.values) {
        if (c.sendPolicy != policy) await c.toggleSendPolicy();
        expect(c.sendPolicy, policy);
        for (final AppTextScale rung in _rungs) {
          settings.setTextScale(rung);
          for (final double width in _widths) {
            tester.view.physicalSize = Size(width * 3, _height * 3);
            double? pttTop;
            for (final FlowMode mode in kModeOrder) {
              c.setMode(mode);
              await tester.pump();
              await tester.pump();
              expect(c.mode, mode);
              final String cell =
                  '${width.toInt()}dp x${rung.factor} ${mode.name} '
                  '${policy.name}';
              final Object? thrown = tester.takeException();
              if (thrown != null) failures.add('$cell: overflow');

              final List<(Finder, double)> controls = <(Finder, double)>[
                for (final FlowMode m in kModeOrder) (_segment(m), 0),
                if (mode == FlowMode.translate)
                  (find.byType(TranslateTargetChip), 0),
                (_policy, 0),
              ];
              final List<Rect> boxes = <Rect>[];
              final List<String> cut = <String>[];
              for (final (Finder control, _) in controls) {
                final String? wrong = _notWhole(
                  tester,
                  _textIn(control),
                  control,
                );
                if (wrong != null) cut.add(wrong);
                final Rect box = tester.getRect(control);
                if (box.height < 44 - 0.01) {
                  failures.add(
                    '$cell: ${AppStrings.of(locale).modeLabel(mode)}: a control is '
                    'only ${box.height}dp to touch',
                  );
                }
                boxes.add(box);
              }
              failures.addAll(cut.map((String w) => '$cell: $w'));
              for (int i = 0; i < boxes.length; i++) {
                for (int j = i + 1; j < boxes.length; j++) {
                  final Rect both = boxes[i].intersect(boxes[j]);
                  if (both.width > 0.5 && both.height > 0.5) {
                    failures.add('$cell: two controls overlap');
                  }
                }
              }
              // The send policy keeps its word: it is one of the row's words.
              if (!tester
                  .renderObject<RenderParagraph>(_textIn(_policy))
                  .text
                  .toPlainText()
                  .contains(
                    policy == SendPolicy.manual
                        ? AppStrings.of(locale).sendPolicyManual
                        : AppStrings.of(locale).sendPolicyDirect,
                  )) {
                failures.add('$cell: the send policy lost its word');
              }
              // The row may take a second line; the talk button may not move.
              final double top = tester.getTopLeft(find.byType(PttBar)).dy;
              pttTop ??= top;
              if ((top - pttTop).abs() > 0.5) {
                failures.add('$cell: the talk button moved');
              }
              // ignore: avoid_print
              print(
                'MODEROW ${locale.name}|${width.toInt()}|${rung.factor}|'
                '${mode.name}|${policy.name}|'
                '${cut.isEmpty ? '-' : cut.join(', ')}',
              );
            }
          }
        }
      }
      expect(failures, isEmpty, reason: failures.join('\n'));
      c.session.debugStopIdlePresencePoll();
    });
  }

  testWidgets('the send-policy notice floats over the timeline, not over the '
      'mode words, when the chip stands on the second line', (
    WidgetTester tester,
  ) async {
    final (ChatController c, _) = await _pumpChat(tester, AppLocale.de);
    c.setMode(FlowMode.translate);
    await tester.pump();
    await tester.pump();
    final Rect row = tester.getRect(find.byKey(kModePolicyRowKey));
    expect(row.height, greaterThan(88), reason: 'pre-state: one line');

    await tester.tap(_policy);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final AppStrings strings = AppStrings.of(AppLocale.de);
    final Rect notice = tester.getRect(
      find.text(
        '${strings.sendPolicyManual} · ${strings.sendPolicyManualHint}',
      ),
    );
    expect(notice.bottom, lessThanOrEqualTo(row.top - kDockPaddingTop));
    await tester.pump(const Duration(seconds: 2));
    c.session.debugStopIdlePresencePoll();
  });
}
