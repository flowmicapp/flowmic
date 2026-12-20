// Wire-payload contract test (WP-R3-1): audio:start carries the delivery field
// (default 'inject', §4.0 B), audio:start shape matches AudioStartSchema, and
// the three-way pairing entry parser (code / QR / cloud).
//
// SPEC-REF: docs/rebuild/08-MOBILE-SPEC.md §3-4;
//           docs/strategy/2026-07-23-relaunch-master-plan.md §4.0 B.

import 'package:flowmic/src/link/incoming_link.dart';
import 'package:flowmic/src/signaling/inbound_payloads.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart';
import 'package:flowmic/src/ui/scan_payload.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('audio:start (AudioStartSchema + delivery)', () {
    test('defaults to delivery=inject', () {
      final json = const AudioStartPayload(
        mode: FlowMode.realtime,
        sourceLang: 'zh',
      ).toJson();
      expect(json['delivery'], 'inject');
      expect(json['sample_rate'], 16000);
      expect(json['channels'], 1);
      expect(json['encoding'], 'pcm_s16le');
      expect(json['mode'], 'realtime');
      expect(json['send_policy'], 'direct');
      expect(json['source_lang'], 'zh');
      expect(json.containsKey('target_lang'), isFalse);
    });

    test('record-only carries delivery=none', () {
      final json = const AudioStartPayload(
        mode: FlowMode.translate,
        sourceLang: 'zh',
        targetLang: 'en',
        delivery: Delivery.none,
      ).toJson();
      expect(json['delivery'], 'none');
      expect(json['mode'], 'translate');
      expect(json['target_lang'], 'en');
      expect(json.containsKey(kAudioStartPolishWhenKey), isFalse);
    });

    test('LAT-3: polishWhen serialises as polish_when only when set', () {
      final base = const AudioStartPayload(
        mode: FlowMode.realtime,
        sourceLang: 'zh',
      ).toJson();
      expect(base.containsKey(kAudioStartPolishWhenKey), isFalse);

      final empty = const AudioStartPayload(
        mode: FlowMode.realtime,
        sourceLang: 'zh',
        polishWhen: '',
      ).toJson();
      expect(empty.containsKey(kAudioStartPolishWhenKey), isFalse);
      expect(empty, base);

      final optedIn = const AudioStartPayload(
        mode: FlowMode.realtime,
        sourceLang: 'zh',
        polishWhen: kAudioStartPolishWhenNeeded,
      ).toJson();
      expect(optedIn[kAudioStartPolishWhenKey], 'needed');
      expect(
        optedIn.keys.toSet(),
        <String>{...base.keys, kAudioStartPolishWhenKey},
      );
    });
  });

  group('pairing entry parser', () {
    test('a bare 4-digit code → short_code, no endpoint', () {
      final e = PairEntry.parse('1234');
      expect(e.payload.toJson(), <String, Object?>{'short_code': '1234'});
      expect(e.endpoint, isNull);
    });

    test('a QR URI → qr_payload with the endpoint extracted for dialling', () {
      const qr = 'flowmic://pair?endpoint=ws://192.0.2.5:41879&code=1234&channel=standalone';
      final e = PairEntry.parse(qr);
      expect(e.payload.toJson(), <String, Object?>{'qr_payload': qr});
      expect(e.endpoint, 'ws://192.0.2.5:41879');
    });

    test('a QR without a 4-digit code is rejected (fail-loud)', () {
      expect(
        () => PairEntry.parse('flowmic://pair?endpoint=ws://x&code=abc'),
        throwsFormatException,
      );
    });

    test('unrecognized input is rejected', () {
      expect(() => PairEntry.parse('not-a-code'), throwsFormatException);
    });

    // S1-02 — the web-client stage 1 https form of the same link
    // (2026-09-05-web-client-protocol-and-api-addendum.md §3): same query,
    // only scheme+host differ. Old flowmic:// form must not regress.
    group('S1-02: https://flowmic.app/go/pair form', () {
      test('a QR URI → qr_payload with the endpoint extracted for dialling '
          '(mirrors the flowmic:// case)', () {
        const qr =
            'https://flowmic.app/go/pair?endpoint=ws://192.0.2.5:41879&code=1234&channel=standalone';
        final e = PairEntry.parse(qr);
        expect(e.payload.toJson(), <String, Object?>{'qr_payload': qr});
        expect(e.endpoint, 'ws://192.0.2.5:41879');
      });

      test('the https query and the flowmic:// query parse to an IDENTICAL '
          'object once the scheme+host prefix is stripped', () {
        // Desktop: `buildHttpsQrPayload` percent-encodes `endpoint`
        // (`encodeURIComponent`); `buildQrPayload` emits it raw. Feeding both
        // sides the same unencoded query cannot tell "the parser decoded"
        // from "the parser never had to decode". The https fixture is the
        // literal shape the desktop emits.
        const String decodedEndpoint = 'ws://192.168.1.5:41879';
        const String encodedEndpoint = 'ws%3A%2F%2F192.168.1.5%3A41879';
        const String rest = 'code=4831&channel=saas&pcid=930582147';
        const String legacy = 'flowmic://pair?endpoint=$decodedEndpoint&$rest';
        const String https =
            'https://flowmic.app/go/pair?endpoint=$encodedEndpoint&$rest&v=1';
        expect(https, contains(encodedEndpoint),
            reason: 'the https fixture must carry a real percent-encoded endpoint');
        expect(https, isNot(contains(decodedEndpoint)),
            reason: 'an unencoded endpoint in the https fixture is the old hole');
        final PairEntry viaLegacy = PairEntry.parse(legacy);
        final PairEntry viaHttps = PairEntry.parse(https);
        expect(viaHttps.endpoint, decodedEndpoint);
        expect(viaLegacy.endpoint, decodedEndpoint);
        expect(viaHttps.endpoint, viaLegacy.endpoint);
        expect(viaHttps.fingerprint, viaLegacy.fingerprint);
        // The two payloads carry different `qr_payload` strings (each is the
        // verbatim link it was given — that is the point, not a bug), so the
        // object-identity claim is about everything a caller actually acts on:
        // the dial endpoint and the pin. Asserted separately from the raw
        // strings below.
        expect(viaLegacy.payload.qrPayload, legacy);
        expect(viaHttps.payload.qrPayload, https);
      });

      test('a QR without a 4-digit code is rejected (fail-loud), same as the '
          'old prefix', () {
        expect(
          () => PairEntry.parse('https://flowmic.app/go/pair?endpoint=ws://x&code=abc'),
          throwsFormatException,
        );
      });

      test('a malformed fp= is a refusal, same as the old prefix', () {
        expect(
          () => PairEntry.parse(
            'https://flowmic.app/go/pair?endpoint=ws://x&code=1234&fp=not-well-formed',
          ),
          throwsFormatException,
        );
      });

      // M-2 (desktop, 2026-09-08-web-client-mic-ui-design.md 5) — the desktop's
      // https link now carries `&lang=<ui locale>` so a phone WITHOUT this app
      // lands on the web mic client in the desktop's language. This app has its
      // own UI language and must ignore that key entirely.
      //
      // 🔴 THIS IS THE HALF THE DESKTOP CANNOT TEST. `pairing.test.ts` proves
      // what gets emitted; nothing in the TypeScript tree can prove what this
      // parser does with it, and a key that made the phone refuse a QR would
      // look, from the desktop side, exactly like a working link.
      test('M-2: an unknown extra query key (lang=) changes NOTHING on the '
          'phone — the link still classifies, still parses, still pairs', () {
        // The literal shape `buildHttpsQrPayload` emits: lang behind every
        // other key, still ahead of the trailing v=1.
        const String withLang =
            'https://flowmic.app/go/pair?endpoint=ws%3A%2F%2F192.168.1.5%3A41879'
            '&code=4831&channel=standalone&lang=zh-cn&v=1';
        const String withoutLang =
            'https://flowmic.app/go/pair?endpoint=ws%3A%2F%2F192.168.1.5%3A41879'
            '&code=4831&channel=standalone&v=1';

        // 1. the camera path: prefix-only, so an unknown key cannot make our
        //    own code look foreign.
        final ScanResult scan = classifyScan(withLang);
        expect(scan.verdict, ScanVerdict.pairLink);
        expect(scan.payload, withLang);
        expect(scan.isTerminal, isTrue);

        // 2. the App-Link path (a QR opened by the system camera lands here,
        //    which is the ONLY way the web fallback page is skipped).
        expect(classifyIncomingLink(Uri.parse(withLang)), IncomingLinkKind.pairing);

        // 3. the parser: `queryParameters` is a MAP, so a key it has never
        //    heard of is simply never read.
        final PairEntry e = PairEntry.parse(withLang);
        expect(e.endpoint, 'ws://192.168.1.5:41879');
        expect(e.fingerprint, isNull);
        // 🔴 THE PAYLOAD IS FORWARDED VERBATIM, `lang=` included: this app does
        // not rewrite the link, and the relay reads the code out of it with the
        // FIRST `code=(\d{4})` match. A locale tag carries no digits, and it
        // sits behind `code=` regardless.
        expect(e.payload.toJson(), <String, Object?>{'qr_payload': withLang});
        expect(RegExp(r'code=(\d{4})').firstMatch(withLang)?.group(1), '4831');
        expect(withLang.indexOf('&lang='), greaterThan(withLang.indexOf('&code=')));

        // 4. everything a caller acts on is IDENTICAL to the same link without
        //    the key — the point of tolerance is that the extra key is inert,
        //    not merely survivable.
        final PairEntry bare = PairEntry.parse(withoutLang);
        expect(e.endpoint, bare.endpoint);
        expect(e.fingerprint, bare.fingerprint);
      });

      test('M-2: tolerance is for UNKNOWN keys only — a known-but-malformed '
          'fp= is still refused when lang= rides along', () {
        // Otherwise this group would be pinning 「ignores what it does not
        // understand」 as 「ignores what it does not like」, and the pin the QR
        // publishes could be dropped by adding one query key.
        expect(
          () => PairEntry.parse(
            'https://flowmic.app/go/pair?endpoint=ws://x&code=1234'
            '&fp=not-well-formed&lang=en&v=1',
          ),
          throwsFormatException,
        );
      });

      test('an ARBITRARY https URL is NOT accepted as a pairing payload — only '
          'the flowmic.app host at the /go/pair path is', () {
        for (final String raw in <String>[
          'https://example.com/pair?endpoint=ws://x&code=1234',
          'https://evil.flowmic.app/pair?endpoint=ws://x&code=1234',
          'https://flowmic.app.evil.com/go/pair?endpoint=ws://x&code=1234',
          // A look-alike of flowmic.app is still a foreign host: the origin
          // that would receive the browser's Universal Link is not us.
          'https://not-flowmic.app/go/pair?endpoint=ws://x&code=1234',
          // 🔴 DOM-1 — `www.` IS A FOREIGN HOST HERE, and refusing it is the
          // product decision, not an oversight. iOS Universal Links do not
          // follow redirects, so only the apex is declared in
          // Runner.entitlements and in the Android intent-filter; a `www.` link
          // opens Safari on a phone that HAS the app. Accepting it in the parser
          // would make the phone's behaviour depend on which of the two ways it
          // was handed the link, which is worse than refusing both ways
          // consistently. The apex 301 at the edge is for humans.
          'https://www.flowmic.app/go/pair?endpoint=ws://x&code=1234',
          // 🔴 DOM-1 — THE HOST THIS PRODUCT USED TO PLAN ON. `go.flowmic.app`
          // has no DNS record and, per the owner's 2026-09-08 ruling, never
          // will. A desktop build from before that ruling prints this link; the
          // right answer is to refuse it so the user is told to update, not to
          // keep a second accepted origin alive forever.
          'https://go.flowmic.app/pair?endpoint=ws://x&code=1234',
          // Right host, the path as it was BEFORE the client moved under /go/.
          // Same argument: an old desktop's QR is refused, not silently taken.
          'https://flowmic.app/pair?endpoint=ws://x&code=1234',
        ]) {
          expect(() => PairEntry.parse(raw), throwsFormatException, reason: raw);
        }
      });
    });

    test('cloud instance → cloud_instance:true, no code', () {
      final e = PairEntry.cloud();
      expect(e.payload.toJson(), <String, Object?>{'cloud_instance': true});
    });
  });

  // R6 T-3a. These mirror FROZEN schemas (protocol-schemas-inject.ts); the
  // assertions below are what keeps the mirror honest.
  group('inject:request (InjectRequestSchema)', () {
    // Today's stt direct-send call site still omits `mode`, but 卡 P removed
    // the F-2361 superRefine that used to make that look like a wire rule —
    // `mode` on a non-manual source is legal (see the test below). This case
    // only pins omission-when-unset, not a prohibition.
    test('direct-send: source stt, both correlation keys, mode omitted when unset',
        () {
      final json = const InjectRequestPayload(
        text: '明天下午三点开会',
        source: InjectSource.stt,
        injectOrigin: InjectOrigin.live,
        requestId: 'u0-123',
        entryId: 'loc_mobile_u0-123',
      ).toJson();
      expect(json, <String, Object?>{
        'text': '明天下午三点开会',
        'source': 'stt',
        // 🔴 L8 (owner 2026-08-02) — ALWAYS written, both values, never omitted.
        // This exact-map assertion is the reason to say it here: with a 0.2.48+
        // phone stamping unconditionally, an ABSENT key on the PC can only mean
        // "stripped on the way" (a relay older than this round strips unknown keys), and
        // that is the whole diagnosis. If a future "save a few bytes" refactor omits
        // `live`, this line is what goes red.
        'inject_origin': 'live',
        'request_id': 'u0-123',
        'entry_id': 'loc_mobile_u0-123',
        // 卡 M: `source_text` is the ONE row-transit field toJson never omits —
        // an explicit wire `null` IS a meaning (「no original, this IS the
        // words」), distinct from the key being absent. A caller (this one
        // included) that does not set it gets that default, not a dropped key.
        'source_text': null,
      });
    });

    // F-2361 used to reserve `mode` for source:'manual' only; 卡 P removed that
    // superRefine (same round as the comment block below). Manual send still
    // supplies `mode` at the call site — the stale part was only the claim that
    // the schema still enforces the pairing.
    test('manual send: mode rides along when the caller supplies it', () {
      final json = const InjectRequestPayload(
        text: '手动发送的内容',
        source: InjectSource.manual,
        injectOrigin: InjectOrigin.live,
        requestId: 'm0-999',
        mode: FlowMode.organize,
      ).toJson();
      expect(json['source'], 'manual');
      expect(json['mode'], 'organize');
      expect(json.containsKey('entry_id'), isFalse);
    });

    test('empty correlation ids are omitted, not sent blank (NonEmpty)', () {
      final json = const InjectRequestPayload(
        text: 'x',
        source: InjectSource.manual,
        injectOrigin: InjectOrigin.live,
        requestId: '',
        entryId: '',
      ).toJson();
      expect(json.containsKey('request_id'), isFalse);
      expect(json.containsKey('entry_id'), isFalse);
    });

    // 卡 P (protocol-schemas-inject.ts, row-transit round) REMOVED the
    // F-2361 superRefine this test used to pin ("mode is reserved for
    // source:'manual'"): the server no longer records a row keyed on `mode`,
    // so the second answer that clause was defending against does not exist
    // any more. There is now NO cross-field rule between `mode` and `source` —
    // every combination is legal — so this test's old name and its
    // `throwsA(AssertionError)` expectation are both stale. Rather than delete
    // it silently (a future reader would have no way to know this pairing was
    // ever checked, or why it stopped being), it is re-pointed at what is
    // actually still true: the combination is now ACCEPTED, on the wire, as-is.
    test('mode + non-manual source is LEGAL as of 卡 P — the F-2361 restriction '
        'on this pairing is GONE, not silently broken', () {
      expect(
        () => const InjectRequestPayload(
          text: 'x',
          source: InjectSource.stt,
          injectOrigin: InjectOrigin.live,
          mode: FlowMode.translate,
        ),
        returnsNormally,
      );
      final Map<String, Object?> json = const InjectRequestPayload(
        text: 'x',
        source: InjectSource.stt,
        injectOrigin: InjectOrigin.live,
        mode: FlowMode.translate,
      ).toJson();
      expect(json['source'], 'stt');
      expect(json['mode'], 'translate',
          reason: 'toJson is no longer gated to source:manual either');
    });

    // The OTHER superRefine rule — image_b64/image_mime bound to source:image —
    // is UNCHANGED and still enforced client-side. Not re-tested here (it has
    // its own coverage in image_send_test.dart / image_send_downscale_test.dart
    // via the real ImageSendController path); named so a reader does not read
    // the test above and assume ALL client-side asserts on this DTO are gone.
  });

  group('control:key (ControlKeySchema)', () {
    test('the wire field is `kind`, and chord kinds serialise by enum name', () {
      expect(
        const ControlKeyPayload(ControlKeyKind.backspace).toJson(),
        <String, Object?>{'kind': 'backspace'},
      );
    });

    // ── REQ-12-13 — device_label (04 册 F-3115, additive optional) ──────────
    test('device_label is OMITTED when the phone has none, never sent as ""', () {
      // `NonEmpty` refuses an empty string at the server boundary, and a boundary
      // refusal is ANONYMOUS (the frame dies as a zod error naming no field) — on
      // an event that has no result frame, that is a key press that silently does
      // nothing. Absence is a real state: an older phone, or a label not yet read.
      expect(
        const ControlKeyPayload(ControlKeyKind.clear).toJson(),
        <String, Object?>{'kind': 'clear'},
      );
      expect(
        const ControlKeyPayload(ControlKeyKind.clear, deviceLabel: '').toJson(),
        <String, Object?>{'kind': 'clear'},
      );
      expect(
        const ControlKeyPayload(ControlKeyKind.clear, deviceLabel: 'Pixel 8-3f2a')
            .toJson(),
        <String, Object?>{'kind': 'clear', 'device_label': 'Pixel 8-3f2a'},
      );
    });

    test('🔴 the frame carries NO target_pc_id — the absence is the ruling', () {
      // 15 册 §2.0-e / 04 册 F-3115: no queue means nothing re-derives "who it is right now"
      // at drain time (the shape the 串号 red line guards), and no result frame
      // means a mismatched address could only be refused SILENTLY. Pinned so that
      // "casually filling in an address" has to argue with a test rather than quietly ship a
      // silent drop.
      expect(
        const ControlKeyPayload(ControlKeyKind.undo, deviceLabel: 'x').toJson().keys,
        <String>['kind', 'device_label'],
      );
    });

    test('the whitelist is the SIX chords plus the SIX punctuation kinds', () {
      expect(
        ControlKeyKind.values.map(controlKeyWireName).toList(),
        <String>[
          'enter', 'backspace', 'undo', 'clear', 'tab', 'space',
          'punct_comma', 'punct_question', 'punct_exclamation',
          'punct_enumeration', 'punct_colon', 'punct_period',
        ],
      );
    });

    test('punctuation kinds serialise SNAKE_CASE, not the camelCase enum name', () {
      // Dart's enum name is `punctPeriod`; the server's zod enum is
      // `punct_period`. Sending the enum name would be rejected at the server
      // boundary — silently, from the phone's point of view, because control:key
      // has no result frame. This assertion is the only thing standing between
      // that and a key that does nothing forever.
      expect(
        const ControlKeyPayload(ControlKeyKind.punctPeriod).toJson(),
        <String, Object?>{'kind': 'punct_period'},
      );
      for (final ControlKeyKind k in ControlKeyKind.values) {
        if (controlKeyGlyph(k) == null) continue;
        expect(controlKeyWireName(k), startsWith('punct_'), reason: k.name);
        expect(controlKeyWireName(k), isNot(k.name), reason: k.name);
      }
    });

    test('the glyph table matches the protocol SSOT and carries no wire payload', () {
      expect(
        <ControlKeyKind, String?>{
          for (final ControlKeyKind k in ControlKeyKind.values) k: controlKeyGlyph(k),
        },
        <ControlKeyKind, String?>{
          ControlKeyKind.enter: null,
          ControlKeyKind.backspace: null,
          ControlKeyKind.undo: null,
          ControlKeyKind.clear: null,
          ControlKeyKind.tab: null,
          ControlKeyKind.space: null,
          ControlKeyKind.punctComma: '，',
          ControlKeyKind.punctQuestion: '？',
          ControlKeyKind.punctExclamation: '！',
          ControlKeyKind.punctEnumeration: '、',
          ControlKeyKind.punctColon: '：',
          ControlKeyKind.punctPeriod: '。',
        },
      );
      // The character never rides the wire — only the kind does.
      expect(
        const ControlKeyPayload(ControlKeyKind.punctComma).toJson().values.join(),
        isNot(contains('，')),
      );
    });
  });

  group('compose:start (ComposeStartSchema §3.4)', () {
    test('exactly three tasks, and 润色 is the FROZEN `draft_polish` literal — '
        'never `polish`, never the enum name', () {
      expect(
        ComposeTask.values.map((ComposeTask t) => t.wire).toList(),
        <String>['draft_polish', 'organize', 'translate'],
      );
      expect(ComposeTask.draftPolish.wire, isNot(ComposeTask.draftPolish.name));
    });

    test('draft:true always rides along — omitting it would declare the Tier-1 '
        'auto-compose intent, which INJECTS (F-2137)', () {
      final Map<String, Object?> json = const ComposeStartPayload(
        task: ComposeTask.draftPolish,
        sourceText: '帮我润色',
        requestId: 'c0-1',
      ).toJson();
      expect(json, <String, Object?>{
        'task': 'draft_polish',
        'source_text': '帮我润色',
        'draft': true,
        'request_id': 'c0-1',
      });
    });

    test('target_lang is omitted unless explicitly given (the server defaults '
        'translate to en — the phone hardcodes no language pair)', () {
      expect(
        const ComposeStartPayload(
          task: ComposeTask.translate,
          sourceText: 'x',
          requestId: 'c1-1',
        ).toJson().containsKey('target_lang'),
        isFalse,
      );
      expect(
        const ComposeStartPayload(
          task: ComposeTask.translate,
          sourceText: 'x',
          requestId: 'c1-1',
          targetLang: 'ja',
        ).toJson()['target_lang'],
        'ja',
      );
    });

    test('GA-01: source_lang and entry_id ride along only when the caller has '
        'them (a buffer run has neither)', () {
      final Map<String, Object?> buffer = const ComposeStartPayload(
        task: ComposeTask.translate,
        sourceText: 'x',
        requestId: 'c1-1',
      ).toJson();
      expect(buffer.containsKey('source_lang'), isFalse,
          reason: 'typed text was never heard — do not guess a language');
      expect(buffer.containsKey('entry_id'), isFalse,
          reason: 'a buffer run has no timeline row');

      final Map<String, Object?> utterance = const ComposeStartPayload(
        task: ComposeTask.translate,
        sourceText: '你好',
        requestId: 'u0-1',
        sourceLang: 'zh',
        targetLang: 'en',
        entryId: 'loc-abc',
      ).toJson();
      expect(utterance['source_lang'], 'zh');
      expect(utterance['entry_id'], 'loc-abc');
      expect(utterance['draft'], true,
          reason: 'an utterance run still forbids server-side commit/inject');
      // Empty strings are omitted, never sent as blanks the server must guess at.
      expect(
        const ComposeStartPayload(
          task: ComposeTask.organize,
          sourceText: 'x',
          requestId: 'c1-2',
          sourceLang: '',
          entryId: '',
        ).toJson().keys,
        isNot(contains('source_lang')),
      );
    });
  });

  group('compose reply parsing (Chunk/Done/Error)', () {
    test('each variant parses its required field and the request_id echo', () {
      final AiComposeChunk chunk = AiComposeChunk.tryFromJson(
        <String, Object?>{'delta': '片段', 'request_id': 'c0-1'},
      )!;
      expect(chunk.delta, '片段');
      expect(chunk.requestId, 'c0-1');

      final AiComposeDone done = AiComposeDone.tryFromJson(
        <String, Object?>{'output_text': '结果', 'task': 'organize'},
      )!;
      expect(done.outputText, '结果');
      expect(done.task, 'organize');
      expect(done.requestId, isNull, reason: 'absent echo is null, not empty');

      final AiComposeError err = AiComposeError.tryFromJson(
        <String, Object?>{'code': 'LLM_TIMEOUT', 'message': 'no response'},
      )!;
      expect(err.code, 'LLM_TIMEOUT');
      expect(err.message, 'no response');
    });

    test('an off-contract frame parses to null rather than a half-built event',
        () {
      expect(AiComposeChunk.tryFromJson(const <String, Object?>{}), isNull);
      expect(AiComposeDone.tryFromJson(const <String, Object?>{}), isNull);
      expect(
        AiComposeError.tryFromJson(const <String, Object?>{'code': ''}),
        isNull,
      );
    });
  });
}
