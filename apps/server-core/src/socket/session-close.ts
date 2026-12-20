// SPEC-REF:
//   docs/strategy/2026-10-11-replication-tiering-design.md §11 (REVOKE-PUSH)
//   apps/server-core/src/node/revocation-follower.ts (the replica caller)
//   apps/server-core/src/node/forward-sync.ts `credentialsCheckOnWriter` (the verdict)
//   *** HUMAN-AUDIT SENSITIVE (auth: closing live sessions) ***
//
// NR-233 — the ONE place a live socket is closed because the credential it was
// admitted under is dead. Extracted from the replica's revocation follower so
// the writer closes its own sockets the same way, which it did not do on an
// account deletion, the growth reaper, the anonymous cleanup or an in-place
// token rotation (audit queue, REVOKE-PUSH 「Residuals」).
//
// D-25: a socket is matched by the exact pair it was admitted under — the
// pairing id AND the PC it hung off, or the PC id AND its account — never by
// account or room.
//
// Two shapes, by what happened to the credential:
//   'revoked' — the row is gone: a phone gets `mobile:released {retry_after_ms:0,
//      revoked:true}` THEN `disconnect(true)` (emit first: socket.io drops what is
//      queued on a closed socket); a PC is disconnected and meets
//      AUTH_TOKEN_INVALID on its next handshake.
//   'rotated' — the row is alive under a NEW token handed to another socket: the
//      old socket is only disconnected; its next handshake with the old token is
//      refused like any dead token.

import type { AuthContext } from '../auth/middleware';
import type {
  CredentialsCheckPairing,
  CredentialsCheckPc,
  CredentialsCheckRequest,
  CredentialsCheckResult,
} from '../node/forward-sync-types';
import { credentialsCheckOnWriter } from '../node/forward-sync';
import type { Registry } from '../room/registry';

/** The slice of a socket.io Socket this module touches. */
export interface LiveSocket {
  connected?: boolean;
  data: unknown;
  emit(event: string, payload: unknown): unknown;
  disconnect(close?: boolean): unknown;
}

export type Admission =
  | { kind: 'mobile'; entry: CredentialsCheckPairing }
  | { kind: 'pc'; entry: CredentialsCheckPc };

export function authOf(socket: LiveSocket): AuthContext | null {
  const data = socket.data as { auth?: AuthContext | null } | null | undefined;
  return data?.auth ?? null;
}

export const pairingKey = (e: CredentialsCheckPairing): string => `${e.id}\u0000${e.pc_id}`;
export const pcKey = (e: CredentialsCheckPc): string => `${e.id}\u0000${e.user_id}`;

/** The admission a socket holds, as the pair the writer judges — or null for a
 *  socket this module does not police (no auth, `web`, partial). */
export function admissionOf(auth: AuthContext | null): Admission | null {
  if (!auth) return null;
  if (auth.kind === 'mobile' && auth.pairingId && auth.deviceId) {
    return { kind: 'mobile', entry: { id: auth.pairingId, pc_id: auth.deviceId } };
  }
  // ⚠️ `userId` on a MOBILE context is the payer, not the pairing's owner
  // (mobile-reconnect.ts `actingUserId`), which is why it is not compared for
  // phones. On a PC context it IS the row's owner (middleware.ts, pc.handler.ts).
  if (auth.kind === 'pc' && auth.deviceId) {
    return { kind: 'pc', entry: { id: auth.deviceId, user_id: auth.userId } };
  }
  return null;
}

export interface ClosedSessions {
  evicted: number;
  pairings: string[];
  pcs: string[];
}

/** Close every connected socket whose admission `close` answers true for. */
export function closeSessions(
  sockets: Iterable<LiveSocket>,
  close: (adm: Admission, socket: LiveSocket) => boolean,
  how: 'revoked' | 'rotated',
): ClosedSessions {
  const out: ClosedSessions = { evicted: 0, pairings: [], pcs: [] };
  for (const socket of sockets) {
    if (socket.connected === false) continue;
    const adm = admissionOf(authOf(socket));
    if (!adm || !close(adm, socket)) continue;
    if (adm.kind === 'mobile') {
      if (how === 'revoked') socket.emit('mobile:released', { retry_after_ms: 0, revoked: true });
      out.pairings.push(adm.entry.id);
    } else {
      out.pcs.push(adm.entry.id);
    }
    socket.disconnect(true);
    out.evicted += 1;
  }
  return out;
}

/** What made the writer look. Log only. */
export type SessionCloseCause = 'account_deleted' | 'reaper' | 'anon_cleanup';

/** The writer's (and a single node's) side: built once in bootstrap, bound to
 *  socket.io once it exists. Before binding nothing is closed (nothing is up). */
export interface SessionCloser {
  bindSockets(provider: () => Iterable<LiveSocket>): void;
  /** After rows were deleted: close every live session whose admission this
   *  database no longer holds (`credentialsCheckOnWriter`, the verdict the
   *  writer gives replicas). */
  closeDead(cause: SessionCloseCause): ClosedSessions;
  /** After an in-place token rotation on `keep`: close the OTHER live sessions
   *  admitted as the same PC / the same pairing — their token just died. */
  closeRotated(target: { pcId: string } | { pairingId: string }, keep: LiveSocket): ClosedSessions;
}

export function makeSessionCloser(deps: {
  judge: (req: CredentialsCheckRequest) => CredentialsCheckResult;
  log: { info(msg: string, meta?: Record<string, unknown>): void };
}): SessionCloser {
  let provider: (() => Iterable<LiveSocket>) | null = null;
  const none: ClosedSessions = { evicted: 0, pairings: [], pcs: [] };
  return {
    bindSockets(p): void {
      provider = p;
    },
    closeDead(cause): ClosedSessions {
      if (!provider) return none;
      const pairings = new Map<string, CredentialsCheckPairing>();
      const pcs = new Map<string, CredentialsCheckPc>();
      for (const socket of provider()) {
        if (socket.connected === false) continue;
        const adm = admissionOf(authOf(socket));
        if (adm?.kind === 'mobile') pairings.set(pairingKey(adm.entry), adm.entry);
        else if (adm?.kind === 'pc') pcs.set(pcKey(adm.entry), adm.entry);
      }
      if (pairings.size === 0 && pcs.size === 0) return none;
      const verdict = deps.judge({ pairings: [...pairings.values()], pcs: [...pcs.values()] });
      const absentP = new Set(verdict.absent_pairings.map(pairingKey));
      const absentC = new Set(verdict.absent_pcs.map(pcKey));
      if (absentP.size === 0 && absentC.size === 0) return none;
      const closed = closeSessions(provider(), (adm) => (adm.kind === 'mobile'
        ? absentP.has(pairingKey(adm.entry))
        : absentC.has(pcKey(adm.entry))), 'revoked');
      if (closed.evicted > 0) {
        deps.log.info('sessions: closed live sessions whose credential this node no longer holds', {
          cause, evicted: closed.evicted, pairings: closed.pairings, pcs: closed.pcs,
        });
      }
      return closed;
    },
    closeRotated(target, keep): ClosedSessions {
      if (!provider) return none;
      const closed = closeSessions(provider(), (adm, socket) => socket !== keep && ('pcId' in target
        ? adm.kind === 'pc' && adm.entry.id === target.pcId
        : adm.kind === 'mobile' && adm.entry.id === target.pairingId), 'rotated');
      if (closed.evicted > 0) {
        deps.log.info('sessions: closed live sessions whose token was rotated in place', {
          evicted: closed.evicted, pairings: closed.pairings, pcs: closed.pcs,
        });
      }
      return closed;
    },
  };
}

/** Production construction: the verdict is the writer's own, from its rows. */
export function makeWriterSessionCloser(registry: Registry, log: { info(msg: string, meta?: Record<string, unknown>): void }): SessionCloser {
  return makeSessionCloser({ judge: (req) => credentialsCheckOnWriter({ registry }, req), log });
}
