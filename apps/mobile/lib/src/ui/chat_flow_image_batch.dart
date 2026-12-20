part of 'chat_flow_page.dart';

void _syncImageBatchFocusLostDialogRouted(_ChatFlowPageState s) {
  if (!s.mounted) return;
  final ImageBatchFocusLostPrompt? prompt =
      s.controller.imageBatchFocusLostPrompt;
  if (prompt == null) {
    final BuildContext? dialogCtx = s._focusLostDialogContext;
    s._focusLostDialogContext = null;
    if (dialogCtx != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!dialogCtx.mounted) return;
        final ModalRoute<dynamic>? route = ModalRoute.of(dialogCtx);
        if (route?.isCurrent == true) {
          Navigator.of(dialogCtx).pop();
        }
      });
      WidgetsBinding.instance.scheduleFrame();
    }
    return;
  }
  if (s._focusLostDialogOpening || s._focusLostDialogContext != null) return;
  s._focusLostDialogOpening = true;
  WidgetsBinding.instance.addPostFrameCallback((_) {
    s._focusLostDialogOpening = false;
    if (!s.mounted) return;
    final ImageBatchFocusLostPrompt? live =
        s.controller.imageBatchFocusLostPrompt;
    if (live == null || s._focusLostDialogContext != null) return;
    unawaited(_showImageBatchFocusLostDialogRouted(s, live));
  });
}

Future<void> _showImageBatchFocusLostDialogRouted(
  _ChatFlowPageState s,
  ImageBatchFocusLostPrompt prompt,
) async {
  final AppStrings strings = s._strings;
  await showDialog<void>(
    context: s.context,
    barrierDismissible: false,
    builder: (BuildContext dialogContext) {
      s._focusLostDialogContext = dialogContext;
      return PopScope(
        canPop: false,
        child: AlertDialog(
          key: const ValueKey<String>('image.batch.focus_lost_dialog'),
          backgroundColor: FlowMicColors.surface,
          title: Text(
            strings.imageBatchFocusLostTitle,
            style: TextStyle(color: FlowMicColors.t1, fontSize: 16),
          ),
          content: Text(
            strings.imageBatchFocusLostBody(
              prompt.remainingCount,
              prompt.total,
            ),
            style: TextStyle(color: FlowMicColors.t2, fontSize: 14),
          ),
          actions: <Widget>[
            TextButton(
              key: const ValueKey<String>('image.batch.focus_lost.leave'),
              onPressed: () {
                s._focusLostDialogContext = null;
                Navigator.of(dialogContext).pop();
                s.controller.resolveImageBatchFocusLost(continueBatch: false);
              },
              child: Text(
                strings.imageBatchFocusLostLeave,
                style: TextStyle(color: FlowMicColors.t2),
              ),
            ),
            TextButton(
              key: const ValueKey<String>('image.batch.focus_lost.continue'),
              onPressed: () {
                s._focusLostDialogContext = null;
                Navigator.of(dialogContext).pop();
                s.controller.resolveImageBatchFocusLost(continueBatch: true);
              },
              child: Text(
                strings.imageBatchFocusLostContinue,
                style: TextStyle(color: FlowMicColors.brand),
              ),
            ),
          ],
        ),
      );
    },
  );
  s._focusLostDialogContext = null;
  if (s.mounted) {
    s.controller.imageSend.checkActiveBatchEnvironment();
    if (s.controller.imageSend.isActiveFocusLostPrompt(prompt)) {
      s.controller.resolveImageBatchFocusLost(continueBatch: false);
    }
  }
}
