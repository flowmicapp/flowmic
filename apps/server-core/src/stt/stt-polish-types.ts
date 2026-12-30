// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §5 (what a polish run is asked and answers)
//
// The shapes that stt-polish.ts and polish-both-at-once.ts share. Moved out of
// stt-polish.ts unchanged (LONG-WAIT), so that neither imports the other for a type;
// stt-polish.ts passes them on, and callers keep importing them from there.

import type { AppCategory } from '../compose/app-category';
import type { LlmProtocol, PolishStrength } from '@flowmic/protocol';
import type { LlmStreamer } from '../compose/llm';
import type { LlmFinishReason } from '../compose/llm/types';
import type { FallbackCause, LlmRoute } from '../compose/llm-fallback';
import type { DeclaredTermForms } from './declared-forms';
import type { ContextRule } from './stt-polish-piece';

/** The canonical `polish_reason` wire values a skip normalizes to (internal
 *  fine-grained detail stays in the forensic log, never on the wire).
 *  `not_configured` (NR-123) is produced only at arming time, by
 *  engine/stt-factory.ts `resolvePolishDep`, never by a polish run.
 *  `model_rejected` (NR-130) is produced only BY a polish run: the provider
 *  refused the configured model for a configuration reason (see
 *  [polishSkipReasonForCode]). */
export type PolishSkipReason = 'timeout' | 'llm_error' | 'empty_output' | 'guard_reject' | 'not_configured' | 'model_rejected';

export interface PolishResult {
  timing?: { elapsedMs: number; ttfbMs: number | null; budgetMs: number; charsOut: number; finishReason: LlmFinishReason };
  /** Either the guard-accepted polished text, or the untouched INPUT (the pure
   *  two-stage text) when skipped/failed/rejected — delivery is never blocked. */
  text: string;
  /** LEGACY text-diff bit (output !== input). NOT the wire semantics — the wire
   *  signal keys off `reason` presence (see polishWireSignal). Kept for the
   *  ported legacy vectors. */
  applied: boolean;
  /** Internal fine-grained detail (forensic log + ported vectors). Present ⇔ the
   *  attempt did not succeed. */
  reason?: string;
  /** The normalized wire reason — set iff `reason` is set. */
  skipReason?: PolishSkipReason;
  /** QP-1: the strength whose output was delivered (present iff no `reason`).
   *  `strict` on a smooth request means the Smooth -> Strict fallback landed. */
  appliedStrength?: PolishStrength;
  /** QP-1: the smooth attempt's reject reason when the fallback was considered. */
  firstReject?: string;
  /** QP-1: present iff the strict fallback call was made. `timing.ttfbMs /
   *  charsOut / finishReason` then describe the STRICT call; this keeps the
   *  smooth call's own numbers (elapsed is from the start of the first call). */
  firstCall?: { elapsedMs: number; ttfbMs: number | null; charsOut: number; finishReason: LlmFinishReason };
  /** v0.2.3 — what this call actually cost, when the model reported it.
   *
   *  owner 2026-07-29 read "LLM tokens 0 / 250000" on the console while polish
   *  had been running on every utterance all day. It was not a broken meter: the
   *  ONLY `recordLlmUsage` site was `compose:start` (the AI action row), and
   *  0.1.0 had explicitly scoped polish out of billing. So the number was
   *  ALWAYS 0 — a dial that cannot move, which by this repo's own standard is a
   *  façade: it claims to measure something it never measures.
   *
   *  Absent when the provider reported no usage (some OpenAI-compatible servers
   *  omit it). Absent means UNKNOWN, and the caller must not record a zero for
   *  it — a recorded 0 would look like "it ran and cost nothing". */
  usage?: { tokensIn: number; tokensOut: number };
  /** Card LLM-FALLBACK: which model produced this result (or failed last) and
   *  whether it was the fallback. Present iff `PolishDeps.llmRoute` was. */
  route?: { model: string; fallback: boolean; cause?: FallbackCause };
  /** LONG-WAIT: present iff both questions were asked together. */
  both?: BothFacts;
}

export interface PolishDeps {
  utteranceId?: string;
  /** Injectable fetch (LAN smoke / tests). Forwarded to the streamer. */
  fetch?: typeof globalThis.fetch;
  /** Override the AbortController timeout. Production writer since card POL-3: the
   *  stage-1 unit request caps it at the hold cap (engine/stt-session-units.ts), so
   *  the Smooth -> Strict retry below is only tried when it can still fit. */
  budgetMs?: number;
  /** Test seam: inject a streamer dispatcher (default = compose/llm streamerFor). */
  streamerFor?: (protocol: LlmProtocol) => LlmStreamer;
  /** PRODUCTION input (the lead's ruling, 2026-07-24, found via R4-6 real-chain
   *  testing): the per-session
   *  dictionary canonical terms (resolveReplacementRules → rule.canonical). The
   *  deterministic dictionary leg runs BEFORE polish, so its output is the user's
   *  explicit configuration — polish must never undo it. Any occurrence-count
   *  drift of a protected term between input and LLM output ⇒ guard_reject
   *  (real-chain physical evidence: vLLM rewrote dict-canonical `formatFlowMic` →
   *  `FormatFlow Mic`,
   *  passing the ported guard's calibration). Exact substring counts — the
   *  canonical form is user-specified verbatim, so case changes also reject. */
  protectedTerms?: readonly string[];
  /** Card R2: each term's declared wrong forms (aliases and heard_as hints),
   *  passed to the guard as GuardOpts.declaredForms. Absent ⇒ nothing new. */
  declaredForms?: readonly DeclaredTermForms[];
  /** NR-245: the session's focused-app category (engine/stt-factory.ts
   *  appCategoryFor), for the guard's known terms only — see GuardOpts.appCategory. */
  appCategory?: AppCategory;
  /** PRODUCTION input (card C8): the per-session correction strength, resolved
   *  from `stt.polish.strength` at the audio:start snapshot.
   *
   *  ⚠️ Absent ⇒ [[DEFAULT_POLISH_STRENGTH]] ⇒ `strict` ⇒ byte-identical to the
   *  behaviour before C8 (strict resolves to the same prompt object). That is what makes the
   *  rollout safe in the direction that matters: a caller that has not been
   *  taught about strength yet cannot accidentally produce smoothed text. */
  strength?: PolishStrength;
  /** PRODUCTION input (card A4, owner ruling 2026-08-24): the rendered scenario
   *  block — professions / domains / preferred terminology — for this session,
   *  built by the SAME `buildScenarioBlock` the compose path uses so the two
   *  cannot describe the speaker differently. Absent/empty ⇒ the system prompt
   *  is byte-identical to the pre-A4 constant.
   *
   *  🔴 This is what makes the scenario card mean something in REALTIME. Before
   *  it, professions and domains reached the LLM only on translate/organize, so
   *  a user who filled the card in and dictated normally got nothing from it —
   *  measured in the settings-effect probe (`card.professions/domains` reached
   *  neither the replacer nor the hotwords). */
  scenarioBlock?: string;
  /** Correlation id for the pipeline trace, threaded from the audio session so
   *  the `polish.request` / `polish.response` records join the `session.start`
   *  header. Absent ⇒ the records still emit, unjoined. Purely diagnostic: it
   *  never reaches the vendor. */
  traceId?: string;
  /** The session's spoken language (`audio:start.source_lang`, or the engine's
   *  own observation when it reported one).
   *
   *  🔴 DIAGNOSTIC ONLY, AND THAT IS THE WHOLE OF IT TODAY. It is written to the
   *  trace and to the skip warnings and reaches nothing else: not the prompt, not
   *  the guard. Rule 2 of both templates already says "preserve
   *  the original meaning, language, and spoken style exactly", so the language
   *  contract is stated; what was missing was any way to ANSWER「which language
   *  did this session think it was in」when that contract is broken.
   *
   *  ⚠️ Measured 2026-08-28: this function had no language parameter at all, while
   *  the hop directly above it (`stt-session.ts`) had just received the engine's
   *  own reported language and dropped it. So a user reporting「I dictated German
   *  and got English back」left a log that could not say what the session believed
   *  it was hearing — the honest failure of a diagnostic surface, and the reason
   *  this field is a field rather than an inference.
   *
   *  🔴 IT MUST NOT QUIETLY BECOME A PROMPT INPUT. Feeding it to the prompt would
   *  turn a caller's DECLARATION into an instruction, which is the failure
   *  compose/prompt.ts's `sourceLanguageNote` had to write four sentences to
   *  avoid. Full account: docs/archive/strategy/2026-08-28-multilingual-chain-audit.md §2 hop 7.
   *
   *  ML-1 (2026-10-13): it DOES reach the guard now (`GuardOpts.language`), which
   *  the line above used to rule out for want of a per-language corpus; ML-0
   *  built that corpus (test/fixtures/polish-guard-multilingual.jsonl). It turns
   *  on the per-language rules and the language-drift refusal, both silent when
   *  this is absent. Still not in the prompt. */
  language?: string;
  /** ML-2 (MAIN 2026-10-14): true only when audio:start said delivery 'none'
   *  (set in engine/stt-factory.ts): Notes, recovery legs, continuous
   *  recordings, and the flowmic-web island. Then dictated layout commands may
   *  become line breaks. Such text is not typed into a PC while it is
   *  recorded, but it is NOT guaranteed never to reach one: the phone can send
   *  a Notes row later ("+" multi-select or long-press resend,
   *  apps/mobile/lib/src/session/chat_explicit_delivery.dart), and the web
   *  island writes it into page fields. A PC types a line break as Enter
   *  (desktop inject/sendinput.rs NL-1), and Enter sends in a chat box; making
   *  those later paths safe is NR-253 (ledger). For delivery 'inject' the
   *  prompt keeps "new line" as words and the guard refuses any added line
   *  break. Absent: the PC-bound prompt, guard without an opinion. */
  lineBreaks?: boolean;
  /** Card INC-1e — the read-only context of a PIECE (stt-polish-piece.ts): earlier
   *  un-polished speech, sent in a marked block before the text and never
   *  corrected. Absent or empty ⇒ the legacy whole-text request, byte for byte. */
  context?: string;
  /** Card INC-1e — the caller's cancel (a background piece whose text moved on).
   *  A cancelled call returns internal reason `cancelled`; its result is never
   *  delivered, so the wire value it maps to is never read. */
  signal?: AbortSignal;
  /** Card POL-3 — which rule a NON-EMPTY `context` is framed with (stt-polish-piece.ts
   *  `contextSystemPrompt`). Absent ⇒ the INC-1 piece rule. Ignored without context. */
  contextRule?: ContextRule;
  /** Card LLM-FALLBACK — the managed fallback route (compose/llm-fallback.ts
   *  `llmRouteFor`). Absent ⇒ one model, byte for byte today. */
  llmRoute?: LlmRoute;
  /** LONG-WAIT — ask the smooth and the strict question together (book 06 §5). Set by
   *  engine/stt-factory.ts for our own model on the relay (engine/polish-both-env.ts),
   *  taken out again by obs/terminal-polish-timing.ts for a row nobody waits for. Only a
   *  smooth request without context has a second question to ask. */
  bothAtOnce?: boolean;
}

export interface AttemptTelemetry { ttfbMs: number | null; charsOut: number; finishReason: LlmFinishReason }

/** For the log line `stt.polish.timing` (obs/terminal-polish-timing.ts). Numbers and names only. */
export interface BothFacts { smoothMs: number; strictMs: number | null; won: 'smooth' | 'strict' | 'none'; strictCancelled: boolean }
