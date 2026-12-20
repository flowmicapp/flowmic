// NR-271 (test report OBS-001, 2026-10-16) — after the phone lost its network,
// the home page's light-record row kept saying 「在线」 until probe rounds
// (15 s apart, plus the liveness hold) caught up. The platform already says
// 「no interface at all」; the instance list now takes that edge.
//
// Mounted page (D-15 / ⑥): ConnectionsPage, a real ConnectionsController, the
// real ConnectivityNetworkWatch edge rule fed a hand-driven platform stream, and
// the same `followNetwork` call main.dart makes.

import 'dart:async';

import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/account_store.dart';
import 'package:flowmic/src/auth/login_controller.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/connections_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart'
    show HealthReading, ServerChannel;
import 'package:flowmic/src/session/pc_presence_probe.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/signaling/network_watch.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/ui/connections_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fakes.dart';

MobileSession _cloudRow() => MobileSession(
  token: 'fm_${'0' * 64}',
  endpoint: 'https://saas.test:443',
  channel: 'saas',
  pcName: 'FlowMic Cloud',
  pairingId: 'p-cloud',
  pcInstanceId: 'flowmic-cloud-instance',
);

void main() {
  final AppStrings zh = AppStrings(AppLocale.zh);

  testWidgets('🔴 the light-record row stops saying online the moment the phone has no network, '
      'and is asked again the moment it is back', (WidgetTester tester) async {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    final SharedPreferences prefs = await SharedPreferences.getInstance();
    final AppSettingsController appSettings = AppSettingsController(prefs: prefs);
    await appSettings.load();
    appSettings.setLocale(AppLocale.zh);
    final FakeSocketTransport t = FakeSocketTransport();
    final InMemoryTokenStorage storage = InMemoryTokenStorage();
    await storage.addOrUpdatePairing(_cloudRow());
    final PttSession session = PttSession(
      transport: t,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(),
      tokenStorage: storage,
      retireTransport: () => FakeSocketTransport(),
    );
    final LoginController login = LoginController(
      transport: t,
      accountStore: InMemoryAccountStore(),
      saasEndpoint: 'https://saas.test:443',
    );
    // The relay answers while the phone has a network.
    bool relayAnswers = true;
    int probes = 0;
    final ConnectionsController connections = ConnectionsController(
      session: session,
      login: login,
      saasEndpoint: 'https://saas.test:443',
      healthReader: (Uri url, Duration timeout) async {
        probes++;
        return relayAnswers
            ? const HealthReading(ok: true, channel: ServerChannel.cloudRelay)
            : HealthReading.offline;
      },
      presenceReader: (Uri u, String tok, Duration d) async => PcPresenceReading.unknown,
    );
    final StreamController<List<ConnectivityResult>> platform =
        StreamController<List<ConnectivityResult>>.broadcast();
    final NetworkWatch watch = ConnectivityNetworkWatch(source: platform.stream);
    connections.followNetwork(lost: watch.lost, returned: watch.returned);

    await tester.pumpWidget(MaterialApp(
      home: ConnectionsPage(
        connections: connections,
        appSettings: appSettings,
        login: login,
        destination: DestinationController(),
        chatPageBuilder: () => const Scaffold(body: Text('CHAT')),
        settingsPageBuilder: () => const Scaffold(body: Text('SETTINGS')),
        historyPageBuilder: () => const Scaffold(body: Text('HISTORY')),
        updateListenable: ValueNotifier<bool>(false),
        hasUpdate: () => false,
      ),
    ));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.text(zh.online), findsWidgets, reason: 'premise: the row says online');
    expect(find.text(zh.offline), findsNothing);

    // ── the network goes: no probe round has run since ─────────────────────
    final int probesBefore = probes;
    relayAnswers = false;
    platform.add(<ConnectivityResult>[ConnectivityResult.none]);
    await tester.pump(); // the platform event is delivered
    await tester.pump(); // the page repaints
    expect(probes, probesBefore, reason: 'premise: no probe round in between');
    expect(find.text(zh.online), findsNothing,
        reason: 'the phone has no network and the row still says online');
    expect(find.text(zh.offline), findsWidgets);

    // ── the network is back: asked again at once, not at the next round ──
    relayAnswers = true;
    platform.add(<ConnectivityResult>[ConnectivityResult.wifi]);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(probes, greaterThan(probesBefore), reason: 'the return edge re-probes');
    expect(find.text(zh.online), findsWidgets,
        reason: 'a brief gap must not leave the row on offline until the next round');

    await tester.pumpWidget(const SizedBox());
    connections.dispose(); // also cancels the two network subscriptions
    unawaited(watch.dispose());
    unawaited(platform.close());
  });
}
