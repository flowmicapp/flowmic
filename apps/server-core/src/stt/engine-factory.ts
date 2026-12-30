// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §3 (SttEngineId → constructor; one
//     orchestrator instance per recording), §4 (reads settings stt.routings,
//     re-resolved on every audio:start; BYOK determination = the matched
//     routing's api_key is user-supplied and non-empty, 'EMPTY' counts as a
//     platform endpoint), §5 (hotwords)
//   docs/strategy/2026-07-23-lan-model-defaults.md (referenced by preset id; the
//     code adds no new
//     hardcoded IP — the default comes from the preset seeded by settings.defaults)
//   CLAUDE.md red line: the singular stt.routing key must never come back to
//     life; no implicit fallback
//   Adapted from legacy stt/orchestrator-factory.ts (mechanism kept as-is).
//
// "settings → routings → orchestrator" glue + the engine-id → ctor switch. Each
// call loads the user's stt.routings snapshot (node:sqlite settings repo is
// synchronous) and builds one SttEngineOrchestrator whose sync engine factory
// closes over it — pickEngine runs at spawn time (start / soft-segment /
// reconnect) so a settings update takes effect on the next segment.

import { createRequire } from 'node:module';
import type { ServerMode, SttEngineId } from '@flowmic/protocol';
import type { SettingRow, SettingsRepo } from '../db/repos/settings.repo';
import { isByokEnabled } from '../settings/byok';
import { isSeedMarked } from '../settings/provenance';
import { resolveReplacementRules } from '../compose/scenario-context';
import type { EngineOpenOptions, SttEngine, SttEngineConfig } from './engines/base';
import { SttEngineError, unexpectedCloseError } from './engines/base';
import {
  configFromRouting, selectRoutingWithSource, SttConfigMissingError,
  type EngineFactory, type Routing, type SelectedRouting,
} from './engine-router';
import { makePoolManagedDefault } from './pool-routing';
import { RecordingFailover } from './recording-failover';
import { isStreamingEngine } from './streaming-engines';
import { buildHotwords, type SttDictionaryEntry } from './hotwords';
import { assembleSonioxContext, dictationContextTerms, type SonioxContextAssembly, type SonioxDefaultTerms } from './terminology-context';
import { terminologyDestinationFor } from './terminology-destination';
import { CODING_DEFAULT_TERMS_CAP, categoryDefaultTerms, defaultTermsForLanguage } from './coding-terms';
import type { AppCategory } from '../compose/app-category';
import { log } from '../log';
import { resolveSttFaultStallMs, withSttFaultStall } from './fault-stall';
import { SttEngineOrchestrator } from './orchestrator-core';
import { DEFAULT_ENGINE_IDLE_HANGUP_MS, PRESS_ENGINE_IDLE_HANGUP_MS, spawnTimeoutForEngine, type OrchestratorOptions } from './orchestrator-types';
import type { AudioSession } from './audio/session';
import type { VadGate } from './vad-gate';
import { localEngineCanServe } from './sherpa/model-resolve';
import { noteLocalSpokenLanguage } from './sherpa/last-spoken';
import { FunasrEngine } from './engines/funasr';
import { DEEPGRAM_WS_BASE, DeepgramEngine } from './engines/deepgram';
import { OpenAiRealtimeEngine, REALTIME_BASE_URL } from './engines/openai-realtime';
import { OpenAiWhisperEngine } from './engines/openai-whisper';
import { CustomOpenAiCompatibleEngine } from './engines/custom-openai-compatible';
import { FunspeechHttpEngine } from './engines/funspeech-http';
import { SherpaLocalEngine } from './engines/sherpa-local';
import { DialRefusedError, DialUnresolvedError, PinnedEndpoint, dialRoleForMode, type DialCheckOptions } from '../net/endpoint-dial';
import { boundedAnswer, ENGINE_ANSWER_MAX_BYTES } from './engine-text-limit';

/** Module specifier for the PRIVATE cloud-STT adapters (H6/P2). Held in a
 *  variable, and loaded through `createRequire`, for one specific reason:
 *  **esbuild cannot statically follow a non-literal specifier**, so this package
 *  is never pulled into the desktop Tauri sidecar bundle
 *  (`apps/desktop/scripts/build-sidecar.mjs` runs esbuild with `bundle:true` —
 *  a literal `import('@flowmic/stt-cloud')` WOULD be inlined by it, dynamic or
 *  not). Same idiom as `sherpa-local.ts` / `db/connection.ts`.
 *  The env override exists for deployments that install the package outside the
 *  workspace layout; absent → the bare workspace name. */
function cloudSpecifier(): string {
  // Read per call, not once at module load: the env is set by the deployment and
  // module-load order is not something this file gets to assume. (It also makes
  // the loader testable against a fixture, which is the only way the SUCCESS
  // path of an optional load can be proven at all.)
  return process.env.FLOWMIC_STT_CLOUD_MODULE ?? '@flowmic/stt-cloud';
}
const cloudRequire = createRequire(import.meta.url);

/** Shape of the private package, expressed in SERVER-CORE's own types — so if
 *  `packages/stt-cloud/src/host.ts` drifts from `engines/base.ts`, the drift
 *  shows up as a type error at the `createEngine(...)` call below. */
interface CloudEngineModule {
  createEngine(
    id: SttEngineId,
    cfg: SttEngineConfig,
    host: { SttEngineError: typeof SttEngineError; unexpectedCloseError: typeof unexpectedCloseError },
    deps?: { connect?: (url: string, options: { headers: Record<string, string> }) => unknown },
  ): SttEngine;
}

/**
 * Load a cloud (private, closed-source) engine, or throw BY NAME.
 *
 * 🔴 FAIL-LOUD IS THE ENTIRE POINT. An optional dynamic load that silently
 * no-ops is this repo's #1 bug shape, and here the silent version would be
 * catastrophic in a specific way: it would fall back to *some other engine* and
 * the user would be transcribed by a vendor nobody chose. So there is NO
 * fallback path — a self-hosted build that somehow reaches `engine_id:'soniox'`
 * gets an exception naming the id, the specifier, and the reason. Paradigm
 * copied from `managed-default.ts` (ENABLED-but-invalid throws at startup).
 */
export function requireCloudEngine(id: SttEngineId, cfg: SttEngineConfig, dial?: PinnedEndpoint): SttEngine {
  const spec = cloudSpecifier();
  let mod: CloudEngineModule;
  try {
    mod = cloudRequire(spec) as CloudEngineModule;
  } catch (err) {
    throw new Error(
      `SttEngine '${id}' requires the private package '${spec}', which is not installed in this build. `
      + 'This is EXPECTED in a self-hosted / open-source build: cloud vendor adapters are not part of it '
      + '(owner 2026-08-02 H1 + H3). Configure a local engine instead. '
      + `Underlying load error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof mod?.createEngine !== 'function') {
    // The module resolved but is not the thing we expected. Saying so beats
    // `undefined is not a constructor` three frames later.
    throw new Error(`'${spec}' loaded but exports no createEngine() — cannot build SttEngine '${id}'`);
  }
  const host = { SttEngineError, unexpectedCloseError };
  // NR-15: `@flowmic/stt-cloud` `createEngine(id, cfg, host, deps)` — `deps.connect` is its ws seam.
  return dial ? mod.createEngine(id, cfg, host, { connect: dial.connectWs }) : mod.createEngine(id, cfg, host);
}

/**
 * Concrete engine-id → constructor switch. Each bundled engine has exactly one
 * production reference, here — so a `grep <EngineName>` from the repo root
 * surfaces the wiring chain (anti-façade). Covers the six protocol engines +
 * the 7th built-in `sherpa-local` + the private cloud engines (loaded, not
 * bundled).
 *
 * ⚠️ The `_exhaustive: never` default is an ASSET, not boilerplate: it is the
 * only landing point in card §4 that the compiler catches. Adding a registry
 * must not
 * dismantle it — that is exactly why B15 chose option (a) (name in the union)
 * over (b) (separate opaque id space).
 */
export const defaultEngineFactory: EngineFactory = (
  id: SttEngineId,
  withDial: SttEngineConfig,
): SttEngine => {
  // NR-15: a pinned dial (user endpoint on the relay) becomes each engine's own
  // connect/fetch seam; no engine sees the field itself.
  const { dial, ...cfg } = withDial;
  const ws = dial ? { connect: ((url: string, options?: { headers?: Record<string, string> }) => dial.connectWs(url, { ...options, maxPayload: ENGINE_ANSWER_MAX_BYTES })) as never } : {};
  const http = dial ? { fetch: sttDialFetch(dial) } : {};
  switch (id) {
    case 'funasr':                   return new FunasrEngine(cfg, ws);
    case 'deepgram':                 return new DeepgramEngine(cfg, ws);
    case 'openai-realtime':          return new OpenAiRealtimeEngine(cfg, ws);
    case 'openai-whisper':           return new OpenAiWhisperEngine(cfg, http);
    case 'custom-openai-compatible': return new CustomOpenAiCompatibleEngine(cfg, http);
    case 'funspeech-http':           return new FunspeechHttpEngine(cfg, http);
    case 'sherpa-local': {
      // 🔴 WP3 C13 (2026-08-18): refuse BY NAME what the model cannot do,
      // never "recognise" it as something nearby. The seeded `'*'` route sends
      // every spoken language here on a self-hosted box, and for a language
      // outside the model's five the recogniser returns punctuation dressed as
      // a transcript with a clean exit (measured: French → 「La Mer.」, German
      // → 「.」 — see SHERPA_MODEL_LANGUAGES beside the model manifest). A user
      // whose words silently become 「.」 has no error to act on; this throw
      // rides the same rails as an unroutable language and reaches the phone
      // as a coded stt:error.
      //
      // 🔴 THE CODE IS NOW THE PRECISE ONE (owner granted it 2026-08-17). The
      // paragraph this replaces is kept, because it is the record of what a
      // pending grant costs and it was right to ship the nearest TRUE sentence
      // in the meantime rather than an invented one:
      //   「⚠️ The CODE is the nearest true sentence, not the ideal one.
      //    STT_CONFIG_MISSING says 「该语言尚未配置识别引擎」/"No STT engine
      //    configured for this language" — true here (no configured engine CAN
      //    do this language) and its action … is the right action. The precise
      //    sentence … would be a NEW code, and codes are owner-granted; the
      //    proposal is registered in the WP3 handback. STT_POOL_NO_ROUTE was
      //    considered and does NOT fit …」
      // What the old code got wrong was not truth but DIRECTION: it sends a
      // reader to look for an absence when what they have is a mismatch — an
      // engine is configured, they can see it configured, and the message says
      // nothing is. The registry entry for STT_LANGUAGE_UNSUPPORTED carries the
      // full argument and the measurements behind it.
      // 🔴 LM-CAT (2026-08-22): the question this gate asks CHANGED. It used
      // to ask "can the (one) model recognise this language" — the refusal
      // above was measured against SenseVoice's five. There is now a CATALOG
      // of packs (sherpa/model-catalog.ts), so the synchronous question here
      // is "does ANY catalog row claim this language". French/German/… pass
      // this gate today because downloadable packs claim them; whether a
      // covering pack is actually DOWNLOADED is resolved at open() and
      // refused there as STT_CONFIG_MISSING with the settings-download
      // action (model-resolve.ts) — "not downloaded yet" and "physically
      // cannot" are two facts with two codes, and this line only owns the
      // second one.
      // LANG-MATCH (06 §3.1 ②): a language the choice table marks as having no
      // good model is refused here too, unless the user picked one by hand.
      if (!localEngineCanServe(cfg.language)) {
        throw new SttConfigMissingError(cfg.language, 'STT_LANGUAGE_UNSUPPORTED');
      }
      return new SherpaLocalEngine(cfg);
    }
    case 'soniox':                   return requireCloudEngine(id, cfg, dial);
    default: {
      const _exhaustive: never = id;
      throw new Error(`UnknownSttEngineId: ${String(_exhaustive)}`);
    }
  }
};

/**
 * NR-15 — wrap a factory for ONE user-supplied endpoint. Every engine it builds
 * dials through a `PinnedEndpoint` (cfg.dial → defaultEngineFactory), and its
 * `open()` first awaits that endpoint's verdict, so a refused address ends the
 * leg before any socket exists, with a non-retryable `SETTINGS_SCHEMA_INVALID`
 * (the phone reads it as 「one of your saved settings is not valid」,
 * mobile recording_strings.dart `sttStallSettingsInvalid`). An unresolvable host
 * is a retryable `STT_NETWORK_DROP`, which is what a failed DNS lookup inside a
 * ws engine already answered.
 * `existing` lets a caller that already checked (the console TEST route) dial
 * the very verdict it showed.
 */
export function withUserEndpointDial(
  inner: EngineFactory,
  opts: DialCheckOptions,
  existing?: PinnedEndpoint,
): EngineFactory {
  return (id, cfg) => {
    const target = userDialTarget(id, cfg.endpoint);
    if (target === '' || id === 'sherpa-local') return inner(id, cfg); // vendor default URL / no network
    const dial = existing ?? new PinnedEndpoint(target, opts);
    return guardOpen(inner(id, { ...cfg, dial }), dial);
  };
}

function settingRefusal(err: DialRefusedError): SttEngineError {
  return new SttEngineError('SETTINGS_SCHEMA_INVALID', `own STT engine endpoint refused: ${err.message}`, false);
}

/** The pinned fetch as an HTTP engine's seam: a refusal it raises mid-request
 *  (a redirect it will not follow) is a setting too. The HTTP engines pass an
 *  `SttEngineError` from their fetch through unchanged. */
function sttDialFetch(dial: PinnedEndpoint): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    try {
      return boundedAnswer(await dial.fetch(input, init));
    } catch (err) {
      throw err instanceof DialRefusedError ? settingRefusal(err) : err;
    }
  }) as typeof globalThis.fetch;
}

/** Engines that dial their vendor's fixed host and never read `endpoint`
 *  (`buildUrl` in engines/deepgram.ts, `open` in engines/openai-realtime.ts). */
const FIXED_HOST_ENGINES: Partial<Record<SttEngineId, string>> = {
  deepgram: DEEPGRAM_WS_BASE,
  'openai-realtime': REALTIME_BASE_URL,
};

/** RL-3: the URL an engine will really dial for this row, which is what the
 *  dial check must judge. For a fixed-host engine a stored `endpoint` is never
 *  dialled, so it is not judged either. '' ⇒ the engine's own default. */
export function userDialTarget(id: SttEngineId, endpoint: string | undefined): string {
  return FIXED_HOST_ENGINES[id] ?? endpoint?.trim() ?? '';
}

function guardOpen(engine: SttEngine, dial: PinnedEndpoint): SttEngine {
  const open = async (opts?: EngineOpenOptions): Promise<void> => {
    const v = await dial.verdict();
    if (!v.ok) {
      throw v.kind === 'refused'
        ? new SttEngineError('SETTINGS_SCHEMA_INVALID', `own STT engine endpoint refused: ${v.reason}`, false)
        : new SttEngineError('STT_NETWORK_DROP', `own STT engine endpoint could not be resolved: ${v.reason}`, true);
    }
    try {
      await engine.open?.(opts);
    } catch (err) {
      // A refusal raised by the dial itself (a host other than the checked one,
      // a literal address outside the role) is the same setting problem as a
      // refused verdict, not a network drop (cold-open-verdict.ts would call
      // any uncoded error STT_NETWORK_DROP).
      if (err instanceof DialRefusedError) throw settingRefusal(err);
      if (err instanceof DialUnresolvedError) throw new SttEngineError('STT_NETWORK_DROP', err.message, true);
      throw err;
    }
  };
  // RL-3: a request to the endpoint must not outlive the engine that made it.
  const close = (): Promise<void> => {
    dial.close();
    return engine.close();
  };
  return new Proxy(engine, {
    get(target, prop) {
      if (prop === 'open') return open;
      if (prop === 'close') return close;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** 🔴 MOVED to `./streaming-engines` 2026-08-02 (L2) to break a module cycle —
 *  the pool layer needs this answer and this file now imports the pool layer.
 *  RE-EXPORTED here so every existing importer (`http/probe-routes.ts`, tests)
 *  is untouched. The §4a trap warning moved with the code; read it there. */
export { STREAMING_ENGINES, isStreamingEngine } from './streaming-engines';

/** Load the user's stt.routings snapshot. Empty/absent → [] (the router then
 *  surfaces SttConfigMissingError per #16). The legacy singular `stt.routing`
 *  key is intentionally NOT read (CLAUDE.md red line: the singular key must
 *  never come back to life).
 *
 *  settings-key-drift GET ANCHOR (decision 2026-07-23-settings-key-drift-literal-
 *  anchors): WP-R2-2 gives the desktop a real UI SET face for `stt.routings`
 *  (`updateSetting('stt.routings')` in apps/desktop/src/lib/settings-client.ts).
 *  This is the REAL server read point for the key (engine-router.ts named in the
 *  ruling takes routings as a param and reads no settings — the settings read
 *  happens here), so the literal-keyed `readSetting('stt.routings')` GET anchor
 *  lives here to pair with the desktop SET anchor. The literal has no protocol
 *  constant; it is pinned equal to the desktop set key in settings-anchors.test.ts. */
export function loadRoutings(settings: SettingsRepo, userId: string): Routing[] {
  const readSetting = (key: string): SettingRow | null => settings.read(userId, key);
  const row = readSetting('stt.routings');
  const value = row?.value;
  const all = Array.isArray(value) ? (value as Routing[]) : [];
  // Explicit `stt.byok_enabled === false` (SaaS register / console toggle)
  // drops user-authored rows so traffic falls through to the managed default.
  // Seed rows stay: standalone has no managed default and still needs them.
  // Absent key ⇒ unchanged (isByokEnabled is true).
  if (!isByokEnabled(settings, userId)) return all.filter((r) => isSeedMarked(r));
  return all;
}

/**
 * Build the FunASR open-frame hotwords JSON-string from the user's preferred
 * terminology (undefined when there is nothing → the open frame stays
 * baseline-identical).
 *
 * 🔴 The source is `resolveReplacementRules` — the SAME three-source merge the
 * LLM-reference block and the deterministic replacer already use (card terms ∪
 * dictionary packs). It used to read the retired personal dictionary key
 * ALONE, which was the narrowest of the sources, and the consequence landed on
 * the primary persona: a MOBILE user's custom terms UI writes exclusively to
 * `scenario.card.terms`, so their terminology never reached any engine.
 * Dictionary packs never reached an engine from any client either. (2026-09-03,
 * owner ruling Q1: the personal dictionary is retired outright — its aliases
 * now live on the card's terms, and the card is what the phone pushes.)
 *
 * Threading cost: zero. This function already had exactly the two arguments
 * `resolveReplacementRules` takes, of identical type, and its one call site
 * already passes them. No import cycle: `stt/` already imports `compose/` and
 * `compose/` never imports `stt/`.
 *
 * MERGE ORDER + CAP, stated as decisions rather than left as accidents:
 *  • Order is card terms → packs, inherited verbatim from
 *    resolveReplacementRules so the two consumers can never disagree about what
 *    "the user's terminology" is.
 *  • `buildHotwords` truncates at HOTWORDS_MAX_ENTRIES (300) from the FRONT, so
 *    the earlier legs win a collision with the cap. Worst case ahead of the
 *    user's personal list is card terms ≤100 (protocol SCENARIO_MAX_TERMS) +
 *    all six curated packs enabled at once = 66 ⇒ ≤166. The personal dictionary
 *    therefore keeps at least 134 slots even in the worst configuration.
 *    (66, not the 67 you get by adding the pack lengths up: `composeDictionary`
 *    dedupes by term and `GitHub` ships in BOTH tech-dev and proper-noun. Both
 *    numbers are MEASURED and pinned by a test rather than left to arithmetic in
 *    a comment — see test/hotwords.test.ts, which recomputes them from the
 *    packs so growth in the curated content cannot rot this line silently.)
 *  • That 300 counts ACCEPTED INPUT ENTRIES, not distinct output keys
 *    (`hotwords.ts` increments its counter on every accepted entry, including
 *    one whose term repeats). Duplicates across legs are now possible (the same
 *    term may sit in the card AND a pack), so input-count and key-count can
 *    differ. Kept deliberately: the cap exists to bound what we hand the FST,
 *    and re-deriving it from output keys would change a shipped, tested rule for
 *    no engine-side benefit.
 *  • Last write wins on a duplicate term. Card terms carry no weight (the
 *    consumer's default applies), so a pack's authored weight wins a collision
 *    with a bare card term — the pack is the leg that actually states one.
 */
export function loadHotwords(settings: SettingsRepo, userId: string): string | undefined {
  // Fails LOUD on a present-but-malformed scenario.card (SETTINGS_SCHEMA_INVALID),
  // same contract as every other reader of this resolver. This runs inside the
  // synchronous factory closure the audio handler invokes in its try, so the
  // throw already surfaces as stt:error with no new plumbing.
  const rules = resolveReplacementRules(settings, userId);
  const entries: SttDictionaryEntry[] = rules.map((r) => ({
    term: r.canonical,
    ...(r.weight !== undefined ? { weight: r.weight } : {}),
  }));
  return buildHotwords(entries);
}

/** Wrap an EngineFactory so FunASR engines carry the resolved hotwords. No-op
 *  when hotwords is undefined; non-FunASR engines pass through untouched.
 *
 *  ⚠️ Deliberately still FunASR-ONLY after loadHotwords was widened to the full
 *  three-source merge. Widening the SOURCE (which terms we know about) and
 *  widening the DESTINATION (which engines get told) are two separate decisions;
 *  only the first was made here. Carrying terminology to any other vendor's
 *  biasing API is an owner call, not a tidy-up. */
function withHotwords(inner: EngineFactory, hotwords: string | undefined): EngineFactory {
  if (hotwords === undefined) return inner;
  return (id, cfg) => inner(id, terminologyDestinationFor(id) === 'hotwords' ? { ...cfg, hotwords } : cfg);
}

/**
 * The SECOND terminology destination (owner ruling 2026-08-24): Soniox's
 * `context`. Same three sources, different wire shape — see
 * `stt/terminology-context.ts` for why this is not a branch inside
 * `withHotwords`.
 *
 * 🔴 The engine check is per-ENGINE and stays that way. The comment above
 * withHotwords warned that "carrying terminology to any other vendor's biasing
 * API is an owner call, not a tidy-up"; that call has now been made for Soniox
 * and for Soniox only. A future engine gets its own line here, deliberately, so
 * that adding one is a decision somebody makes rather than something that
 * happens to it.
 */
function withSonioxContext(inner: EngineFactory, assembly: SonioxContextAssembly): EngineFactory {
  return (id, cfg) => {
    if (terminologyDestinationFor(id) !== 'context') return inner(id, cfg);
    // card CTX-1 — the forensic answer to "what was this Soniox leg told":
    // which list(s) and how big, NEVER the terms (they are the user's words).
    // Once per spawned leg (start / soft segment / reconnect), the same cadence
    // as `stt.pool selected a route`. It says what the leg WILL be told: the start
    // request goes out on the leg's first voiced audio (`orchestrator-spawn.ts`
    // `openLeg`), so a leg that heard no voice has this line and told the vendor
    // nothing. `none` is logged too: "nothing was sent"
    // is the production default and must be distinguishable from "not logged".
    log.info('stt.soniox context', {
      source: assembly.source,
      user_terms: assembly.userTerms,
      default_terms: assembly.defaultTerms,
      dictation_terms: assembly.dictationTerms,
      chars: assembly.chars,
    });
    const { context } = assembly;
    return inner(id, context === undefined ? cfg : { ...cfg, context });
  };
}

/** Card CTX-1 — the category default list for the recognizer, or undefined.
 *  Only `coding` has one; email/chat/unknown get exactly the pre-CTX-1 frame.
 *  [language] is the session's: it decides how much of the list may be sent
 *  (`defaultTermsForLanguage`), never which terms come first. */
export function sonioxDefaultTermsFor(category: AppCategory | undefined, language?: string): SonioxDefaultTerms | undefined {
  const terms = defaultTermsForLanguage(categoryDefaultTerms(category), language);
  return terms.length > 0
    ? { category: 'coding', terms, cap: CODING_DEFAULT_TERMS_CAP }
    : undefined;
}

/** The recognizer-facing `context` for this session: the user's canonical terms
 *  first (the SAME resolver as loadHotwords, so the two destinations never
 *  disagree about which terms the user configured), then — card CTX-1 — the
 *  category default when the target PC's focused app maps to one. */
export function assembleSessionSonioxContext(
  settings: SettingsRepo, userId: string, category?: AppCategory, language?: string,
): SonioxContextAssembly {
  return assembleSonioxContext(
    resolveReplacementRules(settings, userId).map((r) => r.canonical),
    sonioxDefaultTermsFor(category, language),
    dictationContextTerms(language), // card ML-2: Japanese sessions only
  );
}

/** The canonical terms for this user, as the recognizer-facing `context` string. */
export function loadSonioxContext(settings: SettingsRepo, userId: string, category?: AppCategory): string | undefined {
  return assembleSessionSonioxContext(settings, userId, category).context;
}

/**
 * BYOK judgement (06 §4): the matched routing's api_key is USER-supplied and
 * non-empty; the LLM sentinel 'EMPTY' (vLLM Bearer) counts as a platform
 * endpoint, NOT BYOK. Platform managed default → not BYOK → counts toward quota
 * / is billed, **however many characters its key has**. BYOK usage is uncounted.
 *
 * 🔴 T7 (card §-0f, fixed 0.2.4x). The criterion used to be "whether there is a key":
 *
 *     const k = routing?.api_key;
 *     return typeof k === 'string' && k.length > 0 && k !== 'EMPTY';
 *
 * and its own comment defended it with the parenthetical "Managed default + LAN
 * presets **(empty key)**". That parenthetical was the whole load-bearing
 * assumption, and it is not a property of the managed default — it is a property
 * of the ONE managed default we happened to have deployed (FunASR, keyless).
 * `managed-default.ts:39` has always copied `FLOWMIC_MANAGED_STT_API_KEY` onto
 * the routing, so ANY keyed managed engine (deepgram today, soniox next) flipped
 * this to `true` and thereby: ① `recordSttUsage(is_byok:true)` returns early ⇒
 * no `usage_records` row is ever written ⇒ the quota guard reads `used=0` forever
 * (it is not BYOK-aware — it is STARVED, not disabled: `quota-guard.ts:51-67`);
 * ② `gated` at the call site below goes false ⇒ silence is streamed to a
 * per-second-billed vendor. Both are money.
 *
 * ⚠️ This was never a Soniox bug. The managed-default feature has not been
 * billable for any keyed engine since it was written; it stayed dormant only
 * because production ran the keyless FunASR default. **Do not narrow this back
 * to a key-shape test** — the question is "who supplied it", and only the
 * selection step
 * knows that, which is why the argument is a `SelectedRouting` and not a
 * `Routing`: a caller physically cannot ask without stating provenance.
 */
export function resolveByok(selected: SelectedRouting | null): boolean {
  if (!selected || selected.source !== 'user') return false;
  const k = selected.routing.api_key;
  return typeof k === 'string' && k.length > 0 && k !== 'EMPTY';
}

export interface BuiltOrchestrator {
  orchestrator: SttEngineOrchestrator;
  /** Whether this session's matched engine is BYOK (06 §4) — threaded to the
   *  usage tracker so BYOK sessions stay uncounted. */
  isByok: boolean;
  /** True when the VAD gate governs this session's engine feed (managed
   *  streaming) — the bridge then bills the gated session ms, not raw audio. */
  gated: boolean;
}

export interface SttOrchestratorFactoryDeps {
  settings: SettingsRepo;
  mode: ServerMode;
  /** Test seam: override the id → ctor switch. Production passes nothing. */
  engineFactory?: EngineFactory;
  orchestratorOptions?: OrchestratorOptions;
  /** Managed default resolver. Defaults to the POOL-backed one (A6-3) — see the
   *  note in {@link makeSttOrchestratorFactory}. Tests inject their own. */
  managedDefault?: (language: string) => Routing | null;
  /** NR-15 test seam (fake DNS, extra CIDRs). The role is always `deps.mode`'s. */
  endpointDial?: Omit<DialCheckOptions, 'role'>;
}

/**
 * Build the production orchestrator factory. Each invocation loads the user's
 * stt.routings (+ hotwords) snapshot and returns a fresh orchestrator plus the
 * session's BYOK flag. When a `vad` gate is supplied AND the matched engine is
 * a MANAGED (non-BYOK) STREAMING engine, the orchestrator only feeds the engine
 * while the gate is open — silence never accrues billed session time (§2.3).
 */
/**
 * 🔴 card A7 — the SAME managed-default resolver `makeSttOrchestratorFactory`
 * builds internally, exposed for callers OUTSIDE a live session's orchestrator
 * that must not silently disagree with what the live session actually used.
 *
 * GA-14 refine and the pipeline trace (`engine/stt-factory.ts` — outside this
 * file's own directory, so this export is the seam between them) both used to
 * call `selectRouting(language, routings)` with NO managedDefault at all: tier
 * 3 of the §4 algorithm (the platform's managed/pool route — the one virtually
 * every production session actually runs on) was structurally unreachable from
 * there. Refine did not merely go silent about it (the honest failure already
 * logged one line up) — it fell through to a SEEDED fallback row and
 * re-transcribed the whole utterance with `sherpa-local` while the live
 * utterance had been heard by Soniox, producing a "second pass" whose quality
 * verdict is worthless because it graded a different engine.
 *
 * ⚠️ NOT the live session's own instance — refine/trace run on their own
 * schedule (refine after the fact, trace only when enabled), by which point the
 * orchestrator that made the live pick may already be gone. This builds a
 * FRESH resolver against the SAME configuration (env/pool file), so it agrees
 * with the live session on ANY given health state but does not share its
 * running health registry. That is the honest limit, not a shortcut: sharing a
 * gone orchestrator's registry is not available, and disagreeing about "which
 * routing" is a strictly worse defect than disagreeing about "was route X
 * still healthy 10 seconds ago".
 */
export function makeManagedDefaultResolver(
  engineFactory: EngineFactory = defaultEngineFactory,
): (language: string) => Routing | null {
  return makePoolManagedDefault({ factory: engineFactory }).resolve;
}

export function makeSttOrchestratorFactory(
  deps: SttOrchestratorFactoryDeps,
): (
  session: AudioSession,
  language: string,
  userId: string,
  vad?: VadGate,
  /** 2026-09-03 (design D2/WP-A 4) — the per-session settings view for the
   *  PHONE-OWNED terminology (hotwords + Soniox context read the scenario
   *  card). `stt.routings` deliberately stays on `deps.settings`: the engine
   *  routing is the PC's / the account's configuration, not the phone's. Absent
   *  ⇒ the database repo for everything (old callers, tests, old phones). */
  overrides?: {
    settings?: SettingsRepo;
    /** card RC-1 — `audio:start.continuous === true` (book 04). */
    continuous?: boolean;
    /** card SEAM-2 (review F2) — `SttStartArgs.recoveryLeg`: no seam repair on a recovery leg. */
    recoveryLeg?: boolean;
    /** card CTX-1 — the target PC's focused-app category at audio:start
     *  (`appCategoryFor(RoomStore.getFocusProcess(room))`, written by
     *  engine/stt-factory.ts). Absent ⇒ no default terms, today's frame. */
    appCategory?: AppCategory;
  },
) => BuiltOrchestrator {
  const engineFactory = deps.engineFactory ?? defaultEngineFactory;
  // 🔴 A6-3 WIRING (2026-08-02, L2). The managed default is now resolved BY THE
  // POOL — `makePoolManagedDefault` → `resolvePoolRouting` → `selectRoute`. This
  // is the production consumer that closes M2-2 for O-5; before it, the selection
  // algorithm had 31 green unit tests and zero callers, which is this repo's #1
  // shape (a capability is defined, and nobody calls it).
  //
  // ⚠️ It is NOT an added condition: with no `FLOWMIC_STT_POOL` configured the
  // pool loader WRAPS the single env-gated `managedDefaultRouting()` as a
  // one-route pool, so `selectRoute` runs on every managed session regardless,
  // and the resolved routing is byte-identical to what the old call returned.
  // The visible difference is one forensic line per selection — including
  // `candidates:1`, which is exactly the degenerate state card §-0b says must not
  // be reportable as "smart routing selection has been implemented".
  //
  // 🔴 card C1 (2026-08-17) — THE OBJECT IS HELD, NOT JUST ITS `resolve`.
  // The throw site below has to name WHICH failure this was, and only the pool
  // knows whether it refused. `noRouteFor` is a pure second question (see its doc
  // in pool-routing.ts); nothing about precedence changed.
  // ⚠️ A test that injects its own `managedDefault` gets `null` here and therefore
  // the historical code — correct, because an injected resolver is not a pool and
  // has nothing to refuse. The pool arm is proved through the PRODUCTION wiring
  // instead (apps/server-core/test/stt-pool-refusal.test.ts injects no resolver).
  const pooled = deps.managedDefault ? null : makePoolManagedDefault({ factory: engineFactory });
  const managedDefault = deps.managedDefault ?? pooled!.resolve;
  // TEST-ONLY fault hook, resolved ONCE at boot so a saas process says out loud
  // that it ignored the switch (and a malformed value aborts start) even though
  // no session will ever build the decorator. 0 unless standalone + armed —
  // see stt/fault-stall.ts for why the mode guard lives there and nowhere else.
  const faultStallMs = resolveSttFaultStallMs(deps.mode);
  return (session, language, userId, vad, overrides) => {
    const routings = loadRoutings(deps.settings, userId);
    const terminology = overrides?.settings ?? deps.settings;
    const hotwords = loadHotwords(terminology, userId);
    // The fault decorator is OUTERMOST and built per audio:start: it fixes this
    // recording's stall deadline, and it must not sit between the terminology
    // decorators and the engine they configure. Identity when faultStallMs is 0.
    const factory = withSttFaultStall(
      withSonioxContext(withHotwords(engineFactory, hotwords), assembleSessionSonioxContext(terminology, userId, overrides?.appCategory, language)),
      faultStallMs,
    );
    // #16 fail-fast: no matching routing → throw synchronously so the sync
    // sttFactory call surfaces stt:error (no implicit fallback engine).
    // 🔴 T7: WithSource, not the plain `selectRouting` — the two lines below are
    // the billing decisions, and they need "who supplied the key", not "whether
    // there is a key".
    const selected = selectRoutingWithSource(language, routings, managedDefault);
    if (!selected) {
      // 🔴 card C1 — WHICH true sentence, decided here because this is the first
      // layer that holds both facts (R11): that selection produced nothing, AND
      // why the pool contributed nothing. `STT_CONFIG_MISSING` stays the answer
      // whenever the pool is empty/absent — that sentence is true then, and a
      // positive control pins it.
      throw new SttConfigMissingError(
        language,
        pooled?.noRouteFor(language) === true ? 'STT_POOL_NO_ROUTE' : 'STT_CONFIG_MISSING',
      );
    }
    // LANG-MATCH (06 §3.1 ⑥): a real recording, and before any engine can refuse it.
    if (selected.routing.engine_id === 'sherpa-local') noteLocalSpokenLanguage(language);
    const isByok = resolveByok(selected);
    // card STT-FAILOVER — only a recording on OUR route may change route; a user's own row and a seed row never do.
    const failover = selected.source === 'managed-default' && pooled?.failover ? new RecordingFailover(pooled.failover, language) : null;
    const gated = vad !== undefined && !isByok && isStreamingEngine(selected.routing.engine_id);
    // 🔴 card RT-2 — `gated` is ALSO the answer to "is this leg billed by the
    // second", and both consequences hang off it here rather than being
    // re-derived downstream: feed only while the gate is open, AND hang the leg
    // up once the voice has been absent for `DEFAULT_ENGINE_IDLE_HANGUP_MS`
    // (⚠️ 更正 IDLE-1, 2026-10-14: that is the long-recording value; a press gets
    // `PRESS_ENGINE_IDLE_HANGUP_MS`, and 「absent」 is silence RECEIVED, not clock).
    // The orchestrator is TOLD, never left to infer it from the presence of
    // `shouldFeedEngine` — see that option's doc for why that inference is the
    // repo's #1 shape (one value answering two questions).
    //
    // ⚠️ SPREAD ORDER IS UNCHANGED — the gated pair still lands LAST and still
    // wins over `deps.orchestratorOptions`. Flipping it so a caller could pin
    // `idleHangupMs` would silently also let a caller override the BILLING gate
    // `shouldFeedEngine`, which nothing has ever been allowed to do.
    const options: OrchestratorOptions = {
      // NR-38: FIRST in the spread, so a caller that pins `engineSpawnTimeoutMs`
      // still wins — this supplies a default for the one engine whose open() is
      // a model load, it does not take the decision away. See
      // LOCAL_MODEL_ENGINE_SPAWN_TIMEOUT_MS for why 5 s stopped being right for
      // that engine the day its load stopped blocking the event loop.
      ...(((ms) => (ms === undefined ? {} : { engineSpawnTimeoutMs: ms }))(
        spawnTimeoutForEngine(selected.routing.engine_id))),
      ...(deps.orchestratorOptions ?? {}),
      // card IDLE-1: a held press waits 10 s of silence, a long recording keeps 3 s (RC-E ends a row on it) — orchestrator-types.ts
      ...(gated ? { shouldFeedEngine: (): boolean => vad!.admitChunk, idleHangupMs: overrides?.continuous === true ? DEFAULT_ENGINE_IDLE_HANGUP_MS : PRESS_ENGINE_IDLE_HANGUP_MS } : {}),
      // card RC-1 — the long-recording ladder; the ONE production writer of this option. Strictly `true`:
      // anything else is push-to-talk, which is what an old phone (no field) must get.
      ...(overrides?.continuous === true ? { reconnectUnbounded: true, continuous: true } : {}), // RC-E: `continuous` too
      ...(failover !== null ? { failover } : {}),
      ...(overrides?.recoveryLeg === true ? { seamRepair: false as const } : {}), // card SEAM-2 F2 (a long recording is gated by `continuous`)
    };
    // NR-15: same selection as `makeEngineRouter().pickEngine`, but holding the
    // source, so a user-authored row on the relay dials only a checked address.
    // Seed rows and the managed default are operator configuration and dial as before.
    const dialRole = dialRoleForMode(deps.mode);
    const userDial = { ...(deps.endpointDial ?? {}), role: dialRole };
    const localModel = { current: null }; // LANG-MATCH: one per recording — SttEngineConfig.local_model
    const orchestrator = new SttEngineOrchestrator(
      session,
      () => {
        const leg = selectRoutingWithSource(language, routings, failover?.routeForLeg ?? managedDefault);
        if (!leg) throw new SttConfigMissingError(language);
        const legFactory = dialRole === 'relay' && leg.source === 'user' ? withUserEndpointDial(factory, userDial) : factory;
        const cfg = configFromRouting(leg.routing, language);
        return legFactory(leg.routing.engine_id, cfg.id === 'sherpa-local' ? { ...cfg, local_model: localModel } : cfg);
      },
      options,
    );
    return { orchestrator, isByok, gated };
  };
}
