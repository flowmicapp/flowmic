// SPEC-REF:
//   docs/rebuild/08-MOBILE-SPEC.md §3 (Interim assembly / SegmentBuffer: same
//     segment_idx REPLACES within slot, new idx APPENDS, finalized slots lock
//     against late/replayed interims; CJK-aware joiner)
//
// Per-PTT accumulator that respects the STT engine's segment semantics:
//   - Same segment_idx interims REPLACE within that slot (offline 2-pass
//     correction overwrites the online estimate cleanly).
//   - Different segment_idx values APPEND across slots (whole utterance grows).
//   - A slot marked finalized (is_segment=true) drops late interims for that idx
//     (guards reconnect-replay storms re-emitting a locked segment).
//   - Joiner is CJK-aware: '\n' after 。！？, '' after ，；、：or CJK↔CJK,
//     ' ' when crossing into Latin words.
//     Book 08 §3 correction (2026-10-14): the space follows the PC's typing
//     rule (delivery_spacing.rs) — see `seamTakesSpace`; the one point where this
//     file is no longer byte-identical to the legacy port below.
//
// Ported from legacy stt/segment_buffer.dart (behaviour byte-identical).

/// SD-1 — true when [s] holds at least one letter, CJK character or digit.
///
/// 🔴 THE PREDICATE IS 「IS THERE CONTENT」, NOT 「IS THIS PUNCTUATION」. A
/// denylist of punctuation marks would have to be complete across nine scripts
/// to be correct, and an incomplete one fails in the bad direction — a mark
/// nobody listed becomes a timeline row and a keystroke on the user's PC.
/// `\p{L}` covers every script's letters (CJK included: Han characters are
/// `Lo`); `\p{N}` covers digits. Punctuation, symbols, whitespace and emoji are
/// none of those, and none of them is something a person said.
///
/// Deliberately NOT `trim().isNotEmpty` — that is the test this defect passed.
final RegExp _sttContentChar = RegExp(r'[\p{L}\p{N}]', unicode: true);

bool sttTextHasContent(String s) => _sttContentChar.hasMatch(s);

/// One utterance's settled result. Kept alive across [SegmentBuffer.clear] so
/// a persistence barrier cannot accidentally read the next press's rows.
class SegmentSettlement {
  final List<String> _rowIds = <String>[];

  List<String> get rowIds => List<String>.unmodifiable(_rowIds);
}

class SegmentBuffer {
  SegmentSettlement _settlement = SegmentSettlement();
  SegmentSettlement get settlement => _settlement;
  final Map<int, String> _texts = <int, String>{};
  final Set<int> _finalized = <int>{};

  /// Per-slot engine-reported duration, written once when the slot's server
  /// final lands. Kept HERE and not in the controller for the reason [clear]
  /// documents: one owner, one reset.
  ///
  /// ── 🔴 REG-D1 — WHY A SUM AND NOT `f.duration_ms` ────────────────────────
  /// `24b75cc` (N1-B1) made `duration_ms` answer ONE question on both exits:
  /// 「这一段有多长」("how long is this segment"). Before it, the TERMINAL final's number was the whole
  /// session, so the row could just copy it. After it, copying the terminal
  /// final gives the row its LAST SEGMENT ONLY — a 10-minute recording whose
  /// user released 2 s after a rollover reports 2 s. The row's number has to be
  /// assembled here for exactly the same reason its TEXT does (see [joined]):
  /// after a rollover the earlier spans exist nowhere else.
  final Map<int, int> _durations = <int, int>{};

  /// Highest `segment_idx` that has already been turned into a timeline row.
  /// −1 ⇒ nothing settled yet in this utterance.
  ///
  /// ── 🔴 N1-B2 / J5 — WHY THE WATERMARK LIVES IN THE BUFFER ────────────────
  /// It is reset by [clear], and [clear] already has FOUR callers spread across
  /// two layers (`ptt_session.pttDown` / `.pttCancel`,
  /// `ptt_capture_pump._onCaptureFault`, `chat_notices.clearBufferRouted`).
  /// A watermark kept next to the settlement code instead would need the same
  /// four resets, three of which are in files the settlement code does not own,
  /// and a MISSED one does not fail loudly: the next utterance's first segments
  /// would sit below the stale watermark and be silently swallowed — content
  /// loss, the reddest of the red lines. Keying it off the same `clear()` that
  /// already owns the slot map makes the reset structural rather than
  /// remembered.
  int _settledThrough = -1;

  /// Card CR-9 — how many segments the SERVER has finalised in this sitting.
  ///
  /// 🔴 IT COUNTS FINALISED SLOTS, NOT SLOTS. An interim arrives for a segment
  /// that is still being spoken, and 「已成 N 段」 ("N segments done") is a claim
  /// about ones that are finished — so a count of `_texts` would be one too many
  /// for most of every sitting, and would tick up and back down as the engine
  /// retracted an interim.
  ///
  /// ⚠️ Boundaries come from the server's own judgement (engine-confirmed
  /// sentence punctuation / a ≥600 ms real pause / the close), which is what
  /// lets the in-progress face call them 「natural」 segments without inventing
  /// anything. The 30-second rollover swaps engine legs and does NOT cut a
  /// sentence — that was fixed on 2026-08-15.
  int get finalizedCount => _finalized.length;

  void clear() {
    _settlement = SegmentSettlement();
    _texts.clear();
    _finalized.clear();
    _durations.clear();
    _settledThrough = -1;
  }

  /// Write [text] into slot [idx].
  ///   - finalized=true with empty text and non-empty prior → KEEP prior + lock
  ///     (the orchestrator's empty fallback on flushFinal timeout must NOT wipe
  ///     accumulated online text) — UNLESS [emptyIsVerdict], see below.
  ///   - finalized=true with non-empty text → the server's final REPLACES the
  ///     slot, then locks. See the block below for why replace and not merge.
  ///   - interim: same-idx REPLACES wholesale (server emits cumulative text);
  ///     ignore an empty update or a shorter retraction the prior contains.
  /// Once [finalized] the slot is locked against further [put]. Returns true iff
  /// the buffer actually changed.
  ///
  /// ── 🔴 W2.5 / FB-6: WHY A FINAL REPLACES ITS SLOT ──────────────────────────
  /// Ruling (裁定):
  /// docs/decisions/2026-08-06-server-final-is-authoritative-over-phone-joined.md
  /// (read its in-place-correction (原地更正) block — the authority holds PER `segment_idx`, not over
  /// the whole terminal transcript).
  ///
  /// This slot's interims and this slot's final describe the SAME SPAN: the
  /// orchestrator stamps every interim with the segment index it is currently
  /// on, and closes that same index with the final. Two versions of one span is
  /// a REVISION relationship, and the authoritative version replaces — merging
  /// them would DUPLICATE the span, not protect it.
  ///
  /// Which one is authoritative is not a guess: normalisation, the dictionary,
  /// punctuation and the optional AI polish all run on the SERVER. What arrives
  /// here as `finalized` is the processed text; what accumulated in this slot is
  /// the raw interim stream.
  ///
  /// This used to be `_mergeOverlap(prior, text)`, a rule that ended in
  /// `next.length > accum.length ? next : accum`. FB-6 asks the server to REMOVE
  /// filler, so a correctly processed final is SHORTER by construction ⇒ the raw
  /// interims won every single time and the entire server-side processing chain
  /// was invisible to the user. Measured on the unmodified source, through the
  /// real wire (`test/server_final_authority_test.dart`):
  ///   interims 「嗯 我 我觉得这个方案可以」("um, I, I think this plan works") +
  ///     final 「我觉得这个方案可行」("I think this plan is feasible")
  ///     → 「嗯 我 我觉得这个方案可以」   (the whole processed final discarded)
  ///   interims 「呃 那个 我们明天上午开会」("uh, um, we have a meeting tomorrow
  ///     morning") + final 「我们明天上午开会」("we have a meeting tomorrow
  ///     morning")
  ///     → 「呃 那个 我们明天上午开会」   (filler read back to the user)
  ///
  /// ⚠️ CROSS-SEGMENT ASSEMBLY IS STILL THIS DEVICE'S JOB and is NOT touched by
  /// this rule: different `segment_idx` values are DISJOINT spans, they live in
  /// different slots, and [joined] concatenates them. The terminal final carries
  /// only the LAST segment (the orchestrator resets its accumulators and
  /// increments the index at every rollover), so preferring it over [joined] at
  /// the utterance level would delete every earlier segment. Same span ⇒
  /// replace; different spans ⇒ never drop either. Today's defect on both ends
  /// of this product was one arbiter answering both questions.
  ///
  /// ⚠️ volume 15「手机是这句话的所有者」("the phone is the owner of this
  /// sentence") IS NOT IN CONFLICT WITH THIS. Ownership says
  /// WHICH DEVICE IS RESPONSIBLE FOR THE RECORD — this phone stores the row,
  /// renders it, exports it and deletes it, and no server keeps a copy. It does
  /// NOT say who COMPUTES the text. Adopting the server's processed transcript
  /// is the owner exercising ownership, not surrendering it. (Written out
  /// because the ruling (裁定) asks for it in so many words: the two readings were
  /// conflated once already.)
  ///
  /// [durationMs] is the engine's reading for THIS slot and is only carried by a
  /// final (`finalized: true`). It is recorded under the SAME lock as the text —
  /// a replayed final for an already-closed slot changes neither — so
  /// [durationFrom] inherits [put]'s idempotency instead of asking for a second
  /// 「have I seen this index」 answer (this repo's #1 defect shape).
  ///
  /// ── 🔴 SD-1 (a) — A PUNCTUATION-ONLY INTERIM IS NOT TEXT ──────────────────────
  /// MEASURED 2026-09-06 (device drill B-7, a 3 s press in a quiet room, tablet
  /// TB335ZC against a standalone relay; frames in
  /// `.local/session-2026-09-06-durability-drill/pc-events.jsonl` lines 10/14):
  ///   stt:interim {"text":".","segment_idx":0}
  ///   stt:final   {"text":"","segment_idx":0,"is_segment":false,
  ///                "empty_reason":"heard_no_words"}
  /// and then `inject:request {"text":"."}` — a full stop delivered into the
  /// user's focused window, with a timeline row minted for it. The server's own
  /// verdict for that recording was 「the engine heard no words」; the "." came
  /// out of SenseVoice's live preview decoder, which punctuates as a function of
  /// the span (`apps/server-core/src/stt/engines/sherpa-local.ts`, the
  /// `interimShape` declaration) and so emits terminal punctuation for a span
  /// that contains nothing.
  ///
  /// An interim carrying no letter, no CJK character and no digit is therefore
  /// refused at the door: it is not a shorter version of the words, it is the
  /// absence of them. Every consumer downstream ([joined], the live view, row
  /// minting) reads this map, so refusing it HERE is what makes 「there is no
  /// content」 one answer instead of one answer per reader.
  ///
  /// ⚠️ IT COSTS NOTHING WHEN REAL SPEECH FOLLOWS. Interims are CUMULATIVE and
  /// same-idx REPLACES wholesale, so the next interim carrying a word lands
  /// whole; nothing was accumulated that this refusal could lose.
  /// ⚠️ FINALS ARE NOT FILTERED. A final is the server's processed transcript
  /// and the FB-6 authority rule above owns that slot; a punctuation-only FINAL
  /// would be a different defect with a different owner, and dropping it quietly
  /// here would hide it.
  ///
  /// ── 🔴 SD-1 (b) — [emptyIsVerdict]: AN EMPTY FINAL THAT MEANS 「NO WORDS」 ──
  /// The KEEP-prior rule above exists for the flush-cap fallback, where the
  /// empty string is OUR placeholder and the interims are the only transcript
  /// there is (`apps/server-core/src/stt/flush-final.ts`). It must NOT cover the
  /// other empty final: the one the server stamps `empty_reason` on, which per
  /// `apps/server-core/src/stt/empty-final-cause.ts` is emitted ONLY when no
  /// `stt:error` explained the emptiness AND no final of the whole recording
  /// carried words. That stamp is a positive statement about this span, and a
  /// stale interim may not out-rank it.
  ///
  /// 🔴 THE CALLER PASSES THE FACT, NOT THE INFERENCE. `ptt_inbound.dart` sets
  /// this from `empty_reason` being present on a TERMINAL final; this file never
  /// guesses 「an empty final probably means silence」, because for the flush-cap
  /// shape that guess is false and would delete the user's words.
  /// ⚠️ SAME `segment_idx` ONLY, which is what keeps FB-6 intact: earlier
  /// soft-segment slots exist nowhere but this device and are not touched here.
  bool put({
    required int idx,
    required String text,
    bool finalized = false,
    int? durationMs,
    bool emptyIsVerdict = false,
  }) {
    if (_finalized.contains(idx)) return false;
    if (finalized && durationMs != null && durationMs > 0) {
      _durations[idx] = durationMs;
    }
    final String prior = _texts[idx] ?? '';
    if (finalized) {
      if (text.isEmpty && prior.isNotEmpty && !emptyIsVerdict) {
        _finalized.add(idx);
        return false;
      }
      _texts[idx] = text;
      _finalized.add(idx);
      return true;
    }
    if (!sttTextHasContent(text)) return false;
    if (prior.isEmpty) {
      _texts[idx] = text;
      return true;
    }
    if (text == prior) return false;
    if (prior.startsWith(text)) return false;
    _texts[idx] = text;
    return true;
  }

  // `_mergeOverlap` was here — the finalized-only arbiter whose last line was
  // `next.length > accum.length ? next : accum`. DELETED rather than repaired
  // (W2.5 / FB-6): its only caller was the `finalized` branch of [put], which
  // now replaces, and its 「keep whichever string is longer」 tie-break IS the
  // defect — ruling option 丙 (the third option), which systematically overrules every successful
  // server-side cleanup. Leaving it behind unused would be worse than useless:
  // an unreferenced capability is this repo's #1 historical bug class, and the
  // next person to need 「merge two texts」 would find a rule that drops one of
  // them. If a genuine merge is ever needed again, the losslessly-correct one to
  // copy is the server's `foldConfirmedWithDraft`
  // (apps/server-core/src/stt/text-merge.ts): containment replaces, disjoint
  // concatenates, nothing is ever discarded.

  // `_overlapMinChars` (= 2) and `_overlapLen` were here — the cross-segment
  // seam trimmer. BOTH DELETED (W5a / W2.5-H); see [joined]'s doc for why the
  // whole mechanism went rather than the number. Left behind unused they would
  // be worse than useless: an unreferenced capability is this repo's #1
  // historical bug class, and the next person to need 「how much do these two
  // segments overlap」 would find a helper whose only past caller used it to
  // delete speech. If a genuine merge is ever needed here, the losslessly
  // correct one to copy is the server's `foldConfirmedWithDraft`
  // (apps/server-core/src/stt/text-merge.ts): containment replaces, disjoint
  // concatenates, nothing is ever discarded.

  /// Joined view in segment_idx order — THE WHOLE UTTERANCE. Empty iff no slot
  /// has text.
  ///
  /// Different `segment_idx` values are DISJOINT spans, so this CONCATENATES
  /// every non-empty slot in index order and drops nothing, ever. It is also the
  /// only place the whole utterance exists: the terminal `stt:final` carries just
  /// the LAST segment, so this assembly is what makes a recording longer than the
  /// soft-segment window survive.
  ///
  /// ── 🔴 W5a / W2.5-H — THE SEAM TRIMMER IS GONE, NOT RETUNED ────────────────
  /// This used to trim a suffix/prefix overlap at the seam between two adjacent
  /// segments whenever the shared run reached a floor of 2 characters. That rule
  /// DELETED REAL SPEECH, measured four times on this source (the four rows are
  /// pinned in `test/segment_buffer_test.dart`, group 「W2.5-H」, and were first
  /// measured by the previous window — ledger
  /// docs/archive/strategy/2026-08-06-w25-closing-the-two-red-lines-ledger.md §4.3
  /// in-place-correction block (原地更正块):
  ///   「这个方案我觉得可以」("I think this plan works")+「可以的话我们下周开始。」
  ///     ("if that works, we'll start next week.") → 「可以」("works") gone
  ///   「我们先看第一个问题」("let's look at the first problem first")+「问题不大
  ///     我来处理」("no big problem, I'll handle it") → 「问题」("problem") gone
  ///   「这件事我们下周再说」("let's talk about this next week")+「再说」("talk
  ///     about it later") → the whole 2nd segment gone
  ///   「我们明天开会」("we have a meeting tomorrow")+「开会」("meeting")+「地点在
  ///     三楼」("location is on the 3rd floor") → the whole MIDDLE segment gone
  /// Every one of those results still reads as fluent Chinese, so nothing
  /// downstream could notice. The production shape makes the collision LIKELY,
  /// not exotic: `final-text-pipeline.ts` applies
  /// `ensureTerminalPunctuation: !ctx.isSegment`, so a soft-segment final ends on
  /// a BARE CONTENT CHARACTER — the most collision-prone ending there is.
  ///
  /// WHY THE NUMBER WAS NOT THE FIX. The floor could not tell a real overlap
  /// from a real repetition, and NO number can, because this layer holds two
  /// strings and nothing else — no sequence numbers, no timestamps, no audio
  /// offsets. Raising it to 3 or 4 would only make the deletion rarer and just
  /// as silent, and there is no measurement anywhere in this repo that would
  /// justify picking the new number: the 2 was copied from the server's
  /// `OVERLAP_MIN_CHARS` together with a justification (「a real overlap only
  /// comes from rollover replay, which restates MANY characters」) that the
  /// previous window corrected to FALSE right here in this file — while leaving
  /// the original standing verbatim in the file it named as the source. Trading
  /// one unexamined constant for another unexamined constant is the same mistake
  /// at a different scale.
  ///
  /// 🔴 THE TRADE-OFF, STATED PLAINLY (owner's rule: 丢字是一票否决 / "losing
  /// characters is an automatic veto"). Where a
  /// true overlap and a true repetition are indistinguishable — which here is
  /// ALWAYS — KEEP THE CONTENT. Losing a word the user said is strictly worse
  /// than showing a word twice: a duplicate is visible, the user can delete it,
  /// and we can measure it (`verify/eval` judge `no_duplication`); a deleted word
  /// leaves nothing behind to notice and is unrecoverable. 「开会」("meeting")
  /// twice IS
  /// legitimate speech.
  ///
  /// 🔴 THE ROOT MISTAKE, RECORDED SO IT IS NOT REPEATED. The previous window
  /// applied a DEDUP/OVERLAP rule to two segments that do not intersect at all —
  /// and the symmetry that exposes it (same span ⇒ revision ⇒ replace; different
  /// spans ⇒ disjoint ⇒ never drop either) is the criterion that same window
  /// established, four paragraphs above this one, for [put]. It was applied to
  /// [put] and not to [joined].
  ///
  /// ⚠️ WHAT NOW HAPPENS TO A GENUINE ROLLOVER-SEAM OVERLAP — the case the
  /// trimmer was built for. Read from the server【读码】("[read-from-code]"), greppable anchors all in
  /// apps/server-core/src/stt/orchestrator-core.ts: `rolloverSegment` captures the
  /// PRE-flush boundary (`const finalizedSeq = this.lastEngineFedSeq`), and after
  /// spawning the next engine calls `replayBufferTail(true)`, whose gate is
  /// `if (gateUnfed && chunk.seq <= this.lastEngineFedSeq) continue;`. So a
  /// rollover re-feeds ONLY the chunks that arrived DURING the flush round-trip,
  /// which its own comment (F-2152) asserts 「aren't in segment N's final」. IF
  /// that assertion holds the overlap is ZERO and removing the trimmer changes
  /// nothing. It is a RACE, not a design: `pushChunk` keeps feeding the OLD
  /// engine while `await this.flushAndEmitFinal(...)` is in flight, so the old
  /// engine's final MAY include that seam audio after all, and the flush timeout
  /// is `DEFAULT_ENGINE_FLUSH_TIMEOUT_MS = 3_000`, i.e. the race window is up to
  /// three seconds of speech. When it fires the user now sees those characters
  /// TWICE instead of losing them — the visible error, deliberately chosen.
  /// ⚠️ HOW OFTEN IT FIRES IS UNKNOWN AND CANNOT BE DETERMINED FROM THIS SIDE:
  /// nothing that reaches the phone says whether a seam was re-transcribed. The
  /// structurally correct fix is on the server, which is the only place that
  /// knows `finalizedSeq` — either guarantee F-2152, or DECLARE the seam width
  /// on the wire so this assembly can trim on a fact instead of on a string
  /// coincidence. REPORTED as an open account (W2.5-H) rather than smuggled in
  /// here — `packages/protocol` and `apps/server-core` belong to another window.
  ///
  /// 🔴 In-place correction (原地更正) (W2.5 / FB-6, 2026-08-06, this machine
  /// (本机) dev-pc-a【读码实证】/ "[verified by reading the code]"). This
  /// doc used to say the seam exists because 「orchestrator soft-segment rollover
  /// re-emits the last 5 s under a new idx」. THAT IS FALSE, and it was the
  /// stated reason for trimming at all. The five seconds are
  /// `DEFAULT_REPLAY_WINDOW_MS` and belong to the RECONNECT ladder's
  /// `replayBufferTail()` (no argument ⇒ `gateUnfed` false ⇒ the full window),
  /// which replays into the SAME segment index, i.e. it produces overlapping
  /// interims WITHIN a slot, not across slots. Original text kept in the
  /// previous sentence, not deleted (原文保留在上一句里，不删): it
  /// recorded a real past belief, and the correction is what it got wrong.
  String get joined => joinedFrom(0);

  /// [joined] restricted to slots at or after [minIdx] — the assembly of the
  /// spans that have NOT been settled into a row yet (N1-B2). Same rule as
  /// [joined]: concatenate in index order, drop nothing.
  String joinedFrom(int minIdx) {
    if (_texts.isEmpty) return '';
    final List<int> keys = _texts.keys.where((int k) => k >= minIdx).toList()
      ..sort();
    String out = '';
    for (int i = 0; i < keys.length; i++) {
      final String segText = _texts[keys[i]] ?? '';
      if (segText.isEmpty) continue;
      if (out.isEmpty) {
        out = segText;
        continue;
      }
      // No trimming, no containment check, no length comparison: a different
      // `segment_idx` is a different span, and a different span is never a
      // duplicate of what came before it.
      out = out + _joinerBetween(out, segText) + segText;
    }
    return out;
  }

  bool get isEmpty => _texts.isEmpty;
  Iterable<int> get finalizedSlots => _finalized;

  /// Slots that still belong to the LIVE view (not yet on a row) and actually
  /// carry text, lowest index first — the exact key sequence [joinedFrom]
  /// folds over for `minIdx == nextUnsettledIdx`.
  ///
  /// Read-only, and deliberately derived rather than stored: `utterance_view
  /// .dart` needs to know WHERE inside that fold the finalised prefix ends so
  /// the two halves can be coloured, and a second copy of the slot list is how
  /// the fold and the colouring would come to disagree about which characters
  /// exist.
  List<int> get liveSlots {
    final List<int> keys =
        _texts.keys
            .where(
              (int k) => k >= nextUnsettledIdx && (_texts[k] ?? '').isNotEmpty,
            )
            .toList()
          ..sort();
    return keys;
  }

  /// The text in one slot ('' when the slot is empty or absent).
  String textAt(int idx) => _texts[idx] ?? '';

  // ── N1-B2 settlement bookkeeping ───────────────────────────────────────────

  /// The lowest `segment_idx` that has not been settled yet.
  int get nextUnsettledIdx => _settledThrough + 1;

  /// The spans that have not been settled into a row yet, assembled.
  String get unsettledJoined => joinedFrom(nextUnsettledIdx);

  /// Σ of the engine-reported durations of the slots in `[minIdx, maxIdx]` that
  /// actually reported one. 0 ⇒ nothing in range reported a duration, which is
  /// the caller's cue to write NULL on the row rather than a fabricated 0
  /// (`entry_metrics.dart`: 「absence, not 0」).
  ///
  /// Bounded at BOTH ends on purpose: an out-of-order final could bank a slot
  /// beyond the span being settled, and a row must not claim time it does not
  /// cover.
  int durationBetween(int minIdx, int maxIdx) {
    int sum = 0;
    _durations.forEach((int k, int ms) {
      if (k >= minIdx && k <= maxIdx) sum += ms;
    });
    return sum;
  }

  /// Record that everything up to and including [idx] now lives on a row.
  ///
  /// 🔴 MONOTONIC BY CONSTRUCTION. This is the ONE thing standing between a
  /// replayed final and a second row carrying the same words (J5), so it must
  /// never move backwards: a reconnect-replay storm re-emits OLD indices, and
  /// accepting one would re-open spans that are already on screen.
  void markSettled(int idx, {String? rowId}) {
    if (rowId != null) settlement._rowIds.add(rowId);
    if (idx > _settledThrough) _settledThrough = idx;
  }

  /// Visible for unit tests so joiner-choice cases can be pinned without the
  /// whole session FSM.
  static String joinerBetween(String left, String right) =>
      _joinerBetween(left, right);

  // ── Row-seam rule (book 08 §3 correction, 2026-10-14, card POL-3 review) ──
  // The REFERENCE is what the PC types: apps/desktop/src-tauri/src/inject/
  // delivery_spacing.rs `should_append_delivery_space`. This is its char-class
  // core plus two display-only rules ('\n' after 。！？; no second space before
  // a row that starts with whitespace). Four copies must agree (Rust, this, the PC
  // capsule apps/desktop/src/capsule/utterance-view.ts, the relay
  // apps/server-core/src/engine/stt-seam-join.ts); all four suites read
  // verify/fixtures/seam-join-cases.json. Its INJECT_TEXT_MAX_CHARS guard is about
  // one injected payload and is not taken. The two tables were generated from
  // that file's `is_no_space_script` / `is_unspaced_script_or_cjk_form`.
  static const List<List<int>> _noSpaceScript = <List<int>>[
    <int>[0x2E80, 0x2FDF], <int>[0x3005, 0x3005], <int>[0x3007, 0x3007], <int>[0x3021, 0x3029],
    <int>[0x3038, 0x303B], <int>[0x3400, 0x4DBF], <int>[0x4E00, 0x9FFF], <int>[0xF900, 0xFAFF],
    <int>[0x20000, 0x323AF], <int>[0x3040, 0x309F], <int>[0x1B001, 0x1B11F], <int>[0x30A0, 0x30FF],
    <int>[0x31F0, 0x31FF], <int>[0xFF66, 0xFF9F], <int>[0x1B000, 0x1B000], <int>[0x1B120, 0x1B16F],
    <int>[0x3100, 0x312F], <int>[0x31A0, 0x31BF], <int>[0xA000, 0xA4CF], <int>[0x17000, 0x18AFF],
    <int>[0x18D00, 0x18D8F], <int>[0xE00, 0xE7F], <int>[0xE80, 0xEFF], <int>[0x1780, 0x17FF],
    <int>[0x19E0, 0x19FF], <int>[0x1000, 0x109F], <int>[0xA9E0, 0xA9FF], <int>[0xAA60, 0xAA7F],
    // NR-265: fullwidth digits and Latin letters.
    <int>[0xFF10, 0xFF19], <int>[0xFF21, 0xFF3A], <int>[0xFF41, 0xFF5A],
  ];

  static const List<List<int>> _unspacedScriptOrCjkForm = <List<int>>[
    <int>[0xE00, 0xEFF], <int>[0xF00, 0xFFF], <int>[0x1000, 0x109F], <int>[0x1780, 0x17FF],
    <int>[0x1950, 0x19FF], <int>[0x1A20, 0x1AAF], <int>[0x2E80, 0x2EFF], <int>[0x2F00, 0x2FDF],
    <int>[0x3000, 0x30FF], <int>[0x31C0, 0x31FF], <int>[0x32D0, 0x3357], <int>[0x3400, 0x4DBF],
    <int>[0x4E00, 0x9FFF], <int>[0xA9E0, 0xA9FF], <int>[0xAA60, 0xAA7F], <int>[0xAA80, 0xAADF],
    <int>[0xF900, 0xFAFF], <int>[0xFE10, 0xFE1F], <int>[0xFE30, 0xFE4F], <int>[0xFE50, 0xFE6F],
    <int>[0xFF01, 0xFF9F], <int>[0xFFE0, 0xFFEE], <int>[0x116D0, 0x116E3], <int>[0x16FE2, 0x16FE3],
    <int>[0x16FF0, 0x16FF6], <int>[0x1AFF0, 0x1AFFF], <int>[0x1B000, 0x1B16F],
    <int>[0x1E6C0, 0x1E6FF], <int>[0x1F200, 0x1F200], <int>[0x20000, 0x2A6DF],
    <int>[0x2A700, 0x2B81D], <int>[0x2B820, 0x2CEAD], <int>[0x2CEB0, 0x2EBE0],
    <int>[0x2EBF0, 0x2EE5D], <int>[0x2F800, 0x2FA1D], <int>[0x30000, 0x3134A],
    <int>[0x31350, 0x33479],
  ];

  static final RegExp _letterOrNumber = RegExp(r'^[\p{L}\p{N}]$', unicode: true);
  static final RegExp _whiteSpace = RegExp(r'^\p{White_Space}$', unicode: true);

  static bool _inRanges(int cp, List<List<int>> ranges) {
    for (final List<int> r in ranges) {
      if (cp >= r[0] && cp <= r[1]) return true;
    }
    return false;
  }

  /// The reference's answer for [left]: would the PC type a space after it?
  ///
  /// Scans backwards from the end (no copy of [left]): the live view calls this
  /// on the growing joined text at every seam.
  static bool seamTakesSpace(String left) {
    if (left.isEmpty) return false;
    final int last = left.runes.last;
    if (_whiteSpace.hasMatch(String.fromCharCode(last))) return false;
    int end = left.length;
    while (end > 0) {
      int cp = left.codeUnitAt(end - 1);
      int start = end - 1;
      if (cp >= 0xDC00 && cp <= 0xDFFF && end >= 2) {
        final int hi = left.codeUnitAt(end - 2);
        if (hi >= 0xD800 && hi <= 0xDBFF) {
          cp = ((hi - 0xD800) << 10) + (cp - 0xDC00) + 0x10000;
          start = end - 2;
        }
      }
      if (_letterOrNumber.hasMatch(String.fromCharCode(cp))) {
        return !_inRanges(cp, _noSpaceScript);
      }
      end = start;
    }
    return !_inRanges(last, _unspacedScriptOrCjkForm);
  }

  static String _joinerBetween(String left, String right) {
    if (left.isEmpty || right.isEmpty) return '';
    final int last = left.runes.last;
    if (last == 0x3002 || last == 0xFF01 || last == 0xFF1F) return '\n';
    if (_whiteSpace.hasMatch(String.fromCharCode(right.runes.first))) return '';
    return seamTakesSpace(left) ? ' ' : '';
  }
}
