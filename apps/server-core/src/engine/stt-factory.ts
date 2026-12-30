// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §3 (one orchestrator per recording; FLOWMIC_STT_*
//     env an illegal value fails loud at startup), §4 (managed-default env gating), §2 (stt:* fan-out)
//   docs/archive/strategy/2026-07-23-mock-billing-design.md §5 (recordSttUsage exactly once —
//     driven from the bridge's onComplete seam), §3 (Free remaining-quota clamp hard cap)
//   docs/strategy/2026-07-23-relaunch-master-plan.md §4.0 C (delivery:'none' =
//     record-only: "at this point the content never went to the PC at all")
//   CLAUDE.md red line: no silent failure; record-only really does stay on the phone; IPs only go into presets
//
// Bootstrap glue: builds the per-socket sttFactory the audio handler consumes.
// The STT tuning env is asserted ONCE at construction (all knobs touched →
// bad values abort start, never a silent fallback). Each audio:start builds a
// fresh SttSessionBridge whose emitter fans stt:* out to the originating mobile
// AND — only when this utterance is actually bound for the PC — the paired PC
// (via the room store). See makeSttEmitter for the delivery gate.

import type { Socket } from 'socket.io';
import type { Delivery, ServerMode } from '@flowmic/protocol';
import type { SettingsRepo } from '../db/repos/settings.repo';
import type { QuotaGuard } from '../billing/quota-guard';
import { withQuotaBudget } from './stt-quota-budget';
import { SttAllowancePool } from '../billing/stt-allowance-pool';
import type { IntegratorSessionCaps } from '../billing/integrator-session-caps';
import { reserveSessionAllowance, settleSessionUsage } from './stt-session-allowance';
import { cappedRemainingSttMs } from '../billing/capped-remaining';
import type { RoomStore } from '../room/store';
import type { TerminalPolishTiming } from './stt-session-polish-timing';
import { bootPolishSpeculative, speculationArmed } from './polish-speculation-env';
import { bootPolishStages } from './polish-stages-env'; // card POL-3
import { bootPolishBoth, polishBothFor } from './polish-both-env'; // LONG-WAIT
import { markFlushSent, markFlushBacklog, markTerminalFinal, markPolishTiming } from '../obs/latency';
import { getAuth, getRoomUuid, getSessionPrefs } from '../socket/wire';
import { overlaySettings } from '../settings/session-overlay';
import type { SttStartArgs } from '../socket/handlers/audio.handler';
import type { SttOrchestrator } from './orchestrator';
import { SttSessionBridge, type SttEmitter, type SttSessionDeps } from './stt-session';
import { assembleSessionSonioxContext, loadRoutings, makeSttOrchestratorFactory, makeManagedDefaultResolver } from '../stt/engine-factory';
import { terminologyTraceFields } from '../stt/terminology-destination';
import { resolveAppCategory, type AppCategory } from '../compose/app-category';
import { polishNeedArg } from '../stt/polish-need';
import { configFromRouting, selectRouting, type Routing } from '../stt/engine-router';
import { DEFAULT_POLISH_STRENGTH, type SttRefine } from '@flowmic/protocol';
import { declaresSegmentNotTranscribed } from '../stt/owed-voice-verdict';
import { log } from '../log';
import { engineMessageForLog, errorPlace } from '../obs/no-text';
import { readOrchestratorTuningFromEnv, assertSttTuningEnv } from '../stt/tuning-env';
import { bootStallWatch } from '../stt/stall-watch';
import { makeFinalTextPipeline } from '../stt/final-text-pipeline';
import { readSttPolish } from '../stt/stt-polish-settings';
import { readSttRefine } from '../stt/stt-refine-settings';
import { refineFloorMs } from '../stt/stt-refine';
import type { RefineLlmDeps } from '../stt/stt-refine-llm';
import { buildDictionaryReplacer } from '../compose/dictionary-replace';
import { streamerFor } from '../compose/llm';
import { limitedForTrial } from '../compose/trial-output-limit';
import { resolveReplacementRules, resolveScenarioContext } from '../compose/scenario-context';
import { buildScenarioBlock } from '../compose/scenario';
import { declaredFormsOf, type DeclaredTermForms } from '../stt/declared-forms';
import { LlmNotConfiguredError, resolveLlmConfigWithSource, type SelectedLlmConfig } from '../compose/llm-config';
import type { PolishDeps, PolishSkipReason } from '../stt/stt-polish';
import { ServerError } from '../errors';
import { newTraceId, trace, traceEnabled, tracedList } from '../trace/pipeline-trace';

export interface SttFactoryDeps {
  settings: SettingsRepo;
  mode: ServerMode;
  /** Room presence so stt:* also reaches the paired PC (injection target). */
  store: RoomStore<Socket>;
  /** Remaining monthly STT budget → this session's QUOTA ceiling (see
   *  withQuotaBudget), and the llm_tokens valve for the polish leg. Not a
   *  "clamp" since fix-025: it is a ceiling of its own with its own action, not a
   *  smaller value written over the engine-session one. */
  quota: QuotaGuard;
  /** card MP-1 — the per-key sub-quota reader (`billing/integrator-quota.ts`).
   *  Absent on a deployment with no integrator arm, which makes every key read
   *  answer 0 and therefore refuse — never Infinity (design §5). */
  integratorKeys?: { remainingMs(keyId: string, at: number): number };
  integratorSessions?: IntegratorSessionCaps;
}

/**
 * The stt:* fan-out gate (GA-02, P0 privacy red line).
 *
 * The originating mobile ALWAYS receives every stt:* frame — it is the device
 * that is speaking and the timeline entry lives there. The paired PC leg is
 * gated on this utterance's delivery intent, fixed at audio:start and passed
 * through immutably (audio.handler):
 *
 *   delivery 'inject' → the utterance is bound for the PC, fan out.
 *   delivery 'none' (record-only) → "at this point the content never went to the PC at all" (master-plan §4.0 C).
 *
 * Before this gate, audio:start was correctly withheld from the PC (F-2375)
 * but every stt:interim / stt:final / stt:level still reached it, and with a
 * persistent capsule up (a phone IS present) controller.ts onInterim painted
 * record-only text straight into the preview band. The whole content leg is
 * withheld here, not just the injectable ones:
 *   - stt:error / stt:engine-status: a record-only utterance's engine trouble
 *     is not the PC's business; forwarding it only manufactures an alarm on a
 *     device that has no stake in the session (and no way to act on it);
 *   - audio:auto-stopped (hard cap, emitted through this same emitter): the PC
 *     never saw this utterance BEGIN, so it must not be told that it ended —
 *     mirroring audio:stop's `fannedOut` discipline in audio.handler.
 * Net contract: for delivery:'none', the PC socket receives NOTHING about this
 * utterance from the STT layer. Withholding is not a silent failure — the
 * mobile still gets the full truth, including errors.
 *
 * GA-04: the mobile leg is resolved PER FRAME through `resolveSocket`, not
 * closed over at audio:start. A session that survives a socket drop (audio
 * registry grace) rebinds to the phone's NEW socket, and stt:final must land
 * there — a captured socket would emit into a dead transport forever. While the
 * session is inside its grace window the resolver returns null: the phone is
 * simply absent (not a swallowed error — it gets the timeline entry on the next
 * sync), and the PC leg, when this utterance is bound for it, keeps flowing.
 */
export function makeSttEmitter(args: {
  resolveSocket: () => Pick<Socket, 'emit'> | null;
  store: Pick<RoomStore<Socket>, 'getPc'>;
  roomUuid: string | null;
  delivery: Delivery;
  /** Card S2-02 — see the call below. Absent ⇒ no exhaustion budget frame; the
   *  auto-stop frame itself is byte-identical either way. */
  onQuotaExhausted?: () => void;
}): SttEmitter {
  const fanOutToPc = args.delivery !== 'none' && args.roomUuid !== null;
  // 🔴 REQ-12-05 INSTRUMENT — see the two blocks below. Per-utterance state; the
  // emitter is built per audio:start, so its lifetime IS the utterance's.
  let interims = 0;
  let lastInterimChars = 0;
  return {
    emit(event, payload): void {
      // V2-05 (requirement ⑥) t1. This is the ONE seam every stt:* event passes through
      // and it already holds the room, so the mark costs nothing and cannot be
      // bypassed by a future emit path. Marked before delivery: t1 is "the engine
      // produced a result", not "who received it" — fanning out to a PC that is not there must not
      // change the STT segment.
      if (event === 'stt:final' && args.roomUuid !== null) markTerminalFinal(args.roomUuid, payload);
      // Forensic only: Soniox (and peers) already put `[error_type] …` on the
      // wire message, but nothing wrote it to server.log — so a phone banner
      // reading STT_CONFIG_MISSING could sit next to `stt.pool selected
      // soniox` with zero greppable refusal. Log BEFORE emit so a dead socket
      // still leaves the fact.
      if (event === 'stt:error') {
        const p = payload as { code?: unknown; message?: unknown; retryable?: unknown };
        log.warn('stt.error emitted', {
          code: p.code,
          message: engineMessageForLog(p.message),
          retryable: p.retryable,
          room: args.roomUuid,
        });
      }
      // 🔴 REQ-12-05 — THE ONE FACT NOBODY COULD READ.
      //
      // Device-line measured (2026-08-12, frozen 0.2.61) that the phone shows an
      // EMPTY "Transcribing…" row for the whole hold on BOTH the LAN leg and the cloud
      // leg. On LAN the cause is settled and structural (sherpa-local was batch
      // final-only). On the CLOUD leg the two surviving explanations —"the
      // engine produced no interim at all" and "interims flowed and the phone
      // did not paint them"— are indistinguishable from every artefact we have:
      // no log line, no counter, and nothing on the phone that says a frame
      // arrived. A screen recording can say "it did not appear" and nothing
      // about WHY, which is exactly the position W8-3 was in.
      //
      // So the fact is written down at the one instant it is knowable, in the
      // one seam every stt:* frame must cross. FIRST interim only — an utterance
      // emits several per second and this is a forensic line, not a trace.
      // ⚠️ INSTRUMENTATION, NOT A FIX: no delivery behaviour changes here.
      // `chars` and not the text: a preview is user speech.
      if (event === 'stt:interim') {
        const p = payload as { text?: unknown; segment_idx?: unknown };
        interims += 1;
        lastInterimChars = typeof p.text === 'string' ? p.text.length : -1;
        if (interims === 1) {
          log.info('stt.interim first frame of this utterance', {
            chars: lastInterimChars,
            segment_idx: p.segment_idx,
            room: args.roomUuid,
            fan_out_to_pc: fanOutToPc,
          });
        }
      }
      // 🔴 REQ-12-05 ROUND 2 — WHAT THE FIRST-FRAME LINE COULD NOT SAY.
      //
      // Device-line read the line above as `chars:1` on the LAN leg and saw no
      // growing text on screen. That reading is compatible with TWO opposite
      // worlds —"the engine produced exactly one interim" and "the engine
      // produced forty and the phone painted none of them"— because a
      // first-frame-only instrument answers "did any arrive" and was being
      // asked "how many, and did they grow". One value, two questions.
      //
      // So the utterance's totals are written when it closes. `stt:final` is the
      // right instant and this is the right seam: every terminal frame crosses
      // here (that is why markSttFinal is here too).
      // ⚠️ KNOWN GAPS, stated rather than papered over: a soft-segment rollover
      // emits more than one stt:final, so several summaries per hold are normal
      // and the counts are cumulative; and an utterance that dies on stt:error
      // emits none — there, the WARN above is the line, and its absence next to
      // a missing summary is itself the reading.
      // ⚠️ Counts only, never the text: a preview is user speech.
      if (event === 'stt:final') {
        log.info('stt.interim utterance summary', {
          interims,
          last_chars: lastInterimChars,
          room: args.roomUuid,
          fan_out_to_pc: fanOutToPc,
        });
      }
      // 🔴 card S2-02 — THE ONE TRIGGER OF THE EXHAUSTION BUDGET FRAME.
      //
      // Hooked HERE, on the frame that already carries the verdict, rather than
      // given a clock of its own. `audio:auto-stopped{reason:'quota_exhausted'}`
      // is the shipped answer to 「why did this recording end」 (card W8-4, and
      // engine/stt-session-autostop.ts spells out that origin and reason are two
      // vocabularies on purpose). A second computation of 「the account is spent」
      // anywhere else would be a second author for that question, which is this
      // repo's #1 bug shape — and the two would disagree the first time CR-Q's
      // mid-recording re-read moved the deadline.
      //
      // BEFORE the emit below, so the meter reaches zero and THEN the recording
      // is reported over. The reverse order shows a user a recording that ended
      // for no visible reason, then explains it a frame later.
      //
      // ⚠️ NOT fanned out to the PC, and that is not an oversight — the frame
      // goes only to the socket the pusher was built for (the phone). A PC in
      // this room may be a different account, and its remaining minutes are its
      // own question (billing/budget-push.ts's header).
      if (event === 'audio:auto-stopped'
        && (payload as { reason?: unknown } | null)?.reason === 'quota_exhausted') {
        args.onQuotaExhausted?.();
      }
      args.resolveSocket()?.emit(event, payload);
      if (!fanOutToPc || args.roomUuid === null) return;
      args.store.getPc(args.roomUuid)?.emit(event, payload);
    },
  };
}

/**
 * Build a per-socket sttFactory: `(args) => SttOrchestrator`. The returned
 * closure is handed to registerAudioHandlers for each connection.
 */
export function makeSttSessionFactory(
  deps: SttFactoryDeps,
): (socket: Socket, args: SttStartArgs) => SttOrchestrator {
  // Fail-loud at boot: touch every FLOWMIC_STT_* parser so bad env aborts start.
  assertSttTuningEnv();
  const speculativeOn = bootPolishSpeculative(); // card INC-1f — read once, fail-loud
  const polishStages = bootPolishStages(speculativeOn); // card POL-3 — read once, fail-loud (refuses context+kick and the pair with speculation)
  const bothInForce = bootPolishBoth({ mode: deps.mode, speculativeOn, stages: polishStages }); // LONG-WAIT — read once, fail-loud
  const stallWatch = bootStallWatch(); // card NR-448 — read once; a value nobody knows is off with a warning, never a failed start
  const allowances = new SttAllowancePool();
  const build = makeSttOrchestratorFactory({
    settings: deps.settings,
    mode: deps.mode,
    orchestratorOptions: { ...readOrchestratorTuningFromEnv(), ...(stallWatch !== null ? { stallWatch } : {}) },
  });
  // card A7 — built once, reused by BOTH the refine second pass and the
  // pipeline trace below, so neither one silently falls through the managed
  // pool tier the live session actually used. See the export's own header in
  // stt/engine-factory.ts for why this is a fresh resolver, not the live
  // session's own instance.
  const managedDefault = makeManagedDefaultResolver();
  return (socket, args) => {
    // The room is resolved ONCE here (audio:start time), not per frame: the
    // delivery intent is fixed for the utterance, so the fan-out decision is
    // too. A room switch mid-utterance would otherwise silently redirect
    // content — the session is torn down on that edge instead.
    const roomUuid = getRoomUuid(socket);
    // 🔴 2026-09-03 (owner Q6 note, design D2) — THE PHONE'S PREFERENCES COME
    // FROM THIS audio:start's `prefs` (audio.handler.ts → setSessionPrefs), NOT
    // THE DATABASE. Every read of a phone-owned key on this
    // audio:start (card terms, polish, refine, the card behind the polish
    // prompt) goes through this overlay; a phone that pushed a bundle is
    // answered from it and NEVER from a stored row, and a frame that carried
    // none (old APK) gets `deps.settings` back unchanged. `stt.routings` and
    // `llm.config` are not phone-owned and keep reading the database through
    // the same object (the overlay delegates them), so the resolvers below take
    // ONE repo and there is no second answer to "which settings does this
    // session use". Snapshotted per audio:start, same cadence as before.
    const settings = overlaySettings(deps.settings, getSessionPrefs(socket));
    // card CTX-1 — the target PC's focused-app CATEGORY (process name only,
    // never the window title), snapshotted at audio:start like the settings
    // above. 'coding' adds the default developer vocabulary to Soniox's
    // `context` (stt/engine-factory.ts sonioxDefaultTermsFor); anything else,
    // or no PC focus seen, leaves the frame exactly as before.
    // 04 §3.3-c: a speaker-declared `focus_category` (SttStartArgs.focusCategory) wins outright, no room fallback.
    const appCategory = resolveAppCategory(args.focusCategory, () => (roomUuid !== null ? deps.store.getFocusProcess(roomUuid) : undefined));
    const emitter = makeSttEmitter({
      // GA-04: the audio handler supplies a resolver that follows the session
      // across a reconnect; without one (unpaired/local session) the emitter
      // stays bound to the socket that started the utterance, as before.
      resolveSocket: args.resolveSocket ?? ((): Socket => socket),
      store: deps.store,
      roomUuid,
      delivery: args.delivery,
      // card S2-02 — supplied by the audio handler, which is the layer that
      // holds the socket AND the account this session is metered under.
      ...(args.onQuotaExhausted ? { onQuotaExhausted: args.onQuotaExhausted } : {}),
    });
    // 🔴 fix-025 (BILLING FACE). This line used to read
    //     const hardLimitMs = deps.quota.remainingSttMs(args.userId);
    // and hand the result to the bridge as `hardLimitMs`, i.e. it wrote a BILLING
    // number into the ENGINE-SESSION ceiling. Two consequences, both live:
    //   ① the engineering ceiling became "whatever this account has left this
    //      month" — 1,200,000 ms for a fresh free account against a 300,000 ms
    //      default, hours for pro. The value meant to CLAMP was REPLACING;
    //   ② the session's `limitOrigin` still said `engine_session`, because the
    //      only thing that ever wrote `quota_budget` was `clampHardLimitMs`, which
    //      has never had a production caller. Post-N1-B4 that origin ROLLS OVER,
    //      so the billing wall did not merely go unlabelled — it went off.
    // The remaining budget is now declared as itself (see withQuotaBudget), and
    // the engine-session ceiling is left to AUDIO_DEFAULTS where it belongs: this
    // layer knows about money, not about how long a vendor session may run.
    // 🔴 card MP-6 — AND THE CAP, WHEN THERE IS ONE. A site-demo visitor is
    // metered to FlowMic's demo account, whose month is hours; what they may
    // actually speak is their own per-browser grant. Taking only the payer's
    // number here would leave the page counting down to a zero that ends
    // nothing — the cap would be a picture of a ceiling. One author for both
    // readings (billing/capped-remaining.ts), because `budget-push.view` renders
    // this same quantity and a disagreement between them is invisible.
    // 🔴 card MP-1 — AND THE INTEGRATOR KEY'S SUB-QUOTA, when this room has one.
    // Read ONCE here and re-read by the refresher below, because a key spends
    // its cycle while the recording runs (other visitors on the same page are
    // speaking into the same ceiling). Read through the same `Math.min` as the
    // other two ceilings so the wall, the meter and the admission gate cannot
    // disagree.
    const keyRemainingMs = (): number | undefined => (
      args.integratorKeyId === undefined ? undefined
        : deps.integratorKeys?.remainingMs(args.integratorKeyId, Date.now()) ?? 0
    );
    const quotaBudgetMs = cappedRemainingSttMs(deps.quota, args.userId, args.capUserId, keyRemainingMs());
    // FINAL pipeline (06 §5), snapshotted at audio:start: resolve THIS user's
    // preferred-terminology rules (scenario-card terms with their aliases ∪
    // dictionary packs) ONCE and build the pure alias→canonical replacer, then
    // compose it with the F-2249 normalizer. Per-session snapshot (not a cached
    // singleton): each audio:start re-reads settings, so a settings:update
    // between recordings is naturally picked up on the next take, while a single
    // utterance's terminology is frozen — and there is zero I/O at final time.
    // resolveReplacementRules fails LOUD on a corrupt scenario.card (same
    // SETTINGS_SCHEMA_INVALID contract as compose) — the audio handler's catch
    // surfaces it as stt:error, never a silent empty replacer (red line: no silent failure).
    const replacementRules = resolveReplacementRules(settings, args.userId);
    const finalText = makeFinalTextPipeline(buildDictionaryReplacer(replacementRules));
    // WP-R4-6 ⑤⑥ + M4/M6: per-session stt.polish snapshot — see resolvePolishDep
    // for the full contract (fail-loud settings, provenance, the llm valve).
    // 🔴 card EMB-15 — an integrator (embedded) room never reaches a language
    // model, whatever the host's stored switch or the visitor's own prefs say:
    // both would spend the HOST's model on a STRANGER's words (privacy draft
    // C-2). `{ armed:false }` with no `unavailable` is the existing SILENT-OFF
    // state — nothing was asked for, no amber mark, stt:final byte-identical —
    // which is the truthful answer: polish did not run and no failure happened.
    // No wire value is new (`polish_reason` stays the frozen four). The default
    // for an unknown room is polish-as-before, so a wiring gap fails toward
    // today's behaviour; test/emb15-integrator-no-llm.test.ts pins the wiring.
    const polish: PolishArming = args.integratorRoom === true
      ? { armed: false }
      : resolvePolishDep({ settings, quota: deps.quota }, args.userId, replacementRules.map((r) => r.canonical), args.sourceLang, appCategory, args.delivery === 'none', declaredFormsOf(replacementRules));
    // Per-session `stt.refine` snapshot, same cadence + fail-loud discipline as
    // the polish leg. Since 2026-09-04 the second pass is an LLM smoothing pass
    // over the delivered text, so it needs an llm.config and a live llm_tokens
    // valve — NOT a batch STT engine. When either is missing the dep is simply
    // absent and the reason is LOGGED, because a switch that is on and does
    // nothing must at least be explainable.
    const refineSetting = readSttRefine(settings, args.userId);
    // 🔴 card POL-8 (NR-261, 15-MESSAGE-STATES.md §2.0-c freeze rule ③, R12):
    // a PC-path press (`delivery:'inject'`) never arms the second pass. Its tail
    // row was injected the moment the final shipped, so an `stt:refined` could
    // only rewrite the phone's copy of words that already left — history would
    // stop matching what was delivered, with no mark. No dep ⇒ `kickRefine`
    // returns before any LLM call ⇒ nothing is metered. `args.delivery` is the
    // handler's `parsed.data.delivery ?? 'inject'` (audio.handler.ts), and
    // shipped phones always send the key (mobile wire_payloads.dart
    // `'delivery': delivery.name`), so "absent" is a pre-0.1.0 client and is
    // read as the PC path. Notes (`'none'`, including every recovery leg —
    // ptt_backfill.dart pins `Delivery.none`) keep today's behaviour.
    const refineForDelivery = args.delivery === 'none';
    const refine = refineSetting.enabled && args.integratorRoom !== true && refineForDelivery // card EMB-15: refine is an LLM pass too
      ? resolveRefine(deps, args.userId, refineSetting, replacementRules.map((r) => r.canonical), args.sourceLang, appCategory)
      : undefined;
    // ── pipeline trace (off unless FLOWMIC_TRACE_PIPELINE) ──────────────────
    // Everything below is gathered ONLY when tracing is on, so the untraced path
    // pays nothing: `selectRouting` re-reads settings, and doing that on every
    // audio:start to feed a disabled logger would be a real cost for no reader.
    //
    // 🔴 These three records answer the question the existing WARN lines cannot.
    // They are not "what went wrong" — they are "what did this session actually
    // use", and they sit at the three places a terminology setting can die on
    // the way to the engine: it was never resolved; it was resolved but this
    // engine is not told hotwords at all; or the correction leg that would have
    // consumed it was never armed.
    const traceId = newTraceId();
    if (traceEnabled()) {
      const tracedRouting = selectRouting(args.sourceLang, loadRoutings(deps.settings, args.userId), managedDefault);
      const engineId = tracedRouting?.engine_id;
      trace('session.start', traceId, {
        user_id: args.userId,
        server_mode: deps.mode,
        session_mode: args.mode,
        source_lang: args.sourceLang,
        target_lang: args.targetLang,
        engine: engineId ?? '(no routing matched)',
        model: tracedRouting?.model,
        polish: polish.armed
          ? { armed: true, strength: readSttPolish(settings, args.userId).strength ?? DEFAULT_POLISH_STRENGTH }
          : { armed: false, reason: polish.unavailable ?? '(switch is off)' },
        refine: refineSetting.enabled
          ? {
              requested: true,
              armed: refine !== undefined,
              ...(refineForDelivery ? {} : { reason: 'delivery-inject' }),
              floor_ms: refineFloorMs(refineSetting),
            }
          : { requested: false },
      });
      trace('terms.resolved', traceId, {
        rule_count: replacementRules.length,
        ...tracedList(replacementRules.map((r) => r.canonical)),
        alias_count: replacementRules.reduce((n, r) => n + (r.aliases?.length ?? 0), 0),
      });
      // The honest statement about biasing: the SOURCE of terminology is
      // engine-independent, the DESTINATION is not. FunASR is told hotwords,
      // Soniox a `context` string (user terms, plus the card CTX-1 category
      // default), every other engine nothing — the table is
      // stt/terminology-destination.ts, the same one the engine decorators read,
      // so this record cannot say "not delivered" while the engine was told.
      trace('hotwords', traceId, terminologyTraceFields(
        engineId,
        replacementRules.length,
        assembleSessionSonioxContext(settings, args.userId, appCategory, args.sourceLang),
      ));
    }
    // A visitor without an account: the model gets a maximum length (book 22 §4.3). Nobody else has this key.
    const trialModel = args.capUserId !== undefined ? { streamerFor: limitedForTrial(streamerFor) } : {};
    const allowance = deps.mode !== 'saas' ? undefined : reserveSessionAllowance(allowances, {
      userId: args.userId, keyId: args.integratorKeyId, roomId: getAuth(socket)?.deviceId ?? '',
      payerMs: () => deps.quota.remainingSttMs(args.userId),
      ...(args.capUserId ? { trial: { id: args.capUserId, ms: () => deps.quota.remainingSttMs(args.capUserId!) } } : {}),
      keyMs: keyRemainingMs, planCapMs: deps.quota.continuousCapMs(args.userId), visitors: deps.integratorSessions,
    });
    try { return new SttSessionBridge({
      traceId,
      build: (session, language, userId, vad) => {
        // The terminology the ENGINE is told (FunASR hotwords / Soniox context)
        // comes from the same overlay as the replacer above — one card, both
        // destinations. Routings inside `build` stay on the database.
        const buildWithPrefs: SttSessionDeps['build'] = (s, l, u, v) => build(s, l, u, v, { settings, ...(appCategory !== undefined ? { appCategory } : {}), ...(args.continuous === true ? { continuous: true } : {}), ...(args.recoveryLeg === true ? { recoveryLeg: true } : {}) }); // RC-1, CTX-1, SEAM-2 F2
        const reservedBuild: SttSessionDeps['build'] = (s, l, u, v) => {
          allowance?.install(s);
          return buildWithPrefs(s, l, u, v);
        };
        const built = withQuotaBudget(reservedBuild, quotaBudgetMs, deps.quota, args.capUserId, keyRemainingMs)(session, language, userId, vad);
        // WP2-6a: one author of the flush-sent stamp is raceFlushFinal; this
        // is only the room wiring. Soft-segment flushes before audio:stop
        // no-op inside markFlushSent (no pending leg yet).
        if (roomUuid !== null) {
          built.orchestrator.flushSentHook = (backlog): void => { markFlushBacklog(roomUuid, backlog ?? null); markFlushSent(roomUuid); };
        }
        // card HANGUP-3 — the ONE production writer; read by orchestrator-terminal.ts `emitTerminalFinal`.
        built.orchestrator.segmentNotTranscribedDeclared = declaresSegmentNotTranscribed(args.clientCaps);
        return built;
      },
      emitter,
      userId: args.userId,
      mode: args.mode,
      sourceLang: args.sourceLang,
      ...(args.targetLang !== undefined ? { targetLang: args.targetLang } : {}),
      // card CV-1 — carried, not interpreted: the bridge echoes these on the terminal final (engine/stt-session-receipt.ts).
      ...(args.recovery !== undefined ? { recovery: args.recovery } : {}),
      ...(args.recoveryLeg === true ? { recoveryLeg: true } : {}), // card SEG-1b — read by the bridge's soft-segment polish gate
      // NR-138 item 5 (book 22 §4.10) — charged ⇒ commit min(ms, hold); an engine failure with no usable transcript
      // ⇒ the hold goes back whole and nothing is committed. One function, in stt-session-allowance.ts. *** billing ***
      onComplete: (ms, byok, chars, failure, received) =>
        settleSessionUsage(allowance, ms, byok, chars, failure, (m, b, c, f, r) => (r !== undefined ? args.onComplete(m, b, c, f, r) : f === undefined ? args.onComplete(m, b, c) : args.onComplete(m, b, c, f)), received), // NR-224: received
      onStopped: (receivedMs) => allowance?.noteStopped(receivedMs),
      ...(args.onPolishUsage !== undefined ? { onPolishUsage: args.onPolishUsage } : {}),
      ...(roomUuid !== null ? { onPolishTiming: (t: TerminalPolishTiming): void => markPolishTiming(roomUuid, { ...t }) } : {}), // card INC-1c
      finalText,
      // `traceId` is attached HERE rather than inside resolvePolishDep so that
      // function keeps answering exactly one question ("can polish run, and with
      // what"). A correlation id is not part of that answer — it is plumbing for
      // the trace, and threading it through the arming logic would put a
      // diagnostic concern inside the decision the census polices.
      ...(polish.armed ? { polish: { llm: polish.llm, deps: { ...polish.deps, traceId, ...trialModel, ...polishBothFor(bothInForce, polish.llm) }, ...polishNeedArg(args.polishWhen, args.sourceLang, replacementRules) } } : {}), // 04 §3.3-e
      ...(args.continuous === true ? { continuous: true } : {}), // card SEG-1 — read by the bridge's soft-segment polish gate
      // 🔴 POLISH-1 (owner, 2026-08-11) — production delivers the polish ON THE
      // FINAL again. This line said `'detached'` from 0.2.59 (7976cc3) until now,
      // and the detached pass HAS NO DELIVERY CODE: `runDetachedPolish` computes
      // the correction, meters it, and ends at "stt.polish produced a correction
      // but there is no safe carrier — withheld" plus a bare `return`. So for
      // every release in between, an account with polish ON paid for a correction
      // and received the bare final. owner was told what reverting costs — the
      // utterance's latency contains the LLM's again, budget
      // `800ms + 20ms/char` capped at `6s` (stt-polish.ts `polishBudgetMs`) — and
      // ruled to revert regardless.
      //
      // 🔴 WHAT THE ACTIVATION TRIPLE MISSED, and it is the thing to fix before
      // anyone selects `'detached'` here again: all three of its legs are about
      // the mobile CONSUMER (which row `_applyRefined` lands on, which APK carries
      // that fix, how many phones took it). Not one of them is "the server emits
      // anything at all". Discharging all three would not have delivered one
      // character to anybody, because nothing on this side sends. A precondition
      // list that omits the delivery itself cannot be completed by satisfying it.
      //
      // ⚠️ STATED, NOT OMITTED, and that is a decision. Deleting this key would
      // produce identical behaviour — `stt-session.ts`'s accessor defaults to
      // `'sync'` — and it is deliberately not done that way.
      // [[SttSessionDeps.polishDelivery]] says "the choice is a dep, not a
      // comment, so a census can enforce it", and a census can only police a
      // literal that exists. With the key absent this file makes no claim at all,
      // the production decision lives in a `??` two files away where the census
      // does not look, and the next person to add a line here starts from blank
      // space with no constraint attached to it. The census in
      // test/polish-delivery-census.test.ts now pins this exact pair — one
      // selector, and it says `'sync'` — so DELETING this line fails as loudly as
      // flipping it (measured both ways; the deletion direction is recorded there).
      // What a census cannot say is whether the selected mode DELIVERS: that is
      // "THE DELIVERY JOIN" in test/stt-session-bridge.test.ts, which feeds this
      // literal to a real bridge and asserts the polished text reaches the client.
      polishDelivery: 'sync',
      ...(!polish.armed && polish.unavailable !== undefined ? { polishUnavailable: polish.unavailable } : {}),
      ...(speculationArmed({ switchOn: speculativeOn, polishArmed: polish.armed, mode: args.mode, ...(args.continuous === true ? { continuous: true } : {}), ...(args.recoveryLeg === true ? { recoveryLeg: true } : {}), ...(args.polishWhen !== undefined ? { polishWhen: args.polishWhen } : {}) }) ? { polishSpeculative: true } : {}), // card INC-1f
      ...(polishStages === 'context' ? { polishStages: 'context' as const } : {}), // card POL-3 — armed per session by stt-session-units.ts `unitPolishFor`
      ...(refine !== undefined ? { refine: { ...refine, deps: { ...refine.deps, ...trialModel } } } : {}),
    }); } catch (error) { allowance?.abort(); throw error; }
  };
}

/**
 * What `stt.polish` resolved to for ONE audio session.
 *
 * RT-1 replaced a bare `| undefined` with this, because `undefined` was answering
 * two questions: "the user did not ask for polish" and "the user asked and we
 * could not give it". The wire needs to tell those apart — the second one paints
 * PolishSkippedMark, the first one must paint nothing at all.
 */
export type PolishArming =
  | { armed: true; llm: SelectedLlmConfig; deps: PolishDeps }
  /** `unavailable` present ⇔ polish was ON and could not be armed. */
  | { armed: false; unavailable?: PolishSkipReason };

/**
 * WP-R4-6 ⑤⑥: per-session stt.polish snapshot, SAME cadence + fail-loud
 * discipline as the dictionary leg. readSttPolish is the production GET anchor
 * of the settings-key-drift pair — present-but-malformed throws
 * SETTINGS_SCHEMA_INVALID here (audio:start), surfaced by the audio handler's
 * catch as stt:error (same contract as scenario.card). When ON, the LLM config is
 * resolved from the SAME shared `llm.config` resolver compose uses (no new model
 * identity). The resolved config is FROZEN into the bridge for this utterance, so a
 * settings:update mid-session cannot change it (next take re-snapshots). When
 * OFF, the bridge receives no `polish` dep → its stt:final shape is
 * byte-identical to today (no polish field). `protectedTerms` are the SAME
 * per-session dictionary canonicals the deterministic leg uses (lead-controller ruling,
 * 2026-07-24): polish output that drifts one is guard-rejected.
 *
 * M4: the config is resolved WITH provenance (resolveLlmConfigWithSource) and
 * handed to the bridge as a SelectedLlmConfig, so the polish meter judges BYOK
 * by "who provided it", never by key shape. (The old "polish is NOT metered in 0.1.0"
 * note here was an expired truth — v0.2.3 added the second recordLlmUsage site
 * in audio.handler.ts, and this snapshot is what feeds its flag.)
 *
 * M6 (0.3.0): the llm_tokens VALVE now covers this path. ensureQuota('llm') is
 * checked once per session at audio:start-snapshot time; exhausted ⇒ polish is
 * disabled for THIS session (loud forensic line, STT itself untouched — the
 * valve is protection against malicious use that a person speaking within his minutes
 * never meets, book 22 §4.6, not a product gate, so it must never fail the recording). Same
 * a-switch-that-is-on-and-does-nothing-must-be-explainable stance as the refine
 * leg below. Standalone mode NOOPs inside ensureQuota, so the valve only ever
 * closes in saas. Any non-QUOTA_EXCEEDED throw FROM THE VALVE is rethrown — fail
 * loud (see the asymmetry note in RT-1a below for why that stays narrow).
 *
 * 🔴 RT-1a (0.3.0, seventh task book): an unresolvable `llm.config` DEGRADES to
 * "no polish this session" (bare final) instead of failing the recording. It used
 * to propagate: resolveLlmConfigWithSource throws LLM_INVALID_MODEL when there is
 * no managed default and the user's row is absent/malformed, the throw travelled
 * up makeSttSessionFactory into audio.handler's audio:start catch, and the user
 * got stt:error + a failed ack — i.e. THE MICROPHONE DID NOT OPEN. That was
 * mostly latent while stt.polish defaulted OFF; RT-1 turns it ON for everyone, at
 * which point every account without a usable LLM loses the ability to record at
 * all. owner's red line for this feature is "correction is an enhancement — if any
 * link in the chain fails, it must degrade to the status quo; it must never happen
 * that 'the correction didn't run ⇒ the user saw nothing at all'", and a refused
 * audio:start is exactly "the user saw nothing at all".
 *
 * It degrades UNCONDITIONALLY — deliberately NOT split by "who turned polish on". The
 * plan document (2026-08-07-realtime-async-correction-plan-and-soniox-fluency-
 * research.md §3.2) proposed keeping fail-loud for users who explicitly opted in;
 * the lead controller ruled the red line wins, because a refused recording is the same product
 * outcome whoever flipped the switch. Two things fall out and both were checked
 * rather than assumed: there is no PROVENANCE to branch on (the value records
 * WHAT was chosen, never WHO chose it — card C8 added `strength`, so the schema
 * is no longer `{enabled}` alone, but it still carries no provenance and the
 * argument is unchanged); and nothing in the repo consumes such a distinction —
 * there is no LLM availability/health/last-error surface anywhere (P-8 handoff §5
 * row 1: the compose frames carry no engine identity at all). Building the
 * distinction would have been a capability with no caller (anti-façade).
 *
 * The catch is UNCONDITIONAL rather than narrowed to LLM_INVALID_MODEL, and that
 * is the safer direction here, not the lazier one:
 *   - `managedLlmConfig` throws a plain Error when FLOWMIC_MANAGED_LLM_ENABLED is
 *     set but the env is malformed. Narrowing would let one typo in
 *     /etc/flowmic-app/env brick dictation for the WHOLE deployment — a worse
 *     blast radius than the per-account case this card exists to fix. That
 *     env's fail-loud is NOT lost: compose/index.ts calls the same resolver and
 *     does not catch, so translate/organize still refuses loudly.
 *   - it cannot hide a broken settings repo: the SAME repo answered twice already
 *     on this very audio:start (resolveReplacementRules above, readSttPolish two
 *     lines up), so a repo-level failure fails loud before control reaches here.
 * ⚠️ NOT a return to legacy's silent default: legacy fell back to a
 * DEFAULT_POLISH_LLM_CONFIG endpoint. This degrades to NO polish — it never
 * invents a model to send the user's speech to.
 *
 * ⚠️ The valve's narrow rethrow above is deliberately left alone, and it costs
 * nothing new: audio.handler already calls `guard.ensureQuota(userId,'stt')`
 * BEFORE building the factory and fails audio:start on any throw, so a guard that
 * is broken enough to throw a TypeError has already refused the recording one
 * layer up. Widening here would buy no reachable behaviour.
 *
 * ✅ RT-1 CLOSES the account this block used to register ("the degrade is silent
 * TO THE USER (server WARN only)"). It needed "a dep shape that can say 'on but
 * unusable'" — that is [[PolishArming]] — and it turned out to need NO mobile
 * copy at all: `polish:'skipped'` already paints PolishSkippedMark
 * (`chat_utterance.dart` records the entry id → `chat_flow_page.dart` →
 * `PolishSkippedMark`), and its copy "Polish not applied · original text used" is exactly true here.
 *
 * NR-123 (owner 2026-09-29): NOTHING configured is its own wire reason,
 * `not_configured` (`LlmNotConfiguredError`, compose/llm-config.ts), because
 * "nobody set a model up" and "the model is broken" have different fixes. Every
 * other config failure and the valve still normalize to `llm_error`. A phone
 * older than NR-123 has a CLOSED `kSttPolishReasons` set, parses the new value
 * to null and paints its generic "polish skipped · raw text" mark — never a
 * success. Fine-grained detail stays in the two WARN lines below.
 */
export function resolvePolishDep(
  deps: Pick<SttFactoryDeps, 'settings' | 'quota'>,
  userId: string,
  protectedTerms: readonly string[],
  /** The session's spoken language, for the polish diagnostics ONLY — see
   *  PolishDeps.language. Optional so the arming path stays callable from tests
   *  that do not model a language; production always passes it. */
  sourceLang?: string,
  /** NR-245: the focused-app category, for the polish guard's known terms. */
  appCategory?: AppCategory,
  /** ML-2: true when audio:start said delivery 'none' (PolishDeps.lineBreaks;
   *  that text can still reach a PC later, see there and NR-253). */
  lineBreaks?: boolean,
  /** Card R2: the terms' declared wrong forms for the guard (PolishDeps.declaredForms). */
  declaredForms?: readonly DeclaredTermForms[],
): PolishArming {
  // Fail-loud PRESERVED: a present-but-malformed `stt.polish` row still throws
  // SETTINGS_SCHEMA_INVALID. That answers a DIFFERENT question ("your settings row is broken",
  // which the user can fix) from "the LLM isn't usable" (which they often cannot), and it is
  // not the LLM leg RT-1a is degrading.
  const polishSetting = readSttPolish(deps.settings, userId);
  // OFF ⇒ no `unavailable`: nothing was asked for, so nothing is owed an
  // explanation, and stt:final must stay byte-identical to today.
  if (!polishSetting.enabled) return { armed: false };
  // RT-1a: correction is an ENHANCEMENT — an unusable LLM degrades to a bare
  // final, it never refuses the recording. Full argument in the doc block above.
  let llm: SelectedLlmConfig;
  try {
    llm = resolveLlmConfigWithSource(deps.settings, userId);
  } catch (err) {
    // Forensics must be enough to ACT on: the code says WHICH failure (a missing
    // row vs a malformed one vs a bad managed env all arrive here), the place
    // says which check, and the user id says whose. "No silent failure" is not satisfied
    // by recording THAT something failed, only by recording enough to fix it.
    log.warn('stt.polish disabled for this session — llm.config is unusable (bare final delivered)', {
      userId,
      code: err instanceof ServerError ? err.code : 'non-ServerError',
      detail: errorPlace(err),
    });
    return { armed: false, unavailable: err instanceof LlmNotConfiguredError ? 'not_configured' : 'llm_error' };
  }
  try {
    deps.quota.ensureQuota(userId, 'llm');
  } catch (err) {
    if (err instanceof ServerError && err.code === 'QUOTA_EXCEEDED') {
      log.warn('stt.polish disabled for this session — llm_tokens valve exhausted', {
        userId,
        detail: engineMessageForLog(err.message),
      });
      return { armed: false, unavailable: 'llm_error' };
    }
    throw err;
  }
  return {
    armed: true,
    llm,
    // Card C8: the per-session correction strength travels with the other
    // per-session polish input. `readSttPolish` has already resolved an absent
    // field to the default, so this is total by the time it gets here.
    deps: {
      protectedTerms: [...protectedTerms],
      ...(declaredForms !== undefined ? { declaredForms } : {}),
      ...(appCategory !== undefined ? { appCategory } : {}),
      strength: polishSetting.strength ?? DEFAULT_POLISH_STRENGTH,
      // Diagnostic only (PolishDeps.language). The session SNAPSHOT value, which
      // is the honest answer to 「which language did this session believe it was
      // hearing」 — deliberately not the engine's per-final observation, because
      // this dep is frozen at audio:start and a field that silently meant two
      // different things depending on the caller would be worse than none.
      ...(sourceLang !== undefined ? { language: sourceLang } : {}),
      // ML-2: explicit false for PC-bound sessions, so the guard refuses an
      // added line break (Enter sends in a chat box).
      ...(lineBreaks !== undefined ? { lineBreaks } : {}),
      // Card A4 (owner ruling 2026-08-24): the scenario card now reaches the
      // realtime correction pass. Built HERE, at the audio:start snapshot, for
      // the same reason the terminology rules are: a settings:update mid-session
      // must not change what this utterance is being corrected against, and the
      // block has to be byte-stable across the session or every sentence pays a
      // prefix-cache miss.
      //
      // 🔴 The app-scenario descriptor (source ②) is deliberately NOT resolved
      // here. It needs the focus process_name, which lives on the compose path's
      // room presence and is not a fact this layer has; inventing one would put
      // a second answer to "what application is this" in the tree, which is the
      // thing ScenarioInferenceStore exists to prevent. Professions, domains and
      // preferred terminology all flow — those are the parts a user typed.
      scenarioBlock: buildScenarioBlock(resolveScenarioContext(deps.settings, userId)),
    },
  };
}

/**
 * Build the refine dep — the LLM leg of the second pass — or `undefined` when
 * this session cannot run one. Every `undefined` here is logged with its reason.
 *
 * 🔴 2026-09-04: THIS USED TO PICK AN STT ENGINE, AND THAT IS WHY THE FEATURE
 * NEVER RAN. It resolved the session's routing and demanded a whole-utterance
 * BATCH mode; funasr / soniox / deepgram / openai-realtime have none, so on
 * production the switch was ON and the log said 「streaming-only — no second
 * pass」 forever. The pass now smooths TEXT with an LLM (stt/stt-refine-llm.ts),
 * so there is no engine question left to ask — it works on every routing.
 *
 * Shaped deliberately like [[resolvePolishDep]], because it degrades for the
 * same reasons and must degrade the same way: an unusable LLM config or an
 * exhausted llm_tokens valve turns the second pass OFF for this session, loudly
 * in the log, and NEVER refuses the recording. The user keeps the delivered
 * text, which is the whole product; the smoothing is an improvement on top of
 * it.
 */
export function resolveRefine(
  deps: Pick<SttFactoryDeps, 'settings' | 'quota'>,
  userId: string,
  cfg: SttRefine,
  protectedTerms: readonly string[],
  sourceLang?: string,
  appCategory?: AppCategory,
): { cfg: SttRefine; llm: SelectedLlmConfig; deps: RefineLlmDeps } | undefined {
  let llm: SelectedLlmConfig;
  try {
    llm = resolveLlmConfigWithSource(deps.settings, userId);
  } catch (err) {
    // Enough to ACT on: WHICH failure (a missing row vs a malformed one vs a bad
    // managed env all arrive here), which check, and whose account.
    log.warn('stt.refine disabled for this session — llm.config is unusable (no second pass)', {
      userId,
      code: err instanceof ServerError ? err.code : 'non-ServerError',
      detail: errorPlace(err),
    });
    return undefined;
  }
  try {
    deps.quota.ensureQuota(userId, 'llm');
  } catch (err) {
    if (err instanceof ServerError && err.code === 'QUOTA_EXCEEDED') {
      log.warn('stt.refine disabled for this session — llm_tokens valve exhausted', { userId, detail: engineMessageForLog(err.message) });
      return undefined;
    }
    throw err;
  }
  return {
    cfg,
    llm,
    deps: {
      protectedTerms: [...protectedTerms],
      ...(appCategory !== undefined ? { appCategory } : {}),
      // The SAME block the polish and compose paths get, from the same builder:
      // one card, and three consumers that cannot describe the speaker
      // differently. Built at the audio:start snapshot so a settings:update
      // mid-recording cannot change what this utterance is smoothed against.
      scenarioBlock: buildScenarioBlock(resolveScenarioContext(deps.settings, userId)),
      // 🔴 Reaches the PROMPT here, unlike PolishDeps.language which is
      // diagnostic only — a smoothing pass over a whole paragraph is where
      // language drift actually happens. An unknown tag still says nothing (see
      // refineLanguageRule): English is what WE speak when we have none of the
      // user's, never what we rewrite the user into.
      ...(sourceLang !== undefined ? { language: sourceLang } : {}),
    },
  };
}
