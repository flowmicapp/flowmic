// SPEC-REF:
//   docs/decisions/2026-12-28-owner-price-minutes-and-local-recognition-order.md
//     (owner: only minutes are promised; the limit on AI processing is a silent
//      safety limit and no screen shows how much of it an account has used)
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.6 item 7
//   docs/decisions/2026-08-27-owner-quota-gauge-and-token-caps.md (the two-way
//     gauge this replaces; its rule 「用满 ⇒ 换警示色，数字照实显示」 still holds)
//   apps/mobile/lib/src/auth/cloud_summary.dart (where the numbers come from)
//   CLAUDE.md red line: no invented colours outside tokens.dart / a copy
//     assertion must land on the RENDERED result, not on `Text.data` (0.2.53)
//
// The minutes gauge: one label, one bar that fills the whole track from the
// left. In clients up to 0.5.13 a second meter (AI processing) grew in from the
// right and each side stopped at a tick in the middle. That half is gone, and so
// is the middle: a bar that stopped at 50 % with nothing beside it would read as
// 「half left」 on an account that has none.
//
// ── 🔴 THE MATH IS A SEPARATE, PURE TYPE ────────────────────────────────────
//
// [QuotaGaugeFill] takes numbers and answers a fraction and a flag with no
// widget, no context and no strings; the widget below only turns the fraction
// into a box. Written the other way round, a layout regression and an arithmetic
// regression would be indistinguishable.
//
// ── 🔴 THERE IS NO 「UNLIMITED」 FACE ───────────────────────────────────────
//
// A meter whose numbers could not be read is simply NOT DRAWN — no bar, no
// label, no sentence. `cloud_summary.dart`'s [CloudMeter] carries the whole
// argument: the server retired ∞-as-`null` on 2026-08-07, so an empty ceiling
// can only mean 「we failed to read it」, and printing 「unlimited」 for it would
// put a boundless claim under a live gate (R11). A zero-length bar is refused
// for the same reason — it would read as 「you have used none of it」, which is
// an answer we do not have.

import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../auth/cloud_summary.dart';
import '../auth/cloud_summary_controller.dart';
import '../settings/app_strings.dart';
import 'tokens.dart';

/// The height of the track itself. Fully rounded, so the radius is half of it.
const double kQuotaTrackHeight = 6;

/// The minutes meter, resolved for drawing.
@immutable
class QuotaGaugeFill {
  const QuotaGaugeFill({required this.fraction, required this.overLimit});

  /// 🔴 The one rule, in one place: `min(used/limit, 1)`.
  ///
  /// TWO cases that are not that formula, both deliberate:
  ///   · `limit <= 0` with nothing spent ⇒ **0**, and no warning. A zero
  ///     ceiling that has not been touched is not an overrun;
  ///   · `limit <= 0` with something spent ⇒ **1 + warning**. Every unit spent
  ///     against a zero allowance is over it. This branch exists because the
  ///     formula would divide by zero, and answering `NaN` into a layout is how
  ///     a gauge becomes an exception in `build`.
  ///
  /// There is no third case for 「no ceiling」: a meter without one never gets
  /// this far — it is not a [CloudMeter] at all (see that type's header).
  factory QuotaGaugeFill.of(CloudMeter meter) {
    final double limit = meter.limit;
    if (limit <= 0) {
      final bool spent = meter.used > 0;
      return QuotaGaugeFill(fraction: spent ? 1 : 0, overLimit: spent);
    }
    final double ratio = math.max(0, meter.used) / limit;
    return QuotaGaugeFill(
      // Clamped for DRAWING only. The numbers in the label are never clamped —
      // owner's ruling says 「数字照实显示」, so a user who is 130% through their
      // minutes reads 130% worth of minutes above a full bar.
      fraction: math.min(ratio, 1).toDouble(),
      // `>=`, not `>`: spending exactly the allowance IS spending it, and the
      // server's own guard refuses the next request at that point.
      overLimit: meter.used >= limit,
    );
  }

  /// How much of the track is filled, `0 … 1`.
  final double fraction;

  /// Spent it all. Drives the warning colour and nothing else — the label keeps
  /// stating the true numbers either way.
  final bool overLimit;
}

/// A quota number as the label states it: an integer when it is one, otherwise
/// one decimal place.
///
/// 🔴 ONE DECIMAL IS A CEILING, NOT A FORMAT. `toStringAsFixed(1)` on a whole
/// number gives 「900.0」, which reads as a measurement precise to a tenth of a
/// minute — a claim about our accounting that we are not making. Whole numbers
/// therefore print whole.
String formatQuotaAmount(double value) {
  final double rounded = (value * 10).roundToDouble() / 10;
  if (rounded == rounded.roundToDouble()) return rounded.toStringAsFixed(0);
  return rounded.toStringAsFixed(1);
}

/// The gauge. Pure presentation — it takes the numbers and the strings and
/// paints them; it never fetches, and it has no opinion about when to.
class QuotaGauge extends StatelessWidget {
  const QuotaGauge({
    super.key,
    required this.summary,
    required this.strings,
    this.now,
  });

  final CloudSummary summary;
  final AppStrings strings;

  /// Injectable clock, for the reset line only. Production passes nothing.
  ///
  /// ⚠️ Here rather than inside the string method's default because 「in 14
  /// days」 changes every midnight: a test that let it read the wall clock would
  /// be asserting a sentence that is only true on the day it was written.
  final DateTime? now;

  /// Key of the fill, so a widget test can MEASURE it rather than trust a
  /// fraction it computed itself.
  static const ValueKey<String> minutesFillKey =
      ValueKey<String>('settings.quota.fill.minutes');
  static const ValueKey<String> trackKey = ValueKey<String>('settings.quota.track');
  static const ValueKey<String> minutesLabelKey =
      ValueKey<String>('settings.quota.label.minutes');

  /// The line that says when the allowance starts over. Keyed so a widget test
  /// can assert it is ABSENT — the shape that matters most here, because a
  /// server that never sent the field must produce no row at all.
  static const ValueKey<String> resetLabelKey =
      ValueKey<String>('settings.quota.label.reset');

  @override
  Widget build(BuildContext context) {
    // 🔴 Minutes that could not be read draw NOTHING — not an empty string and
    // not a zero bar. A reset date alone is no reason to draw either: 「starts
    // over on Thursday」 under no numbers is a sentence about an allowance we
    // could not read (same choice as the desktop's `quotaGauge`).
    final CloudMeter? m = summary.minutes;
    if (m == null) return const SizedBox.shrink();
    final QuotaGaugeFill fill = QuotaGaugeFill.of(m);
    final AppStrings s = strings;

    // 🔴 「17 / 20 min」 IS HALF AN ANSWER WITHOUT THIS (owner 2026-09-07). Since
    // the cycle became account-anchored (2026-09-05) the user cannot work out
    // the other half either: two people looking at this screen on the same day
    // reset on different dates. Absent — not blank, not a dash — when the server
    // did not say; see [AppStrings.quotaResetsAt].
    final DateTime? resetsAt = summary.resetsAt;
    final String? resetLabel =
        resetsAt == null ? null : s.quotaResetsAt(resetsAt, now: now);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        Text(
          s.quotaVoiceUsed(formatQuotaAmount(m.used), formatQuotaAmount(m.limit)),
          key: minutesLabelKey,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(
            color: fill.overLimit ? FlowMicColors.amber : FlowMicColors.t3,
            fontSize: 10.5,
          ),
        ),
        const SizedBox(height: 7),
        SizedBox(
          height: kQuotaTrackHeight,
          child: Stack(
            fit: StackFit.expand,
            children: <Widget>[
              _bar(trackKey, FlowMicColors.surface2),
              FractionallySizedBox(
                alignment: Alignment.centerLeft,
                widthFactor: fill.fraction,
                child: _bar(
                  minutesFillKey,
                  fill.overLimit ? FlowMicColors.amber : FlowMicColors.brand,
                ),
              ),
            ],
          ),
        ),
        // A `null` contributes no SizedBox either — an empty gap under the bar
        // would be a row that answers nothing.
        if (resetLabel != null) ...<Widget>[
          const SizedBox(height: 7),
          // 🔴 IT WRAPS; IT DOES NOT ELLIPSIZE. The label above can be cut
          // because it is 「number / number」 and the front of it carries the
          // answer. This one is a sentence, and 0.2.53 is the standing bill for
          // cutting one: `INJECT_SELF_WINDOW_NO_INPUT` reached a real phone as
          // 「INJ…」. German is the long case here (「Setzt sich am 24.9. um
          // 08:00 zurück · in 14 Tagen」) and it is allowed a second line rather
          // than a shorter truth.
          Text(
            resetLabel,
            key: resetLabelKey,
            style: TextStyle(color: FlowMicColors.t3, fontSize: 10.5),
          ),
        ],
      ],
    );
  }

  Widget _bar(ValueKey<String> key, Color color) => DecoratedBox(
    key: key,
    decoration: BoxDecoration(
      color: color,
      borderRadius: BorderRadius.circular(kQuotaTrackHeight / 2),
    ),
  );
}

/// The gauge WITH its trigger — what the settings cloud card actually embeds.
///
/// 🔴 STATEFUL FOR ONE REASON: `initState` is 「this card just became visible」,
/// and that is one of owner's two moments for asking. `build` is not — it runs
/// on every unrelated notify from the five controllers the settings page
/// merges, and asking there would turn one question per visit into a request
/// storm nobody would notice locally.
///
/// 🔴 IT RENDERS NOTHING WHEN THERE IS NOTHING TO RENDER, and that is the
/// owner-ruled degrade: no gauge, no error row, no spinner. The card's real
/// business (account, tier, entering Notes) does not depend on this read and
/// must not be interrupted by it. The failure is not silent in the banned sense
/// — every miss names itself in the diagnostic trail (`cloud.summary.miss`).
class CloudQuotaGaugeSection extends StatefulWidget {
  const CloudQuotaGaugeSection({
    super.key,
    required this.controller,
    required this.strings,
  });

  final CloudSummaryController controller;
  final AppStrings strings;

  @override
  State<CloudQuotaGaugeSection> createState() => _CloudQuotaGaugeSectionState();
}

class _CloudQuotaGaugeSectionState extends State<CloudQuotaGaugeSection> {
  @override
  void initState() {
    super.initState();
    widget.controller.refresh();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.controller,
    builder: (BuildContext context, _) {
      final CloudSummary? summary = widget.controller.summary;
      // Nothing to draw ⇒ no padding either: a gap left on the card would be the
      // trace of a row that is not there.
      if (summary?.minutes == null) return const SizedBox.shrink();
      return Padding(
        padding: const EdgeInsets.only(top: 10),
        child: QuotaGauge(
          key: const ValueKey<String>('settings.quota.gauge'),
          summary: summary!,
          strings: widget.strings,
        ),
      );
    },
  );
}
