// SPEC-REF:
//   docs/rebuild/18-CONNECTION-STATES-THREE-ENDS.md §7.3 (owner ruling ⑧,
//     2026-08-04: GET /api/pc/presence gains the optional `pc_absent_reason`)
//   docs/rebuild/18-CONNECTION-STATES-THREE-ENDS.md §7.3.2 (NR-212 correction:
//     the reason lives on the pc_devices row, not in process memory)
//   *** HUMAN-AUDIT SENSITIVE (auth) — reviewable in isolation ***
//
// 「WHY is that PC not here」. Presence answers 「is the PC in its room」; this
// module is the other half, so a desktop whose cloud login died is not reported
// exactly like one someone switched off.
//
// WHAT MAY BE STORED: a CLOSED set (PC_ABSENT_REASONS), never free text — the
// value crosses the wire and the phone maps it to one sentence per language.
// There is no 'unknown' member: NULL on the row IS 「we do not know」.
//
// WRITE SITES (exactly two, both through a PcAbsenceRecorder):
//   ① socket/handlers/auth-expiry.ts — the watchdog kicking a PC whose JWT lapsed;
//   ② socket/handlers/pc.handler.ts — pc:reconnect refused AUTH_TOKEN_EXPIRED,
//      filed only when the presented device token resolves to a row (IT-13: an
//      unresolved token has no row to write, so it cannot touch anyone's reason).
// ERASE: every SUCCESSFUL room entry (pc:register / pc:reconnect). A reason must
// not outlive its fact, or the next ordinary shutdown would read 「login expired」.
//
// NR-212 (2026-12-16): this used to be an in-memory Map with a 24 h TTL. The
// desktop clears its key after the refusal and stops dialling
// (apps/desktop/src-tauri/src/socket/channel_dial.rs), so write site ② never
// fires again and the in-memory reason was lost on a relay restart, after 24 h,
// and on the other node. It now lives on the row (`absent_reason`,
// `absent_reason_at`); one row per PC bounds it, so no cap and no TTL.

import type { PcRecord } from '../db/repos/pc.repo';

/** The closed set. Adding a member is a contract change — book 18 §7.3.1 is the
 *  table it must match. */
export const PC_ABSENT_REASONS = ['auth_expired'] as const;
export type PcAbsentReason = (typeof PC_ABSENT_REASONS)[number];

export const isPcAbsentReason = (v: unknown): v is PcAbsentReason =>
  typeof v === 'string' && (PC_ABSENT_REASONS as readonly string[]).includes(v);

/** The ONE reader: the stored reason, or null when none was recorded (or the
 *  column holds something outside the closed set, which no writer here produces). */
export function absentReasonOf(pc: Pick<PcRecord, 'absent_reason'>): PcAbsentReason | null {
  return isPcAbsentReason(pc.absent_reason) ? pc.absent_reason : null;
}

/** Both write sites and the erase go through this. Built once per process by
 *  node/node-runtime.ts (`pcAbsence`): local on a writer or single node; on a
 *  replica, local AND forwarded to the writer (node/pc-absence-forward.ts). */
export interface PcAbsenceRecorder {
  note(pcId: string, reason: PcAbsentReason): void;
  clear(pcId: string): void;
}

/** Writer / single node, and the local half of a replica's recorder. */
export function makeLocalPcAbsenceRecorder(
  pcs: { setAbsentReasonIfNewer(id: string, reason: string | null, at: string): void },
  now: () => number = Date.now,
): PcAbsenceRecorder {
  return {
    note: (pcId, reason) => pcs.setAbsentReasonIfNewer(pcId, reason, new Date(now()).toISOString()),
    clear: (pcId) => pcs.setAbsentReasonIfNewer(pcId, null, new Date(now()).toISOString()),
  };
}
