// Part of state_machine.dart - why a press ended without its text.
//
// Moved out VERBATIM for the 800-line cap ([D-14]: a file at the cap is split
// before the next card touches it). Nothing else changed in the move.

part of 'state_machine.dart';

/// Why PROCESSING was closed WITHOUT a terminal stt:final (GA-03). The two
/// causes read differently to the user —「nothing came back」 vs 「the engine
/// said it broke」 — so they travel as distinct reasons rather than one blob.
enum SttStallReason {
  /// The local safety net fired: no terminal stt:final within processingTimeout.
  timeout,

  /// The server said the utterance is dead (stt:error with retryable:false).
  engineError,

  /// owner 2026-07-27: the terminal stt:final ARRIVED and carried no text.
  /// Nothing was wrong with the pipeline — the engine simply heard nothing — but
  /// the utterance still produced no row, and the old code returned silently
  /// (chat_utterance.dart) so the 「转录中」("transcribing") draft just
  /// vanished. To the user that
  /// is indistinguishable from a crash: they held the button, spoke, released,
  /// and the app said nothing at all. No silent failure applies to「什么都没听到」
  /// ("nothing was heard at all") too.
  emptyTranscript,

  /// owner 2026-07-27: the platform recorder accepted start(), reported no
  /// error, drove the whole recording UI — and delivered ZERO bytes. Measured on
  /// the tablet: red PTT bar, running timer, and `audio intake {"chunks":0}` on
  /// the server. This is NOT [emptyTranscript]: the engine never got the chance
  /// to hear anything, so telling the user to「靠近麦克风再说一次」("move closer
  /// to the mic and say it again") sends them to
  /// repeat themselves into a microphone that never opened.
  captureDead,
}

/// ENG-3 (fix-030) — the stall EVENT: the reason plus, for [SttStallReason
/// .engineError], the wire `code`/`message` the server's `stt:error` frame
/// carried.
///
/// WHY THIS EXISTS. On the P0 「LAN empty transcript」 runs the server sent an
/// honest, NAMED terminal `stt:error` (`STT_CONFIG_MISSING` — the sherpa addon
/// is not shipped in the 0.2.61 payload), and the phone rendered 「没有听到语音」
/// ("no speech was heard").
/// One of the two breaks was here: the stall stream carried a bare enum, so by
/// the time the banner layer asked 「which engine error?」 the answer had been
/// thrown away in `ptt_inbound.dart` (ENG cards, load-bearing fact #6). The
/// judging layer must HOLD the facts it judges on (R11) — so the event now
/// carries them.
///
/// `code`/`message` are non-null only when the stall came from a terminal
/// `stt:error`; a timeout / empty transcript / dead capture has no wire frame
/// to quote and inventing one would be the exact defect the other direction.
@immutable
class SttStall {
  /// Which wall was hit — same enum, same four values as before.
  final SttStallReason reason;

  /// The `stt:error` frame's `code`, verbatim off the wire (a protocol
  /// registry identifier such as `STT_CONFIG_MISSING`). Null when this stall
  /// was not produced by an `stt:error` frame.
  final String? code;

  /// The frame's `message` — the ENGINE'S own sentence (e.g. "sherpa-local
  /// open failed: Cannot find module 'sherpa-onnx-node'"). Kept verbatim for
  /// diagnostics; the banner renders the phone's own string table, never this.
  final String? message;

  /// WP-9 (2026-09-02) — the `stt:error` frame's additive `judged_account`
  /// field, verbatim off the wire (`'self'` | `'pc_owner'`). Only meaningful
  /// for `code == 'QUOTA_EXCEEDED'` (card QTA-2 checks two ledgers); null on
  /// every other code, and null on a server that predates this field — which
  /// [recording_strings.dart]'s `sttStallBannerMessage` reads as `'self'` (the
  /// pre-existing sentence), never as a third, unlabelled state.
  final String? judgedAccount;

  /// Card EMPTY-1 (2026-09-04) — the `stt:final` frame's additive `empty_reason`,
  /// verbatim off the wire. Only meaningful for
  /// [SttStallReason.emptyTranscript]: it is the SERVER'S answer to 「why did
  /// this final carry no text」, which the phone cannot work out for itself
  /// (bytes the feed gate accepted, and whether an engine already complained,
  /// are facts only the server holds — R11).
  ///
  /// Null on a server that predates the field, and null on every other stall
  /// reason — which `sttStallBannerMessage` reads as the pre-existing 「no
  /// speech was heard」 sentence, never as a third, unlabelled state.
  final String? emptyReason;

  /// Card G-2c (2026-09-11) — the ceiling that refused is the SITE DEMO's
  /// per-device grant rather than a monthly plan. Only meaningful for
  /// `code == 'QUOTA_EXCEEDED'`.
  ///
  /// 🔴 IT IS A PHONE-SIDE INFERENCE AND THE NAME OF THE FIELD MUST NOT HIDE
  /// THAT. Every other field on this class is a wire value quoted verbatim;
  /// this one is read off the LAST `billing:budget` frame (`mode == 'trial'`,
  /// which the relay emits only in the demo room) by `ptt_inbound.dart`,
  /// because the refusal frame physically cannot carry it: `judged_account` is
  /// a closed `'self' | 'pc_owner'` enum and widening it is a protocol change.
  ///
  /// `false` is 「not a demo grant, as far as this phone can tell」 — which is
  /// every ordinary pairing and every relay that never sent a budget frame —
  /// and it selects the pre-existing monthly sentence unchanged.
  final bool trialCeiling;

  /// FR-M1 — the leg that refused is the computer's own service (phone-side,
  /// `PttSession.serverChannel` at receipt). False when not measured.
  final bool engineOnComputer;

  /// NR-478 — the relay reported that a STRETCH of this utterance was not
  /// transcribed, and the utterance's own terminal final is still to come (it may
  /// be empty). The user is told at once and PROCESSING is NOT closed: closing it
  /// here let the next press open before this sentence had landed, and the sentence
  /// was then filed as 「record only」 and never reached the computer. Set by
  /// `ptt_inbound.dart` for the one code this is true of.
  final bool finalFollows;

  const SttStall(this.reason,
      {this.code, this.message, this.judgedAccount, this.emptyReason,
      this.trialCeiling = false, this.engineOnComputer = false,
      this.finalFollows = false});

  @override
  bool operator ==(Object other) =>
      other is SttStall &&
      other.reason == reason &&
      other.code == code &&
      other.message == message &&
      other.judgedAccount == judgedAccount &&
      other.emptyReason == emptyReason &&
      other.trialCeiling == trialCeiling &&
      other.engineOnComputer == engineOnComputer &&
      other.finalFollows == finalFollows;

  @override
  int get hashCode =>
      Object.hash(reason, code, message, judgedAccount, emptyReason,
          trialCeiling, engineOnComputer, finalFollows);

  @override
  String toString() =>
      'SttStall(${reason.name}${code == null ? '' : ', code=$code'})';
}
