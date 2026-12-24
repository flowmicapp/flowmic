// NR-375 — what a phone SAYS when the cloud relay refuses its diagnostics.
//
// The relay's answer is read from `verify/fixtures/relay-diag-refusal.json`; the
// server's own tests assert that it really answers exactly that
// (apps/server-core/test/health-db-probe-wiring.test.ts, http-access-control.test.ts).
// Everything on this side is the production path: the real sheet, the real
// button, the real `uploadDiagnostics` over a real socket. `diag_upload.dart` and
// `connection_diagnostics_sheet.dart` are byte-identical in 0.3.122, 0.5.6 and
// here, so what this shows is what the published phones show.

import 'dart:convert';
import 'dart:io';

import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/diag/diag_log.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/instance_probe.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/ui/connection_diagnostics_sheet.dart';
import 'package:flutter/material.dart' hide ConnectionState;
import 'package:flutter_test/flutter_test.dart';

import 'support/fakes.dart';
import 'support/mic_permission_fakes.dart';

const AppStrings kZh = AppStringsZh();

/// `flutter_test` answers every request with 400 by itself; this gives the real
/// client back.
class _RealHttp extends HttpOverrides {}

void main() {
  /// Presses the button of the real sheet against a server that answers
  /// [status] / [body] once it has the whole upload; returns the upload.
  Future<String> pressUpload(WidgetTester tester, {required int status, required String body}) async {
    late HttpServer server;
    String received = '';
    String? auth;
    await tester.runAsync(() async {
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      server.listen((HttpRequest req) async {
        auth = req.headers.value(HttpHeaders.authorizationHeader);
        received = await utf8.decoder.bind(req).join();
        req.response
          ..statusCode = status
          ..headers.contentType = ContentType('application', 'json', charset: 'utf-8')
          ..write(body);
        await req.response.close();
      });
    });
    addTearDown(() => server.close(force: true));
    final String endpoint = 'http://127.0.0.1:${server.port}';

    final PttSession session = PttSession(
      transport: FakeSocketTransport(),
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(),
      tokenStorage: InMemoryTokenStorage(),
      micPermission: newTestMicPermission(),
    );
    addTearDown(session.dispose);
    session.healthReader = (Uri url, Duration timeout) async => HealthReading.offline;
    session.reconnect.configure(url: endpoint, token: 'tok');
    session.applyPairedIdentity(MobileSession(token: 'tok', endpoint: endpoint, pcId: 'pc_abc'));
    session.serverChannel.value = ServerChannel.cloudRelay;
    final DestinationController destination = DestinationController();
    addTearDown(destination.dispose);

    // The sheet is a scroll view; a tall window builds all of it.
    tester.view.physicalSize = const Size(1200, 4800);
    addTearDown(tester.view.resetPhysicalSize);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (BuildContext context) => ElevatedButton(
            onPressed: () => showConnectionDiagnostics(
              context,
              connection: ConnectionState.connected,
              session: session,
              destination: destination,
              strings: kZh,
            ),
            child: const Text('open'),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    await tester.runAsync(() => HttpOverrides.runWithHttpOverrides(() async {
      await tester.tap(find.text(kZh.diagUpload));
      for (int i = 0; i < 100 && find.byType(SnackBar).evaluate().isEmpty; i++) {
        await Future<void>.delayed(const Duration(milliseconds: 50));
        await tester.pump();
      }
    }, _RealHttp()));
    expect(auth, 'Bearer tok', reason: 'the upload went out the way a paired phone sends it');
    return received;
  }

  setUp(() {
    DiagLog.instance.clear();
    diag('cloud.edge', <String, Object?>{'state': 'connected'});
  });
  tearDown(DiagLog.instance.clear);

  testWidgets('the relay\'s refusal reads as "the cloud relay does not accept these"', (WidgetTester tester) async {
    final Map<String, Object?> answer =
        jsonDecode(File('../../verify/fixtures/relay-diag-refusal.json').readAsStringSync()) as Map<String, Object?>;
    final String received = await pressUpload(tester, status: answer['status']! as int, body: jsonEncode(answer['body']));

    expect(received, contains('cloud.edge'), reason: 'the phone sends everything before it reads the answer');
    expect(find.text(kZh.diagUploadNoSink), findsOneWidget);
    expect(kZh.diagUploadNoSink, contains('云端中继'), reason: 'the sentence names the relay');
  });

  testWidgets('control: any other status shows the raw answer instead, which is why it is 503', (WidgetTester tester) async {
    await pressUpload(tester, status: 403, body: '{"ok":false,"error":"DIAG_NO_SINK"}');
    expect(find.text(kZh.diagUploadNoSink), findsNothing);
    expect(find.text(kZh.diagUploadRefused('403 {"ok":false,"error":"DIAG_NO_SINK"}')), findsOneWidget);
  });
}
