// String catalogue shard: the BUILT-IN SPEECH MODEL — its state, its download,
// and the one-time notice that says why a 228 MB file is about to be fetched.
// Merged and exported by ../strings.ts.
//
// SPEC-REF: docs/strategy/2026-08-19-local-model-onboarding-design.md §5.
//
// ── THE COPY DISCIPLINE FOR THIS WHOLE SHARD (§5-D) ─────────────────────────
//
// ① NO ENVIRONMENT-VARIABLE NAME IN BODY COPY. Until today the ONLY way to get
//    the model was to set one, and the sentence the user met — at the worst
//    possible moment, having just held the button and spoken — was a developer
//    line with a filesystem path and a flag in it. First it was demoted into
//    a fold (`model_adv_body`); owner 2026-08-20 then removed it from this
//    surface ENTIRELY — env-var names and parameter instructions are operator
//    documentation, not product copy. No key in this shard may contain one.
//
// ② NO SIZE BAKED INTO A SENTENCE. The figure comes from the snapshot's
//    `bytes_total` at render time (see lib/model-status.ts formatMbCoarse), so
//    the two keys that mention a size are FUNCTIONS taking the formatted string.
//    A 「229 MB」 typed into nine languages is nine copies of a number that
//    changes when the model does, and eight of them would be wrong quietly.
//    🔴 That is also why there are two download labels: `model_dl` is the one
//    for when the server did not tell us a total, and it says nothing about
//    size rather than guessing one.
//
// ③ NO PROMISED FINISH TIME that is not computed from a measured rate (§2-6).
//    Hence four ETA keys, not one: 「estimating」 (we are still measuring),
//    「less than a minute」, 「more than an hour」, and 「cannot be worked out
//    without the total size」 — that last one is a DIFFERENT fact from
//    「estimating」 and must not share a sentence with it, because one of them
//    resolves on its own and the other never will.
//
// ④ THE SENTENCE SAYS WHY THERE IS A DOWNLOAD AT ALL. `model_why` and
//    `model_notice_body` both carry 「the installer does not contain it」. The
//    owner's words: the user has a right to know that rather than being
//    surprised by a network request. It is the one clause in this shard that
//    may not be trimmed for length.
//
// ⑤ 🔴 NOTHING HERE MAY SAY THE DOWNLOAD CAN START BY ITSELF. The disclosure
//    page now promises, in nine languages, 「That download only ever happens
//    because you asked for it — never on its own」. Three strings in this shard
//    were rewritten on 2026-08-19 because they read as a contradiction of that
//    promise even though each was true under its own reading:
//      · `model_why` said the engine 「downloads it once」 — agentless, so it
//        reads as automatic. It now names who asks.
//      · `model_notice_body` said 「It is downloaded once」 — same passive.
//      · `model_adv_body` said the service fetches it 「on its own」, which is
//        the literal phrase the disclosure denies. (The key itself was removed
//        on 2026-08-20 — see the note in the list below — so this row is
//        history, kept because the lesson about agentless phrasing stands.)
//    ⚠️ The rule for the next sentence added here: a user reads these screens in
//    one sitting, and 「true under its own reading」 is not the bar — two
//    surfaces of one product may not appear to disagree about whether we
//    touch the network without being asked.
//
// ⚠️ WHAT THIS SHARD MAY NOT SAY, AND WHO OWNS IT. The disclosure page's
// `disc_s2_local` (../strings/disclosure.ts) still tells the reader the built-in
// engine downloads a model 「only if you explicitly set
// FLOWMIC_SHERPA_AUTO_DOWNLOAD=1」. A Download button makes that false. That key
// is owned by the disclosure lane together with its phone twin and the
// `verify:lint disclosure-copy-mirror` gate that pins the pair — it is NOT
// touched here, and this note is the hand-off.

import { shardCatalogue } from './shard';

export const MODEL_KEYS = [
  // The card's own name. 「Built-in」 rather than 「local」: 「local」 already
  // means 「on your LAN」 elsewhere in this product (本地局域网), and the LAN
  // FunASR engine is local too — two things called local on one settings page
  // is the ambiguity the channel vocabulary spent a whole window removing.
  'model_title',
  // ④ above. Present on the card even when everything is `ready`, because the
  // question 「why did this thing download 228 MB once」 outlives the download.
  'model_why',
  // ── the five states of §3, five separate words ────────────────────────────
  // 🔴 They are five keys and not a computed adjective for exactly the reason
  // §2-2 gives: `absent` and `partial` differ by whether there is something to
  // resume, and that difference is worth 228 MB of somebody's bandwidth.
  'model_state_ready',
  'model_state_absent',
  'model_state_partial',
  'model_state_downloading',
  'model_state_failed',
  // A SIXTH word, and it is not a state of the model — it is the state of our
  // knowledge (we asked and could not get an answer). `asAccessibilityStatus`'s
  // rule in this shard's terms: 「不知道」 and 「没有」 must never share a face,
  // since one of them has a Download button under it and the other must not.
  'model_state_unknown',
  // The launch seconds before the local service has an endpoint are not a
  // failure and must not wear one's face — 「connecting」 is quiet, expected,
  // and resolves by itself (the sidecar-ready edge re-asks the moment it can).
  // (Its CHIP key `model_state_connecting` was removed with LM-CAT: the
  // per-pack card renders the sentence below, and a chip nobody mounts is a
  // catalogue key with no consumer.)
  'model_connecting_note',
  // Two DIFFERENT failure sentences, because the reader's next move differs:
  // `unreachable` = nobody answered (try again / restart the app);
  // `answered_badly` = something answered and we could not use the answer
  // (usually a version mismatch after an update — restarting re-pairs the two
  // halves). The first version printed 「没有应答」 for both, which is false
  // for the second — a 404 IS an answer.
  'model_unreachable',
  'model_answered_badly',
  // E5 (2026-09-02) — a THIRD failure sentence, for a fact `unreachable` cannot
  // honestly carry: the sidecar's own lifecycle told us `phase === 'failed'`
  // (a terminal verdict Rust already reached), not merely that one HTTP probe
  // got no answer. Before this key existed the card had no way to say that and
  // fell back to `model_connecting_note` — quiet, expected, resolves by
  // itself — for a state that will never resolve by itself, so the "recheck"
  // action stayed hidden (its row is gated on knowledge !== 'connecting')
  // exactly where the reader most needed it. Same reader's-next-move test as
  // `unreachable`/`answered_badly` above: this one's next move is "press
  // recheck once you've looked at why (the fold below may carry a detail from
  // the sidecar itself), or restart the app."
  'model_sidecar_failed',
  // What `ready` actually certifies — and, in the second sentence, what it does
  // NOT (§3's closing warning: the files being right is not the engine loading).
  // The two halves are one key because a reader who gets only the first half
  // draws the wrong conclusion, and copy that is only safe when fully quoted
  // should not be splittable.
  'model_verified',
  // ── the actions ───────────────────────────────────────────────────────────
  // `model_dl` is the no-known-total variant; the sized one is
  // SETTINGS_MSG.modelDownloadSize (see ② above).
  'model_dl',
  // Likewise `model_resume` is the variant for when we cannot say how far along
  // it is. §5-A requires the percentage where we have it — 「继续下载（已完成
  // 43%）」 — because without it the user cannot tell that resuming is cheap.
  'model_resume',
  'model_cancel',
  // Says what Stop preserves. Without it, Stop reads as 「throw away the
  // 140 MB you already fetched」 and nobody on a slow link would ever press it —
  // which is the opposite of why it is there.
  'model_cancel_note',
  // The retry label carries its own promise (it resumes) rather than deferring
  // to a note underneath: this is the button somebody presses while annoyed.
  'model_retry',
  'model_recheck',
  'model_checking',
  'model_starting',
  // §2-5 / §5-A: the second exit. A user who cannot reach any source is not out
  // of options, and naming both of them (place the files / choose another
  // engine) is what keeps a failed download from being a dead end.
  'model_manual',
  'model_copy',
  'model_copied',
  // The failure of the copy button says what still works. Same shape as
  // `perm_ax_open_failed`: the path stays on screen and stays selectable, so
  // the button breaking costs the reader nothing but a drag of the mouse.
  'model_copy_failed',
  // §2-4 requires WHICH SOURCE, and this note says why the label moves. A user
  // watching 「Hugging Face」 become 「hf-mirror.com」 is watching the failover
  // work; without the note they are watching something inexplicable happen to a
  // download they were already worried about.
  'model_source',
  'model_source_note',
  'model_downloaded',
  // NR-7 — the sentence beside the DISABLED delete control of the pack in use.
  // It was ONE key for BOTH of the server's in-use reasons; since NR-49 (owner
  // ruling 2026-09-16 §1) the `recognizer_loaded` hold no longer exists, so
  // `in_use_reason` can only be the ladder one and this sentence's remedy —
  // give that spoken language a different pack first — is the literal action
  // that lifts it. Rendered by LocalModelCard.vue; pinned by
  // main-window/local-model-card.test.ts.
  'model_delete_in_use',
  // NR-49b — after a pack is deleted: WHICH speaking languages lost their
  // pairing because of it. One delete can empty several, and the rows above
  // show one language at a time, so without this sentence the other languages
  // fall back silently and the reader finds out by speaking one of them.
  // ⚠️ `{langs}` is filled with their ENDONYMS by LocalModelCard.vue (a name is
  // data, never translated — spoken-langs.ts says why), and the hole must
  // survive every locale: main-window/local-model-card.test.ts asserts it is
  // present in all nine.
  // ⚠️ It must not promise WHICH pack to pick: the card cannot know, and rung 2
  // of the server's ladder may already be answering for that language anyway —
  // what is gone is the CHOICE, not necessarily the ability.
  'model_cleared_langs',
  // 🔴 §4's null total, said in words. NEVER 0 %, never 100 % — 「I do not know
  // the total」 and 「the total is zero」 are two facts and only one of them is
  // ever true here.
  'model_total_unknown',
  // ── the four ETA answers (③ above) ────────────────────────────────────────
  'model_eta_estimating',
  'model_eta_lt_min',
  'model_eta_over_hour',
  'model_eta_no_total',
  // The fold that holds the machine truth: the error code, the message, the
  // directory. Body copy stays human; nothing is thrown away.
  'model_detail',
  'model_failed_next',
  // Instead of the line above when the disk is full. `{size}` = free space needed.
  'model_failed_disk_full',
  // 「model_adv」/「model_adv_body」 (the unattended-machines fold naming the
  // environment variable) were REMOVED here on owner's 2026-08-20 ruling:
  // no env-var names, no parameter-configuration instructions on a user
  // surface, period. The headless auto-download path still exists server-side
  // (settings/defaults.ts documents it for operators); this surface just no
  // longer teaches it.
  // ── §5-B, the main-window notice ──────────────────────────────────────────
  // 🔴 It is NOT a modal and its copy has to earn that: one sentence of what is
  // true, one of why, one action, one dismissal. Anything longer would be a
  // dialog wearing a banner's clothes.
  'model_notice_title',
  'model_notice_body',
  'model_notice_open',
  // 「Not now」 rather than 「Don't show again」: it is remembered for THIS
  // session only (lib/model-client.ts says why), and a button must not promise
  // a duration the mechanism does not keep.
  'model_notice_dismiss',
  // A pressed button that did nothing must say so — 「没有静默失败」 in its
  // smallest form.
  'model_action_failed',
  // ── card STT-SETUP (owner 2026-08-28) — the first-run download offer ───────
  // 🔴 TWO LIMITATION SENTENCES, AND THEY MAY NEVER BE MERGED (owner, verbatim:
  // 「局域网模式下本地转录不可用——云端中继不受影响——两句不许混」). One names what
  // stops working without a model; the other names what does not. A single
  // hedged sentence carrying both is how a first-run reader concludes the whole
  // product is broken, and it is the same 「两段术语不许混用」 discipline the
  // delivery/injection vocabulary lives under.
  // ⚠️ Neither may name a size, a language or a model id: those are DATA the
  // card renders beside them (rule ② at the top of this shard), and the whole
  // point of this card is that it says the ONE pack the catalog picked for the
  // language THIS machine detected.
  'stt_setup_title',
  'stt_setup_limit_local',
  'stt_setup_limit_cloud',
  // Labels for the two fact rows. 「Detected」 is load-bearing in every
  // language: the speaking language is GUESSED from the machine (see
  // lib/machine-spoken-lang.ts), and a label that asserted it would be a claim
  // we cannot make about a person.
  'stt_setup_lang',
  'stt_setup_pack',
  'stt_setup_download',
  // 🔴 「不再提醒」 and NOT 「暂时不用」: unlike `model_notice_dismiss` next door
  // this dismissal is PERSISTED (lib/stt-setup-card.ts), and a button must not
  // promise a duration different from the one the mechanism keeps — the note on
  // that sibling key is the same rule read the other way round.
  'stt_setup_dismiss',
  // ── LM-CAT (2026-08-22): the per-language pack picker ─────────────────────
  // One sentence of what the picker is and the promise it keeps (「只有你点了
  // 才联网」 must stay true with more buttons on the card).
  'model_pick_note',
  'model_lang_label',
  // zh-TW is a SCRIPT, not an acoustic key (task §3-1): its row in the picker
  // says it shares the zh packs instead of pretending to be a ninth catalog key.
  'model_lang_zhtw_note',
  // The three tiers — data-rendered labels, never composed adjectives.
  'model_tier_lite',
  'model_tier_recommended',
  'model_tier_multilingual',
  // 🔴 Licence labels are keyed by `license_class` DATA (task §3-6). The
  // funasr label must never say "open source" — that is the whole reason the
  // class exists as a field instead of a sentence.
  'model_lic_osi',
  'model_lic_ccby',
  'model_lic_funasr',
  // Latency behaviour is its own column (task §3-7). A preview pack wears `model_stream_quasi`:
  // to the reader both mean text while speaking.
  'model_stream_offline',
  'model_stream_quasi',
  // Selection: pressing a ready pack's button under a language records it.
  'model_use',
  'model_in_use',
  // Machine-wide single flight: why every other download button is disabled.
  'model_busy_other',
  // Owner 2026-08-22: the download folder is the user's to move. The note is
  // load-bearing copy — files are NOT moved automatically, and a folder
  // control that silently strands gigabytes would be worse than none.
  'model_root_title',
  'model_root_change',
  'model_root_apply',
  'model_root_cancel',
  'model_root_reset',
  'model_root_note',
  // ── owner ruling 2026-08-27 §2-4: the card gets LAYERS ────────────────────
  // 「Currently in use」 — the one strip that answers 「can this machine
  // transcribe this language right now」 without the reader assembling it from
  // five chips. Two keys, because 「a pack is ready」 and 「none is」 are two
  // facts and the second one has a call to action inside it.
  //
  // 🔴 `model_in_use_none` is deliberately the SAME wording family as
  // `stt_model_missing` in the settings shard. The owner meets both sentences
  // in one sitting — the routing table sends them here — and two different
  // phrasings of one fact read as two different problems.
  //
  // ⚠️ It does NOT name a size, a model or a duration: at the moment it renders,
  // which pack the reader will choose is not known. The list underneath answers
  // that, each row with its own figure (shard note ② above).
  'model_in_use_title',
  'model_in_use_none',
  // A language the catalog lists no downloadable pack for. NOT the same
  // sentence as 「nothing is ready」 — nothing can be made ready here, so the
  // only honest next moves are the other engine or the folder, and the copy
  // says both rather than leaving a reader pressing a button that is not there.
  'model_no_packs',
  // LANG-MATCH: 「no thanks」 to a suggested model. It settles that suggestion.
  'model_offer_keep',
  // The heading of the collapsed storage section. Separate from
  // `model_root_title` (「Download folder」, the label ON the path row): the
  // fold answers 「where do files live」 and the row inside it answers 「here」.
  'model_storage_title',
] as const;

export const MODEL_STRINGS = shardCatalogue(MODEL_KEYS);
