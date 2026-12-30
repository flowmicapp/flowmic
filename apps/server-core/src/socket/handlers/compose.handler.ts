// SPEC-REF:
//   docs/rebuild/04-PROTOCOL-SPEC.md §3.4 (compose:start/chunk/done/error)
//   docs/archive/strategy/2026-07-23-mock-billing-design.md §3/§5 (ensureQuota('llm') has
//     EXACTLY 1 entry point, compose:start; recordLlmUsage has EXACTLY 1
//     session-closing site)
//   docs/archive/strategy/R1-TASK-CARDS.md WP-R1-4 (compose + scenario pipeline)
//   CLAUDE.md red line: LLM failure → explicit compose:error + status records the
//     truth, never silently falls back to injecting the raw STT text
//
// The compose MOUNT POINT. compose:start runs the single LLM quota gate, then
// hands off to the compose orchestrator seam (R1-4). Until a composeFactory is
// supplied the handoff FAILS LOUD (compose:error with a whitelisted code) —
// crucially it does NOT silently fall back to injecting the raw STT text. The
// two billing call sites are placed here, each exactly once.

import type { Server, Socket } from 'socket.io';
import { safeParseEvent } from '@flowmic/protocol';
import type { QuotaGuard } from '../../billing/quota-guard';
import { TRIAL_LIMIT_OF } from '../../billing/trial-compose-gate';
import type { UsageTracker } from '../../billing/usage-tracker';
import type { RoomStore } from '../../room/store';
import type { ComposeOrchestrator } from '../../engine/orchestrator';
import { EngineNotWiredError } from '../../engine/orchestrator';
import { type ComposeStartArgs, composeRequestArg, readComposeUsage, readComposeOutput, readComposeRequestApplied, ComposeOutputRejectedError } from '../../compose';
import { errorPayload } from '../../errors';
import { focusCategoryArg } from '../../compose/app-category';
import type { VerificationGraceGuard } from '../../auth/verification-grace';
import type { ComposeTrialGate } from '../../bootstrap-web-room-deps';
import { ComposeTiming } from '../../obs/compose-timing';
import { log } from '../../log';
import { errorPlace } from '../../obs/no-text';
import { getAuth, getRoomUuid, safeAck, setSessionPrefs } from '../wire';
import { isIntegratorSession, principalRefOf, type PcRoomReader } from './audio-metering';

export type { ComposeStartArgs };

export interface ComposeHandlerDeps {
  io: Server;
  guard: QuotaGuard;
  usageTracker: UsageTracker;
  /** Room presence — the source of the room's latest focus process_name
   *  (§4.1 app-scenario source ②, mirrored from the focus:state relay). */
  store: RoomStore<Socket>;
  /** Compose engine seam (R1-4). Absent in R1-2 → the handler fails loud.
   *  Wired in bootstrap as createComposeFactory({ settings: db.settings,
   *  usage: usageTracker }). */
  composeFactory?: (args: ComposeStartArgs) => ComposeOrchestrator;
  /** NR-2a — the 3-day unverified grace. The SECOND (and last) enforcement
   *  site; audio.handler.ts carries the full argument for the placement.
   *  Absent ⇒ no gate (pre-NR-2a behaviour); standalone is exempt inside the
   *  guard, not by being unwired. */
  verificationGrace?: VerificationGraceGuard;
  /** card EMB-15 — the room-kind reader `audio.handler.ts` uses; absent ⇒ no
   *  integrator refusal (pre-EMB-15 behaviour). Production wires the same one. */
  pcRoom?: PcRoomReader;
  /** What a visitor without an account may send from a trial room. Absent ⇒ no
   *  limit; bootstrap wires it on every server. */
  trialGate?: ComposeTrialGate;
}

/** 🔴 Card F3 defect ③ — the echo for a frame we refused BEFORE parsing it.
 *
 * The happy path builds its echo from `parsed.data`; these two refusals have no
 * `parsed.data` by definition (one never authenticated, the other failed the
 * schema), so the correlation ids are read straight off the raw frame. Every
 * field is checked rather than asserted — an unauthenticated peer controls this
 * object, and ComposeErrorSchema types both ids as NonEmpty, so a wrong-typed or
 * empty id is dropped instead of forwarded.
 *
 * Dropping is not merely tidy: the ECHO IS WHAT MAKES THE REFUSAL LAND. Both
 * mobile consumers (`ai_compose_controller.dart` onEvent,
 * `utterance_compose.dart` onEvent) start with
 * `e.requestId == null || e.requestId != _requestId → return`, so a
 * compose:error with no usable request_id is received and then discarded by the
 * phone — the run would still end on the 45 s watchdog as `timeout`. Forwarding
 * `123` or `''` would be discarded one step earlier, at
 * `AiComposeError.tryFromJson`/`_echo`. Either way the user gets the wrong wall
 * named, so the id is carried through verbatim whenever the frame has a usable
 * one, and a frame that never carried one is a residual this card does NOT fix
 * (fixing it means letting the phone attribute an id-less error to its single
 * in-flight run — a mobile change with its own crosstalk question).
 */
function rawEcho(payload: unknown): { request_id?: string; entry_id?: string } {
  if (typeof payload !== 'object' || payload === null) return {};
  const raw = payload as Record<string, unknown>;
  const requestId = raw['request_id'];
  const entryId = raw['entry_id'];
  return {
    ...(typeof requestId === 'string' && requestId.length > 0 ? { request_id: requestId } : {}),
    ...(typeof entryId === 'string' && entryId.length > 0 ? { entry_id: entryId } : {}),
  };
}

export function registerComposeHandlers(socket: Socket, deps: ComposeHandlerDeps): void {
  const { guard, usageTracker } = deps;

  // *** billing call site (LLM metering) — the ONE recordLlmUsage site ***
  //
  // 🔴 card MP-9 — the admission's principal rides along, read off the SAME
  // socket the STT leg reads (`principalRefOf`). Until this card the AI turn's
  // row named nobody: a production `usage_events` on 2026-09-11 held an `stt`
  // row with `payer_reason='self'` next to an `llm` row from the same session
  // with NULL, so the one table an operator aggregates could answer 「who paid
  // for the recognition」 and not 「who paid for the AI turn that followed it」.
  // Nothing is re-derived here on purpose: whose allowance this turn spends was
  // decided when the socket was admitted, and asking again would answer a
  // different question with the same words.
  //
  // It is called before the frame that ends the turn, so it must not throw: a count
  // that cannot be written costs us a number, and the speaker would wait for an answer
  // that never comes. The line has the numbers that were not counted.
  function commitLlmUsage(userId: string, tokensIn: number, tokensOut: number, isByok: boolean): void {
    try {
      usageTracker.recordLlmUsage(userId, { is_byok: isByok }, tokensIn, tokensOut, principalRefOf(socket));
    } catch (err) {
      log.error('compose: what the model used could not be written down', {
        user_id: userId, tokens_in: tokensIn, tokens_out: tokensOut, error: errorPlace(err),
      });
    }
  }

  socket.on('compose:start', async (payload: unknown, ack: unknown) => {
    const auth = getAuth(socket);
    // 🔴 Card F3 defect ③ — A REFUSAL HAS TO REACH THE PHONE, NOT JUST THE ACK.
    //
    // These two returns used to be `safeAck` only. The phone emits compose:start
    // WITHOUT an ack callback (`compose_gate.dart` `_emit` — one `emit`, no
    // third argument), which is not an oversight there either: every compose
    // terminal is an EVENT (chunk/done/error), so the ack has no receiver. ⇒ a
    // refusal answered with `safeAck` alone was physically undeliverable, and
    // the phone's only terminal for these two cases was its 45 s watchdog, which
    // then reported `timeout` — naming the wrong wall for a run the server
    // refused in a millisecond. No silent failure, and R3's local watchdog is a net
    // for a frame that never comes, not a substitute for one the server chose
    // not to send.
    //
    // Same code on both channels (event + ack): one refusal, one name.
    if (!auth) {
      socket.emit('compose:error', {
        code: 'AUTH_TOKEN_INVALID',
        message: 'not authenticated',
        ...rawEcho(payload),
      });
      return safeAck(ack, { error: 'AUTH_TOKEN_INVALID' });
    }
    const parsed = safeParseEvent('compose:start', payload);
    if (!parsed.success) {
      socket.emit('compose:error', {
        code: 'LLM_INVALID_MODEL',
        message: 'invalid compose:start payload',
        ...rawEcho(payload),
      });
      return safeAck(ack, { error: 'LLM_INVALID_MODEL', message: 'invalid compose:start payload' });
    }
    // 2026-09-03 (phone-owned preferences) — the bundle THIS turn carries, or
    // null; replace, never merge (see audio.handler.ts for the same line and
    // why it is unconditional). The compose factory bootstrap closes over the
    // socket reads it back (compose/index.ts sessionPrefs).
    setSessionPrefs(socket, parsed.data.prefs ?? null);
    const requestId = parsed.data.request_id;
    const entryId = parsed.data.entry_id;
    const echo = {
      ...(requestId !== undefined ? { request_id: requestId } : {}),
      ...(entryId !== undefined ? { entry_id: entryId } : {}),
    };

    // 🔴 card EMB-15 — NO LANGUAGE MODEL IN AN EMBEDDED ROOM. A visitor's own
    // FlowMic app paired to a host page's room reaches this handler with the
    // HOST as payer, and the run would go to the host's model on the visitor's
    // words (privacy draft C-2). Refused BEFORE any quota read, so nothing is
    // metered and nothing is sent. Both channels, like the other refusals here.
    // ⚠️ No new error code (owner-gated, D-32): the existing `WEB_EVENT_NOT_ALLOWED`
    // ("This cannot be done from the web page.") is used because the visitor IS
    // speaking into a web page, so the sentence is true. `LLM_INVALID_MODEL`
    // ("Specified model is unavailable.") was the first choice and was rejected: it
    // blames a model that is fine, when the truth is that the feature is not
    // offered on a website's voice input (one code answering two questions, R11).
    // The phone renders it from its own compose copy table (compose_strings.dart
    // aiErrorCode, the `WEB_EVENT_NOT_ALLOWED` arm); the binding test
    // compose_error_copy_binding_test.dart lists this handler's code literals.
    // NR-477 — the two questions before the quota gate read the database outside any catch:
    // a fault there gave the phone no answer at all. Same words as the gates below.
    let integrator: boolean;
    let graceRefusal: ReturnType<VerificationGraceGuard['check']>;
    try {
      integrator = isIntegratorSession(deps, auth.deviceId ?? '');
      graceRefusal = integrator ? null : deps.verificationGrace?.check(auth.userId) ?? null;
    } catch (err) {
      const e = errorPayload(err);
      log.error('compose:start could not be checked', { user_id: auth.userId, error: errorPlace(err) });
      socket.emit('compose:error', { code: e.error, message: e.message ?? 'the request could not be checked', ...echo });
      return safeAck(ack, e);
    }
    if (integrator) {
      log.warn('compose:start refused — integrator (embedded) rooms never reach a language model', {
        user_id: auth.userId,
        gate: 'integrator_room',
      });
      socket.emit('compose:error', {
        code: 'WEB_EVENT_NOT_ALLOWED',
        message: 'AI actions are not available in a website voice-input room',
        ...echo,
      });
      return safeAck(ack, { error: 'WEB_EVENT_NOT_ALLOWED', message: 'AI actions are not available in a website voice-input room' });
    }

    // *** NR-2a — the 3-day unverified grace, enforcement site 2 of 2 ***
    //
    // Before the quota gate, for the reason audio.handler.ts states.
    //
    // 🔴 IT EMITS `compose:error` AS WELL AS ACKING, unlike the STT leg. That is
    // not symmetry for its own sake: `compose:start`'s contract is that a run
    // ends in `compose:done` or `compose:error`, and a refusal that only acked
    // would leave the phone waiting out its 45-second watchdog and then naming
    // the wrong wall (`timeout`).
    //
    // ⚠️ AND THE PHONE WILL NOT RENDER THIS NAME. `compose_strings.dart`
    // `aiErrorCode` maps a closed set of codes; an unregistered one falls to
    // the generic sentence. So the user is told the request failed — not
    // silence, and not a bare identifier on screen (the 0.2.53 defect) — but
    // not told WHY. Making it a real, rendered sentence means minting a
    // protocol error code, which is owner-gated, and belongs with the client
    // half of this card. Registered here rather than left to be discovered.
    if (graceRefusal !== null) {
      log.warn('compose:start refused — the unverified grace period has ended for this account', {
        user_id: auth.userId,
        code: graceRefusal.error,
        gate: 'verify_grace',
      });
      socket.emit('compose:error', { code: graceRefusal.error, message: graceRefusal.message, ...echo });
      return safeAck(ack, graceRefusal);
    }

    // *** billing call site (LLM quota) — the ONE ensureQuota('llm') site ***
    try {
      guard.ensureQuota(auth.userId, 'llm');
    } catch (err) {
      const e = errorPayload(err);
      // A2-5 — the same refusal record as the STT leg (see audio.handler.ts for
      // the full argument), gated on the CODE rather than on 「it threw」: this
      // catch also covers a failure inside `effectiveLimits`, and a row saying
      // "blocked by quota" about a lookup that exploded would name the wrong cause.
      // ⚠️ Unlike the STT leg, this refusal IS rendered by the phone
      // (compose_strings.dart 'QUOTA_EXCEEDED'); the row is for the ops/user
      // usage view, not a substitute for the message.
      // 🔴 2026-08-17 — the third argument is `auth.userId` AGAIN, and that is a
      // measurement rather than a filler. `recordQuotaRefusal` now records whose
      // QUOTA refused as well as whose ATTEMPT it was, because the STT leg has
      // had two candidate accounts since QTA-2. This leg has exactly one
      // `ensureQuota` call and exactly one account in play — there is no PC-owner
      // gate on `compose:start` — so "the acting account's own quota refused" is
      // what actually happened here.
      // ⚠️ If a second gate is ever added to this handler, this line is one of
      // the things that has to change with it; passing `auth.userId` blindly
      // would then re-create on this leg the exact defect the STT leg just fixed.
      // card MP-6 — the compose leg records the SAME two facts, off the same
      // admission. It is `auth.userId` on both ids for the reason the line above
      // already states (one `ensureQuota`, one account), and `payerReason` is
      // whatever the admission decided — a guest speaking into somebody's
      // computer runs AI actions on that owner's tokens too, and a row that said
      // nothing about it would leave the LLM leg the one place the ledger cannot
      // answer 「who was this for」.
      if (e.error === 'QUOTA_EXCEEDED') {
        usageTracker.recordQuotaRefusal(auth.userId, 'llm', auth.userId, {
          ...(auth.payerReason !== undefined ? { payer_reason: auth.payerReason } : {}),
          ...(auth.speakerRef !== undefined ? { speaker_ref: auth.speakerRef } : {}),
        });
      }
      socket.emit('compose:error', { code: e.error, message: e.message ?? 'quota exceeded', ...echo });
      return safeAck(ack, e);
    }

    // The limits of a visitor without an account in a trial room (docs/rebuild/22
    // §4.3); null for everybody else. The last question before the model, because
    // `refusal: null` means the call has been counted.
    // No `usage_events` row: that row says whose QUOTA refused, and here none did.
    // The phone renders the code (compose_strings.dart `aiErrorCode`); the numbers
    // are for the log.
    let trial: ReturnType<ComposeTrialGate['admit']> = null;
    try {
      trial = deps.trialGate?.admit(auth, parsed.data) ?? null;
    } catch (err) {
      // It could not be counted, so the model is not asked; the visitor is answered.
      const e = errorPayload(err);
      log.error('trial compose could not be counted', { error: errorPlace(err) });
      socket.emit('compose:error', { code: e.error, message: e.message ?? 'trial limit could not be read', ...echo });
      return safeAck(ack, e);
    }
    if (trial !== null && trial.refusal !== null) {
      log.warn('trial compose refused', { ...trial.refusal });
      const message = `trial limit: ${trial.refusal.rule}`;
      // 04 §3.4-b — the one place that sends this field: an account's own limit has the
      // same code and a sentence of its own on the phone.
      const limit = TRIAL_LIMIT_OF[trial.refusal.rule];
      const which = limit === null ? {} : { trial_limit: limit };
      socket.emit('compose:error', { code: 'QUOTA_EXCEEDED', message, ...which, ...echo });
      return safeAck(ack, { error: 'QUOTA_EXCEEDED', message, ...which });
    }

    // AUD-2 P1 — declared outside the try so the catch block can still read it.
    // `undefined` here means "the vendor was never called" (EngineNotWiredError
    // fires before this line), which is exactly the case the usage commit below
    // must NOT cover — a quota refusal or a missing engine spent no tokens.
    const timing = new ComposeTiming(parsed.data.task, parsed.data.source_text.length);
    let orchestrator: ComposeOrchestrator | undefined;
    try {
      if (!deps.composeFactory) throw new EngineNotWiredError('compose');
      // §4.1 source ②: the room's latest PC focus process_name (from the
      // focus:state relay, tracked in the room store) → app-scenario descriptor.
      // Absent (no PC focus seen / PC gone) → undefined → no app-context line.
      // 04 §3.3-c — a speaker-declared `focus_category` replaces that source
      // outright: the room PC's focus is then not read at all (no fallback), and
      // the factory takes the descriptor from the declaration
      // (compose/index.ts `createComposeFactory`, `args.focusCategory`).
      const declared = focusCategoryArg(parsed.data);
      const roomUuid = getRoomUuid(socket);
      // A trial room's far end is a web page, not a program (it reports 'web'). Its
      // name is not read there: whoever holds the room could put any text of any
      // length in it, and each new name may start an inference call nobody counted.
      const processName = roomUuid && !declared.focusCategory && trial === null ? deps.store.getFocusProcess(roomUuid) : undefined;
      orchestrator = deps.composeFactory({
        userId: auth.userId,
        task: parsed.data.task,
        sourceText: parsed.data.source_text,
        ...(parsed.data.source_lang !== undefined ? { sourceLang: parsed.data.source_lang } : {}),
        ...(parsed.data.target_lang !== undefined ? { targetLang: parsed.data.target_lang } : {}),
        ...(processName !== undefined ? { processName } : {}),
        ...declared,
        // 04 §3.4-a — organize + non-blank only; otherwise no key at all.
        ...composeRequestArg(parsed.data),
        ...(trial !== null ? { trialVisitor: true as const } : {}),
      });
      let output = '';
      for await (const delta of orchestrator.run({
        task: parsed.data.task,
        source_text: parsed.data.source_text,
        ...(parsed.data.source_lang !== undefined ? { source_lang: parsed.data.source_lang } : {}),
        ...(parsed.data.target_lang !== undefined ? { target_lang: parsed.data.target_lang } : {}),
      })) {
        timing.chunk(delta);
        output += delta;
        socket.emit('compose:chunk', { delta, ...echo });
      }
      // Real token counts + BYOK flag from the orchestrator (R1-4). BYOK usage
      // is NOOP-metered downstream (mock-billing §5); unknown counts stay 0.
      const usage = readComposeUsage(orchestrator);
      commitLlmUsage(auth.userId, usage.tokensIn, usage.tokensOut, usage.isByok);
      // W2-2: the guard may have stripped a wrapper the model added (a code
      // fence, quotes around the whole answer). That repair has to land on the
      // field the phone actually uses, or it repaired nothing — both consumers
      // take compose:done's output_text VERBATIM in preference to the chunks
      // they accumulated. Falls back to the accumulated text when the
      // orchestrator has nothing to say, so a non-ComposeRun seam is unaffected.
      const finalText = readComposeOutput(orchestrator) ?? output;
      timing.finish(orchestrator, 'done', null, finalText.length);
      // 04 §3.4-a — `request_applied` is read off the run that produced this
      // text, never off the frame that asked: a speaker that sent a request
      // lands the result only when it sees it (an old relay strips `request`).
      socket.emit('compose:done', {
        output_text: finalText,
        task: parsed.data.task,
        ...echo,
        ...(readComposeRequestApplied(orchestrator) ? { request_applied: true as const } : {}),
      });
      safeAck(ack, { ok: true });
    } catch (err) {
      timing.finish(orchestrator, err instanceof ComposeOutputRejectedError ? 'rejected' : 'error', err instanceof ComposeOutputRejectedError ? 'COMPOSE_OUTPUT_REJECTED' : errorPayload(err).error);
      // AUD-2 P1 (2026-09-02) — commit vendor-billed tokens on EVERY path where
      // the vendor answered, not only on the happy path.
      //
      // Before this fix, `commitLlmUsage` was called from exactly one place:
      // the line right after the `for await` loop above. `orchestrator.run()`
      // records real `tokensIn`/`tokensOut` into its private `_usage` the moment
      // a `done` event carries `usage` (orchestrator.ts `run()`), which happens
      // BEFORE `assertOutputDeliverable` runs and can throw
      // `ComposeOutputRejectedError` — the guard rejects the OUTPUT, not the
      // billing fact that the vendor was already paid for producing it. Every
      // rejected turn (orchestrator.ts documents this is a systematically
      // reproducible outcome, e.g. any dictionary-replaced CJK utterance hitting
      // `invented_latin_tokens`) and every other failure that happens after a
      // `done` event landed (a guard bug, a downstream throw) silently dropped
      // its tokens from both `usage_records` (the user's month quota) and
      // `usage_events` — the `llm_tokens` safety valve this repo relies on to
      // catch a run-away vendor bill would never see them either.
      //
      // `readComposeUsage` is a safe best-effort read: it returns 0/0/false for
      // anything that is not a `ComposeRun`, and `recordLlmUsage` itself
      // early-returns on an all-zero report (usage-tracker.ts), so this call is
      // a genuine no-op whenever the vendor was never reached — which is exactly
      // when `orchestrator` is still `undefined` (EngineNotWiredError fires
      // before a factory call is made, and the quota refusal above never enters
      // this try block at all). Nothing here changes what happens on THAT path.
      if (orchestrator) {
        const usage = readComposeUsage(orchestrator);
        commitLlmUsage(auth.userId, usage.tokensIn, usage.tokensOut, usage.isByok);
      }
      // W2-2: the output guard's rejection gets its own branch because the error
      // carries the RULE that fired, which a bare `ServerError` has nowhere to
      // put — the wire `message` and the server log name the same rule because
      // both read it off this class.
      //
      // 🔴 IN-PLACE CORRECTION (2026-08-07): the reason originally written here
      // was "this code has not been registered as a protocol ErrorCode yet, so it
      // cannot go through ServerError". **That sentence became false a few hours
      // after it was written** — owner approved error code 62 that same day,
      // `08e79b2` completed the registration (dist measured to contain
      // `COMPOSE_OUTPUT_REJECTED`, catalog 62). The same round corrected the twin
      // paragraph in `output-guard.ts`, **but missed this one**, so it became a
      // comment that "defends a design whose premise no longer exists" (anti-façade
      // ④). The original text is not kept in the body, because it would now
      // mislead the reader into thinking the code is unregistered; its history is
      // recorded in the ledger §9.
      // ⇒ This window's third instance of "a comment's shelf life measured in hours".
      //
      // 🔴 Whatever changes here, two things must not: the frame goes out (a
      // refusal the phone never receives is a silent failure — it would sit on
      // its 45 s watchdog and then name the wrong wall), and NOTHING is
      // delivered. compose:done is not emitted, so no output_text exists, and
      // the source text is never put in its place.
      if (err instanceof ComposeOutputRejectedError) {
        // ComposeErrorSchema types `message` as NonEmpty: an empty string makes
        // the frame fail the phone's own parse, i.e. a silent failure dressed as
        // a send. The rule name is real developer context and is never empty.
        socket.emit('compose:error', {
          code: err.code,
          message: `${err.rule}: ${err.detail.forWire()}`,
          ...echo,
        });
        return safeAck(ack, { error: err.code, message: err.rule });
      }
      const e = errorPayload(err);
      // Fail loud: explicit compose:error. NEVER silently reinject raw STT text.
      socket.emit('compose:error', { code: e.error, message: e.message ?? 'compose engine unavailable', ...echo });
      safeAck(ack, e);
    }
  });
}
