// FM-002 / NR-272 ① — Settings opened from inside a session (the chat host,
// main_page_builders.dart `onOpenSettings`).

import 'package:flutter/material.dart';

import 'settings_page.dart';

/// Push Settings over a session and leave the session when Settings pops
/// with [SettingsNotesAction.leave] (Exit Notes) or
/// [SettingsPopResult.devices] (「manage on the devices page」): popping the
/// session route is the session's own back path, and it is what leads to the
/// devices page.
Future<void> openSettingsFromSession(
    NavigatorState nav, WidgetBuilder settings) async {
  final Object? picked =
      await nav.push<Object?>(MaterialPageRoute<Object?>(builder: settings));
  if (picked == SettingsNotesAction.leave ||
      picked == SettingsPopResult.devices) {
    await nav.maybePop();
  }
}
