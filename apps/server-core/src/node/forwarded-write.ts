// SPEC-REF:
//   docs/strategy/2026-08-29-multi-node-relay-design-srvny-srvjp.md §3-4
//   apps/server-core/src/db/replica-outbox.ts (the durable queue these travel in)
//   CLAUDE.md red lines: no silent failure; one value answers one question only
//
// What a replica is allowed to ask the writer to do, and how the writer does it.
//
// ─────────────────────────────────────────────────────────────────────────────
// THE REPLICA FORWARDS THE CALL, NOT THE EFFECT
//
// A forwarded metering record carries the ARGUMENTS of the seam that produced
// it, and the writer replays that seam through its own UsageTracker. It does
// NOT carry 「add 4.3 minutes to this row」.
//
// The alternative was considered and rejected: `recordSttUsage` is not a setter.
// It early-returns on standalone mode, early-returns on a zero-length utterance,
// skips the meter for BYOK while still writing an event row, rounds ms in one
// place on purpose, and appends a usage_event whose failure must not disturb the
// meter. Reimplementing that on the receiving side would make the replica a
// SECOND AUTHOR of every billing number — and the two authors would agree right
// up until someone edited one of them.
//
// So the writer owns billing, exactly as it does today, and this module is a
// transport. The cost is real and accepted: records the writer will drop (BYOK,
// zero duration) still cross the wire. That waste is worth less than one
// divergence, and the alternative would put a billing predicate on the replica,
// which is a policy decision the replica has no business making.
// ─────────────────────────────────────────────────────────────────────────────
//
// ⚠️ THE SET IS CLOSED, AND THE CLOSURE IS CHECKED BY THE COMPILER. A new
// forwardable write is a deliberate decision about what may cross a node
// boundary. `applyForwardedWrite` switches exhaustively over this union, so
// adding a member without teaching the writer to perform it does not compile.
//
// 🔴 A CORRECTION TO THE DESIGN DOC, MADE HERE BECAUSE THE CODE IS WHERE IT
// BITES: §3-4 says a replica owes 「three writes」 and names metering as one of
// them. Metering is not one write, it is a three-method interface — the LLM leg
// is reached by compose (translate/organize), which runs on whichever node the
// PC is connected to, and quota refusals are a third. Counting an interface as
// one write is how a forwarding layer ends up silently dropping two thirds of a
// billing surface.

import type { UsageTracker, EngineUsageMeta, MeteredPrincipalRef } from '../billing/usage-tracker';
import { claimBindingOf, type ClaimBinding } from '../db/repos/usage-effects.repo';
import type { RecordingCoverageRef } from '../db/repos/recording-coverage.repo';
import type { SttCharCounts } from '../engine/stt-session-deps';
import type { UsageEventKind } from '../db/repos/usage-events.repo';
import { isPcAbsentReason, type PcAbsentReason } from '../room/pc-absence';
import { CLIENT_VERSION_MAX_LENGTH, ClientOriginSchema, TargetCapsSchema, type TargetCaps } from '@flowmic/protocol';

export interface ForwardedStt {
  kind: 'usage.stt';
  user_id: string;
  engine: EngineUsageMeta;
  duration_ms: number;
  chars: SttCharCounts;
  /**
   * Audit F1 — the recovery operation this metering call belongs to, when there
   * is one. Carried so the WRITER can take the `usage_effects` claim for it, the
   * same claim its own local metering takes: without it the two dedupe ledgers
   * were disjoint and an operation metered locally, then re-sent to a replica,
   * was charged twice (usage-effects.repo.ts's header carries the whole account).
   *
   * ⚠️ OPTIONAL, and it must stay optional: an ordinary press carries no
   * operation, and a replica running a build that predates this field is the
   * expected case during a rolling deploy — the writer then meters exactly as it
   * did before, which is at-least-once on that leg alone and is what the forward
   * ledger's own deterministic id already guards.
   */
  operation_id?: string;
  /** NR-138 round 6 (book 22 §4.11) — the recording / job / range of the metered frame. OPTIONAL like the id: an older
   *  replica sends none, and the writer's claim is then unbound (its replays are billed normally). */
  operation_binding?: ClaimBinding;
  /** NR-224 (book 22 §4.12) — the recording audio the session covered, as the REPLICA measured it. OPTIONAL: an older
   *  replica sends none and the writer meters as before; an older writer ignores it (this parser drops unknown keys). */
  coverage?: RecordingCoverageRef;
  /** NR-150 — the frame's attempt, copied onto the usage_events row and nowhere else. OPTIONAL: an older replica
   *  sends none (the column stays NULL); an older writer ignores it (this parser drops unknown keys). */
  attempt_id?: string;
  /**
   * card MP-6 — WHY these seconds land on `user_id`, and WHO SPOKE, as the
   * REPLICA's admission recorded it.
   *
   * 🔴 IT MUST CROSS THE WIRE RATHER THAN BE RE-DERIVED ON THE WRITER, and this
   * is the seam where that would be tempting: the writer has every row the rule
   * reads. It does not have the SOCKET — the handshake account and the room the
   * visitor was admitted to live on the replica that admitted them — so a writer
   * that re-derived would be answering a different question with the same words.
   *
   * ⚠️ OPTIONAL, and it must stay optional: a replica running a build that
   * predates this field is the expected case during a rolling deploy, and the
   * writer then stores NULL, which is exactly what 「nobody recorded it」 means on
   * those columns. An old replica must not have its metering REJECTED over a
   * provenance field.
   */
  principal?: MeteredPrincipalRef;
}

export interface ForwardedLlm {
  kind: 'usage.llm';
  user_id: string;
  engine: EngineUsageMeta;
  tokens_in: number;
  tokens_out: number;
  /**
   * Audit F1 — the recovery operation this metering call belongs to, when there
   * is one. Carried so the WRITER can take the `usage_effects` claim for it, the
   * same claim its own local metering takes: without it the two dedupe ledgers
   * were disjoint and an operation metered locally, then re-sent to a replica,
   * was charged twice (usage-effects.repo.ts's header carries the whole account).
   *
   * ⚠️ OPTIONAL, and it must stay optional: an ordinary press carries no
   * operation, and a replica running a build that predates this field is the
   * expected case during a rolling deploy — the writer then meters exactly as it
   * did before, which is at-least-once on that leg alone and is what the forward
   * ledger's own deterministic id already guards.
   */
  operation_id?: string;
  /** NR-138 round 6 — see {@link ForwardedStt.operation_binding}. */
  operation_binding?: ClaimBinding;
  /** NR-150 — see {@link ForwardedStt.attempt_id}. */
  attempt_id?: string;
  /**
   * card MP-9 — WHY these tokens land on `user_id`, and WHO SPOKE, as the
   * REPLICA's admission recorded it. Same field, same argument and same failure
   * directions as {@link ForwardedStt.principal}: the writer has every row the
   * payer rule reads and not the SOCKET, so re-deriving here would answer a
   * different question with the same words.
   *
   * ⚠️ OPTIONAL, and it must stay optional — a replica on a build that predates
   * this field is the expected case during a rolling deploy, and the writer then
   * stores NULL, which is what 「nobody recorded it」 means on those columns.
   */
  principal?: MeteredPrincipalRef;
}

export interface ForwardedQuotaRefusal {
  kind: 'usage.quota_refused';
  user_id: string;
  event_kind: UsageEventKind;
  refused_user_id: string;
  /**
   * card MP-6 — WHY these seconds land on `user_id`, and WHO SPOKE, as the
   * REPLICA's admission recorded it.
   *
   * 🔴 IT MUST CROSS THE WIRE RATHER THAN BE RE-DERIVED ON THE WRITER, and this
   * is the seam where that would be tempting: the writer has every row the rule
   * reads. It does not have the SOCKET — the handshake account and the room the
   * visitor was admitted to live on the replica that admitted them — so a writer
   * that re-derived would be answering a different question with the same words.
   *
   * ⚠️ OPTIONAL, and it must stay optional: a replica running a build that
   * predates this field is the expected case during a rolling deploy, and the
   * writer then stores NULL, which is exactly what 「nobody recorded it」 means on
   * those columns. An old replica must not have its metering REJECTED over a
   * provenance field.
   */
  principal?: MeteredPrincipalRef;
}

/** Which relay node a PC is registered on — the whole of the cross-node
 *  directory (see db/schema.ts `home_node`). Idempotent: it is a set, not an
 *  increment, so a duplicate delivery changes nothing. */
export interface ForwardedHomeNode {
  kind: 'pc.home_node';
  pc_id: string;
  home_node: string;
}

/** Online / last-seen. Idempotent for the same reason, and the least valuable of
 *  the five: losing one costs a stale dot in the UI until the next heartbeat. */
export interface ForwardedPresence {
  kind: 'pc.presence';
  pc_id: string;
  is_online: boolean;
  last_seen_at: number;
}

/** card NR-131 — a PC machine uid (`pc-` + hex). Stricter than protocol
 *  `DEVICE_UID_RE`, which also admits a phone's `mb-` prefix: a `pc.identity`
 *  record only ever describes a PC. */
export const PC_MACHINE_UID_RE = /^pc-[0-9a-f]{16,48}$/;

/** card NR-131 — what a PC declared about itself on a replica's `pc:reconnect`:
 *  its machine uid and its client declaration. The rules the writer applies
 *  (account binding, never blank a uid, last writer wins by `declared_at`) are
 *  in node/pc-identity-forward.ts. `machine_uid` is OMITTED when the PC sent
 *  none — absent must never reach the column as a blank. */
export interface ForwardedPcIdentity {
  kind: 'pc.identity';
  pc_id: string;
  user_id: string;
  declared_at: number;
  machine_uid?: string;
  client: string | null;
  client_version: string | null;
  target_caps: TargetCaps | null;
}

/** NR-212 — why a PC is not in its room (`reason`), or its erase (`null`), as
 *  the replica recorded it at `at` (ms). Applied only if not older than the row
 *  (node/pc-absence-forward.ts). */
export interface ForwardedPcAbsence {
  kind: 'pc.absence';
  pc_id: string;
  reason: PcAbsentReason | null;
  at: number;
}

export type ForwardedWrite =
  | ForwardedPcAbsence
  | ForwardedStt
  | ForwardedLlm
  | ForwardedQuotaRefusal
  | ForwardedHomeNode
  | ForwardedPresence
  | ForwardedPcIdentity;

export interface ForwardTargets {
  usage: UsageTracker;
  setHomeNode(pc_id: string, home_node: string): void;
  /** 🔴 MUST be monotonic (ignore a fact older than the row): presence bypasses
   *  the exactly-once ledger (forward-receiver.ts, REPL-TIER 1a), so the same or
   *  an older record can arrive again. Production: `makeForwardedPresenceApplier`. */
  setPresence(pc_id: string, is_online: boolean, last_seen_at: number): void;
  setPcIdentity(w: ForwardedPcIdentity): void;
  /** NR-212 — MUST be monotonic on `at`, like `setPresence`. */
  setPcAbsence(pc_id: string, reason: PcAbsentReason | null, at: number): void;
}

/** REPL-TIER 1a — the writer's `setPresence` target: one guarded statement, so
 *  an older forwarded fact never overwrites a newer one. Wired in
 *  bootstrap-http-deps.ts `receiveForward`. */
export function makeForwardedPresenceApplier(
  pcs: { setPresenceIfNewer(id: string, online: boolean, when: string): void },
): ForwardTargets['setPresence'] {
  return (pc_id, is_online, last_seen_at) =>
    pcs.setPresenceIfNewer(pc_id, is_online, new Date(last_seen_at).toISOString());
}

/** Thrown when a body does not describe any forwardable write. The writer turns
 *  this into a per-record rejection rather than a 500: one malformed record must
 *  not stop the queue behind it. */
export class UnknownForwardedWrite extends Error {
  constructor(kind: unknown) {
    super(`unknown forwarded write kind: ${JSON.stringify(kind)}`);
    this.name = 'UnknownForwardedWrite';
  }
}

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/**
 * Validate an untrusted body into a ForwardedWrite, or throw.
 *
 * 🔴 This runs on the WRITER, on bytes that arrived over the network. The shared
 * secret says the sender is a node of ours; it says nothing about the sender
 * being a node of ours that is working correctly. A replica running an older
 * build is the expected case during a rolling deploy, not an exotic one.
 */
/**
 * card MP-6 — `{ principal }` or `{}`, from an untrusted body.
 *
 * 🔴 IT VALIDATES THE REASON AGAINST THE UNION rather than casting it, because
 * this value is written straight into a column an operator will later aggregate
 * on: a replica sending 'Self' or 'peers' would put a bucket in that report that
 * no reader could account for. An unrecognised reason is DROPPED (stored NULL,
 * 「nobody recorded it」) rather than rejecting the whole record — the metering
 * itself must not be lost over a provenance field.
 */
function principalFieldOf(b: Record<string, unknown>): { principal?: MeteredPrincipalRef } {
  const raw = b.principal as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object') return {};
  const reason = raw.payer_reason;
  const principal: MeteredPrincipalRef = {
    ...(typeof reason === 'string' && (PAYER_REASONS as readonly string[]).includes(reason)
      ? { payer_reason: reason as MeteredPrincipalRef['payer_reason'] }
      : {}),
    ...(isNonEmpty(raw.speaker_ref) ? { speaker_ref: raw.speaker_ref } : {}),
    // card MP-6 — the cap identity must cross, or a replica-served demo session
    // spends its browser's grant on the writer without ever debiting it.
    ...(isNonEmpty(raw.cap_user_id) ? { cap_user_id: raw.cap_user_id } : {}),
    // card MP-1 — the key must cross too, or a replica-served integrator session
    // spends the sub-quota on the writer without ever decrementing it, and the
    // ceiling becomes a number in a console with nothing behind it.
    ...(isNonEmpty(raw.integrator_key_id) ? { integrator_key_id: raw.integrator_key_id } : {}),
  };
  return Object.keys(principal).length === 0 ? {} : { principal };
}

/** The four stored values of `usage_events.payer_reason`. Spelled here rather
 *  than imported as a value because `PayerReason` is a type-only export and this
 *  is the only place on this side of the wire that needs the runtime set. */
const PAYER_REASONS = ['self', 'peer', 'host', 'demo'] as const;

/** NR-138 round 6 — the binding, only when it came WITH an operation and all four fields are well-formed; anything
 *  else is dropped (the writer's claim is then unbound, never bound to something half-read). */
function bindingFieldOf(b: Record<string, unknown>): { operation_binding?: ClaimBinding } {
  if (!isNonEmpty(b.operation_id) || typeof b.operation_binding !== 'object' || b.operation_binding === null) return {};
  const binding = claimBindingOf(b.operation_binding as Record<string, unknown> as Parameters<typeof claimBindingOf>[0]);
  return binding === undefined ? {} : { operation_binding: binding };
}

/** NR-224 — the coverage, only when every field is well-formed; anything else is dropped (metered as before). */
function coverageFieldOf(b: Record<string, unknown>): { coverage?: RecordingCoverageRef } {
  const c = b.coverage as Record<string, unknown> | null | undefined;
  if (typeof c !== 'object' || c === null) return {};
  const { recording_id, start_sample, end_sample, attempt_kind } = c;
  if (!isNonEmpty(recording_id) || !Number.isSafeInteger(start_sample) || !Number.isSafeInteger(end_sample)) return {};
  if ((start_sample as number) < 0 || (end_sample as number) <= (start_sample as number)) return {};
  if (attempt_kind !== 'live' && attempt_kind !== 'auto_retry' && attempt_kind !== 'user_retranscribe') return {};
  return { coverage: { recording_id, start_sample: start_sample as number, end_sample: end_sample as number, attempt_kind } };
}

export function parseForwardedWrite(body: unknown): ForwardedWrite {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object') throw new UnknownForwardedWrite(body);
  switch (b.kind) {
    case 'usage.stt': {
      const engine = b.engine as EngineUsageMeta | undefined;
      const chars = b.chars as SttCharCounts | undefined;
      if (!isNonEmpty(b.user_id) || !engine || typeof engine.is_byok !== 'boolean'
        || !isFiniteNumber(b.duration_ms) || !chars) throw new UnknownForwardedWrite(b.kind);
      return {
        kind: 'usage.stt', user_id: b.user_id, engine, duration_ms: b.duration_ms, chars,
        // Spread-or-nothing: a body without the field must produce an object
        // without it, so 「an older replica sent none」 and 「it sent an empty
        // string」 cannot become the same thing one layer down.
        ...(isNonEmpty(b.operation_id) ? { operation_id: b.operation_id } : {}),
        ...bindingFieldOf(b),
        ...coverageFieldOf(b), // NR-224
        ...(isNonEmpty(b.attempt_id) ? { attempt_id: b.attempt_id } : {}), // NR-150
        // card MP-6 — same spread-or-nothing, and the same reason: an older
        // replica sends nothing and the writer must store NULL rather than a
        // manufactured 'self'.
        ...principalFieldOf(b),
      };
    }
    case 'usage.llm': {
      const engine = b.engine as EngineUsageMeta | undefined;
      if (!isNonEmpty(b.user_id) || !engine || typeof engine.is_byok !== 'boolean'
        || !isFiniteNumber(b.tokens_in) || !isFiniteNumber(b.tokens_out)) {
        throw new UnknownForwardedWrite(b.kind);
      }
      return {
        kind: 'usage.llm', user_id: b.user_id, engine,
        tokens_in: b.tokens_in, tokens_out: b.tokens_out,
        ...(isNonEmpty(b.operation_id) ? { operation_id: b.operation_id } : {}),
        ...bindingFieldOf(b),
        ...(isNonEmpty(b.attempt_id) ? { attempt_id: b.attempt_id } : {}), // NR-150
        // card MP-9 — same spread-or-nothing, same validation of the reason
        // against the union, as the STT arm above.
        ...principalFieldOf(b),
      };
    }
    case 'usage.quota_refused': {
      if (!isNonEmpty(b.user_id) || !isNonEmpty(b.event_kind) || !isNonEmpty(b.refused_user_id)) {
        throw new UnknownForwardedWrite(b.kind);
      }
      return {
        kind: 'usage.quota_refused', user_id: b.user_id,
        event_kind: b.event_kind as UsageEventKind, refused_user_id: b.refused_user_id,
        ...principalFieldOf(b),
      };
    }
    case 'pc.home_node': {
      if (!isNonEmpty(b.pc_id) || !isNonEmpty(b.home_node)) throw new UnknownForwardedWrite(b.kind);
      return { kind: 'pc.home_node', pc_id: b.pc_id, home_node: b.home_node };
    }
    case 'pc.presence': {
      if (!isNonEmpty(b.pc_id) || typeof b.is_online !== 'boolean'
        || !isFiniteNumber(b.last_seen_at)) throw new UnknownForwardedWrite(b.kind);
      return {
        kind: 'pc.presence', pc_id: b.pc_id,
        is_online: b.is_online, last_seen_at: b.last_seen_at,
      };
    }
    case 'pc.identity':
      return parsePcIdentity(b);
    case 'pc.absence': {
      if (!isNonEmpty(b.pc_id) || !isFiniteNumber(b.at)
        || (b.reason !== null && !isPcAbsentReason(b.reason))) throw new UnknownForwardedWrite(b.kind);
      return { kind: 'pc.absence', pc_id: b.pc_id, reason: b.reason, at: b.at };
    }
    default:
      throw new UnknownForwardedWrite(b.kind);
  }
}

/** card NR-131 — the same shape checks the socket applies to `pc:reconnect`
 *  (protocol `PcReconnectSchema`): an ill-formed declaration field rejects the
 *  record, as it would reject the frame; an ill-formed uid degrades to ABSENT,
 *  as protocol `DeviceUid` does, but here only a PC-shaped (`pc-`) uid passes. */
function parsePcIdentity(b: Record<string, unknown>): ForwardedPcIdentity {
  const nullOr = <T>(v: unknown, ok: (x: unknown) => T | undefined): T | null | undefined =>
    v === null ? null : ok(v);
  const client = nullOr(b.client, (v) => {
    const r = ClientOriginSchema.safeParse(v);
    return r.success ? r.data : undefined;
  });
  const clientVersion = nullOr(b.client_version, (v) =>
    (isNonEmpty(v) && v.length <= CLIENT_VERSION_MAX_LENGTH ? v : undefined));
  const targetCaps = nullOr(b.target_caps, (v) => {
    const r = TargetCapsSchema.safeParse(v);
    return r.success ? r.data : undefined;
  });
  if (!isNonEmpty(b.pc_id) || !isNonEmpty(b.user_id) || !isFiniteNumber(b.declared_at)
    || client === undefined || clientVersion === undefined || targetCaps === undefined) {
    throw new UnknownForwardedWrite(b.kind);
  }
  return {
    kind: 'pc.identity', pc_id: b.pc_id, user_id: b.user_id, declared_at: b.declared_at,
    ...(typeof b.machine_uid === 'string' && PC_MACHINE_UID_RE.test(b.machine_uid) ? { machine_uid: b.machine_uid } : {}),
    client, client_version: clientVersion, target_caps: targetCaps,
  };
}

/** Perform a forwarded write on the writer, through the same seams a local
 *  session would use. Exhaustive by construction — see the header. */
export function applyForwardedWrite(w: ForwardedWrite, t: ForwardTargets): void {
  switch (w.kind) {
    case 'usage.stt':
      t.usage.recordSttUsage(w.user_id, w.engine, w.duration_ms, w.chars, w.principal ?? {}, w.operation_id, undefined, w.operation_binding, w.attempt_id, w.coverage);
      return;
    case 'usage.llm':
      t.usage.recordLlmUsage(w.user_id, w.engine, w.tokens_in, w.tokens_out, w.principal ?? {}, w.operation_id, w.operation_binding, w.attempt_id);
      return;
    case 'usage.quota_refused':
      t.usage.recordQuotaRefusal(w.user_id, w.event_kind, w.refused_user_id, w.principal ?? {});
      return;
    case 'pc.home_node':
      t.setHomeNode(w.pc_id, w.home_node);
      return;
    case 'pc.presence':
      t.setPresence(w.pc_id, w.is_online, w.last_seen_at);
      return;
    case 'pc.identity':
      t.setPcIdentity(w);
      return;
    case 'pc.absence':
      t.setPcAbsence(w.pc_id, w.reason, w.at);
      return;
    default: {
      const never: never = w;
      throw new UnknownForwardedWrite((never as { kind: unknown }).kind);
    }
  }
}
