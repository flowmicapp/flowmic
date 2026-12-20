// Card RC-1b — ONE RECORDING ON THE PENDING-RECOVERY SCREEN.
//
// SPEC-REF:
//   docs/decisions/2026-09-06-owner-audio-durability-rulings-o9-o10-cleanup-
//     threshold.md  (O-3 no playback/export, O-5 the user's own delete,
//     O-8 no 「send to PC」)
//   docs/strategy/2026-08-27-project-status-log.md#audio-durability-audit-draft
//     §A8-1 P2-10 (the copy branches on real capability)
//   apps/mobile/lib/src/session/pending_recovery.dart (which buttons exist)
//
// ── ITS OWN FILE ────────────────────────────────────────────────────────────
// pending_recovery_page.dart owns the LIST (load, reload, act, refuse); this
// owns one card's face. The split is the same one plus_panel_notes_tab.dart
// made from plus_panel.dart, and it keeps both files well inside the audit's
// 700-line discipline (§A9) with room for the reasoning to stay in.
//
// 🔴 THE THREE ACTIONS THAT ARE NOT HERE ARE NOT MISSING. There is no play, no
// export and no 「send to PC」: O-3 refuses the first two outright, and O-8
// refuses the third. §A8-1 P2-10 ② is the rule that makes their ABSENCE a
// requirement rather than a gap — copy or an affordance that named an action
// with no entry point would be a promise nothing keeps. A reader looking for
// them should stop here rather than add them.

import 'package:flutter/material.dart';

import '../session/pending_recovery.dart';
import '../settings/app_strings.dart';
import '../timeline/entry_metrics.dart';
import 'tokens.dart';
import 'recovery_status_sentence.dart';

/// One recording: when, how long, one sentence, and whatever it may offer.
class PendingRecoveryCard extends StatelessWidget {
  const PendingRecoveryCard({
    super.key,
    required this.item,
    required this.strings,
    required this.onRetry,
    required this.onDelete,
    this.retrying = false,
  });

  final PendingRecoveryItem item;
  final AppStrings strings;

  /// Card WB-6 — an attempt on THIS recording is running right now.
  ///
  /// 🔴 THE BUTTONS GOING AWAY WAS NOT A FACE. For the two to three seconds an
  /// attempt takes, this card used to show its ordinary sentence with an empty
  /// space where the two buttons had been — 「it did nothing」 is the only thing
  /// a person can conclude from that, and on 2026-09-12 that is exactly what
  /// owner concluded. The row below says what is happening instead.
  final bool retrying;

  /// Null ⇒ the retry button is not drawn. The page passes null while a
  /// recording is running or while an action is in flight — and
  /// [PendingRecoveryItem.actions] is what decides whether the button exists at
  /// all, which is a different question and is answered one layer down.
  final VoidCallback? onRetry;

  /// Null ⇒ the delete button is not drawn, for the same reason [onRetry] is
  /// withheld: an action is already in flight on this screen. Owner ruling
  /// O-5's deletion is still the one this card exists to offer - it is
  /// withheld for the second it takes, never drawn-and-inert (R8).
  final VoidCallback? onDelete;

  @override
  Widget build(BuildContext context) {
    final bool mayRetry =
        item.actions.contains(PendingRecoveryAction.retryNow) &&
            onRetry != null;
    return Container(
      key: ValueKey<String>('pendingRecovery.card.${item.id}'),
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.fromLTRB(13, 11, 13, 9),
      decoration: BoxDecoration(
        color: FlowMicColors.surface2,
        borderRadius: BorderRadius.circular(11),
        border: Border.all(color: FlowMicColors.line),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          _meta(context),
          const SizedBox(height: 5),
          Text(
            // Card RC-S — in place of the state sentence, not under it: see
            // [PendingRecoveryItem.otherAccount] for why the state's own
            // sentence would be false here.
            recoveryStatusSentence(
              item.state,
              strings,
              otherAccount: item.otherAccount,
              retranscribable: item.retranscribable,
              asNote: item.retranscribeAsNote,
              blockedByServer: item.retranscribeBlockedByServer,
              routeHold: item.routeHold, // D-MKT-22
              wordsElsewhere: item.wordsElsewhere, // PH-3 (b)
              engineNoAnswer: item.engineNoAnswer, // PH-5
            ),
            key: ValueKey<String>('pendingRecovery.sentence.${item.id}'),
            style: TextStyle(
              color: FlowMicColors.t1,
              fontSize: 12.5,
              height: 1.35,
            ),
          ),
          // Card FX-1 — 「is all of it here」, under 「what happens to it next」.
          //
          // A SECOND LINE RATHER THAN A REPLACEMENT: the state sentence above is
          // still true (this recording is still owed an attempt, and the attempt
          // can still succeed on what survived), and overwriting it would take
          // the retry button's explanation away. Absent on every healthy card.
          // NR-137 round 2 — owner billing transparency (R11): a press re-makes
          // words that were metered once already, and is metered again. Only
          // where it is true (a metered channel), only where it can be pressed.
          if (item.pressUsesMinutes) ...<Widget>[
            const SizedBox(height: 4),
            Text(
              strings.pendingRecoveryRetranscribeUsesMinutes,
              key: ValueKey<String>('pendingRecovery.usesMinutes.${item.id}'),
              style: TextStyle(
                color: FlowMicColors.t3,
                fontSize: 11.5,
                height: 1.35,
              ),
            ),
          ],
          if (item.partlySaved) ...<Widget>[
            const SizedBox(height: 4),
            Text(
              strings.pendingRecoveryPartlySaved,
              key: ValueKey<String>('pendingRecovery.partlySaved.${item.id}'),
              style: TextStyle(
                color: FlowMicColors.t3,
                fontSize: 11.5,
                height: 1.35,
              ),
            ),
          ],
          const SizedBox(height: 9),
          if (retrying)
            _retryingRow()
          else
            Row(
              children: <Widget>[
                if (mayRetry) ...<Widget>[
                  _button(
                    key: ValueKey<String>('pendingRecovery.retry.${item.id}'),
                    // NR-137 — words already on the page: re-transcribe,
                    // not 「try again」 (see the getter's doc).
                    label: item.retranscribable
                        ? strings.pendingRecoveryRetranscribe
                        : strings.pendingRecoveryRetryNow,
                    ink: FlowMicColors.brand,
                    background: FlowMicColors.brandSoft,
                    onTap: onRetry!,
                  ),
                  const SizedBox(width: 8),
                ],
                if (onDelete != null)
                  _button(
                    key: ValueKey<String>('pendingRecovery.delete.${item.id}'),
                    label: strings.confirmDelete,
                    ink: FlowMicColors.red,
                    background: FlowMicColors.redSoft,
                    onTap: onDelete!,
                  ),
              ],
            ),
        ],
      ),
    );
  }

  /// Card WB-6 — the face of an attempt that is running.
  ///
  /// A SPINNER AND A SENTENCE, IN THE SPACE THE BUTTONS LEFT. Both halves are
  /// needed: the spinner says 「still going」 to somebody watching, the sentence
  /// says WHAT is still going to somebody who looked away and back. It sits
  /// where the buttons were so the card does not resize under a finger.
  ///
  /// ⚠️ NO PERCENTAGE AND NO ESTIMATE. Nothing on this device knows how fast
  /// the engine is — the same prohibition `pendingRecoveryStateWaiting` and
  /// `articleBackfillPending` carry.
  Widget _retryingRow() => Row(
        key: ValueKey<String>('pendingRecovery.retrying.${item.id}'),
        children: <Widget>[
          SizedBox(
            width: 13,
            height: 13,
            child: CircularProgressIndicator(
              strokeWidth: 2,
              color: FlowMicColors.brand,
            ),
          ),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              strings.pendingRecoveryRetrying,
              style: TextStyle(
                color: FlowMicColors.t2,
                fontSize: 12,
                height: 1.35,
              ),
            ),
          ),
        ],
      );

  /// When it was recorded and how much of it there is.
  ///
  /// 🔴 THE DATE IS OMITTED RATHER THAN GUESSED when this build cannot read one
  /// out of the identifier ([recordedAtMsFromId] says when that happens). A
  /// fabricated 「just now」 on week-old audio is worse than a card with one
  /// line: the user would use it to decide what to delete.
  Widget _meta(BuildContext context) {
    final int? at = item.recordedAtMs;
    final String duration = formatEntryDuration(item.durationMs);
    final String when = at == null
        ? duration
        : '${MaterialLocalizations.of(context).formatMediumDate(
            DateTime.fromMillisecondsSinceEpoch(at).toLocal(),
          )} · $duration';
    return Text(
      when,
      key: ValueKey<String>('pendingRecovery.meta.${item.id}'),
      style: TextStyle(color: FlowMicColors.t3, fontSize: 11),
    );
  }

  Widget _button({
    required Key key,
    required String label,
    required Color ink,
    required Color background,
    required VoidCallback onTap,
  }) =>
      InkWell(
        key: key,
        onTap: onTap,
        borderRadius: BorderRadius.circular(9),
        child: Container(
          height: 32,
          padding: const EdgeInsets.symmetric(horizontal: 13),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: background,
            borderRadius: BorderRadius.circular(9),
            border: Border.all(color: ink.withValues(alpha: 0.4)),
          ),
          child: Text(
            label,
            style: TextStyle(
              color: ink,
              fontSize: 12,
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
      );
}
