// SPEC-REF: docs/rebuild/18-CONNECTION-STATES-THREE-ENDS.md §7.3.2 (NR-212)
//
// A replica's PcAbsenceRecorder. The local write makes this node's own presence
// answer right at once; the next pull replaces this node's rows with the
// writer's, so the same fact goes to the writer through the outbox, the way
// `stampHomeNode` does (node-runtime.ts). The writer applies it only if it is not
// older than what the row holds (`setAbsentReasonIfNewer`), so an erase on one
// node cannot be undone by a late note from the other.

import { randomUUID } from 'node:crypto';
import type { ReplicaOutbox } from '../db/replica-outbox';
import type { ForwardedPcAbsence } from './forwarded-write';
import type { PcAbsenceRecorder, PcAbsentReason } from '../room/pc-absence';
import { errorPlace } from '../obs/no-text';

interface Log {
  error(msg: string, meta?: Record<string, unknown>): void;
}

export function makeForwardingPcAbsenceRecorder(deps: {
  pcs: { setAbsentReasonIfNewer(id: string, reason: string | null, at: string): void };
  outbox: Pick<ReplicaOutbox, 'enqueue'>;
  nodeId: string;
  log: Log;
  now?: () => number;
  newId?: () => string;
}): PcAbsenceRecorder {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? randomUUID;
  const write = (pcId: string, reason: PcAbsentReason | null): void => {
    const at = now();
    deps.pcs.setAbsentReasonIfNewer(pcId, reason, new Date(at).toISOString());
    const body: ForwardedPcAbsence = { kind: 'pc.absence', pc_id: pcId, reason, at };
    try {
      deps.outbox.enqueue({ id: newId(), kind: 'pc_absence', node: deps.nodeId, body });
    } catch (err) {
      deps.log.error('node.outbox could not record pc absence — the writer keeps the old reason', {
        pc_id: pcId,
        reason: errorPlace(err),
      });
    }
  };
  return {
    note: (pcId, reason) => write(pcId, reason),
    clear: (pcId) => write(pcId, null),
  };
}
