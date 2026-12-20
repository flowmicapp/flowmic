// SPEC-REF:
//   apps/server-core/src/node/forwarded-write.ts (why the CALL travels, not the effect)
//   apps/server-core/src/db/replica-outbox.ts (durability at the moment of the call)
//   apps/server-core/src/billing/usage-tracker.ts (the seam being decorated)
//   CLAUDE.md red line: no silent failure, in BOTH directions
//
// The UsageTracker a REPLICA installs. Every call becomes a durable record owed
// to the writer; nothing is metered locally.
//
// ─────────────────────────────────────────────────────────────────────────────
// WHY DECORATE THE TRACKER AND NOT THE REPO
//
// `usage-tracker.ts` already carries the repo's exactly-once discipline: three
// methods, one production call site each. Decorating it means the forwarding
// layer inherits that discipline instead of restating it, and it means a fourth
// metering method added tomorrow does not compile here until someone decides
// what it does across a node boundary — which is the decision that matters.
//
// Decorating `usage.repo` instead would have put the split one layer below the
// place the product reasons about, and — the practical half — that file belongs
// to another workstream this week. A seam nobody else is editing is worth real
// money in a two-window sprint.
// ─────────────────────────────────────────────────────────────────────────────
//
// 🔴 THIS TRACKER NEVER TOUCHES THE LOCAL DATABASE, AND THAT IS THE WHOLE POINT.
// A replica's sqlite file is a snapshot that the next replication pull REPLACES.
// A local `increment` there would succeed, log nothing, and be gone twenty
// seconds later. Not a failure — a success that was not true, which is the exact
// shape this repo keeps paying for.

import type { UsageTracker, EngineUsageMeta, MeteredPrincipalRef } from '../billing/usage-tracker';
import type { SttCharCounts, SttEngineFailure } from '../engine/stt-session-deps';
import { logNotCharged } from '../engine/stt-engine-failure';
import type { ClaimBinding } from '../db/repos/usage-effects.repo';
import type { RecordingCoverageRef } from '../db/repos/recording-coverage.repo';
import type { UsageEventKind } from '../db/repos/usage-events.repo';
import type { ReplicaOutbox } from '../db/replica-outbox';
import type { ForwardedWrite } from './forwarded-write';

/*
 * NR-208 — EVERY CALL IS A FRESH RECORD ID; THE WRITER'S CLAIM DOES THE DEDUPE.
 *
 * The id used to be derived from (user, operation, kind, byok[, attempt]) (card
 * PR-2, audit E50; NR-151 added the attempt). The writer's `forward-ledger.once`
 * answers 「duplicate」 for a repeated id for 7 days, so any two calls that spelled
 * the same id never reached `applyForwardedWrite`: a replay carrying a reused
 * attempt_id, or none at all, was free through the replica at any length and any
 * number of times, while the direct leg bills it under the NR-138 bound.
 *
 * Now the id is transport identity only. A lost-ack retry re-sends the record
 * the outbox stored, under the id it was stored with (db/replica-outbox.ts
 * `drainBatch` keeps `rec.id`), so the ledger still drops that duplicate. Two
 * CALLS are two records, and the operation in the body (audit F1) is what the
 * writer's `usage_effects` claim dedupes on, exactly as for a direct call.
 * Pinned by test/replica-replay-bound.test.ts.
 */

export interface ForwardingTrackerDeps {
  outbox: ReplicaOutbox;
  /** Node id, carried on every record so the writer's log can answer 「which node
   *  did this come from」 without correlating timestamps. */
  nodeId: string;
  /** Injected so a test can assert exact ids. Production passes randomUUID. */
  newId: () => string;
  /** Called when enqueue itself throws — a full disk, a permissions change.
   *  🔴 There is no recovery here and pretending otherwise would be the lie:
   *  the fact is already lost. What must NOT happen is losing it quietly, so
   *  this exists to make sure something says so. */
  onEnqueueFailed?: (err: unknown, write: ForwardedWrite) => void;
}

export function makeForwardingUsageTracker(deps: ForwardingTrackerDeps): UsageTracker {
  const owe = (write: ForwardedWrite): void => {
    try {
      deps.outbox.enqueue({ id: deps.newId(), kind: 'usage', node: deps.nodeId, body: write });
    } catch (err) {
      deps.onEnqueueFailed?.(err, write);
    }
  };

  return {
    // ⚠️ NO FILTERING HERE, on purpose. `recordSttUsage` drops zero-length
    // utterances and BYOK sessions on the writer, and re-stating either rule
    // here would make the replica a second author of a billing predicate. The
    // records that will be dropped are cheap; a divergence is not.
    recordSttUsage(
      user_id: string, engine: EngineUsageMeta, duration_ms: number, chars: SttCharCounts,
      principal: MeteredPrincipalRef, operation_id?: string, failure?: SttEngineFailure, binding?: ClaimBinding,
      attempt_id?: string, coverage?: RecordingCoverageRef,
    ): void {
      // NR-138 item 5 (book 22 §4.10) — not charged ⇒ nothing is owed to the writer: no debit, no claim, no row.
      // This obeys the bridge's verdict; it does not re-derive any billing predicate (the rule above still holds).
      if (failure !== undefined) { logNotCharged(user_id, duration_ms, failure, 'replica'); return; }
      owe(
        {
          kind: 'usage.stt', user_id, engine, duration_ms, chars,
          // card MP-6 — WHY this account and WHO spoke travel with the call, for
          // the reason nothing else on this record is re-derived on the writer:
          // both facts belong to the SOCKET this replica admitted, and the
          // writer never saw it. Spread-or-nothing so an admission that recorded
          // neither sends no field rather than an empty object the writer would
          // have to interpret.
          ...(principal.payer_reason === undefined && principal.speaker_ref === undefined
            && principal.cap_user_id === undefined && principal.integrator_key_id === undefined ? {} : { principal }),
          // Audit F1 — the operation travels in the BODY too, not only in the
          // record id. The id dedupes this LEG (one replica, one queue); the
          // body is what lets the writer take the `usage_effects` claim that
          // the same operation's LOCAL metering takes, which is the only thing
          // that makes 「metered here, re-sent there」 one charge.
          ...(operation_id === undefined ? {} : { operation_id }),
          // NR-138 round 6 (book 22 §4.11) — the frame's binding travels with the operation, so the writer's claim
          // stores it and a later replay is compared against it. Without it the writer's claim would be unbound.
          ...(operation_id === undefined || binding === undefined ? {} : { operation_binding: binding }),
          // NR-224 — measured HERE, on the node that received the audio; the writer settles it against the recording.
          ...(coverage === undefined ? {} : { coverage }),
          // NR-150 — log only: the writer copies it onto the usage_events row. Never part of the charge or the id.
          ...(attempt_id === undefined ? {} : { attempt_id }),
        },
      );
    },
    recordLlmUsage(
      user_id: string, engine: EngineUsageMeta, tokens_in: number, tokens_out: number,
      principal: MeteredPrincipalRef, operation_id?: string, binding?: ClaimBinding, attempt_id?: string,
    ): void {
      owe(
        {
          kind: 'usage.llm', user_id, engine, tokens_in, tokens_out,
          // card MP-9 — WHY this account and WHO spoke travel with the call, for
          // the same reason the STT leg above states: both facts belong to the
          // SOCKET this replica admitted, and the writer never saw it.
          ...(principal.payer_reason === undefined && principal.speaker_ref === undefined
            && principal.cap_user_id === undefined && principal.integrator_key_id === undefined ? {} : { principal }),
          ...(operation_id === undefined ? {} : { operation_id }),
          ...(operation_id === undefined || binding === undefined ? {} : { operation_binding: binding }),
          ...(attempt_id === undefined ? {} : { attempt_id }), // NR-150 — log only, as on the STT leg
        },
      );
    },
    recordQuotaRefusal(
      user_id: string, kind: UsageEventKind, refused_user_id: string, principal: MeteredPrincipalRef,
    ): void {
      owe({
        kind: 'usage.quota_refused', user_id, event_kind: kind, refused_user_id,
        ...(principal.payer_reason === undefined && principal.speaker_ref === undefined
          ? {} : { principal }),
      });
    },
  };
}
