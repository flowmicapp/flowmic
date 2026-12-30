// Split out of audio.handler.ts (2026-12-16, card R3, structural only — zero
// behaviour change). That file stood at 798 of its 800 lines; this module
// carries ONE coherent family lifted out VERBATIM: the two helpers that mirror
// a phone's lifecycle edge to the paired PC (mirrorToPc,
// mirrorPhoneLifecycleToPc).
//
// They used to be nested functions closing over `socket` and `store` inside
// `registerAudioHandlers`. Here they sit inside a small factory
// (`createPcMirrors`) that takes both explicitly and returns the same two
// closures — the same shape audio-start-quota.ts uses for `refuseStart`. Every
// call site in audio.handler.ts (`mirrorToPc(state, send)`,
// `mirrorPhoneLifecycleToPc(state, send)`) is unchanged, and the event
// literals stay at those call sites (whitelist lint).

import type { Socket } from 'socket.io';
import type { RoomStore } from '../../room/store';
import type { AudioSessionState } from '../../engine/audio-registry';
import { getAuth, getRoomUuid } from '../wire';
import { hashedRoomId } from '../../http/presence-routes';
import { log } from '../../log';

export interface PcMirrors {
  mirrorToPc(state: AudioSessionState, send: (pc: Socket) => void): void;
  mirrorPhoneLifecycleToPc(state: AudioSessionState | null, send: (pc: Socket) => void): void;
}

export function createPcMirrors(socket: Socket, store: RoomStore<Socket>): PcMirrors {
  /** Mirror an utterance-lifecycle edge to the paired PC — iff this utterance
   *  was fanned out at audio:start. Record-only (delivery:'none') never is, so
   *  the PC hears nothing at all about an utterance that stayed on the phone
   *  (GA-02 red line). The event literal stays at the call site (whitelist lint). */
  function mirrorToPc(state: AudioSessionState, send: (pc: Socket) => void): void {
    if (!state.fannedOut) return;
    const roomUuid = getRoomUuid(socket);
    if (!roomUuid) return;
    const pc = store.getPc(roomUuid);
    if (pc) {
      send(pc);
      return;
    }
    // B2 (2026-09-02 audit) — this branch used to be silent: the phone hears
    // itself fine, this node's RoomStore has no PC (the pairing's home_node is
    // a DIFFERENT process — replica or a plain disconnect race), and nothing
    // anywhere records that the lifecycle edge died here. Both ends read
    // green. This is diagnostics only (no ack channel exists on this path to
    // tell the phone by name without a protocol change — flagged, not built,
    // this round); it turns an invisible drop into a grep-able one.
    log.warn('mirrorToPc: fanned-out utterance has no PC in this room — the edge was dropped', {
      room: hashedRoomId(roomUuid),
    });
  }

  /** Mirror a PHONE-lifecycle edge (pause/resume) to the paired PC. Two cases,
   *  deliberately different — and the second one is card F1's whole seam:
   *
   *  - an utterance IS in flight (`state !== null`) → ride [[mirrorToPc]], so a
   *    record-only (delivery:'none') utterance still tells the PC nothing at all
   *    (GA-02 red line, asserted by the zero-frames test below);
   *  - NO utterance in flight (`state === null`) → mirror anyway. `current()`
   *    answers null ONLY for an authenticated mobile that owns a pairing inside a
   *    room but has no live session — i.e. a paired phone BETWEEN utterances. That
   *    is exactly "the user just switched windows", and owner ruling ① says the PC must read it
   *    as "paused". Before this, the frame died here: the phone emitted it and the
   *    PC had nowhere to receive it, so both halves could look correct forever.
   *
   *  ⚠️ NOT a protocol change — same two whitelisted events, same schemas, same
   *  direction. The only thing that changed is which frames survive the trip. */
  function mirrorPhoneLifecycleToPc(state: AudioSessionState | null, send: (pc: Socket) => void): void {
    if (state !== null) return mirrorToPc(state, send);
    const roomUuid = getRoomUuid(socket);
    if (!roomUuid) return;
    const pc = store.getPc(roomUuid);
    if (pc) send(pc);
  }

  return { mirrorToPc, mirrorPhoneLifecycleToPc };
}

/** NR-360 — what [[AudioSessionRegistry.dispose]] runs when it throws a recording
 *  away. The computer is the one THIS pairing is bound to, read at `audio:start`
 *  and compared with the one in the room now: "whoever is in the room" is not an
 *  answer (book 15 §3.2, the crossing rule of `inject:request`). A computer that is
 *  not there needs no telling: it shows nothing.
 *
 *  Holds the ids and not the phone's socket: that socket is usually gone by then. */
export function discardTeller(
  store: Pick<RoomStore<Socket>, 'getPc'>,
  roomUuid: string,
  boundPcId: string | undefined,
  send: (pc: Socket) => void,
): () => void {
  return () => {
    const pc = store.getPc(roomUuid);
    if (!pc || boundPcId === undefined || getAuth(pc)?.deviceId !== boundPcId) return;
    send(pc);
    log.info('audio: a recording was discarded without a stop; its computer was told', { room: hashedRoomId(roomUuid) });
  };
}
