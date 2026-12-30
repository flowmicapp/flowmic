part of '../app_strings.dart';

/// Floating talk button strings: system notification, entry button, permission refusals.
mixin FloatStrings on AppStringsLeaves {
  String get floatNotificationTitle => _lfFloatNotificationTitle;
  String get floatNotificationText => _lfFloatNotificationText;
  String get floatChannelName => _lfFloatChannelName;
  String get floatOpenAppLabel => _lfFloatOpenAppLabel;
  String get floatCloseLabel => _lfFloatCloseLabel;
  String get floatClosedTitle => _lfFloatClosedTitle;
  String get floatClosedText => _lfFloatClosedText;
  String get floatEntryTooltip => _lfFloatEntryTooltip;
  String get floatExitTooltip => _lfFloatExitTooltip;
  String get floatRefusalUnsupported => _lfFloatRefusalUnsupported;
  String get floatRefusalContinuousRecording => _lfFloatRefusalContinuousRecording;
  String get floatRefusalMic => _lfFloatRefusalMic;
  String get floatRefusalNotifications => _lfFloatRefusalNotifications;
  String get floatRefusalOverlay => _lfFloatRefusalOverlay;

  /// NR-367 — the same refusal on Android 15+ for a copy installed from a
  /// downloaded file: `FloatCapabilities.overlayMayBeRestricted`.
  String get floatRefusalOverlayRestricted => _lfFloatRefusalOverlayRestricted;
  String get floatRefusalService => _lfFloatRefusalService;
}
