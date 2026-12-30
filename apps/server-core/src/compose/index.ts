// SPEC-REF:
//   docs/archive/strategy/R1-TASK-CARDS.md WP-R1-4 (compose + scenario pipeline)
//   apps/server-core/src/socket/handlers/compose.handler.ts (the mount point —
//     calls deps.composeFactory per compose:start)
//   apps/server-core/src/bootstrap.ts (the WIRING ROOT — the controller wires
//     `composeFactory: createComposeFactory({ settings: db.settings, usage:
//     usageTracker })` into registerComposeHandlers; this module never imports
//     bootstrap)
//
// The compose subsystem's public surface. createComposeFactory closes over the
// SettingsRepo and returns the per-compose:start factory the handler expects:
// each call resolves the LLM config + three-source scenario context from that
// user's settings, assembles the stable-prefix system prompt, and returns a
// ComposeRun that streams the turn (fail-loud on LLM failure — never reinjects
// raw STT text).

import type { ComposeOrchestrator } from '../engine/orchestrator';
import type { SettingsRepo } from '../db/repos/settings.repo';
import type { UsageTracker, MeteredPrincipalRef } from '../billing/usage-tracker';
import { streamerFor as defaultStreamerFor, type LlmStreamer } from './llm';
import { resolveLlmConfigWithSource, resolveByokLlm } from './llm-config';
import { llmRouteFor } from './llm-fallback';
import { resolveScenarioContext, resolveReplacementRules } from './scenario-context';
import { buildScenarioBlock } from './scenario';
import { renderSystemPrompt } from './prompt';
import { createComposeRun } from './orchestrator';
import { buildDictionaryReplacer } from './dictionary-replace';
import { assertComposeInput, type ComposeInputCap } from './input-cap';
import { limitedForTrial } from './trial-output-limit';
import { COMPOSE_BUDGET_MS } from './mode';
import { ScenarioInferenceStore, SCENARIO_INFERENCE_CONSENT_KEY, type ScenarioInferenceSeams } from './scenario-infer-store';
import { overlaySettings, type SessionPrefs } from '../settings/session-overlay';
import { appCategoryDescriptorFor, type FocusCategoryDeclaration } from './app-category';
import { resolveDescriptor, type ResolvedDescriptor } from './scenario-inference';
import { newTraceId, trace, traceEnabled, tracedText } from '../trace/pipeline-trace';

/** Args the compose handler passes per compose:start. `processName` is the
 *  focus-target seam (source ②) — optional, unset until desktop focus tracking
 *  is wired (see app-category.ts). */
export interface ComposeStartArgs {
  userId: string;
  task: 'translate' | 'organize' | 'draft_polish';
  sourceText: string;
  sourceLang?: string;
  targetLang?: string;
  processName?: string;
  /** 04 §3.3-c — the speaker's own `compose:start.focus_category`, present only
   *  when declared (app-category.ts `focusCategoryArg`). Declared ⇒ the
   *  app-scenario descriptor comes only from it and `processName` is ignored. */
  focusCategory?: FocusCategoryDeclaration;
  /** 04 §3.4-a — the person's request, present only when it is IN EFFECT
   *  (`composeRequestArg`: task organize, not blank). Present ⇒ the organize
   *  request template and the request profile of the guard; the run reports
   *  it through `requestApplied()`, which is what the handler echoes. */
  request?: string;
  /** 2026-09-03 (design D2) — the bundle THIS compose:start carried in its
   *  `prefs` field (compose.handler.ts → wire.ts setSessionPrefs). The scenario
   *  card, its terms and the inference consent are read from it through
   *  `overlaySettings`; `llm.config` stays on the database. `null`/absent ⇒
   *  an old phone ⇒ the database, exactly as before. Bootstrap closes the
   *  factory over the socket to supply it; the handler is untouched. */
  sessionPrefs?: SessionPrefs | null;
  /**
   * card MP-9 — WHY this turn's tokens land on `userId`, and WHO SPOKE, as the
   * compose:start admission recorded it (`principalRefOf(socket)`).
   *
   * 🔴 IT RIDES THE ARGS FOR THE REASON `sessionPrefs` DOES: the factory is
   * built once per process and the scenario-inference call it schedules never
   * passes back through the handler, so the socket is out of reach by the time
   * that call is metered. Supplied at the same seam
   * (`bootstrap-connection-handlers.ts`), which is the one place a socket and
   * the factory are both in hand.
   *
   * Absent (old wiring, tests) ⇒ `{}` ⇒ NULL on both columns, i.e. 「this
   * admission did not record it」.
   */
  principal?: MeteredPrincipalRef;
  /** The text comes from a visitor without an account in a trial room: a request that
   *  has no maximum length of its own gets one (trial-output-limit.ts). */
  trialVisitor?: true;
}

export interface ComposeFactoryDeps {
  settings: SettingsRepo;
  /**
   * M6 (0.3.0 task book): the LLM meter, for the scenario-inference call — the
   * one LLM path that ran completely unmetered (scenario-infer-call.ts, 8 s
   * budget, platform key under the managed default). REQUIRED, not defaulted:
   * a defaulted no-op meter is this repo's #1 façade class (a dial that cannot
   * move), so the compiler forces every constructor — bootstrap passes the real
   * tracker, tests state their noop explicitly.
   */
  usage: Pick<UsageTracker, 'recordLlmUsage'>;
  /** Injectable fetch (LAN smoke / tests). Defaults to node-native fetch. */
  fetch?: typeof globalThis.fetch;
  /** Injectable streamer dispatcher (tests). Defaults to the protocol dispatch. */
  streamerFor?: (protocol: 'openai-compatible' | 'anthropic') => LlmStreamer;
  /** Per-turn LLM budget (ms). Defaults to COMPOSE_BUDGET_MS. */
  budgetMs?: number;
  /** How much one call may send to a model FlowMic pays for (`composeInputCapFor`,
   *  passed by bootstrap). null = a person's own relay, no limit. */
  inputCap?: ComposeInputCap | null;
  /**
   * V2-08 seams only — clock, scheduler, log sink, bounds. The store itself is
   * ALWAYS constructed below, so production and tests run the same construction
   * path and there is no configuration in which the scenario-inference wiring
   * quietly is not there.
   */
  inference?: ScenarioInferenceSeams;
}

/**
 * Everything of a turn that is made out of the request: the words after the
 * dictionary replaced them, and the instructions around them. One builder for the
 * factory below and for `composeInputSize`, so that what is measured is what is sent.
 */
function composeInput(settings: Pick<SettingsRepo, 'read'>, args: ComposeStartArgs, appScenario: ResolvedDescriptor | undefined) {
  const ctx = resolveScenarioContext(settings as SettingsRepo, args.userId, appScenario);
  const scenarioBlock = buildScenarioBlock(ctx);
  // §4.1 source ③ deterministic-replacement leg: build the alias→canonical
  // replacer from the SAME terminology sources the scenario block references,
  // and apply it to the correction INPUT (the user message) in run() BEFORE the
  // LLM sees it — the pipeline's `dictionary replacement` step, sitting ahead of the scenario
  // correction. The raw source_text ROW (as spoken) is never rewritten by this
  // (the server compose reads source_text, it does not persist it).
  // (Built before the prompt since 04 §3.4-a: the request is spoken too, so the
  // same vocabulary fixes its terms; the guard is handed this same string.)
  const replacer = buildDictionaryReplacer(resolveReplacementRules(settings as SettingsRepo, args.userId));
  const request = args.task === 'organize' && args.request !== undefined ? replacer.apply(args.request) : undefined;
  const system = renderSystemPrompt(
    {
      task: args.task,
      ...(args.sourceLang !== undefined ? { source_lang: args.sourceLang } : {}),
      ...(args.targetLang !== undefined ? { target_lang: args.targetLang } : {}),
      ...(request !== undefined ? { request } : {}),
    },
    scenarioBlock,
  );
  return { ctx, scenarioBlock, replacer, request, system };
}

/** Characters the model would be sent for this turn. Asks nobody and starts nothing
 *  (the factory may start an inference call). Read by billing/trial-compose-gate.ts and
 *  input-cap.ts. */
export function composeInputSize(settingsRepo: SettingsRepo, args: ComposeStartArgs): { text: number; around: number } {
  const settings = overlaySettings(settingsRepo, args.sessionPrefs ?? null);
  const { replacer, system } = composeInput(settings, args, declaredAppScenario(args));
  return { text: [...replacer.apply(args.sourceText)].length, around: [...system].length };
}

/** 04 §3.3-c: a declared focus category answers source ② by itself — no
 *  process name, no override lookup, no inference call. Same built-in
 *  descriptor table and the same validation as the room-focus path. */
function declaredAppScenario(args: ComposeStartArgs): ResolvedDescriptor | undefined {
  if (args.focusCategory?.declared !== true) return undefined;
  const builtin = appCategoryDescriptorFor(args.focusCategory.category);
  return resolveDescriptor(builtin !== undefined ? { builtin } : {});
}

/**
 * Build the compose factory the handler injects. The returned function is called
 * once per compose:start; it reads settings synchronously (node:sqlite), so any
 * bad scenario.card / llm.config throws HERE (fail loud → the handler's catch
 * emits compose:error before a single delta is streamed).
 */
export function createComposeFactory(
  deps: ComposeFactoryDeps,
): (args: ComposeStartArgs) => ComposeOrchestrator {
  const streamerFor = deps.streamerFor ?? defaultStreamerFor;
  const budgetMs = deps.budgetMs ?? COMPOSE_BUDGET_MS;
  // ONE store per server process — createComposeFactory is called once from
  // bootstrap, and the per-process descriptor cache is the whole reason V2-08 is
  // Option C rather than Option B. A store per compose:start would re-ask the model
  // for every sentence, which is the design that was rejected.
  const inference = new ScenarioInferenceStore({
    settings: deps.settings,
    streamerFor,
    // *** billing call site (LLM metering) — the THIRD recordLlmUsage site ***
    // M6: the scenario-inference round trip spends real tokens on the resolved
    // LLM config (the platform's key under the managed default), and until 0.3.0
    // it was the one LLM call with no meter at all. Same single llm bucket as
    // compose + polish — owner ruling ⑨ (2026-08-04): usage is NOT split per
    // engine, no per-engine dimension is added. BYOK is waived inside the
    // tracker, keyed off the SAME provenance judgement the compose turn uses.
    // card MP-9 — the principal comes from the store, which got it from the
    // compose:start that scheduled this call. This closure is built ONCE per
    // process, so it cannot read it from anywhere else, and a value invented
    // here would name whichever session happened to construct the factory.
    recordUsage: (userId, tokensIn, tokensOut, isByok, principal): void => {
      deps.usage.recordLlmUsage(userId, { is_byok: isByok }, tokensIn, tokensOut, principal);
    },
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.inference ?? {}),
  });
  return (args: ComposeStartArgs): ComposeOrchestrator => {
    // 🔴 2026-09-03 — the phone-owned reads (card, terms, consent) go through
    // this overlay; `llm.config` deliberately stays on `deps.settings` below,
    // because the model endpoint is the account's configuration, not the
    // phone's. Same object shape either way, so the resolvers are unchanged.
    const settings = overlaySettings(deps.settings, args.sessionPrefs ?? null);
    // M4: provenance-carrying resolution (T7). `selected` answers "who gave it" —
    // the BYOK judgement below must never degrade to key shape.
    const selected = resolveLlmConfigWithSource(deps.settings, args.userId);
    const cfg = selected.cfg;
    const byok = resolveByokLlm(selected);
    // Before the inference below, which may ask a model too. A person's own key
    // is his own bill.
    if (deps.inputCap && !byok) assertComposeInput(deps.inputCap, args.sourceText, () => composeInputSize(deps.settings, args));
    // §4.1 source ②. The store answers from override > builtin > cached
    // inference synchronously; on a miss it schedules ONE off-band LLM call
    // (behind the consent gate) and returns undefined, so this turn contributes
    // no app-scenario line rather than waiting for a model.
    // Design D8: the consent is handed to the store AS DATA, read through the
    // overlay — the phone owns it (owner Q3 a). The store still parses and
    // gates it; only WHERE the row comes from changed. Variable key on purpose
    // (no settings-key-drift anchor until a UI SET literal exists — see the
    // CONSENT_KEY doc in scenario-infer-store.ts).
    const appScenario = args.focusCategory?.declared === true
      ? declaredAppScenario(args)
      : inference.resolve({
        userId: args.userId,
        cfg,
        byok,
        consent: { row: settings.read(args.userId, SCENARIO_INFERENCE_CONSENT_KEY)?.value },
        // card MP-9 — this turn's admission, forwarded rather than re-derived.
        ...(args.principal !== undefined ? { principal: args.principal } : {}),
        ...(args.processName !== undefined ? { processName: args.processName } : {}),
      });
    const { ctx, scenarioBlock, replacer, request, system } = composeInput(settings, args, appScenario);
    // ── pipeline trace (off unless FLOWMIC_TRACE_PIPELINE) ──────────────────
    // The compose turn's own correlation id. It is NOT the audio session's:
    // compose:start is a separate client verb that may arrive for text the user
    // typed, so pretending the two are one session would be a join that is
    // sometimes false. The records carry `task` and the user id, which is what
    // actually lets a reader line a turn up with the utterance behind it.
    const traceId = newTraceId();
    if (traceEnabled()) {
      // 🔴 The one record that answers "did my scenario card reach the model".
      // `block_present:false` with a non-empty card would mean the card resolved
      // to nothing; an empty card legitimately produces no block at all. The
      // counts are what tell those two apart without reading the user's words.
      trace('compose.scenario', traceId, {
        task: args.task,
        user_id: args.userId,
        professions: ctx.professions.length,
        domains: ctx.domains.length,
        app_context: appScenario?.descriptor ?? null,
        app_context_source: appScenario?.source ?? null,
        term_count: ctx.terms.length,
        replacer_rule_count: replacer.ruleCount,
        block_present: scenarioBlock.length > 0,
        block: tracedText(scenarioBlock),
      });
    }
    // LLM-FALLBACK: undefined unless the switch is on and this is the managed default.
    const llmRoute = llmRouteFor(selected);
    return createComposeRun(cfg, system, byok, {
      llmSource: selected.source,
      ...(llmRoute ? { llmRoute } : {}),
      streamerFor: args.trialVisitor ? limitedForTrial(streamerFor) : streamerFor,
      budgetMs,
      replace: (text) => replacer.apply(text),
      ...(request !== undefined ? { request } : {}),
      traceId,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
  };
}

/**
 * 04 §3.4-a — the ONE answer to "is this compose:start's request in effect".
 * Only organize honours it; a blank request carries no instruction, so treating
 * it as absent loses nothing. Returns a spread-ready object so an absent request
 * leaves ComposeStartArgs without the key (byte-identical to before).
 */
export function composeRequestArg(data: { task: string; request?: string | undefined }): { request?: string } {
  return data.task === 'organize' && data.request !== undefined && data.request.trim() !== '' ? { request: data.request } : {};
}

export { type ComposeRun, type ComposeUsage, readComposeUsage, readComposeOutput, readComposeRequestApplied, createComposeRun } from './orchestrator';
// W2-2 output guard. The guard function is exported for the resident evaluation
// (`verify/eval/run-eval.mjs --mode=guard` bundles THIS source, never a copy);
// the error class is exported because the compose handler catches it by type.
export {
  guardComposeOutput,
  ComposeOutputRejectedError,
  COMPOSE_OUTPUT_REJECTED_CODE,
  type ComposeGuardInput,
  type ComposeGuardVerdict,
  type ComposeGuardRule,
  type ComposeGuardRepair,
  type ComposeGuardTask,
} from './output-guard';
export { composeInputCapFor } from './input-cap';
export { resolveScenarioContext, resolveReplacementRules } from './scenario-context';
export { buildDictionaryReplacer, type DictionaryReplacer, type TermRule } from './dictionary-replace';
export { buildScenarioBlock, SCENARIO_DELIMITERS, type ScenarioContext } from './scenario';
export { renderSystemPrompt, renderTaskTemplate, promptLanguageName } from './prompt';
// M4: the provenance-carrying resolver + judgement are the billing surface;
// isByokLlm stays exported for the DIAG probe only (see its 🔴 warning).
export {
  resolveLlmConfigWithSource,
  resolveByokLlm,
  managedLlmConfig,
  isByokLlm,
  type SelectedLlmConfig,
  type LlmConfigSource,
} from './llm-config';
export { appCategoryFor, appCategoryDescriptor, type AppCategory } from './app-category';
// V2-08 surface. Deliberately NARROW: the store (the thing bootstrap-adjacent
// code and tests construct), its two dep shapes, and ResolvedDescriptor — which
// is now part of resolveScenarioContext's signature and therefore public whether
// this line exists or not. The rest of scenario-inference / scenario-infer-call
// stays module-internal and is imported by path where it is genuinely needed:
// re-exporting names nothing consumes is how a barrel file turns into a façade.
export {
  ScenarioInferenceStore,
  type ScenarioInferenceDeps,
  type ScenarioInferenceSeams,
} from './scenario-infer-store';
export { type ResolvedDescriptor } from './scenario-inference';
export { taskUsesLlm, SCENARIO_CORRECTION_BUDGET_MS, COMPOSE_BUDGET_MS, type ComposeMode, type ComposeTask } from './mode';
export { streamerFor, streamOpenAiCompatible, streamAnthropic, type LlmEvent, type LlmStreamOpts, type LlmStreamer } from './llm';
