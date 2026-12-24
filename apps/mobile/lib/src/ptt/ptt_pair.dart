// Part of ptt_session.dart — `pair()` and the TOFU look-once it depends on.
//
// ── WHY THIS SPLIT ───────────────────────────────────────────────────────
// Same reason as ptt_inbound.dart / ptt_presence_poll.dart / ptt_reconnect_ack
// .dart / ptt_wire_keepalive.dart: ptt_session.dart sits at the 800-line cap
// (`verify/lint/file-size.mjs` SRC_MAX=800), and card D2LAN-B3/B4 grew `pair()`
// by the pin resolution, the TOFU look-once, and the 「指纹不符 ≠ 够不着」
// ("fingerprint mismatch ≠ unreachable") branch.
// Dart has no partial classes, so state stays on the class and only BEHAVIOUR
// moves out — every field these two touch (`transport`, `tokenStorage`,
// `_dialCandidates`, `lanFingerprintLearner`, …) is still declared there.
//
// This family was chosen because it is the largest self-contained one left:
// one public entry point plus its private helper, no new fields, and the only
// caller of `_tofuFingerprintFor` is `pair()` itself.
//
// 🔴 DIFF DISCIPLINE: both bodies are moved **character-for-character**, with the
// one mechanical edit this family always makes — they become extension members,
// so every existing call site (`session.pair(...)`) is untouched.
// **Any other difference in the diff is a bug.**

part of 'ptt_session.dart';

extension PttSessionPair on PttSession {
  /// Connect to [endpoint] and pair with [entry] (short code / QR / cloud
  /// instance). On success the token is persisted and the reconnect ladder
  /// starts. Fail-loud: a rejected/erroring pair returns ok:false with the
  /// server error — never a silent success.
  ///
  /// [jwt] is supplied ONLY for a cloud-instance admission: it rides the socket
  /// handshake (auth.jwt) so the SaaS server can verify identity before minting
  /// the cloud pairing. Standalone pairing leaves it null.
  Future<PairResult> pair(
    PairEntry entry, {
    required String endpoint,
    String? jwt,
  }) async {
    // B4-15 — a QR from a multi-NIC PC carries EVERY address that PC listens on
    // (`alt=`), and the phone picks a reachable one instead of trusting the
    // desktop's ranking. One candidate ⇒ nothing runs (see endpoint_candidates).
    // ── D2LAN-B3/B4 — 「这次配对有没有一把该验的钥匙」
    // ("does this pairing have a key that needs verifying") ─────────────────
    //
    // Two sources, in this order, and NEVER both:
    //   · the QR's `fp=` — established out of band, off the PC's own screen;
    //   · TOFU — nothing told us what to expect, so we look once and remember
    //     (design §3-4a). Only for the paths that CANNOT carry a fingerprint.
    final String? qrPin = entry.fingerprint;
    final String? tofuPin = qrPin != null
        ? null
        : await _tofuFingerprintFor(entry, endpoint);
    final String? pin = qrPin ?? tofuPin;
    final List<String> candidates = pairDialCandidates(
      qrLink: entry.payload.qrPayload,
      endpoint: endpoint,
      pinned: pin != null,
    );
    final EndpointChoice choice = await chooseDialEndpoint(
      candidates: candidates,
      read: healthReader,
      timeout: candidateProbeTimeout,
    );
    final String dial = choice.endpoint.isEmpty ? endpoint : choice.endpoint;
    try {
      await transport.connect(url: dial, jwt: jwt, pinFingerprint: pin);
      _authHandler.presentedJwt = jwt; // card E-M — what an expiry here refuses
    } on Object catch (e) {
      // 🔴 D2LAN-B3 — A WRONG KEY IS NOT 「够不着」("unreachable"). Without this branch a
      // mismatch arrives as a `HandshakeException` and takes the same exit as a
      // dead address, so the user is told to check their Wi-Fi about a computer
      // that answered. `dialedPinMismatch` is what makes the two produce
      // different sentences (pairing_strings.dart `pairCandidatesFailed`).
      //
      // ⚠️ It also forces the candidate report on a SINGLE-address pairing,
      // where `attempts` is empty and the old code fell back to
      // 「CONNECT_FAILED: <exception>」 — the raw exception text, which is the one
      // place this distinction would still have been lost.
      final bool mismatch = transport.lastDialPinMismatch;
      // 🔴 FR-M2 — THE COMPUTER ANSWERED, SO 「够不着」 IS FALSE HERE TOO (R11).
      // Only a bare code dialled at a form address: a QR carries its own pin, the
      // cloud arms carry a pcid and have no address box to fix (a certificate
      // failure there is usually the network intercepting). This changes the
      // sentence and NOTHING ELSE: no retry in the clear, no TOFU, no row.
      if (pin == null &&
          !mismatch &&
          isSecureEndpoint(dial) &&
          entry.payload.shortCode != null &&
          entry.payload.pcid == null &&
          '$e'.contains('CERTIFICATE_VERIFY_FAILED')) {
        // The host only: this address was typed by hand and may carry more.
        diag('pair.cert_unverified', <String, Object?>{'host': Uri.tryParse(dial)?.host});
        return const PairResult(ok: false, error: kConnectFailedCertUnverified);
      }
      // No silent failure: with more than one address in play, 「无法连接到电脑」
      // ("cannot connect to the PC") hides the only thing the user could act
      // on — WHICH addresses were tried and what each one said. The plain code
      // stays for the single-address case, where there is nothing extra to tell.
      return PairResult(
        ok: false,
        error: choice.attempts.isEmpty && !mismatch
            ? 'CONNECT_FAILED: $e'
            : encodeCandidateFailure(
                attempts: choice.attempts,
                dialed: dial,
                dialedPinMismatch: mismatch,
              ),
      );
    }
    dynamic ack;
    try {
      ack = await transport.emitWithAck<dynamic>(
        FlowMicEvents.mobilePair,
        // owner 2026-07-27: pair under 「型号-<4 位设备指纹>」 ("<model>-<4-digit
        // device fingerprint>") so the PC's device
        // list can tell two handsets apart. Read from the warm cache WITHOUT
        // awaiting: naming is cosmetic and must not put a platform round-trip
        // (or a new async ordering) inside pairing. Not yet warmed ⇒ omitted ⇒
        // the server mints its own suffix, exactly as before.
        // v0.2.4: the uid rides the same cache and the same 「never await」
        // rule. It is the field the server keys row reuse on, so sending it is
        // what stops one handset accumulating a row per re-pair.
        // card S2-01: WHICH KIND of end this is, plus a diagnostic version.
        // Same never-await rule as the two above — the version rides its own
        // warm cache and a null simply omits the field.
        entry.payload.toJson(
          mobileName: cachedDeviceLabel(),
          deviceUid: cachedDeviceUid(),
          client: kClientKind,
          clientVersion: cachedClientVersion(),
          clientCaps: declaredClientCapabilities(), // card HANGUP-3
        ),
        timeout: const Duration(seconds: 5),
      );
    } on Object catch (e) {
      return PairResult(ok: false, error: 'PAIR_TIMEOUT: $e');
    }
    if (ack is! Map) {
      return const PairResult(ok: false, error: 'PAIR_BAD_ACK');
    }
    final Object? err = ack['error'];
    if (err is String && err.isNotEmpty) {
      // 🔴 Q2 (2026-08-12) — a restricted account is refused here too, and the
      // ack carries the enumerated reason beside the code. Packed into the code
      // channel because that channel is the only thing that reaches
      // `AppStrings.pairError`; every other code passes through untouched. Same
      // read, same rule, same helper as the reconnect path.
      return PairResult(
        ok: false,
        error: encodeRestrictionReason(err, restrictionReasonOfAck(ack)),
      );
    }
    final Object? token = ack['token'] ?? ack['mobile_token'];
    if (token is! String || token.isEmpty) {
      return const PairResult(ok: false, error: 'PAIR_NO_TOKEN');
    }
    final MobileSession session = MobileSession(
      token: token,
      // 🔴 RV-97 — stored in http(s) form (it also doubles as the base URL for
      // every http request this pairing makes); old rows keep working as-is,
      // the three funnels normalize on the read side (signaling/http_endpoint.dart).
      endpoint: httpBaseOf(dial),
      channel: entry.payload.cloudInstance ? 'saas' : 'standalone',
      // A validated mobile:pair ack is the first successful connection. Unlike
      // resumePairing's pre-ack move-to-front, this is safe to stamp.
      lastConnectedAt: DateTime.now().toUtc(),
      // B4-15 — remembered so a LATER reconnect can fall through to the other
      // NICs. Normalized on the same write side, and for the same reason, as
      // `endpoint` above. Only recorded when there is a real choice to make: a
      // one-element list would just be `endpoint` said twice.
      endpointCandidates: candidates.length > 1
          ? <String>[for (final String c in candidates) httpBaseOf(c)]
          : const <String>[],
      // D2LAN-B3 — a FRESH row, so the constructor is the honest place to set
      // it; `pinLanTls` exists for the rows that already have one and must not
      // have it replaced. Written only after a validated pair ack, i.e. after
      // this key actually carried a successful admission.
      lanTlsFp: pin,
      lanTlsFpSource: pin == null
          ? null
          : (qrPin != null ? LanPinSource.qr : LanPinSource.tofu),
    ).enrichFromAck(ack);
    // owner 2026-09-17 — an EPHEMERAL session (the site's demo QR) is NEVER
    // written to token storage. This line is the only writer of a pairing row
    // on the pair leg, so skipping it is what 「not on the device list, no
    // `mobile_pairings`, no persisted token」 structurally means: the list
    // reads `tokenStorage.readPairings()` and nothing else
    // (connections_controller.dart `load()`). Everything below that is
    // in-memory session identity still runs — the room is real, the ack's
    // `pc_id` is still the ONE author of `target_pc_id` (绝不许串号), and the
    // queue still drains on the `roomJoins` edge.
    // Design: docs/strategy/2026-09-17-app-ephemeral-demo-session-design.md §1.
    final bool ephemeral = entry.ephemeral;
    if (!ephemeral) await tokenStorage.addOrUpdatePairing(session);
    applyPairedIdentity(session);
    ephemeralSession.value = ephemeral;
    // owner 2026-08-20 — a FRESH pair to the same machine (scan after a revoke,
    // or after waiting out a disconnect) is proof the release moment has passed.
    // Without this, the latched eject from the previous session — same machine,
    // same scope key — would bounce the user straight back off the page they
    // just legitimately entered.
    releaseCooldown.clear(scope.key);
    final Object? name = ack['pc_name'];
    if (name is String && name.isNotEmpty) connectedDeviceName.value = name;
    _pcPresence.noteAck(ack); // RV-92: `pc_online` has always been on this ack, nobody read it until now
    // Card PR-1 — the pair leg needs the capability bits as much as the
    // reconnect leg does; the node fields were asymmetric here once already and
    // it was a real defect. NO CONSUMER YET — read by card RC-1.
    reconnect.noteServerCapabilities(ack);
    // card S2-01 — and what the TARGET can receive. Beside the line above, not
    // folded into it: two questions with two right answers (target_caps.dart).
    // NO CONSUMER YET — the image UI that asks first is card S3-02.
    reconnect.noteTargetCaps(ack);
    paired.value = true; _startPresencePoll(); // G-15①: really paired, see ptt_presence_poll.dart
    // 🔴 P0 — THE TOKEN EXISTS ON THE WRITER AND NOWHERE ELSE YET.
    // `mobile:pair` is writer-only; a replica learns about this row on its next
    // 30 s pull. Until then a replica answering `AUTH_TOKEN_INVALID` is telling
    // the truth about its own copy, and the phone's standing reading of that
    // code deletes the pairing the user completed one second ago. The window
    // (session/replica_lag_window.dart) is what tells the two apart.
    reconnect.lagWindow.notePaired();
    // F-1: a successful pair and a successful reconnect are the same fact —
    // 「进房了」("joined the room"). Re-pairing the same machine may still have
    // things the queue owes it (the destination is keyed on machine_uid,
    // unaffected by pairing rounds).
    //
    // 🔴 P0 — `atHomeNode` is this ack's OWN verdict, recorded here rather than
    // derived later by whoever subscribes: `settledAtHomeNode` reads the two
    // node fields off THIS ack, and re-asking after the hop has started would
    // be comparing two instants (the trap the two-field design closed).
    noteRoomJoined(atHomeNode: settledAtHomeNode(ack));
    unawaited(_refreshServerChannel(dial));
    // The list the LADDER walks is kept in the shape the ladder dials (the QR's
    // ws-urls here, the stored http form in `resumePairing`), because
    // `_resolveReconnectUrl` proves 「current 是这台 PC 的地址之一」 ("current is
    // one of this PC's addresses") by membership.
    // The persisted copy above is normalized instead — two different questions.
    _dialCandidates = candidates.length > 1 ? candidates : const <String>[];
    // D2LAN-B3 — the ladder re-dials this address for the rest of the session,
    // so it needs the same key this one successful dial used. `replacePin: true`
    // for the same reason `replaceToken` is true: pairing a relay instance after
    // a LAN one must CLEAR the previous pin, not inherit it.
    reconnect.configure(
      url: dial,
      token: token,
      replaceToken: true,
      pinFingerprint: pin,
      replacePin: true,
    );
    // owner 2026-09-17 — an ephemeral session gets NO ladder: 「房间没了会话就
    // 结束，App 不重连」. `configure` above still runs because the idle presence
    // poll and the LAN image ingress read `reconnect.url/.token`
    // (ptt_presence_poll.dart, session/link_recovery.dart) — a configured but
    // never-started ladder dials on nothing: `_onStatus` is only subscribed by
    // `start()`, `kickNow` refuses while `!_running`. `PAIR_RELEASED` and
    // `PC_BUSY` can only arrive on a `mobile:reconnect` ack, and nothing sends
    // one for this session (the instance list cannot tap a row that is not
    // there; `resumePairing` is that list's verb). The node hop below is also
    // skipped: it is implemented as `disconnect` + `kickNow`, and on a ladder
    // that is not running that is a session torn down, not moved — the demo
    // QR's `endpoint` is the wsOrigin of the node that minted the room, the
    // same origin the page itself dials (web-room-routes.ts `relayWsOrigin`),
    // so there is no hop to make. Design §1/§3.
    if (ephemeral) {
      diag('pair.ephemeral', <String, Object?>{'pc_id': session.pcId});
      return const PairResult(ok: true, session: null);
    }
    reconnect.start();
    // 🔴 PHONE-FOLLOWS-PC ON THE PAIR LEG — the SECOND production caller of
    // [_followNodeIfMisplaced], and its absence was a real defect rather than a
    // gap of taste (2026-08-30).
    //
    // `mobile:pair` is writer-only, so a phone always pairs on the WRITER. Its
    // PC may have settled on a replica — desktop node selection moves it there
    // once it is registered — and rooms are per-process. Nothing reconnects
    // after a successful pair: `connections_controller` goes straight to
    // `_rememberActive` → `onPaired` → `load()`. So without this line the phone
    // sat in a room on the writer that its PC was never going to join, until
    // some unrelated socket drop happened to trigger the reconnect leg.
    //
    // ⚠️ AND THE FAILURE IS SILENT ON THE PATH THAT MATTERS MOST. `mirrorToPc`
    // (audio.handler.ts) is `const pc = store.getPc(room); if (pc) send(pc);` —
    // no PC in that node's room and the audio frame is dropped with no error,
    // no refusal, no log. The user speaks, the phone shows the words, the PC
    // receives nothing, and both halves look correct forever. The inject leg at
    // least says INJECT_PC_OFFLINE; this one says nothing at all.
    //
    // Same call, same reasoning, same `unawaited` as the reconnect leg: this
    // ack's own business must not wait on a network question, and on every
    // single-node deployment `planNodeHop` answers from the ack alone with no
    // request at all.
    //
    // 🔴 IT MOVED BELOW `reconnect.configure` ON 2026-09-01, AND UNTIL THEN IT
    // WAS DOING NOTHING ON THE ONE PATH IT WAS WRITTEN FOR. `unawaited(f())`
    // runs f's body synchronously up to its first `await`, and the first thing
    // `_followNodeIfMisplaced` does is read `reconnect.url` — which, on the
    // FIRST pairing of an app run, is still null (`ReconnectCoordinator` is
    // constructed with no url and only `pair` / `resumePairing` ever configure
    // one). Null ⇒ it returned immediately ⇒ no node badge, no hop, on exactly
    // the 「user just scanned the QR」 path the owner reported. On a LATER pair
    // in the same run it was worse than nothing: `here` was the PREVIOUS PC's
    // address, so the node list was fetched from the wrong deployment.
    // ⇒ the call belongs after the ladder knows where we are, and after
    // `start()` so the disconnect it performs has a running ladder to hear it.
    unawaited(_followNodeIfMisplaced(this, token, ack));
    return PairResult(ok: true, session: session);
  }

  /// D2LAN-B4 — TOFU's first look, for the pairing paths that cannot carry a
  /// fingerprint. `null` = 「这条腿没有身份可记」("this leg has no identity worth
  /// recording"), and the pairing then proceeds in the clear exactly as it did
  /// before — with the diagnostics badge saying so.
  ///
  /// 🔴 THE GATE IS 「有没有二维码」("whether there is a QR code"), NOT 「是不是
  /// 局域网」("whether it is a LAN"), and the difference matters:
  ///   · a QR from a TLS sidecar always carries `fp=` (`buildQrPayload`), so a
  ///     standalone QR WITHOUT one means that sidecar is serving plain and there
  ///     is nothing to learn;
  ///   · a QR with `channel=saas` reaches the relay, which has a REAL CA chain —
  ///     recording its key here would pin a certificate its owner rotates, and
  ///     the next legitimate rotation would lock this phone out of the relay.
  /// Hand-typed addresses and bare 4-digit codes are what is left, and those are
  /// exactly the paths design §3-4 says cannot carry a fingerprint.
  ///
  /// ⚠️ An endpoint the user typed as `https://` is also skipped: they asked for
  /// real TLS by name, and that is the relay case again in manual clothing.
  /// The form no longer offers a pinned row's own `https://` as if they had
  /// (`pairAddressPrefill`), which is what made this sentence false for a while.
  Future<String?> _tofuFingerprintFor(PairEntry entry, String endpoint) async {
    if (entry.payload.cloudInstance) return null;
    if (entry.payload.qrPayload != null) return null;
    if (endpoint.trim().isEmpty) return null;
    if (isSecureEndpoint(endpoint)) return null;
    final Uri url;
    try {
      url = httpEndpointUri(secureDialUrl(endpoint), '/api/health');
    } on Object {
      return null; // an endpoint we cannot even form a URL from
    }
    return lanFingerprintLearner(url, candidateProbeTimeout);
  }
}
