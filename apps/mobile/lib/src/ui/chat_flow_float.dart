part of 'chat_flow_page.dart';

void _initFloatRouted(_ChatFlowPageState s) {
  final FloatSurface? surface = s.widget.floatSurface;
  if (surface == null) return;
  unawaited(surface.refreshCapabilities());
  int handledTicket = surface.refusalTicket;
  void onSurfaceChanged() {
    if (!s.mounted) return;
    final int ticket = surface.refusalTicket;
    if (ticket == handledTicket) return;
    handledTicket = ticket;
    final FloatRefusal? refusal = surface.lastRefusal;
    if (refusal == null) return;
    if (surface.overlayRestrictionToExplain) {
      unawaited(_explainOverlayRestriction(s.context, surface, s._strings));
      return;
    }
    s._toast(s.context, surface.refusalMessage(refusal, s._strings));
  }

  surface.addListener(onSurfaceChanged);
  s._floatDispose = () => surface.removeListener(onSurfaceChanged);
}

void _disposeFloatRouted(_ChatFlowPageState s) {
  final FloatSurface? surface = s.widget.floatSurface;
  if (surface != null) {
    surface.clearPendingOverlayResume();
    if (surface.active || surface.entering) {
      unawaited(surface.exit());
    }
  }
  s._floatDispose?.call();
  s._floatDispose = null;
}

Future<void> _toggleFloatRouted(
  _ChatFlowPageState s,
  BuildContext context,
  AppStrings strings,
) async {
  final FloatSurface? surface = s.widget.floatSurface;
  if (surface == null) return;
  if (surface.active) {
    await surface.exit();
    return;
  }
  if (surface.entering) return;
  try {
    await surface.enter();
  } on Object {
    if (context.mounted) {
      s._toast(
        context,
        surface.refusalMessage(FloatRefusal.overlayDenied, strings),
      );
    }
  }
}

/// NR-367 — several steps in another app do not fit a two-second toast, so this
/// one refusal is a dialog that stays, with the page the steps start on.
Future<void> _explainOverlayRestriction(
  BuildContext context,
  FloatSurface surface,
  AppStrings strings,
) async {
  // The toast of the first refusal may still be up behind it.
  ScaffoldMessenger.maybeOf(context)?.removeCurrentSnackBar();
  final bool? open = await showDialog<bool>(
    context: context,
    builder: (BuildContext ctx) => AlertDialog(
      backgroundColor: FlowMicColors.surface,
      surfaceTintColor: FlowMicColors.surface,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
      insetPadding: const EdgeInsets.symmetric(horizontal: 20, vertical: 24),
      contentPadding: const EdgeInsets.fromLTRB(20, 20, 20, 4),
      content: SingleChildScrollView(
        child: Text(
          strings.floatRefusalOverlayRestricted,
          style: TextStyle(
            color: FlowMicColors.t1,
            fontSize: 14,
            height: 1.55,
          ),
        ),
      ),
      actions: <Widget>[
        TextButton(
          onPressed: () => Navigator.of(ctx).pop(false),
          style: TextButton.styleFrom(foregroundColor: FlowMicColors.t2),
          child: Text(strings.onboardingClose),
        ),
        FilledButton(
          onPressed: () => Navigator.of(ctx).pop(true),
          style: FilledButton.styleFrom(
            backgroundColor: FlowMicColors.brandDeep,
            foregroundColor: FlowMicColors.onBrandInk,
          ),
          child: Text(strings.micOpenSettingsAction),
        ),
      ],
    ),
  );
  if (open ?? false) await surface.openAppInfoForOverlay();
}
