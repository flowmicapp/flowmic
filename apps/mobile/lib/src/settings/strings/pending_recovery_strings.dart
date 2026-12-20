// AppStrings copy-catalogue shard: card RC-1b, the pending-recovery screen.
//
// SPEC-REF:
//   docs/decisions/2026-09-06-owner-audio-durability-rulings-o9-o10-cleanup-
//     threshold.md  (O-3, O-5, O-8, O-9)
//   docs/strategy/2026-08-27-project-status-log.md#audio-durability-audit-draft
//     §A8-1 P2-10 (the copy branches on what is actually possible),
//     §A6 R-2, §A7-3
//   docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §2.0-b
//
// ── FIVE SENTENCES, AND WHY NOT ONE ─────────────────────────────────────────
//
// §A8-1 P2-10 is explicit: the recovery copy must branch by REAL CAPABILITY and
// must not 「写一句话糊三种状态」 (write one sentence to smear over three
// states). The five below are five different facts with five different next
// moves — wait / press the button / nothing, the words are already yours /
// nothing, this server cannot / nothing, you threw it away. Any merge answers
// two questions with one answer, which is this repo's headline bug shape.
//
// 🔴 WHAT NONE OF THEM MAY SAY, and each prohibition has a ruling behind it:
//   · 「needs manual sending」 / anything about the PC — owner ruling O-8 says
//     there is no send entry, and §A8-1 P2-10 ② forbids naming an action that
//     does not exist. Not one sentence here mentions a computer.
//   · 「it will take about …」 — nothing on this device knows how fast the
//     engine is (`articleBackfillPending` carries the same prohibition).
//   · a promise that the retry will work. [pendingRecoveryRetryNow] is an
//     invitation to try, and [pendingRecoveryRetryFailed] exists precisely
//     because the try can fail.
//   · an identifier, an error code, a tier letter or an attempt count — owner
//     2026-08-22: nothing internal reaches the screen. That is why
//     「the automatic attempts have stopped」 carries no number: the ceiling is
//     an owner ruling (five), not something the user chose or can change.
//
// 🔴 「等待转写」 ("waiting to be transcribed") IS ONLY ALLOWED BECAUSE IT IS
// REDEEMED. Book 15 §2.0-b bans naming a wait that no mechanism honours — the
// word was retired once, for exactly that reason, and came back when a
// persistent queue arrived. Here the queue is `RecoveryJournalLeg` and the
// promise is the manifest's own backoff schedule; the moment that runs out the
// sentence CHANGES to [pendingRecoveryStateNeedsManual], which stops promising
// and offers the button instead. The two sentences are the mechanism made
// visible, not two shades of the same one.

part of '../app_strings.dart';

mixin PendingRecoveryStrings on AppStringsLeaves {
  /// The screen's title, and the row that opens it. Deliberately the SAME
  /// sentence: a list entry and the page it leads to naming the same thing
  /// differently makes the user check whether they arrived somewhere else.
  String get pendingRecoveryTitle => _lfPendingRecoveryTitle;

  /// Card WB-6 — the same screen when NOTHING on it is waiting for anything.
  ///
  /// 🔴 IT IS NOT A SECOND NAME FOR THE SAME THING, IT IS THE HONEST ONE FOR A
  /// DIFFERENT SCREENFUL. A list of cancelled, settled or already-tried-and-
  /// empty recordings is audio we are keeping, not audio anything is going to
  /// be done with, and Book 15 §2.0-b allows 「waiting」 only where a mechanism
  /// redeems it. The door on the light-record screen switches on the same
  /// predicate ([PendingRecoveryItem.awaitingTranscription]), so the row and
  /// the page it opens are never two different claims.
  String get pendingRecoveryTitleKept => _lfPendingRecoveryTitleKept;

  /// The door, when something IS owed an attempt. 「$n」 is how many of those
  /// there are — NOT how many rows the page has, because the number is here to
  /// size the promise and the other rows are not part of it.
  ///
  /// ⚠️ IT COUNTS RECORDINGS, NOT MINUTES OR MEGABYTES. Neither of the other
  /// two would tell the person anything they could act on, and the card's own
  /// duration line already carries the length of each one.
  String pendingRecoveryEntryWaiting(int n) =>
      _lfPendingRecoveryEntryWaiting(n);

  /// The door, when nothing is. Same noun as [pendingRecoveryTitleKept], so
  /// arriving does not feel like arriving somewhere else.
  String pendingRecoveryEntryKept(int n) => _lfPendingRecoveryEntryKept(n);

  /// The screen with nothing on it.
  ///
  /// Reachable: the last card can be deleted, or a recovery can land, while the
  /// page is open. It says 「nothing is waiting」 rather than 「no recordings」 —
  /// the phone may well hold recordings, and this page is not the place that
  /// would know.
  String get pendingRecoveryEmpty => _lfPendingRecoveryEmpty;

  /// The queue owes this one an attempt and will make it.
  String get pendingRecoveryStateWaiting => _lfPendingRecoveryStateWaiting;

  /// Owner ruling O-9: the automatic budget is spent.
  ///
  /// 🔴 IT MUST NOT READ AS A FAILURE. Nothing was lost — the audio is here and
  /// a route remains. It also must not read as a reprimand: the reason the
  /// automatic route stopped is our ceiling, not the user's doing.
  String get pendingRecoveryStateNeedsManual =>
      _lfPendingRecoveryStateNeedsManual;

  /// Audit A5-3 — words exist, the proof does not.
  ///
  /// 🔴 BOTH HALVES ARE LOAD-BEARING. 「Transcribed」 alone would invite the
  /// user to delete audio we are keeping for a reason; 「could not confirm」
  /// alone would suggest the words are missing when they are already in the
  /// timeline. The audit's own wording is 「完整性未知」 — completeness unknown.
  String get pendingRecoveryStateUnverified =>
      _lfPendingRecoveryStateUnverified;

  /// A7-3 TIER B — the words came back complete, and the audio is kept anyway.
  ///
  /// 🔴 IT IS NOT [pendingRecoveryStateUnverified], AND THE DIFFERENCE IS THE
  /// WHOLE REASON IT EXISTS. That sentence says 「we could not confirm it was
  /// complete」, which is true when a receipt was missing, mismatched or short.
  /// On tier B the receipt was fine and every condition passed: the ONLY
  /// refusal was that this server version is not one we let license a delete
  /// (`RecoverySettleRefusal.serverTierKeepsBytes`). Telling that user their
  /// transcription might be incomplete is a claim about their words that
  /// nothing measured — R11 in one sentence.
  ///
  /// ⚠️ It names the SERVER and offers nothing to press, like the tier-C
  /// sentence, because there is nothing the person can do about it and
  /// pretending otherwise would be worse than saying so.
  String get pendingRecoveryStateServerKeepsAudio =>
      _lfPendingRecoveryStateServerKeepsAudio;

  /// NR-137 — [pendingRecoveryStateUnverified]'s recording, when a
  /// re-transcription can REPLACE its words (`PendingRecoveryItem
  /// .retranscribable`): words exist, completeness is unproven, and the
  /// card's Re-transcribe button replaces this piece's earlier text.
  ///
  /// 🔴 A DEV PLACEHOLDER (pending copy, owner ruling 2026-09-01 D-47): the
  /// wording is AGY's; the facts it must carry are in
  /// `_dispatch/2026-10-02-nr137-copy-context.md`.
  String get pendingRecoveryStateUnverifiedRetranscribe =>
      _lfDev_pendingRecoveryStateUnverifiedRetranscribe;

  /// A5-4 - the engine answered and produced no words.
  ///
  /// 🔴 IT MUST NOT READ AS A FAILURE OF THE RECORDING. Nothing is
  /// wrong with the audio and nothing was lost; the sentence states what came
  /// back (nothing) and then where the audio is, because the person is looking
  /// at a screen whose whole job is deciding what to delete.
  ///
  /// ⚠️ It does not name a cause. A quiet room, a muted microphone and
  /// a broken engine are indistinguishable from here, and each guess would be
  /// wrong two thirds of the time - the same reasoning
  /// [pendingRecoveryStateUnreadable] gives. The card offers a retry, which is
  /// the honest answer to all three.
  String get pendingRecoveryStateEmptyResult =>
      _lfPendingRecoveryStateEmptyResult;

  /// PH-3 (b) — [pendingRecoveryStateEmptyResult] on a recording that already
  /// has words the user can see (`PendingRecoveryItem.wordsElsewhere`): no
  /// words came back for part of it, and that part's audio is kept.
  String get pendingRecoveryStateEmptyPart => _lfPendingRecoveryStateEmptyPart;

  /// Card WB-6 (A5-4, second time) — the user's own attempt came back empty
  /// too, so there is nothing further to try.
  ///
  /// 🔴 IT IS THE END OF A ROAD, AND IT HAS TO READ LIKE ONE.
  /// [pendingRecoveryStateEmptyResult] is 「nothing was recognised」 next to a
  /// button, which is an invitation; this is the same fact after that
  /// invitation was taken and answered the same way. If it read identically,
  /// the person would press again, and again, against a mechanism we have
  /// measured twice to change nothing.
  ///
  /// ⚠️ IT STILL NAMES NO CAUSE and still says where the audio is. A silent
  /// room, a muted microphone and an engine that hears nothing are
  /// indistinguishable from here — the same reasoning that sentence gives —
  /// and the audio is going nowhere until the person deletes it (O-2 / O-5).
  String get pendingRecoveryStateEmptyConfirmed =>
      _lfPendingRecoveryStateEmptyConfirmed;

  /// Card RC-3 — `PendingRecoveryState.shortfall`: only part of this
  /// recording came back as text, the audio is kept on this phone, and the
  /// user may try again (nothing will on its own).
  String get pendingRecoveryStateShortfall => _lfPendingRecoveryStateShortfall;

  /// A7-3 tier C.
  ///
  /// 🔴 IT NAMES THE SERVER, NOT THE USER AND NOT THE RECORDING. Nothing here
  /// is wrong with the audio, and there is nothing to press — so the sentence
  /// states the condition and then says where the audio is, which is the one
  /// thing the person in front of it actually wants to know (§A8: every warning
  /// must also answer 「where is that audio now」).
  ///
  /// ⚠️ It does not say 「wait for an upgrade」 either: we cannot promise one.
  String get pendingRecoveryStateServerUnsupported =>
      _lfPendingRecoveryStateServerUnsupported;

  /// Owner ruling O-5 — the user cancelled it and the bytes were kept anyway.
  ///
  /// 🔴 THE KEEPING HAS TO BE SAID OUT LOUD. A person who cancels a recording
  /// reasonably assumes it is gone; it is not, and a screen that listed it
  /// without explaining why would look like the cancel had failed. The second
  /// half also names the only thing that removes it, because that is the whole
  /// reason the ruling asked for this list.
  String get pendingRecoveryStateCancelled =>
      _lfPendingRecoveryStateCancelled;

  /// Owner ruling O-2 — audio this build cannot read: PCM with no manifest, a
  /// manifest that would not parse, or a capture format this build cannot
  /// feed.
  ///
  /// 🔴 THE SECOND HALF IS WHY THE SENTENCE EXISTS. Before it, none of these
  /// were listed at all: they were skipped by this screen AND by the recovery
  /// queue, while still counting against the retention cap — so the phone held
  /// audio that nothing could name and nobody could remove. The sentence says
  /// the two things the person can act on: it will not become words, and it is
  /// costing space until they delete it.
  ///
  /// ⚠️ It names no cause. 「Cannot be read」 is the whole of what this build
  /// knows; a missing manifest, an unparseable one and a format from another
  /// build are indistinguishable from where the user stands, and each of the
  /// three guesses would be wrong two thirds of the time.
  String get pendingRecoveryStateUnreadable =>
      _lfPendingRecoveryStateUnreadable;

  /// Card FX-1 — a stretch of this recording never reached the disk.
  ///
  /// 🔴 IT IS A SECOND LINE, NOT A NINTH STATE. Every sentence in the switch
  /// above answers 「what is happening to this recording」 and exactly one of
  /// them is true at a time; this answers a different question — 「is all of it
  /// here」 — and it can be true alongside any of them. Folding it into the
  /// state would force a choice between telling the user their audio is
  /// incomplete and telling them what is being done about it.
  ///
  /// ⚠️ SAME §A9 P1-1 ④ CONSTRAINT as the banner sentence: 「part of」, never
  /// 「nothing since」. What is left is real audio and a retry can still turn it
  /// into words — that is why this line does not remove the retry button.
  ///
  /// MEASURED 2026-09-06 (drill D-5b): 26.5 s of a 30.2 s press never reached
  /// the disk, the card said 「3s · Waiting for the next automatic attempt」 and
  /// nothing anywhere said the rest was gone.
  String get pendingRecoveryPartlySaved => _lfPendingRecoveryPartlySaved;

  /// Card RC-S (ruling 4, 2026-09-24) — shown IN PLACE OF the state sentence
  /// on a card whose recording was made under another account than the one
  /// signed in now (`PendingRecoveryItem.otherAccount`). Meaning: this
  /// recording belongs to another account; sign in with that account and its
  /// transcription continues. No retry button beside it — recovery will not
  /// run it under this account.
  ///
  /// ⚠️ IT MAY NOT NAME THE ACCOUNT. The phone keeps only a digest of it
  /// (recording_account.dart), and naming the email would put an address on a
  /// screen somebody else may be signed in on.
  String get pendingRecoveryOtherAccount => _lfPendingRecoveryOtherAccount;

  /// D-MKT-22 — shown IN PLACE OF 「Waiting for the next automatic attempt」 on
  /// a card whose recording was made over another channel (local network vs
  /// FlowMic's cloud service) or to another computer than the phone is on now
  /// (`PendingRecoveryItem.routeHold`, session/recording_route.dart). Meaning:
  /// the automatic route will not send it over the new connection; connecting
  /// the original way again resumes it; 「Try again now」 sends it over the
  /// current one. The retry button stays beside it.
  String get pendingRecoveryRouteChanged => _lfPendingRecoveryRouteChanged;

  /// D-MKT-22 — shown IN PLACE OF the waiting / stopped sentence on a card
  /// whose attempt ended with the engine refusing to open for want of a setup
  /// (`STT_CONFIG_MISSING`). Meaning: speech recognition was not set up; the
  /// automatic route stopped, because fixing that can change where the audio
  /// goes; press 「Try again now」 once it is set up. Also what a first-time
  /// user reads after the four-second banner has gone.
  String get pendingRecoveryEngineSetup => _lfPendingRecoveryEngineSetup;

  /// KL-3 — shown IN PLACE OF the waiting sentence on a card whose recording
  /// was made for one speech engine while the route it would go back over now
  /// answers with another (`RecordingRouteHold.engineChanged`,
  /// session/recording_route.dart). Meaning: the automatic route will not send
  /// it to the new engine; 「Try again now」 sends it to the current one. The
  /// retry button stays beside it.
  String get pendingRecoveryEngineChanged => _lfPendingRecoveryEngineChanged;

  /// [PendingDeleteOutcome.failed] — the file would not go.
  ///
  /// 🔴 IT SAYS WHERE THE AUDIO IS, like every other sentence on this screen.
  /// The person just confirmed a destructive dialog; 「could not be deleted」
  /// alone leaves them unsure whether half of it went.
  String get pendingRecoveryDeleteFailed => _lfPendingRecoveryDeleteFailed;

  /// §A6 R-2's button.
  ///
  /// 「Try」, never 「transcribe this」: the attempt can be refused by the FSM,
  /// refused by the gate, or simply not land. A label that promised the result
  /// would be a promise made by the one layer that cannot keep it.
  String get pendingRecoveryRetryNow => _lfPendingRecoveryRetryNow;

  /// NR-137 — the button on a [pendingRecoveryStateUnverifiedRetranscribe]
  /// card. Not [pendingRecoveryRetryNow]: 「try again」 says an earlier attempt
  /// failed, and this recording's earlier attempt produced the words on the
  /// page. A DEV placeholder, like the sentence above it.
  String get pendingRecoveryRetranscribe => _lfDev_pendingRecoveryRetranscribe;

  /// NR-137 round 2 — [pendingRecoveryStateUnverifiedRetranscribe]'s sibling
  /// for a recording whose earlier rows are NOT replaced (`PendingRecoveryItem
  /// .retranscribeAsNote`): the press adds one new note marked as a
  /// re-transcription, and the earlier text stays exactly as it is. DEV
  /// placeholder; context in `_dispatch/2026-10-02-nr137-copy-context.md`.
  String get pendingRecoveryStateUnverifiedRetranscribeNote =>
      _lfDev_pendingRecoveryStateUnverifiedRetranscribeNote;

  /// NR-137 round 2 — owner billing transparency (R11): pressing
  /// Re-transcribe uses transcription minutes again. Shown only on a card
  /// that offers the press, on a metered channel. DEV placeholder.
  String get pendingRecoveryRetranscribeUsesMinutes =>
      _lfDev_pendingRecoveryRetranscribeUsesMinutes;

  /// NR-137 round 2 — the mark on the note a re-transcription made: which
  /// recording it was made from, by the date that recording was made ([when],
  /// already formatted). DEV placeholder.
  String retranscribedNoteMarker(String when) =>
      _lfDev_retranscribedNoteMarker(when);

  /// NR-137 round 2 — the same mark when this build cannot read the source
  /// recording's date out of its id (`recordedAtMsFromId` returned null).
  /// Absence, never a guessed date. DEV placeholder.
  String get retranscribedNoteMarkerUndated =>
      _lfDev_retranscribedNoteMarkerUndated;

  /// [PendingRetryOutcome.refusedBusy] — a press is holding the microphone.
  String get pendingRecoveryRetryBusy => _lfPendingRecoveryRetryBusy;

  /// Card WB-6 — [PendingRetryOutcome.refusedNoLink], and the line that
  /// explains a retry button this screen did not draw.
  ///
  /// 🔴 IT IS THE SENTENCE THE OLD `refusedBusy` WAS TELLING THESE PEOPLE.
  /// MEASURED 2026-09-12 on TB335ZC with WiFi and data off: the card answered
  /// 「a recording is running, try again once it ends」 to a phone whose
  /// microphone was closed — so the one thing the person could have done about
  /// it was the one thing the product did not say.
  ///
  /// ⚠️ IT NAMES NO COMPUTER (owner ruling O-8: this screen has no 「send to
  /// PC」, and naming one here would imply the recording is going somewhere).
  /// It names the CONNECTION, which is what the gate actually refused on.
  String get pendingRecoveryRetryNeedsLink => _lfPendingRecoveryRetryNeedsLink;

  /// Card WB-6 — an attempt on this recording is running.
  ///
  /// Present tense and no estimate: nothing on this device knows how long the
  /// engine will take, and 「about a minute」 would be a number we made up.
  String get pendingRecoveryRetrying => _lfPendingRecoveryRetrying;

  /// Card WB-6 — the attempt ran, and this recording still has no words in it.
  ///
  /// 🔴 THE PRESS THAT USED TO SAY NOTHING AT ALL. `emptyResult` re-transcribes
  /// to `emptyResult`, so the card came back identical and silence was the
  /// product's entire answer — 「it does nothing」 is what owner concluded, and
  /// he was right about the answer if not about the machinery
  /// (docs/archive/strategy/2026-09-12-phone-pending-transcription-retry-rca.md §0).
  ///
  /// ⚠️ 「Still」 is doing the work: it says this is the SECOND identical answer,
  /// which is what distinguishes it from the card's own sentence above it.
  String get pendingRecoveryRetryStillEmpty =>
      _lfPendingRecoveryRetryStillEmpty;

  /// Card WB-6 — the attempt ran and this recording is still on the phone.
  ///
  /// The arm for every 「it finished and the card is still here」 that is not an
  /// empty result: a settle that kept the bytes, or a range this build could
  /// not feed. 🔴 IT CLAIMS NOTHING ABOUT WORDS — the card's own sentence, one
  /// line above, is what changed and it says what happened. This one exists so
  /// that a press is never answered with nothing.
  String get pendingRecoveryRetryKept => _lfPendingRecoveryRetryKept;

  /// Card WB-6 — [PendingRetryOutcome.unavailable] on a card that is still
  /// there.
  ///
  /// 🔴 NOT A FAILURE AND NOT A PROMISE. Nothing went wrong and nothing was
  /// sent: this build has no route into that recording (the legacy storage
  /// face, or no retained-audio layer at all). Shown only when the row is still
  /// on screen — when the recording went away with the press, the row's absence
  /// is the answer and a sentence about it would name something that is no
  /// longer there.
  /// ⚠️ 更正（NR-138）: the legacy face has a route now; what is left is no
  /// retained-audio layer, or a recording with nothing a press may feed (only
  /// audio kept unverified, or cancelled). The sentence is unchanged.
  String get pendingRecoveryRetryUnavailable =>
      _lfPendingRecoveryRetryUnavailable;

  /// [PendingRetryOutcome.failed] — it ran and did not land.
  ///
  /// 🔴 THE SECOND HALF IS THE POINT. 「It failed」 on a screen about audio
  /// durability reads as 「your recording is gone」; the sentence exists to say
  /// the opposite, which is also what actually happened (a failed attempt
  /// deletes nothing — `recovery_journal_leg.dart`'s settle rules).
  String get pendingRecoveryRetryFailed => _lfPendingRecoveryRetryFailed;

  /// PH-5 — shown IN PLACE OF the waiting sentence when the last automatic
  /// attempt reached the service but no speech engine answered in time
  /// (`PendingRecoveryItem.engineNoAnswer`). Meaning: the speech service
  /// could not be reached for this recording; the audio is still on the
  /// phone; another automatic attempt follows later. The retry button stays.
  String get pendingRecoveryEngineNoAnswer => _lfPendingRecoveryEngineNoAnswer;

  /// The confirm sheet. It names the object; the body names the consequence.
  String get pendingRecoveryDeleteTitle => _lfPendingRecoveryDeleteTitle;

  /// 🔴 IT STATES WHAT IS LOST AND DOES NOT SOFTEN IT. `confirmDestructive`'s
  /// own doc: a confirm that only asks 「are you sure?」 makes the user guess at
  /// what they are agreeing to. This delete really is total for that recording,
  /// so it gets no reassurance panel either.
  String get pendingRecoveryDeleteBody => _lfPendingRecoveryDeleteBody;

  /// The tap target on the retained-audio banner.
  ///
  /// One word, because it sits inside a banner that has already said the thing
  /// — and it appears only when there is in fact something to show
  /// (`BackfillProgress.hasKeptAudio`).
  String get pendingRecoveryBannerAction => _lfPendingRecoveryBannerAction;
}
