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
