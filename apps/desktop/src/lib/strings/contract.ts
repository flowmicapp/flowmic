// The HAND-WRITTEN type contracts the generated catalogue implements.
//
// WHY THIS FILE EXISTS. The strings became data (i18n/desktop/<code>.json) and
// the tables became generated code (./generated/*.g.ts), but the SHAPES stayed
// authored — an interface is a decision about what the product says, and the
// reasoning beside each one is the record of that decision. Generating them
// would have thrown the reasoning away and put nothing in its place.
//
// 🔴 IT IMPORTS NOTHING FROM ./generated. That direction is the whole point:
// the generated modules import THIS file, so the graph stays acyclic (the
// `circular` lint counts a type-only import as an edge, and it is right to —
// see its header). Anything added here must keep that property.
//
// The bodies below moved VERBATIM out of capsule.ts / settings.ts / timeline.ts
// when the per-locale blocks became data; only the corrections marked 🔴 are new.

import { INJECT_VERDICT_AUTHORSHIP } from '@flowmic/protocol';

/** 🔴 EVERY CODE THE PC ITSELF AUTHORS ON AN `inject:result`, derived from the
 *  protocol's authorship table — NOT a second list (the derivation is the point).
 *
 *  ── WHY THIS TYPE EXISTS ────────────────────────────────────────────────────
 *  Nothing bound the protocol's code registry to this table, and the result was
 *  measured, not hypothetical: FOUR of the ten `pc-injection` codes had no sentence
 *  here — `INJECT_NO_TEXT_TARGET`, `INJECT_IMAGE_UNSUPPORTED`, and the two macOS
 *  codes registered as 63/64 (`INJECT_SECURE_INPUT_ACTIVE`, `INJECT_NO_ACCESSIBILITY`).
 *  Their user-visible consequence is a POINTER TO NOWHERE, which is precisely the
 *  defect lib/inject-provenance.ts documents itself as existing to remove:
 *    · a `failed` code with no entry ⇒ the capsule's ✗ face falls back to
 *      `cap_reason_unknown` = 「详见时间线」, and the timeline's tooltip answers only
 *      for `injected` / `cached` rows ⇒ the capsule points at a surface that is silent;
 *    · a `cached` code outside CACHED_CAUSE_CODES ⇒ 📥 draws no line at all.
 *  🔴 And it landed hardest on `INJECT_NO_ACCESSIBILITY`, the ONE failure on this
 *  path the user can fix themselves, on the very machine showing the empty tooltip.
 *
 *  ⇒ The table is now typed by this union, so a newly registered `pc-injection`
 *  code cannot typecheck until someone writes its PC sentence. That is worth more
 *  than the four sentences: CLAUDE.md records the same structural gap for the
 *  phone's table with the note 「下一个新码会以同样的方式变成用户屏幕上的裸标识符，
 *  而所有门禁全绿」("the next new code will turn into a bare identifier on the
 *  user's screen the same way, and every gate will still be green"). This
 *  closes it for THIS end (the phone's remains open).
 *
 *  🔴 ENFORCED IN THE PIPELINE since GATE-1 (第七册 §2.1): `verify:delivery` in the
 *  root package.json runs `verify:types:desktop` (`vue-tsc --noEmit`, with
 *  `--fail-if-no-match` so a renamed package cannot silently pass). Its POSITION is
 *  load-bearing, not stylistic — it runs AFTER `pnpm golden`, the one step that
 *  rebuilds protocol's `dist` every run (since 0.2.29), because the desktop
 *  typechecks against `dist`, not `src`. MEASURED 2026-08-07: a probe code added
 *  as `pc-injection` gave `vue-tsc` EXIT=0 with the code sitting right there, and
 *  only after rebuilding `dist` did it fail with TS2741 naming all four locale
 *  tables (CLAUDE.md's 「陈旧的 dist 会双向骗人」("a stale dist lies in both
 *  directions") on the DESKTOP end). 🔴 Move the
 *  desktop typecheck before golden and this guard reopens without a single test
 *  going red — that reordering must carry its own build step.
 *  🔴 There is deliberately NO escape hatch. If some future code truly needs no PC
 *  sentence, adding one costs a line and a reason — and having to write the reason
 *  is the whole mechanism. */
export type PcInjectionCode = {
  [K in keyof typeof INJECT_VERDICT_AUTHORSHIP]:
    (typeof INJECT_VERDICT_AUTHORSHIP)[K] extends 'pc-injection' ? K : never;
}[keyof typeof INJECT_VERDICT_AUTHORSHIP];

/** Count/compose-bearing settings messages (V2-07.8a hardcoded-value extraction). FUNCTIONS per
 *  locale — same culture as TL_BATCH_MSG: word order is per-locale, so a
 *  composed sentence lives in exactly one place. */
export interface SettingsMsg {
  // 🔴 FIVE MEMBERS ENDED HERE ON 2026-09-03 — `termTooLong`, `termsAtCap`,
  // `termsCapNote`, `dictCount`, `dictAliases`. They composed the counted
  // sentences of the scenario card's term list and the personal dictionary,
  // both of which are the phone's now (owner ruling, phone-owned preferences).
  // The phone has its own catalogue for them; a desktop copy with no renderer
  // would be nine languages of a sentence nobody can reach.

  // ── the built-in speech model (2026-08-19 design book §5-A) ───────────────
  //
  // 🔴 WHY THESE FIVE ARE FUNCTIONS. Every one of them puts a MEASURED number
  // inside a sentence, and the design book's §5-D forbids the alternative: 「数
  // 字…从 manifest 的声明大小算，不写死」. A hard-coded 「229 MB」 typed into nine
  // languages is nine copies of a fact the server owns, and the day the model
  // changes eight of them are wrong and nothing goes red. The formatted string
  // is passed IN (lib/model-status.ts owns the arithmetic and the unit); what
  // lives here is only where it sits in the sentence — which is a property of
  // the language, and the reason this catalogue holds functions at all.
  //
  // ⚠️ THEY ARE IN `SettingsMsg` RATHER THAN A `modelMsg` OF THEIR OWN, and that
  // is a boundary, not a taxonomy: the namespace list is
  // scripts/i18n/gen-desktop-ts.mjs's `NAMESPACES`, which belongs to another
  // lane's file set today. The card they serve IS a settings-page surface, so
  // the placement is honest rather than merely convenient — but a future
  // `modelMsg` would be a better address and moving them there costs one
  // generator row plus a rename.

  /** en `Download the model (about 228 MB, one time)`. `size` is already
   *  formatted — see [formatMbCoarse]. The 「one time」 half is not decoration:
   *  it is the answer to 「is this going to happen every launch」, which is the
   *  first thing somebody on a metered link wants to know. */
  modelDownloadSize(size: string): string;
  /** en `Resume the download (43% done)`. §5-A insists the percentage is said
   *  out loud: without it, a resume offer and a fresh 228 MB download look
   *  exactly the same to the person deciding whether to press it. */
  modelResume(pct: string): string;
  /** en `File 2 of 4` — which of the model's files is moving. Two numbers, so
   *  it is a function; ja/ko put the counter where en does not. */
  modelFiles(done: number, total: number): string;
  /** en `about 3 min left`. Reached ONLY when lib/model-status.ts's [etaFrom]
   *  produced a figure from a stable measured rate — §2-6: 「不许对下载时间撒
   *  谎」. Every other case renders one of the four plain `model_eta_*` keys. */
  modelEtaMinutes(n: number): string;
  /** en `resumed — 48.8 MB was already on disk`. The sentence that tells a user
   *  their earlier attempt was not wasted; without it, a download that starts at
   *  21 % reads as a progress bar that is broken. */
  modelResumedFrom(size: string): string;
  /** LANG-MATCH — the four sentences about the language on screen
   *  (lib/model-offer.ts decides which). `lang` is a finished display name and
   *  stands first with a colon, so no language has to inflect it. */
  modelOfferMissing(lang: string, size: string): string;
  modelOfferBetter(lang: string, size: string): string;
  modelOfferBetterReady(lang: string): string;
  /** Shown on two places of one page (the routing table's row and the card),
   *  so it says 「the table on this page」, never 「above」. */
  modelOfferNone(lang: string): string;

  /** en `Local model ready: sherpa-onnx-sense-voice-…`. The green half of the
   *  routing table's per-row verdict (owner 2026-08-27 §2-3); the red half is
   *  the plain key `stt_model_missing`.
   *
   *  🔴 IT NAMES THE PACK, and that is the whole reason it is a function rather
   *  than a fixed sentence. 「A local model is ready」 is true of a machine with
   *  eight packs downloaded and says nothing about WHICH ONE this language will
   *  actually open — and the resolution ladder (selected pack, else best tier)
   *  is not something a reader can run in their head. A row that named no model
   *  would be a reassurance; one that names it is a fact they can check against
   *  the card below.
   *
   *  ⚠️ The id is passed in already resolved (lib/model-status.ts
   *  `readyPackForLang` looks up the server's answer). This catalogue only
   *  decides where it sits in the sentence. */
  sttModelReady(model: string): string;
}

/** The per-locale shape of the capsule's count-bearing messages.
 *
 *  A FUNCTION, not two word fragments glued in the template: 「时长 · 数量」 puts
 *  the unit before the number in some of the nine languages and after it in
 *  others, and a composed sentence belongs in exactly one place per locale.
 *  Same reasoning as [TlBatchMsg] below. */
export interface CapsuleMsg {
  /** 「2:41 · 7 段」 — the speaking row's live pair (owner 2026-09-07). `clock`
   *  arrives ALREADY formatted by `formatRowDuration`
   *  (apps/desktop/src/lib/entry-metrics.ts), which is the phone's
   *  `formatEntryDuration` grammar character for character, so the two ends
   *  cannot render the same duration two ways.
   *
   *  🔴 The noun must stay the phone's noun (mobile `articleCardMeta`: 段 /
   *  part / Teil / …). One thing, one word across the two ends — 15 册 §2.5c,
   *  the rule `cap_cached` exists to satisfy. */
  sessionMeta(clock: string, segments: number): string;
}

/** The per-locale shape of the V2-18 batch messages. Both locales implement
 *  the SAME interface — a missing message is a compile error here and a
 *  printed key name in locale-parity.test.ts there. */
export interface TlBatchMsg {
  selCount(n: number): string;
  selImgHint(selected: number, images: number): string;
  copiedWithSkip(copied: number, skipped: number): string;
  copied(n: number): string;
  nothingToCopy(selected: number): string;
}

// 🔴 CORRECTION (2026-08-14, the English-fallback ruling). The sentence above
// says a missing message is 「a compile error here」. That was true while every
// locale hand-wrote its own block under `Record<UiLocale, TlBatchMsg>`. It is
// no longer: owner ruled that a missing translation falls back to English
// (packages/protocol/src/locales.ts, BASE_UI_LOCALE), so the generator emits an
// untranslated arm as an INHERITED English one and nothing fails to compile.
// Kept rather than rewritten — it records what the guard used to be, and the
// replacement is named: coverage is measured per language into
// i18n/desktop/coverage.json. Silent to the user, never silent to us.

// ── owner 2026-07-31 ②: 「被裁掉的行去哪了」("where did the trimmed rows go")
// must have an answer stated ────────────────────────────────────────────────
//
// The timeline is no longer a cache of server-side rows; it is the local
// machine's owner (decision docs/decisions/2026-07-31-no-cloud-sync-for-
// phone-pc.md). An owner must have a boundary — unbounded would blow up
// browser storage — and having a boundary means owing the user a sentence
// about it. **"The user thinks all their history is there, when it's
// actually already been trimmed" is the storage-surface variant of this
// repo's #1 bug shape**, so these two sentences aren't decoration:
//
//   · keptNote           = the everyday sentence (only appears once
//                          something has actually been trimmed):
//                          「现在存着 N 条，X 之前的已经从这台电脑清掉了」
//                          ("N entries are currently stored; everything
//                          before X has already been cleared from this
//                          computer");
//   · searchNoneTrimmed  = the sentence for when a search finds nothing.
//                          Without it, "no matching entries" is only half
//                          true — the range that was searched is only what
//                          this machine still has; the trimmed portion never
//                          entered the search at all.
//
// Both sentences report **facts** (how many entries remain, where the
// boundary sits), not policy (what the cap is in entries/bytes): policy
// changes across versions, while these two numbers are things the user can
// check against their own memory. Both are functions rather than strings,
// for the same reason as TL_BATCH_MSG — word order differs per locale, so a
// composed sentence can live in exactly one place.
export interface TlRetentionMsg {
  /** `kept` entries remain; everything before `when` is gone (`when` is
   *  formatted by the page with timelineStamp). */
  keptNote(kept: number, when: string): string;
  /** "No matches" + the scope statement above, composed into one sentence. */
  searchNoneTrimmed(kept: number, when: string): string;
}

// ── owner 2026-08-01 §4-2 ⑧: per-entry word count ──────────────────────────
//
// 「逐条显示转录时长 + 字数」("show per-entry transcription duration + word
// count") — this card only does the word count (duration has no data
// source; see the header of lib/entry-metrics.ts). The algorithm itself
// (the mixed CJK/Latin counting rule) also lives in entry-metrics.ts; this
// is just its copy wrapper — for the same reason as TL_BATCH_MSG /
// TL_RETENTION_MSG, it's a function rather than a string: ja/ko's counter
// words have a different word order than zh/en, so a composed sentence can
// live in exactly one place.
export interface TlMetricsMsg {
  /** 「128 字」/「128 words」— the copy wrapper for entry-metrics.ts's `rowWordCount`. */
  wordCount(n: number): string;
}
