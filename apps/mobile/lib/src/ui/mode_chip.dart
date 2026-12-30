// SPEC-REF:
//   docs/ui-design/2026-08-14-plan-a-visual-fidelity-contract.md §0 D1 + §2
//     「Mode segmented control」 — WP8 VF-2 replaced this control's LOOK
//     (numbered squarish chips → the mock's chipbg pill with a panel-filled
//     active segment). Its behaviour — one tap per mode, no cycle, no confirm
//     — is untouched.
//   docs/FlowMic transcription page three-plan delivery/FlowMic transcription
//     page · three-plan delivery.dc.html
//     `.seg{background:var(--chipbg);border-radius:99px;padding:3px;gap:2px}`
//     `.sgi{padding:6px 14px;border-radius:99px;font-size:12.5px;
//           color:var(--sub)}`
//     `.sgi.on{background:var(--panel);color:var(--ink);font-weight:600;
//              box-shadow:0 1px 3px rgba(0,0,0,.14)}`
//   docs/rebuild/08-MOBILE-SPEC.md §2 (three locked modes; switch clears buffer)
//   docs/ui-design/2026-08-06-fb3-fb4-composer-redesign.md §3 row 1 · the mode row
//   docs/ui-design/2026-08-06-fb3-fb8-demo.html (`segRow()` / `.seg .s` —
//     the three segments side by side, the selected one carrying the mode
//     colour; the owner reviewed THIS artifact before ruling D1/D2)
//   docs/decisions/2026-08-06-owner-rulings-ui-mcp-pairing.md D1 (Plan A ·
//     three-row redivision) / D2 (「three rows」 = the AI action row + the
//     toolbar row + the input row)
//
// FB-3 pain point 2, in the owner's terms: 「the three modes are the product's
// core, yet you can't see them all and can't select directly」.
// The single cycling `ModeChip` that stood here showed ONE mode and needed two
// taps to reach the third; D1 replaced it with all three side by side, one tap
// each. The cycle itself is gone from the whole app, not merely unbound from
// this widget — `ChatController.cycleMode` was deleted in the same card, so a
// future caller cannot resurrect the two-tap path by accident.
//
// The clear-buffer red line is still enforced in `ChatController.setMode`, not
// here. The modeSwitch usage count still lives in the caller's tap handler
// (`_onModeSelectedRouted`) — the segments are dumb buttons, so a tap that was
// ignored mid-recording, or a tap on the mode already selected, is never
// counted as a switch. What DID go with the cycle is the confirm dialog: D1
// says 「a direct selection needs no confirmation; the protection for a switch
// with a buffer changes to a standing buffer hint strip」, and that hint
// strip is `ComposeBand`'s `_modeSwitchHint` (greppable anchor, and
// `compose_three_row_layout_test.dart` pins that it is on screen whenever the
// buffer is non-empty).

import 'package:flutter/widgets.dart';
import 'package:flutter/material.dart'
    show Colors, Icons, InkWell, showModalBottomSheet;

import '../settings/app_strings.dart';
import '../settings/local_prefs.dart' show kTranslateTargets;
import '../signaling/wire_payloads.dart' show FlowMode;
import 'tokens.dart';

/// The permanent left-to-right order of the three locked modes — written down
/// once here rather than re-derived from `FlowMode.values` at each call site.
///
/// ⚠️ It used to be described as 「the ORDER the ①②③ numerals name」. WP8 VF-2
/// deleted those numerals (the mock's `.sgi` spans carry the word alone), so the
/// order is no longer NAMED anywhere on screen — it is only SHOWN, by this list.
/// That makes this constant the single author of 「which mode is on the left」,
/// which is why
/// the numerals could go without the position going with them.
const List<FlowMode> kModeOrder = <FlowMode>[
  FlowMode.realtime,
  FlowMode.translate,
  FlowMode.organize,
];

/// Row 1 · the mode row — all three modes visible, one tap each (D1/D2).
class ModeSegmentedControl extends StatelessWidget {
  const ModeSegmentedControl({
    super.key,
    required this.mode,
    required this.strings,
    required this.onSelect,
    this.sidePadding = _itemHPad,
  });

  final FlowMode mode;

  /// The room each word has at its left and right, between [_itemHPadTight] and
  /// [_itemHPad]. Row 1 (`mode_policy_row.dart`) sets it from
  /// [sidePaddingFor]: the padding is what gives when the line is narrow, so
  /// that the word never has to.
  final double sidePadding;

  /// Required, deliberately — no zh fallback (façade rule ②); the mode word is
  /// user-visible copy resolved from the catalogue, never the OS locale.
  final AppStrings strings;

  final ValueChanged<FlowMode> onSelect;

  /// 🔴 WP8 VF-2 — `inkFor` STOOD HERE AND IS DELETED, NOT PARKED.
  /// It returned `(numeral, ink, fill)` per mode: the ①②③ prefix plus the
  /// brand/teal/amber pair each selected segment used to wear. The mock's
  /// segmented pill has no numerals and exactly ONE selected face
  /// (`.sgi.on{background:var(--panel);color:var(--ink)}`), so all three
  /// members lost their consumer in the same edit. A helper whose only caller
  /// is gone is this repo's cheapest façade (R8 dead content) — `git log -S inkFor`
  /// is where it lives now.

  /// The mock's `.seg` container is 38.6dp. The dock's touch ruler is 44
  /// ([kComposeTouchTarget] in compose_band.dart — not imported here, that
  /// file imports this one). Growing the INNER pill to 44 would fight the
  /// mock; laying a second invisible hit strip over it would give 「where is
  /// this segment」 two authors. The honest move is one box: the control IS 44dp, the
  /// 3dp inset still rides on each item, and the selected face stays a 32dp
  /// pill inside.
  static const double _itemHeight = 32;

  /// The container's inset (`.seg{padding:3px}`) — carried by each ITEM
  /// rather than by the container, so the item's tappable box is the FULL
  /// height of the control.
  static const double _itemInset = 3;

  /// 3 + 32 + 3 = 38 visual track, then extra padding to the 44dp ruler.
  static const double _hitHeight = 44;

  /// `.sgi{padding:…14px}` — each segment's horizontal padding.
  static const double _itemHPad = 14;

  /// How far [_itemHPad] may be tightened before row 1 takes a second line.
  /// The web page's strip has the same pair (`--fm-pad-segment-tight` 6 +
  /// `--fm-pad-segment-give` 8, flowmic-web `apps/mic/src/styles/tokens.css`).
  static const double _itemHPadTight = 6;

  /// `.seg{gap:2px}` — between segments; half of it rides on each side of each
  /// segment, and the pill's own inset gives that half back at its two ends.
  static const double _itemGap = 2;

  /// `.sgi` is regular 12.5; only `.sgi.on` is 600.
  static TextStyle _labelStyle(bool on) => TextStyle(
    color: on ? FlowMicDockColors.ink : FlowMicDockColors.sub,
    fontSize: 12.5,
    fontWeight: on ? FontWeight.w600 : FontWeight.w400,
  );

  /// The width this control needs to paint all three words in full with
  /// [_itemHPad] at their sides, under the ambient text style and scale — read
  /// off the same constants and the same [_labelStyle] that [build] paints with
  /// (one author; the idiom is `AiActionRow.labelledRowWidth`).
  ///
  /// ⚠️ Billed for the CURRENT [selected] mode: the selected word is 600 and
  /// the others 400, so the bill moves by a fraction of a glyph on a switch.
  /// That is the honest answer — the segments really are that wide.
  static double naturalWidth(
    BuildContext context,
    AppStrings strings,
    FlowMode selected,
  ) =>
      tightWidth(context, strings, selected) +
      (_itemHPad - _itemHPadTight) * 2 * kModeOrder.length;

  /// [naturalWidth] with the side padding at its tightest: the least width at
  /// which every word is still whole. Row 1 (`mode_policy_row.dart`) spends it
  /// to decide between one line and two.
  static double tightWidth(
    BuildContext context,
    AppStrings strings,
    FlowMode selected,
  ) =>
      _itemInset * 2 +
      _itemGap * (kModeOrder.length - 1) +
      _itemHPadTight * 2 * kModeOrder.length +
      _wordsWidth(context, strings, selected);

  /// The side padding for a control that has [spare] dp more than
  /// [tightWidth]: shared equally by the words' six sides, never above the
  /// mock's 14 (three short words are not stretched apart).
  static double sidePaddingFor(double spare) =>
      (_itemHPadTight + spare / (2 * kModeOrder.length))
          .clamp(_itemHPadTight, _itemHPad);

  static double _wordsWidth(
    BuildContext context,
    AppStrings strings,
    FlowMode selected,
  ) {
    final TextScaler scaler = MediaQuery.textScalerOf(context);
    // Through the AMBIENT style, not a bare TextStyle — Material's text theme
    // carries letter spacing that a bare style does not model
    // (`AiActionRow.labelledRowWidth` measured that under-bill).
    final TextStyle ambient = DefaultTextStyle.of(context).style;
    double sum = 0;
    for (final FlowMode m in kModeOrder) {
      final TextPainter p = TextPainter(
        text: TextSpan(
          text: strings.modeLabel(m),
          style: ambient.merge(_labelStyle(m == selected)),
        ),
        textDirection: TextDirection.ltr,
        textScaler: scaler,
        locale: Localizations.maybeLocaleOf(context),
        maxLines: 1,
      )..layout();
      sum += p.width;
      p.dispose();
    }
    return sum;
  }

  @override
  Widget build(BuildContext context) {
    // `.seg{display:flex;background:var(--chipbg);border-radius:99px;
    //       padding:3px;gap:2px}` — no border; the pill takes the width it is
    // given and the words sit centred in it.
    // ⚠️ The 3px of `padding` is deliberately only HORIZONTAL here; the
    // vertical half rides on each item (see [_itemInset]).
    return Container(
      constraints: const BoxConstraints(minHeight: _hitHeight),
      padding: const EdgeInsets.symmetric(
        horizontal: _itemInset - _itemGap / 2,
      ),
      decoration: BoxDecoration(
        color: FlowMicDockColors.chipbg,
        // Half of one run's height: the same capsule the mock's 99px draws,
        // and still a corner when the pill holds two runs.
        borderRadius: BorderRadius.circular(_hitHeight / 2),
      ),
      child: Align(
        heightFactor: 1,
        // 🔴 A Wrap, not a Row of Flexibles. A Row that is too narrow takes
        // the missing width out of the words; here a segment is as wide as its
        // word asks, and the third one starts a second run when even the whole
        // screen cannot hold all three (German at 130% on 320dp, in a system
        // face a little wider than Roboto).
        child: Wrap(
          alignment: WrapAlignment.center,
          children: <Widget>[
            for (final FlowMode m in kModeOrder)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: _itemGap / 2),
                child: _segment(m),
              ),
          ],
        ),
      ),
    );
  }

  Widget _segment(FlowMode m) {
    // 🔴 THE ①②③ PREFIX IS GONE (mock A-01…A-12: `<span class="sgi on">实时`).
    // It is not a copy change — the numerals were concatenated HERE, never in
    // the catalogue, so [AppStrings.modeLabel] is byte-untouched. What the
    // numeral encoded (the permanent left-to-right position) is still real and
    // still has exactly one author: [kModeOrder].
    final bool on = m == mode;
    return SizedBox(
      height: _hitHeight,
      child: InkWell(
      key: ValueKey<String>('compose.mode.${m.name}'),
      onTap: () => onSelect(m),
      borderRadius: BorderRadius.circular(99),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: _itemInset),
        child: Container(
          constraints: const BoxConstraints(minHeight: _itemHeight),
          // 🔴 NO `alignment:` HERE, AND IT IS NOT A STYLE CHOICE — MEASURED.
          // A `Container` with `alignment` set wraps its child in a
          // factor-less `Align`, and `RenderPositionedBox` takes
          // `constraints.biggest` whenever those constraints are BOUNDED. The
          // first cut of this control used `alignment: Alignment.center`, and
          // each segment then measured the FULL band width (measured: the
          // control spanned 12→348 at 360dp), which pushed the policy chip onto
          // its own Wrap run — the very bug `SendPolicyChip` below this file
          // records for its own box, reproduced one widget over.
          // ⇒ `Align` WITH BOTH FACTORS instead: it shrink-wraps the text and
          //   still centres it inside the 32dp minimum.
          // `.sgi{padding:6px 14px;border-radius:99px}`; `.sgi.on` adds the
          // panel fill and the 0 1 3 rgba(0,0,0,.14) lift.
          padding: EdgeInsets.symmetric(horizontal: sidePadding),
          decoration: on
              ? BoxDecoration(
                  color: FlowMicDockColors.panel,
                  borderRadius: BorderRadius.circular(99),
                  boxShadow: FlowMicDockColors.segShadow,
                )
              // null, not a transparent literal: an unselected segment paints
              // NO fill, so there is no colour here for a design token to name.
              : null,
          child: Align(
            widthFactor: 1,
            heightFactor: 1,
            child: Text(
              strings.modeLabel(m),
              maxLines: 1,
              // 🔴 The 0.2.53 rule — whether this line gets clipped, the
              // criterion must fall on the **rendered result**, not
              // `Text.data`. `compose_three_row_layout_test.dart` asserts
              // `didExceedMaxLines`/intrinsic width vs. the actual box, not
              // what is written here. The ellipsis is reachable only by ONE
              // word wider than the whole pill.
              overflow: TextOverflow.ellipsis,
              style: _labelStyle(on),
            ),
          ),
        ),
      ),
    ),
    );
  }
}

/// GA-01 ruling 2: the translate target language, offered right beside the mode
/// chip and ONLY while translate is selected (REDESIGN D4「chosen in place
/// alongside the translate mode」).
///
/// WP3 C12 (2026-08-18): tapping now opens a PICKER SHEET. The cycling tap it
/// replaces argued for itself in this very comment — 「two languages is not a
/// list, and a private-domain build with one owner does not need a language
/// browser」 — and both halves of that sentence have since been reversed by
/// owner rulings (nine targets IS a list; the product ships beyond the
/// private line). Cycling through nine with repeated taps would make the
/// seventh language cost seven taps and a mis-tap cost eight more.
///
/// It is a DEVICE-LOCAL habit, so it is deliberately not in the settings page:
/// the choice belongs next to the mode it modifies.
class TranslateTargetChip extends StatelessWidget {
  const TranslateTargetChip({
    super.key,
    required this.target,
    required this.strings,
    this.onTap,
    this.enabled = true,
  });

  /// The current language tag (e.g. 'en').
  final String target;

  /// See [ModeChip.strings]. The chip's word
  /// ([AppStrings.translateTargetLabel]) is user-visible copy.
  final AppStrings strings;
  final ValueChanged<String>? onTap;

  /// False while an utterance is being transformed — re-aiming the pair
  /// mid-flight would say nothing about the sentence already in the air, so the
  /// chip goes inert rather than accepting a tap that does nothing visible.
  final bool enabled;

  Future<void> _pick(BuildContext context) async {
    final String? chosen = await showTranslateTargetPicker(context,
        strings: strings, target: target);
    // Dismissed with no choice → nothing changes; re-choosing the current one
    // is a no-op at the controller (`ChatController.setTranslateTarget`
    // early-returns on an unchanged or empty value — grep the guard).
    if (chosen != null && onTap != null) onTap!(chosen);
  }

  static const double _hPad = 9;

  static TextStyle get _labelStyle => TextStyle(
    color: FlowMicColors.teal,
    fontSize: 12,
    fontWeight: FontWeight.w700,
  );

  /// The chip's painted width for [target], billed like
  /// [ModeSegmentedControl.naturalWidth] (same constants as [build]). Row 1
  /// (`mode_policy_row.dart`) adds it to the send chip's bill while translate
  /// is selected, because those two travel together.
  static double naturalWidth(
    BuildContext context,
    AppStrings strings,
    String target,
  ) {
    final TextPainter p = TextPainter(
      text: TextSpan(
        text: strings.translateTargetLabel(target),
        style: DefaultTextStyle.of(context).style.merge(_labelStyle),
      ),
      textDirection: TextDirection.ltr,
      textScaler: MediaQuery.textScalerOf(context),
      locale: Localizations.maybeLocaleOf(context),
      maxLines: 1,
    )..layout();
    return _hPad * 2 + p.width;
  }

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: enabled && onTap != null ? () => _pick(context) : null,
      borderRadius: BorderRadius.circular(12),
      // 44dp to touch around a 38dp face, the same one-box answer the segments
      // give ([ModeSegmentedControl]).
      child: SizedBox(
        height: 44,
        child: Align(
          widthFactor: 1,
          child: Container(
            height: 38,
            padding: const EdgeInsets.symmetric(horizontal: _hPad),
            decoration: BoxDecoration(
              color: FlowMicColors.tealSoft,
              borderRadius: BorderRadius.circular(12),
            ),
            child: Align(
              widthFactor: 1,
              child: Opacity(
                opacity: enabled ? 1 : 0.45,
                child: Text(
                  strings.translateTargetLabel(target),
                  maxLines: 1,
                  style: _labelStyle,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// The translate-target picker sheet, shared by [TranslateTargetChip] and the
/// mode row (`chat_flow_composer.dart` `_onModeSelectedRouted`, which opens it
/// when Translate is picked while the target equals the spoken language).
/// Resolves to the chosen tag, or null when dismissed.
Future<String?> showTranslateTargetPicker(
  BuildContext context, {
  required AppStrings strings,
  required String target,
}) {
  return showModalBottomSheet<String>(
    context: context,
    backgroundColor: Colors.transparent,
    builder: (BuildContext ctx) => SafeArea(
      child: Container(
        margin: const EdgeInsets.fromLTRB(14, 0, 14, 14),
        decoration: BoxDecoration(
          color: FlowMicColors.surface2,
          border: Border.all(color: FlowMicColors.line),
          borderRadius: BorderRadius.circular(16),
        ),
        // Scrollable for the same measured reason as the entry context
        // menu: showModalBottomSheet caps a sheet at half the screen, and
        // nine rows plus a title do not fit that cap on a short phone.
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Padding(
                padding: const EdgeInsets.fromLTRB(15, 12, 15, 4),
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: Text(
                    strings.translateTargetSheetTitle,
                    style: TextStyle(
                      color: FlowMicColors.t3,
                      fontSize: 11,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ),
              for (final String tag in kTranslateTargets)
                InkWell(
                  onTap: () => Navigator.of(ctx).pop(tag),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 15,
                      vertical: 11,
                    ),
                    child: Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            strings.translateTargetRowLabel(tag),
                            style: TextStyle(
                              color: tag == target
                                  ? FlowMicColors.teal
                                  : FlowMicColors.t1,
                              fontSize: 13.5,
                              fontWeight: tag == target
                                  ? FontWeight.w600
                                  : FontWeight.w400,
                            ),
                          ),
                        ),
                        if (tag == target)
                          Icon(Icons.check_rounded,
                              size: 16, color: FlowMicColors.teal),
                      ],
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    ),
  );
}
