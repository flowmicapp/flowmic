// Verbatim split from wire_payloads.dart (800-line cap).
// Contains pairing payloads and entry parser; no behaviour changed.

part of 'wire_payloads.dart';

/// mobile:reconnect — MobileReconnectSchema.
class MobileReconnectPayload {
  final String token;

  /// v0.2.4 — this handset's machine-level id. On reconnect the row is already
  /// found by token, so this is a pure BACKFILL: it is how a pairing made by a
  /// pre-0.2.4 build learns which phone it belongs to, and it can never move
  /// the connection to a different row.
  final String? deviceUid;

  /// card HANGUP-3 — `client_caps` (04 §3.3-a (c′)); omitted when empty, like the
  /// fields above. Callers pass `declaredClientCapabilities()`.
  final List<String> clientCaps;
  const MobileReconnectPayload(this.token, {this.deviceUid, this.clientCaps = const <String>[]});
  Map<String, Object?> toJson() => <String, Object?>{
    'token': token,
    if (deviceUid != null && deviceUid!.isNotEmpty) 'device_uid': deviceUid,
    if (clientCaps.isNotEmpty) 'client_caps': clientCaps,
  };
}

/// mobile:pair — MobilePairSchema (union: short_code | qr_payload |
/// cloud_instance). Built via the [PairEntry] parser so the dial endpoint is
/// resolved alongside the wire payload.
class MobilePairPayload {
  final String? shortCode;
  final String? qrPayload;
  final bool cloudInstance;

  /// 0.2.66 — the relay's per-PC public address (9 decimal digits), typed by
  /// hand beside the 4-digit code. Additive and optional exactly like
  /// [mobileName]/[deviceUid] below: omitted, this is byte-for-byte the frame
  /// 0.2.65 sent, which is what keeps LAN pairing unchanged (design §3 rows 1-2
  /// — 「LAN has no PCID」).
  ///
  /// 🔴 SHORT-CODE ARM ONLY. A QR carries its own `pcid=` inside the link and
  /// the phone forwards that link VERBATIM ([PairEntry.parse]), so putting a
  /// second copy beside it would be two answers to 「which one is being paired
  /// with」. The
  /// cloud-instance arm addresses no PC at all.
  final String? pcid;
  const MobilePairPayload.shortCode(String code, {this.pcid})
    : shortCode = code,
      qrPayload = null,
      cloudInstance = false;
  const MobilePairPayload.qrPayload(String payload)
    : shortCode = null,
      qrPayload = payload,
      cloudInstance = false,
      pcid = null;
  const MobilePairPayload.cloudInstance()
    : shortCode = null,
      qrPayload = null,
      cloudInstance = true,
      pcid = null;

  /// owner 2026-07-27: this phone's own name (「model-<4-digit device
  /// fingerprint>」). Additive and
  /// optional on every variant — omitted, the server still mints its
  /// `Phone-<4>` fallback, so an unnamed client behaves exactly as before.
  ///
  /// v0.2.4 [deviceUid] rides in the same slot and is what the server actually
  /// keys 「this phone is back」 on. Both stay optional: a phone that can supply
  /// neither is exactly the pre-0.2.4 client, and that path still works.
  ///
  /// card S2-01 [client]/[clientVersion] ride the same slot on ALL THREE arms.
  /// `client` says WHICH KIND of end this is ('app' here; a browser page sends
  /// 'web'), so the desktop's paired-devices table can stop showing a browser as
  /// an indistinguishable phone. `clientVersion` is diagnostic only — nothing on
  /// either side may branch on it.
  ///
  /// 🔴 THE VERSION IS OMITTED WHEN NULL, not sent as '' or 'unknown'. 「we could
  /// not read our own version」 and 「our version is unknown」 are different facts,
  /// and a placeholder would land in a DB column and a device list as if it were
  /// the second one.
  Map<String, Object?> toJson({
    String? mobileName,
    String? deviceUid,
    String? client,
    String? clientVersion,
    List<String> clientCaps = const <String>[], // card HANGUP-3, omitted when empty
  }) {
    final Map<String, Object?> named = <String, Object?>{
      if (mobileName != null && mobileName.isNotEmpty)
        'mobile_name': mobileName,
      if (deviceUid != null && deviceUid.isNotEmpty) 'device_uid': deviceUid,
      if (client != null && client.isNotEmpty) 'client': client,
      if (clientVersion != null && clientVersion.isNotEmpty)
        'client_version': clientVersion,
      if (clientCaps.isNotEmpty) 'client_caps': clientCaps,
    };
    if (cloudInstance) {
      return <String, Object?>{'cloud_instance': true, ...named};
    }
    if (shortCode != null) {
      return <String, Object?>{
        'short_code': shortCode,
        // Same omit-when-empty shape as the two named fields above, and for the
        // same reason: an old relay strips the unknown key and a new relay
        // treats「not carrying one」as「a bare code」, so the absent case must
        // stay literally absent
        // rather than a null the schema would have to tolerate.
        if (pcid != null && pcid!.isNotEmpty) 'pcid': pcid,
        ...named,
      };
    }
    return <String, Object?>{'qr_payload': qrPayload, ...named};
  }
}

/// A resolved pairing entry: the wire [payload] plus the [endpoint] the mobile
/// must dial. For a bare 4-digit code the endpoint is unknown (the caller
/// supplies a default / previously-known standalone endpoint); a QR carries its
/// own endpoint (08 §4: "dial the PC's real LAN IP using the endpoint carried
/// inside the QR").
class PairEntry {
  final MobilePairPayload payload;
  final String? endpoint;

  /// D2LAN-B3 — the QR's `fp=`: the SPKI fingerprint of the sidecar's LAN TLS
  /// key (apps/server-core/src/lan-tls/fingerprint.ts, symbol `spkiFingerprint`).
  ///
  /// `null` for a bare 4-digit code, for a hand-typed address, for the
  /// cloud-instance
  /// entry, and for a QR minted by a sidecar serving plain — four different
  /// situations that share one property: THIS PAIRING HAS NOTHING TO PIN. What
  /// they do NOT share is what the phone does next (TOFU vs. plain vs. the
  /// relay's real CA chain), which is why that decision is not made here.
  final String? fingerprint;

  /// owner 2026-09-17 — this link is the site's DEMO code, and the session it
  /// opens is EPHEMERAL: `PttSession.pair` must not persist the ack as a
  /// `MobileSession`, must not start the reconnect ladder, and the App must
  /// leave no trace when the room is gone. `false` for every other form.
  /// Set by ONE writer, [parse], off `isDemoPairLink` (ui/scan_payload.dart).
  /// Design: docs/strategy/2026-09-17-app-ephemeral-demo-session-design.md.
  final bool ephemeral;

  const PairEntry({
    required this.payload,
    this.endpoint,
    this.fingerprint,
    this.ephemeral = false,
  });

  /// S1-02 (2026-09, web-client stage 1) — the https form the desktop's
  /// `buildQrPayload` also emits, once S1-01 lands: SAME query
  /// (`endpoint`/`code`/`channel`/`alt`/`fp`/`pcid`), only the scheme+host
  /// change (`2026-09-05-web-client-subproject-design.md` §4: "同一套
  /// query，只换 scheme+host"). The host is checked LITERALLY as part of the
  /// prefix — accepting any `https://` URL here would let a foreign link (a
  /// phishing QR, a copy-pasted webpage URL) forward itself to the relay as a
  /// supposed pairing frame, which is exactly the `classifyScan` foreign-QR
  /// refusal one level down would have prevented for the old scheme.
  /// Prefix spelling: [kPairLinkPrefixHttps] — one Dart constant, one place.

  /// Parse raw user/scan input into a PairEntry.
  ///   - `1234`                                → short_code (endpoint = null)
  ///   - `flowmic://pair?endpoint=ws://..&code=1234[&channel=..]` → qr_payload
  ///     (endpoint extracted from the QR). Prefix spelling: [kPairLinkPrefix],
  ///     generated from `PAIR_CUSTOM_SCHEME` + `PAIR_CUSTOM_HOST` — this line
  ///     used to type it inline, which made it a third copy (card H-14).
  ///   - `https://flowmic.app/go/pair?endpoint=..&code=1234[&channel=..]` →
  ///     qr_payload, parsed identically to the line above (S1-02)
  /// Throws [FormatException] on anything else so the caller surfaces a
  /// fail-loud pairing error (08 §4 four-way error classification is a UI card).
  ///
  /// 0.2.66 — [pcid] rides the SHORT-CODE arm only (design §7-3). A link
  /// already carries its own `pcid=` and is forwarded verbatim, so a value
  /// passed alongside one is dropped here rather than duplicated onto the
  /// frame: 「which one the QR code says it is」 has exactly one author.
  static PairEntry parse(String raw, {String? pcid}) {
    final String input = raw.trim();
    if (RegExp(r'^\d{4}$').hasMatch(input)) {
      return PairEntry(payload: MobilePairPayload.shortCode(input, pcid: pcid));
    }
    // owner 2026-09-17 — the site-demo form: same host, a path whose LAST
    // segment is the demo one (a locale may sit in front). Parsed by the SAME
    // arm as the two prefixes, because the query is byte-for-byte the relay's
    // `webRoomPairUrl` output (`endpoint`/`code`/`channel=saas`/`pcid`/`v`);
    // what differs is what the session does with the ack, and that is one bit.
    final bool demo = isDemoPairLink(input);
    if (demo ||
        input.startsWith(kPairLinkPrefix) ||
        input.startsWith(kPairLinkPrefixHttps)) {
      final Uri uri = Uri.parse(input);
      final String? endpoint = uri.queryParameters['endpoint'];
      final String? code = uri.queryParameters['code'];
      if (code == null || !RegExp(r'^\d{4}$').hasMatch(code)) {
        throw const FormatException('QR payload missing a 4-digit code');
      }
      // D2LAN-B3 — additive-optional, exactly like `alt=`: a payload without it
      // parses byte-for-byte as it always did.
      //
      // 🔴 PRESENT-BUT-MALFORMED IS A REFUSAL, not a shrug. Dropping it would
      // pair in the clear while the desktop believes it published a pin, and the
      // phone would show 「unencrypted」 for a PC that is in fact serving TLS —
      // a wrong
      // status word with no failure anywhere (R11). `buildQrPayload` cannot emit such a
      // value (it drops one it cannot carry intact), so seeing one means the
      // payload was edited on its way here, and that is worth stopping for.
      final String fp = (uri.queryParameters['fp'] ?? '').trim();
      if (fp.isNotEmpty && !isWellFormedLanTlsFingerprint(fp)) {
        throw const FormatException('QR payload carries a malformed fp=');
      }
      return PairEntry(
        payload: MobilePairPayload.qrPayload(input),
        endpoint: (endpoint != null && endpoint.isNotEmpty) ? endpoint : null,
        fingerprint: fp.isEmpty ? null : fp,
        ephemeral: demo,
      );
    }
    throw FormatException('unrecognized pairing input: $raw');
  }

  /// The fixed 「cloud instance」 solo-session entry (no code, no PC peer).
  static PairEntry cloud({String? endpoint}) => PairEntry(
    payload: const MobilePairPayload.cloudInstance(),
    endpoint: endpoint,
  );
}
