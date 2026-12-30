// Row 1 of the dock: the three modes, the translate target, the send policy.
//
// 🔴 NO WORD IN THIS ROW IS EVER CUT, IN ANY LANGUAGE (card MODE-STRIP; owner,
// 2026-12-29: the three mode words were sometimes not shown completely). Until
// that card the target chip always shared the segments' line, so under
// Translate a 360dp phone showed 「Realti… / Transla… / Organi…」 — cut in five
// of the nine languages at the default text size, in all but Chinese and Korean
// at the largest.
//
// The rule, in the order the row spends its room:
//   ① everything on one line, each mode word with the mock's 14dp at its sides;
//   ② still one line, the mode words' side padding tightened, down to 6dp;
//   ③ the target and the send policy go to a second line under the switch, and
//      the switch takes the whole width.
// The words themselves are never shortened, replaced or drawn smaller. At the
// very largest text sizes, where not even the whole width holds three long
// words, the third one starts a second run inside the switch
// ([ModeSegmentedControl]).
//
// Three arrangements were drawn and measured before choosing this one: a
// permanent second line costs 48dp of the message list in Realtime too, where
// it is hardly ever needed; a language code and a bare ⇄ drop words and still
// do not fit German at 360dp.
//
// The web page draws the same row by the same rule (flowmic-web,
// `apps/mic/src/components/ModeStrip.vue`); change both or neither.
// mode_row_never_cuts_a_word_test.dart measures the painted words.

import 'package:flutter/widgets.dart';

import '../settings/app_strings.dart';
import '../signaling/wire_payloads.dart' show FlowMode;
import 'compose_band.dart' show SendPolicyChip, kModePolicyRowKey;
import 'mode_chip.dart';

class ModePolicyRow extends StatelessWidget {
  const ModePolicyRow({
    super.key,
    required this.mode,
    required this.strings,
    required this.onSelectMode,
    required this.target,
    required this.targetEnabled,
    required this.onPickTarget,
    required this.policyChip,
  });

  final FlowMode mode;
  final AppStrings strings;
  final ValueChanged<FlowMode> onSelectMode;

  /// The translate target's tag; drawn only while [mode] is translate.
  final String target;
  final bool targetEnabled;
  final ValueChanged<String> onPickTarget;

  /// The send-policy control. Billed here as a [SendPolicyChip], for the WIDER
  /// of its two words, so a tap on it cannot move the row onto another line
  /// under the finger that tapped.
  final Widget policyChip;

  /// Between two controls on one line.
  static const double _gap = 8;

  /// Between the row's two lines. Small because both lines are 44dp to touch
  /// around faces of 38 and 32dp, so the eye sees about 14.
  static const double _lineGap = 4;

  @override
  Widget build(BuildContext context) {
    final bool translate = mode == FlowMode.translate;
    return LayoutBuilder(
      key: kModePolicyRowKey,
      builder: (BuildContext context, BoxConstraints constraints) {
        final double line = constraints.maxWidth;
        final double words = ModeSegmentedControl.tightWidth(
          context,
          strings,
          mode,
        );
        double options = SendPolicyChip.naturalWidth(context, strings);
        if (translate) {
          options +=
              TranslateTargetChip.naturalWidth(context, strings, target) + _gap;
        }
        // Whole pixels up, one to spare: a rounding under-bill of a fraction
        // of a dp must not be what tips a word into its ellipsis.
        options = options.ceilToDouble() + 1;
        // Reachable only with a system text size well above the app's own
        // largest: then the send policy takes a line to itself.
        final bool optionsShareALine = options <= line;
        final bool oneLine = words + 1 + _gap + options <= line;
        final double switchWidth = oneLine ? line - _gap - options : line;
        // One Wrap for both arrangements, always the same two children, so a
        // change of mode never rebuilds the send chip from scratch (its flash
        // and its press ripple live in its state).
        return Wrap(
          spacing: _gap,
          runSpacing: _lineGap,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: <Widget>[
            SizedBox(
              width: switchWidth,
              child: ModeSegmentedControl(
                mode: mode,
                strings: strings,
                onSelect: onSelectMode,
                sidePadding: ModeSegmentedControl.sidePaddingFor(
                  switchWidth - words,
                ),
              ),
            ),
            SizedBox(
              width: oneLine ? options : line,
              child: Wrap(
                alignment: translate
                    ? WrapAlignment.spaceBetween
                    : WrapAlignment.end,
                spacing: _gap,
                runSpacing: _lineGap,
                children: <Widget>[
                  if (translate)
                    TranslateTargetChip(
                      key: const ValueKey<String>('compose.target'),
                      target: target,
                      strings: strings,
                      enabled: targetEnabled,
                      onTap: onPickTarget,
                    ),
                  SizedBox(
                    key: const ValueKey<String>('compose.policySlot'),
                    width: optionsShareALine ? null : line,
                    child: Align(
                      alignment: Alignment.centerRight,
                      widthFactor: optionsShareALine ? 1 : null,
                      heightFactor: 1,
                      child: policyChip,
                    ),
                  ),
                ],
              ),
            ),
          ],
        );
      },
    );
  }
}
