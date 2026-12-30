// Card RC-1a - THE JOURNAL LEG OF THE RECOVERY QUEUE.
//
// SPEC-REF:
//   docs/strategy/2026-08-27-project-status-log.md#audio-durability-audit-draft
//     A6 (extend BackfillRunner, do NOT build a second recovery system),
//     A6-2 (a partial result means the WHOLE range again, never a splice),
//     A6-3 (the order: row -> read back -> manifest fsync -> delete),
//     A5-3 (the three preconditions), A7-3 (the three server tiers),
//     P1-3 (bounded streaming and FOUR separate timeouts)
//   docs/decisions/2026-09-06-owner-audio-durability-rulings-o9-o10-cleanup-threshold.md
//   apps/mobile/lib/src/session/backfill_runner.dart - the owner of this object
//
// WHAT THIS IS, AND WHAT IT IS NOT
//
// It is the SECOND SOURCE of the one recovery mechanism. `BackfillRunner` still
// owns the single-flight latch, the live-press priority and the progress value;
// this class answers one question for it - 「what does the per-recording journal
// owe, and what happens to it」 - and it is reached only when the spill is
// running the journal face (`retainFromFirstFrame`). With the flag off, which
// is every build shipped today, `BackfillRunner` never constructs it and the
// legacy segment leg runs byte-for-byte as before.
//
// 🔴 IT IS NOT A SECOND QUEUE. It does not own a latch, does not schedule
// itself, and cannot be swept concurrently with the legacy leg: its only entry
// point is called from inside the runner's own pass.

import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';

import '../audio/article_replay.dart';
import '../audio/recovery_attempt_ledger.dart' show RecoveryAttemptLedger;
import '../audio/pcm_frame_level.dart';
import '../audio/recording_account.dart';
import '../audio/retained_audio_journal.dart';
import '../audio/retained_audio_spill.dart';
import '../diag/diag_log.dart';
import '../ptt/ptt_session.dart';
import '../settings/phone_prefs_payload.dart';
import '../signaling/state_machine.dart';
import '../signaling/wire_payloads.dart' show FlowMode;
import '../stt/segment_buffer.dart' show SegmentSettlement;
import '../stt/stt_stream.dart';
import '../timeline/article.dart' show pcmBytesToMs;
import '../timeline/timeline_entry.dart';
import '../timeline/timeline_store.dart';
import '../timeline/timeline_verified_reads.dart' show TimelineReleaseClaim;
import '../timeline/timeline_write_gate.dart';
import 'article_replay_target.dart';
import 'kept_words_retranscribe.dart';
import 'recovery_backoff.dart';
import 'recovery_gate.dart';
import 'recovery_identity.dart';
import 'pending_recovery.dart';
import 'recording_words.dart' show recordingMayHaveWords;
import 'pending_recovery_store.dart' show PendingRecoveryStore;
import 'recovery_leg_policy.dart';
import 'recovery_settle.dart';
import 'recovery_relevant_projection.dart';
import 'recording_route.dart';
import 'route_engine_watch.dart';

export 'recovery_leg_policy.dart';

part 'recovery_leg_internals.dart';
part 'recovery_leg_wire.dart';
part 'recovery_leg_attempt.dart';

part 'recovery_leg_settle.dart';
part 'recovery_leg_kept_words.dart'; // NR-137
part 'recovery_leg_noted_rows.dart'; // NR-362
part 'recovery_leg_rows.dart'; // NR-137 round 5
part 'recovery_leg_silence.dart'; // KL-1
part 'recovery_leg_engine.dart'; // KL-3

/// The journal-sourced recovery. One instance per [BackfillRunner].
class RecoveryJournalLeg {
  RecoveryJournalLeg({
    required PttSession session,
    required TimelineStore timeline,
    required RetainedAudioSpill spill,
    PhonePrefsSource? phonePrefs,
    LegacyServerVerifier legacyVerifier = const DenyAllLegacyServerVerifier(),
    RecoveryTimeouts timeouts = const RecoveryTimeouts(),
    int readBlockBytes = kRecoveryReadBlockBytes,
    Duration blockCadence = const Duration(milliseconds: 20),
    JournalFileSystem fs = const IoJournalFileSystem(),
    int Function()? clock,
    String Function()? newId,
    bool Function()? metered,
    Future<void> Function(Duration)? sleep,
  })  : _session = session,
        _timeline = timeline,
        _spill = spill,
        _phonePrefs = phonePrefs,
        _legacyVerifier = legacyVerifier,
        _timeouts = timeouts,
        _readBlockBytes = readBlockBytes,
        _blockCadence = blockCadence,
        _fs = fs,
        _clock = clock ?? (() => DateTime.now().millisecondsSinceEpoch),
        _newId = newId ?? _defaultId,
        // 🔴 DEFAULTS TO METERED. A7-3 requires `recovery.idempotent_operation`
        // where an account can be charged; guessing 「standalone」 would drop
        // that requirement on the one deployment where getting it wrong costs
        // the user money.
        _metered = metered ?? (() => true),
        _sleep = sleep ?? Future<void>.delayed;

  final PttSession _session;
  final TimelineStore _timeline;
  final RetainedAudioSpill _spill;
  final PhonePrefsSource? _phonePrefs;
  final LegacyServerVerifier _legacyVerifier;
  final RecoveryTimeouts _timeouts;
  final int _readBlockBytes;
  final Duration _blockCadence;
  final JournalFileSystem _fs;

  /// Card FX-4 — the recording whose PCM `_finish` decided may go, held until
  /// the handle that is still open on that file has been closed.
  ///
  /// 🔴 IT IS A FIELD RATHER THAN A CALL AT THE DECISION POINT BECAUSE WINDOWS
  /// REFUSES TO DELETE AN OPEN FILE, and this leg's journal handle is open on
  /// the PCM for the whole of `_finish` (the `finally` below is what closes
  /// it). MEASURED while writing this card: the delete threw a sharing
  /// violation, the catch swallowed it as designed, and the bytes stayed —
  /// i.e. exactly the behaviour FX-4 exists to remove, with a line of code
  /// that looked like it removed it. The live path has the same ordering for
  /// the same reason: it deletes after its own `finally` closes the handle.
  String? _releaseAfterClose;

  /// NR-137 round 3 — the last kept-words attempt could not make its result
  /// durable (`_finishKeptWords`); `runOne` answers `failed` for it.
  bool _keptWordsPressFailed = false;
  final int Function() _clock;
  final String Function() _newId;
  final bool Function() _metered;
  final Future<void> Function(Duration) _sleep;

  static int _idCounter = 0;

  static String _defaultId() =>
      '${DateTime.now().microsecondsSinceEpoch.toRadixString(36)}'
      '-${(_idCounter++).toRadixString(36)}';

  /// One pass. Returns what it found; refuses on its own when the tier, the
  /// link or a live press says not now.
  // Same capability verdict used by the wire gate; no copied capability rules.
  RecoveryTier get currentTier => evaluateRecoveryGate(
    caps: _session.reconnect.serverCapabilities,
    metered: _metered(), verifier: _legacyVerifier,
  ).tier;

  /// Re-tally outstanding journal debt without sending any wire traffic.
  Future<RecoveryLegOutcome> tallyOnly() async =>
      _tally(currentTier, await _scanCandidates(), stopEarly: false);

  Future<RecoveryLegOutcome> run({
    required String fallbackSourceLang,
    Future<void> Function(RecoveryLegOutcome)? onScanned,
  }) async {
    final RecoveryGateVerdict verdict = evaluateRecoveryGate(
      caps: _session.reconnect.serverCapabilities,
      metered: _metered(),
      verifier: _legacyVerifier,
    );
    // 🔴 NO SERVER HAS ANSWERED YET - THE PASS ENDS, AND WRITES NOTHING.
    //
    // Not a scan, not a state, not a sentence. MEASURED 2026-09-06 (drill D-2):
    // this pass used to run 1.3 s BEFORE the ack that carries `capabilities`,
    // read tier C out of "we have not asked anybody", and PERSIST
    // `awaiting_server_capability` onto every recording - after which the
    // screen told the user their server could not recover audio safely, about a
    // server advertising all three bits, for as long as they looked at it. The
    // trigger edge moved with this change (chat_outbox_host.dart: the sweep now
    // hangs off `DeliveryLinkUp`, which is by construction after an ack), and
    // this guard is what keeps the outcome honest if it ever fires early again.
    final List<_Candidate> candidates = await _scanCandidates();
    // NR-105: expose debt before the first slow attempt, not only after it.
    await onScanned?.call(_tally(verdict.tier, candidates, stopEarly: false));
    if (verdict.tier == RecoveryTier.undetermined) {
      diag('audio.recovery.capability_undetermined', <String, Object?>{
        ...verdict.toDiag(),
        'recordings': candidates.length,
      });
      // ⚠️ IT STILL TALLIES. The scan is a read; what this pass may not do
      // is WRITE a verdict or open a session. Returning zeros instead would
      // take the retained-audio banner down while the audio is still owed a
      // transcription - a second false statement in place of the first one.
      return _tally(RecoveryTier.undetermined, candidates, stopEarly: false);
    }
    if (candidates.isEmpty) {
      return RecoveryLegOutcome(
        tier: verdict.tier,
        pendingBytes: 0,
        needsManual: 0,
        settledUnverified: 0,
        stopEarly: false,
      );
    }
    if (!verdict.tier.mayStart) {
      // A7-3 tier C. Not one `audio:start`, and the state is PERSISTED so the
      // next launch does not have to rediscover it and the face can say so.
      diag('audio.recovery.awaiting_capability', <String, Object?>{
        ...verdict.toDiag(),
        'recordings': candidates.length,
      });
      for (final _Candidate c in candidates) {
        // Card LK-2 — 🔴 ONLY ONTO A RECORDING THAT IS ACTUALLY OWED ONE.
        // `awaiting_server_capability` renders as 「this server version cannot
        // recover audio safely」, which is a true sentence about the server and
        // a false one about a recording whose words are already in the
        // timeline. Stamping it over a terminal settle also DESTROYS the only
        // record of what happened — the state is the thing card RC-1b routes
        // its sentence on.
        if (RecoveryQueueState.isTerminalSettle(c.status.state)) continue;
        // RC-3 — the same reason: stamping over a shortfall would lose it, and
        // the re-judge below would then turn it into an automatic retry.
        if (c.status.state == RecoveryQueueState.shortfall) continue;
        await _persistState(c, RecoveryQueueState.awaitingServerCapability);
      }
      return _tally(verdict.tier, candidates, stopEarly: false);
    }
    // A recording carrying a tier-C verdict from an EARLIER pass is re-judged
    // now that a server has answered: the persisted state outlives the process
    // (that is why it is written at all), so nothing else would ever clear it
    // and the screen would keep the old sentence against a server that can.
    // A no-op for every recording not in that state (`_persistState` returns
    // early when the state already matches).
    for (final _Candidate c in candidates) {
      if (c.status.state == RecoveryQueueState.awaitingServerCapability) {
        await _persistState(c, RecoveryQueueState.pending);
      }
    }
    bool stop = false;
    int heldForAccount = 0;
    int heldForRoute = 0;
    for (final _Candidate c in candidates) {
      // Card RC-S — BEFORE the budget, so a held recording spends nothing.
      if (_heldForAnotherAccount(c)) {
        heldForAccount += 1;
        continue;
      }
      // D-MKT-22 — same place, same reason (recording_route.dart).
      if (_heldForRoute(c)) {
        heldForRoute += 1;
        continue;
      }
      if (!c.status.mayAutoAttemptAt(_clock())) continue;
      final _StepOutcome step =
          await _attemptRanges(c, verdict, fallbackSourceLang);
      // A recording the user deleted mid-sweep is not a reason to stop: the
      // debt it represented is gone, and the next candidate is still owed one.
      // Revalidation deferral also leaves the next candidate free to run.
      if (step == _StepOutcome.recordingGone ||
          step == _StepOutcome.revalidationDeferred) {
        continue;
      }
      if (step != _StepOutcome.completed) {
        stop = true;
        break;
      }
    }
    if (heldForAccount > 0) {
      diag('audio.recovery.held_other_account', <String, Object?>{
        'recordings': heldForAccount,
      });
    }
    if (heldForRoute > 0) {
      diag('audio.recovery.held_route', <String, Object?>{
        'recordings': heldForRoute,
      });
    }
    return _tally(verdict.tier, await _scanCandidates(), stopEarly: stop);
  }

  /// Card RC-R — how many earlier attempts at [jobId] of [kind] the relay
  /// refused as `AUDIO_OP_BINDING_CONFLICT`, read from the manifest's own
  /// attempt history (`failureCode` is written by the settle's failure branch).
  /// Zero on every healthy recording; see [deriveOperationId] for why a
  /// refused operation must not be sent again.
  static int _bindingConflictsOf(
      _Candidate c, String jobId, RecoveryAttemptKind kind) {
    int n = 0;
    for (final JournalAttempt a in c.manifest.attempts) {
      if (a.jobId == jobId &&
          a.kind == kind.wire &&
          a.failureCode == kAudioOpBindingConflictCode) {
        n += 1;
      }
    }
    return n;
  }

  /// Card RC-S (ruling 4, 2026-09-24) — 🔴 A RECORDING MADE UNDER ANOTHER
  /// ACCOUNT IS NOT FED BACK UNDER THIS ONE.
  ///
  /// The relay bills a recovery session to the socket's account and
  /// transcribes it for that account; neither side could see whose audio it
  /// was (root-cause §2.3, measured: h's recording ran and was billed under g).
  /// Held means: no `audio:start`, no attempt recorded, no failure counted and
  /// no backoff written — the recording keeps its queue state, stays in every
  /// tally, and it runs on the first pass after its own account signs in
  /// again. A manifest with no account ([RecordingOwner.unknown]) runs as
  /// before. The pending-recovery list asks the same function
  /// (`PendingRecoveryStore`), so the line it shows and this refusal cannot
  /// disagree.
  bool _heldForAnotherAccount(_Candidate c) =>
      recordingOwnerOf(c.manifest.configSnapshot,
          _spill.recordingAccount.currentDigest()) ==
      RecordingOwner.other;

  /// D-MKT-22 — 🔴 THE AUTOMATIC ROUTE FEEDS A RECORDING ONLY ALONG THE ROUTE
  /// IT WAS RECORDED ON, and not after its engine refused for want of a setup
  /// (recording_route.dart says why each). Held the way RC-S holds: nothing
  /// sent, nothing counted. Asked for AUTOMATIC attempts only — a user's press
  /// ([runOne]) is consent to the route that is up now.
  bool _heldForRoute(_Candidate c) =>
      recordingRouteHoldOf(c.manifest,
              channel: _session.serverChannel.value,
              pcMachineUid: _session.pcMachineUid,
              engineNow: _engineNow) != // KL-3
          RecordingRouteHold.none ||
      routeUnknownNow(c.manifest, _session.serverChannel.value);

  /// NR-137 — can a re-transcription of [c]'s kept words replace them? The
  /// same two halves the pending list asks (`PendingRecoveryStore._addJournal`).
  Future<bool> _keptWordsReplaceable(_Candidate c) async {
    if (!manifestAllowsKeptWordsRetranscribe(c.manifest)) return false;
    final String article = RetainedAudioSpill.sessionKeyOf(c.scan.recordingId);
    return (await replaceableArticles(_timeline, <String>{article}))
        .contains(article);
  }

  /// Card RC-1b (audit A6 R-2, owner ruling O-9) - ONE recording, because the
  /// user asked for it.
  ///
  /// IT IS NOT A SECOND QUEUE AND NOT A SECOND POLICY. It reuses the same
  /// gate, the same candidate scan, the same attempt body and the same settle
  /// rules; the only two things it does differently are both required by the
  /// ruling:
  ///   - it does NOT consult [RecoveryJobStatus.mayAutoAttemptAt] - that
  ///     predicate answers "may the AUTOMATIC route try", and a user whose
  ///     automatic budget is spent is precisely the person this entry point
  ///     exists for;
  ///   - the attempt is stamped [RecoveryAttemptKind.userRetranscribe], which
  ///     is what keeps it off the automatic budget (`RecoveryJobStatus
  ///     .fromManifest` counts `auto_retry` failures only) and what tells the
  ///     server this is a deliberate re-transcription.
  ///
  /// SINGLE-FLIGHT IS STILL THE RUNNER'S. This method is only ever entered
  /// from inside `BackfillRunner.retranscribe`, which queues it behind whatever
  /// sweep is running - two `audio:start` frames on one socket is the
  /// corruption the runner's header describes, and a user's button press is not
  /// an exception to it.
  Future<PendingRetryOutcome> runOne({
    required String recordingId,
    required String fallbackSourceLang,
  }) async {
    final RecoveryGateVerdict verdict = evaluateRecoveryGate(
      caps: _session.reconnect.serverCapabilities,
      metered: _metered(),
      verifier: _legacyVerifier,
    );
    if (!verdict.tier.mayStart) {
      diag('audio.recovery.user_retry_refused', <String, Object?>{
        ...verdict.toDiag(),
        'recording_id': recordingId,
      });
      // 🔴 TWO REFUSALS, TWO SENTENCES. `refusedServer` says "this server
      // cannot do it safely", which is a claim about a server - and under
      // [RecoveryTier.undetermined] no server has spoken, so it would be a
      // claim about nobody. What IS true then is the plain one: nothing got
      // through and the audio is still here.
      return verdict.tier.isVerdict
          ? PendingRetryOutcome.refusedServer
          : PendingRetryOutcome.failed;
    }
    _Candidate? found;
    for (final _Candidate c in await _scanCandidates()) {
      if (c.scan.recordingId == recordingId) found = c;
    }
    // Gone, cancelled, settled or unreadable: `_scanCandidates` is the one
    // place that decides what may be fed back, and a user press does not
    // widen it. Owner ruling O-5 in particular - a cancelled recording is
    // never fed back, by anybody.
    if (found == null) return PendingRetryOutcome.unavailable;
    // Card RC-S — a user's press does not widen it either. The list withholds
    // the button for such a recording (`PendingRecoveryItem.actions`), so this
    // is the race arm: the account changed between the draw and the press.
    if (_heldForAnotherAccount(found)) {
      diag('audio.recovery.user_retry_other_account', <String, Object?>{
        'recording_id': recordingId,
      });
      return PendingRetryOutcome.unavailable;
    }
    // NR-137 — words the user already has: `_attempt` feeds the whole
    // recording once, in place or as a new note (recovery_leg_kept_words.dart).
    // ⚠️ 更正（round 3, review B1/B2）: round 2 reopened the unproven stretches
    // here and fed them one by one — one operation per stretch, and a later
    // stretch lost the kept-words rules. Nothing is reopened now.
    _keptWordsPressFailed = false;
    final _StepOutcome step = await _attemptRanges(
      found,
      verdict,
      fallbackSourceLang,
      kind: RecoveryAttemptKind.userRetranscribe,
    );
    return switch (step) {
      // NR-137 round 3 (review B4) — a kept-words press whose result could
      // not be made durable says so, rather than 「tried again」.
      _StepOutcome.completed => _keptWordsPressFailed
          ? PendingRetryOutcome.failed
          : PendingRetryOutcome.done,
      _StepOutcome.refusedByGate => PendingRetryOutcome.refusedBusy,
      // Card WB-6 — the other half of `refusedBusy`. The screen withholds the
      // button when there is no link, so this arm is the race (the link went
      // down between the draw and the press), not the ordinary road.
      _StepOutcome.refusedNoLink => PendingRetryOutcome.refusedNoLink,
      _StepOutcome.linkLost ||
      _StepOutcome.revalidate || // Consumed by _attemptRanges.
      _StepOutcome.revalidationDeferred => PendingRetryOutcome.failed,
      // Deleted underneath the press. The screen re-reads its list either way
      // and the card is gone; `unavailable` is the arm that says 「nothing to
      // drive and nothing went wrong」 and renders no sentence.
      _StepOutcome.recordingGone => PendingRetryOutcome.unavailable,
    };
  }

  RecoveryLegOutcome _tally(
    RecoveryTier? tier,
    List<_Candidate> candidates, {
    required bool stopEarly,
  }) {
    int bytes = 0;
    int outage = 0;
    int manual = 0;
    int unverified = 0;
    final Map<String, SessionDebtBytes> bySession = <String, SessionDebtBytes>{};
    for (final _Candidate c in candidates) {
      switch (c.status.state) {
        case RecoveryQueueState.needsManual:
        case RecoveryQueueState.shortfall: // RC-3 — user action only
          manual += 1;
        case RecoveryQueueState.settledUnverified:
          unverified += 1;
      }
      if (c.status.state != RecoveryQueueState.settled) {
        final int held = _heldBytesOf(c);
        bytes += held;
        // Card LK-3 — 🔴 THE INTERRUPT REASON IS THE ONLY THING THAT KNOWS
        // WHETHER THE LINK WAS DOWN. The banner used to infer an outage from
        // 「something is owed」, which is true of a paused recording and of a
        // press whose receipt never came.
        // Card RC-3 — an owed tail IS an outage (the link or the engine was
        // down when the recording ended); without this its page line read
        // 「not confirmed yet」, a sentence about a receipt.
        final bool fromOutage =
            c.manifest.interruptReason == JournalInterrupt.linkLoss ||
                c.manifest.transcribedPrefixBytes != null;
        if (fromOutage) {
          outage += held;
        }
        // Card RC-G — the same two numbers per piece, so a page can print its
        // own debt rather than the phone's (see the field's doc).
        //
        // 🔴 RC-G follow-up (MAIN, 2026-09-24) — ONLY AUDIO WHOSE WORDS ARE
        // MISSING. The article page says 「… still being transcribed」; a
        // terminal settle (`settled_unverified`: the text covers the range and
        // only the receipt is missing; `transcribed_unverified`: the server
        // cannot issue one) owes no words, and counting it put 「尚有 <whole
        // length> 的录音等待转写确认」 on a piece whose every word is on the page
        // (measured: a clean 10 s recording against a tier-C relay). Those
        // bytes still count in [bytes] above — the pending-recovery screen
        // lists them and that is where they are handled.
        if (!RecoveryQueueState.isTerminalSettle(c.status.state)) {
          final String key =
              RetainedAudioSpill.sessionKeyOf(c.scan.recordingId);
          final SessionDebtBytes was = bySession[key] ??
              const SessionDebtBytes(pendingBytes: 0, outageBytes: 0);
          final item = PendingRecoveryStore.itemOf(
            cancelled: c.scan.cancelled,
            manifest: c.manifest,
            tier: tier,
            durationMs: pcmBytesToMs(held),
            currentAccount: _spill.recordingAccount.currentDigest(),
            channel: _session.serverChannel.value,
            pcMachineUid: _session.pcMachineUid,
            engineNow: _engineNow,
          );
          bySession[key] = SessionDebtBytes(
            recoveryItem: was.waitingAuto ? was.recoveryItem : item,
            waitingAuto:
                was.waitingAuto ||
                (c.status.waitingAuto &&
                tier != RecoveryTier.awaitingServerCapability &&
                !_heldForAnotherAccount(c) &&
                !_heldForRoute(c)),
            pendingBytes: was.pendingBytes + held,
            outageBytes: was.outageBytes + (fromOutage ? held : 0),
          );
        }
      }
    }
    return RecoveryLegOutcome(
      tier: tier,
      pendingBytes: bytes,
      outagePendingBytes: outage,
      bySession: bySession,
      needsManual: manual,
      settledUnverified: unverified,
      stopEarly: stopEarly,
    );
  }

  /// Bytes one candidate still holds for recovery, summed over its ranges.
  ///
  /// ⚠️ 更正（RC-K merge, 2026-09-24）: originally 「the manifest on this base
  /// carries ONE owed range per recording (`_Candidate.range`). When RC-K turns
  /// it into a list, sum that list here」. RC-K has landed: the manifest's
  /// `owedRanges` is a list, and the sum over every stretch still owed (each
  /// measured against the bytes on disk) already has one author,
  /// `_Owed.of` in `retained_audio_journal_scan.dart`, exposed as
  /// [RecordingScan.recoverableBytes]. This reads that sum instead of adding
  /// a second one; `_Candidate.range` is only the NEXT stretch to feed and
  /// would under-count a recording that owes two. Every total in [_tally],
  /// including RC-G's per-piece split, still reads through this one function
  /// (pinned by `article_backfill_per_article_test.dart`, 「RC-K merge」 case).
  static int _heldBytesOf(_Candidate c) => c.scan.recoverableBytes;

  /// Everything on disk this leg is allowed to touch.
  ///
  /// 🔴 THE EXCLUSIONS ARE THE INTERESTING PART, and every one of them is
  /// somebody's ruling rather than a tidy-up:
  ///   · `cancelled` - owner ruling O-5. The user swiped it away; it is kept
  ///     and never fed back;
  ///   · `quarantined` / `manifestMissing` - audit A3-8 / O-7. A manifest we
  ///     cannot read is not a licence to invent a recordingId for the bytes;
  ///   · `formatMismatch` - A3-2a. Refuse, keep, never transcode;
  ///   · the recording being written RIGHT NOW - that is live audio, not a debt;
  ///   · an empty `verifiedRecoverableRange` - there is nothing to feed.
  Future<List<_Candidate>> _scanCandidates({String? recordingId}) async {
    final String dir = _spill.store.dirPath;
    final String? live = _spill.currentRecordingId;
    final List<RecordingScan> scans = await RetainedAudioJournalScan.scan(
      dirPath: dir,
      recordingId: recordingId,
      fs: _fs,
      clock: _clock,
      // Card RF-2 - this scan runs BEFORE the leg dials, so a delete pressed
      // while a retry is starting lands here far more often than in the
      // writes further down. Same registry the journal handle consults.
      deleted: _spill.deletedRecordings,
      hasWords: (RecordingManifest m) => recordingMayHaveWords(_timeline, m),
    );
    final List<_Candidate> out = <_Candidate>[];
    for (final RecordingScan s in scans) {
      final RecordingManifest? m = s.manifest;
      if (m == null || s.quarantined || s.manifestMissing) continue;
      if (s.formatMismatch || s.cancelled || m.settled) continue;
      // Card LK-1 — a recording that transcribed against a receiptless server
      // is FINISHED. Its bytes are waiting for the TTL sweep, not for this
      // leg: feeding it back would re-transcribe (and re-bill) words the user
      // already has, and — before this line — the tier-C branch below stamped
      // `awaiting_server_capability` over its state, which is how every
      // ordinary press ended up on the pending screen (observed 2026-09-07).
      if (RecoveryQueueState.normalise(m.recoveryState) ==
          RecoveryQueueState.transcribedUnverified) {
        continue;
      }
      if (s.recordingId == live) continue;
      // 🔴 SD-2 — A RECORDING BEING SETTLED LIVE IS NOT AN ORPHAN, AND NEITHER
      // OF THE TWO FACTS ABOVE CAN SEE THAT. The live settle runs on the
      // terminal final, which lands after `AudioCapture.stop()` closed the
      // journal: for the length of that gap `live` is ALREADY null and the
      // manifest STILL says `settled:false`. A CR-5 edge-2 sweep fires on
      // exactly that transition (`chat_outbox_host.onFsmChangeRouted`, 「a
      // recording just ended」), so this is the ordinary interleaving rather
      // than a rare race, and what it buys the user is a SECOND transcription
      // of one press — billed twice, two rows.
      // ⚠️ A HOLD, NOT AN EXCLUSION: the flag expires, so a crash between the
      // stamp and the settle costs one bounded delay instead of a recording
      // nothing ever offers to recover (`RecordingScan.liveSettlePending`).
      if (s.liveSettlePending) continue;
      if (s.verifiedRecoverableRange.isEmpty) continue;
      out.add(_Candidate(
        scan: s,
        manifest: m,
        status: RecoveryJobStatus.fromManifest(m),
      ));
    }
    return out;
  }

  /// Card RC-K — one recording, one attempt PER OWED STRETCH, oldest first.
  ///
  /// An attempt feeds one stretch ([_Candidate.range] is the first still owed).
  /// When `_finish` concluded a stretch that was not the last one it marks it
  /// done and leaves the recording `pending`, so the rescan below offers the
  /// next stretch and it is fed at once, at its own place. Anything else — a
  /// failure, a shortfall, the last stretch — ends here exactly as before.
  Future<_StepOutcome> _attemptRanges(
    _Candidate first,
    RecoveryGateVerdict verdict,
    String fallbackSourceLang, {
    RecoveryAttemptKind kind = RecoveryAttemptKind.autoRetry,
  }) async {
    _Candidate c = first;
    // Per recording, per sweep (including all its owed stretches). Re-reading
    // facts must not monopolise the runner when another writer keeps moving
    // them. The next sweep gets a fresh allowance; no queue state is changed.
    int restarts = 0;
    while (true) {
      final _StepOutcome step =
          await _attempt(c, verdict, fallbackSourceLang, kind: kind);
      if (step == _StepOutcome.revalidate) {
        if (restarts >= 3) {
          diag('audio.recovery.revalidation_deferred', <String, Object?>{
            'recording_id': c.scan.recordingId,
            'reason': 'recovery_projection_keeps_changing',
            'restarts': restarts,
          });
          return _StepOutcome.revalidationDeferred;
        }
        restarts += 1;
        continue; // _attempt starts by reading the current candidate.
      }
      // NR-137 round 3 (review B1/B2) — a kept-words press is ONE attempt
      // over the whole recording: there is no next stretch to feed.
      if (step != _StepOutcome.completed ||
          c.scan.owedStretches <= 1 ||
          (kind == RecoveryAttemptKind.userRetranscribe &&
              PendingRecoveryStore.redoesKeptWords(
                  manifest: first.manifest, kind: kind))) {
        return step;
      }
      _Candidate? next;
      for (final _Candidate n in await _scanCandidates()) {
        if (n.scan.recordingId == c.scan.recordingId) next = n;
      }
      // Moved on ⇔ the stretch just fed is no longer the one owed next.
      if (next == null ||
          next.range.start == c.range.start ||
          next.status.state != RecoveryQueueState.pending) {
        return step;
      }
      c = next;
    }
  }


}
