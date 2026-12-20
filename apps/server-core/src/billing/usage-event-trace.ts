// SPEC-REF:
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §6 (usage_events columns)
//   ./usage-tracker.ts (the only caller: appendEvent's two `ok` legs)
//   ../db/schema-usage-events.ts (the four NR-150 columns and their argument)
//   *** HUMAN-AUDIT SENSITIVE (billing log) ***
//
// NR-150 — which operation, recording and attempt a usage_events row metered,
// and whether the frame declared a live press or a recovery leg.
//
// PURE AND COPY-ONLY. Every value is one the meter was already handed (the
// frame's operation_id, its claim binding or coverage, its attempt_id); nothing
// here decides a charge, and the meter's own arithmetic never reads it back.
//
// session_kind, exactly:
//   · 'recovery' — the frame named a job and a range (a claim binding). Only the
//     phone's recovery leg sends a job id: apps/mobile/lib/src/session/
//     recovery_identity.dart `toStartFields` carries 'job_id', `liveStartFields`
//     does not.
//   · otherwise the coverage's own attempt_kind: 'live' ⇒ 'live';
//     'auto_retry' / 'user_retranscribe' ⇒ 'recovery'.
//   · neither ⇒ undefined (stored NULL). An older phone, a legacy recovery
//     segment with no identity, the compose turn and the scenario inference all
//     land here: none of them told the meter what they were, and writing 'live'
//     for them would be a guess.

import type { ClaimBinding } from '../db/repos/usage-effects.repo';
import type { RecordingCoverageRef } from '../db/repos/recording-coverage-types';
import type { UsageSessionKind } from '../db/repos/usage-events.repo';

export interface UsageEventTrace {
  operation_id?: string;
  recording_id?: string;
  attempt_id?: string;
  session_kind?: UsageSessionKind;
}

export function usageEventTraceOf(facts: {
  operation_id?: string | undefined;
  binding?: ClaimBinding | undefined;
  coverage?: RecordingCoverageRef | undefined;
  attempt_id?: string | undefined;
}): UsageEventTrace {
  const { operation_id, binding, coverage, attempt_id } = facts;
  const recording_id = binding?.recording_id ?? coverage?.recording_id;
  const session_kind: UsageSessionKind | undefined = binding !== undefined
    ? 'recovery'
    : coverage === undefined ? undefined : coverage.attempt_kind === 'live' ? 'live' : 'recovery';
  return {
    ...(nonEmpty(operation_id) ? { operation_id } : {}),
    ...(nonEmpty(recording_id) ? { recording_id } : {}),
    ...(nonEmpty(attempt_id) ? { attempt_id } : {}),
    ...(session_kind === undefined ? {} : { session_kind }),
  };
}

function nonEmpty(v: string | undefined): v is string {
  return typeof v === 'string' && v !== '';
}
