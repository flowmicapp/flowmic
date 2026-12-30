// NR-362 — 「send to the computer」 under a sentence that was written out later
// and never reached the computer (docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-
// FAILURES.md §2.8).
part of 'chat_message_tile.dart';

/// The action is spelled out and stands on its own line: the inline Resend of
/// the meta row may shrink to an icon, and this is the only place that tells
/// the user what can still be done with the row.
///
/// [send] is the row's existing send action (`ChatController.resendEntry`), so
/// a press is an ordinary new delivery through the outbox. Nothing here, and
/// nothing else, sends such a row without a press.
List<Widget> _unsentRowAction({
  required TimelineEntry entry,
  required DeliveryFace face,
  required AppStrings strings,
  required void Function(TimelineEntry entry)? send,
}) {
  if (send == null || face != DeliveryFace.unsent || entry.origin == 'cloud') {
    return const <Widget>[];
  }
  return <Widget>[
    Semantics(
      button: true,
      child: GestureDetector(
        key: ValueKey<String>('entry.sendUnsent.${entry.id}'),
        behavior: HitTestBehavior.opaque,
        onTap: () => send(entry),
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 48),
          child: Align(
            alignment: AlignmentDirectional.centerStart,
            widthFactor: 1,
            heightFactor: 1,
            child: DecoratedBox(
              decoration: BoxDecoration(
                border: Border.all(color: FlowMicColors.brand),
                borderRadius: BorderRadius.circular(8),
              ),
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: 6,
                ),
                child: Text(
                  strings.plusSelectionSend,
                  style: TextStyle(
                    color: FlowMicColors.brand,
                    fontSize: 13.5,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  ];
}
