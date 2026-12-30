// One press through the real audio.handler, SttSessionBridge, orchestrator and stop
// watchdog, with the engine a test hands in. For fake timers (LANG-MATCH).

import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import type { Socket } from 'socket.io';
import type { QuotaGuard } from '../../src/billing/quota-guard';
import type { UsageTracker } from '../../src/billing/usage-tracker';
import { AudioSessionRegistry } from '../../src/engine/audio-registry';
import { SttSessionBridge } from '../../src/engine/stt-session';
import { RoomStore } from '../../src/room/store';
import { registerAudioHandlers, type AudioHandlerDeps } from '../../src/socket/handlers/audio.handler';
import type { AudioSession } from '../../src/stt/audio/session';
import { SttEngineOrchestrator } from '../../src/stt/orchestrator-core';
import { spawnTimeoutForEngine, type EngineSubscriber } from '../../src/stt/orchestrator-types';

const ROOM = 'room-1';
const PAIRING = 'mob-1';
export const START = { sample_rate: 16000, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', source_lang: 'de' };
export const CHUNK_MS = 200;
export const CHUNK_BYTES = 6_400;
/** The phone gives a recording up after this long without any frame from us.
 *  Its own number, read where it is written; `ptt_session.dart` passes no other. */
export const PHONE_PATIENCE_MS = ((): number => {
  const dart = readFileSync(new URL('../../../mobile/lib/src/signaling/state_machine.dart', import.meta.url), 'utf8');
  const found = [...dart.matchAll(/Duration processingTimeout = const Duration\(seconds: (\d+)\)/g)];
  if (found.length !== 1) throw new Error('the waiting time of the phone is not where it was');
  return Number(found[0]![1]) * 1_000;
})();

export class FakeSocket {
  data: { auth?: unknown; roomUuid?: string; audioSessions?: unknown } = {};
  private readonly handlers = new Map<string, (payload: unknown, ack?: unknown) => void>();
  constructor(readonly id: string) {}
  on(event: string, cb: (payload: unknown, ack?: unknown) => void): this { this.handlers.set(event, cb); return this; }
  emit(): boolean { return true; }
  fire(event: string, payload?: unknown, ack?: (r: unknown) => void): void { this.handlers.get(event)?.(payload, ack); }
}

export interface Frame { at: number; event: string; payload: { text?: string; status?: string; code?: string; retryable?: boolean } }

export function harness(makeEngine: () => EngineSubscriber): { mob: FakeSocket; frames: Frame[]; isDisposed: () => boolean } {
  const store = new RoomStore<FakeSocket>();
  store.joinPc(ROOM, new FakeSocket('pc'));
  const frames: Frame[] = [];
  let disposed = false;
  const sttFactory = (): unknown => {
    const bridge = new SttSessionBridge({
      build: (session: AudioSession) => {
        const orchestrator = new SttEngineOrchestrator(session, makeEngine, {
          engineSpawnTimeoutMs: spawnTimeoutForEngine('sherpa-local')!, // what the engine factory passes
        });
        orchestrator.segmentNotTranscribedDeclared = true; // what the phone asks for (engine/stt-factory.ts)
        return { orchestrator, isByok: false, gated: false };
      },
      emitter: { emit: (event: string, payload: unknown) => { frames.push({ at: Date.now(), event, payload: payload as Frame['payload'] }); } },
      userId: 'u1', mode: 'realtime', sourceLang: 'de', onComplete: () => {}, levelIntervalMs: 0,
    });
    const dispose = bridge.dispose.bind(bridge);
    bridge.dispose = (): void => { disposed = true; dispose(); };
    return bridge;
  };
  const guard: QuotaGuard = { ensureQuota() {}, remainingSttMs: () => Infinity, continuousCapMs: () => Infinity };
  const usage: UsageTracker = { recordSttUsage() {}, recordLlmUsage() {}, recordQuotaRefusal() {} };
  const mob = new FakeSocket('mob-sock');
  mob.data = { auth: { kind: 'mobile', userId: 'u1', pairingId: PAIRING }, roomUuid: ROOM };
  store.joinMobile(ROOM, PAIRING, mob);
  registerAudioHandlers(mob as unknown as Socket, {
    io: {} as unknown as import('socket.io').Server, guard, usageTracker: usage,
    store: store as unknown as RoomStore<Socket>, sessions: new AudioSessionRegistry(),
    sttFactory: sttFactory as unknown as AudioHandlerDeps['sttFactory'],
  });
  return { mob, frames, isDisposed: () => disposed };
}

export function voiced(seq: number): string {
  const b = Buffer.alloc(CHUNK_BYTES);
  for (let i = 0; i < CHUNK_BYTES; i += 2) b.writeInt16LE(i % 64 < 32 ? 8_000 : -8_000, i);
  b.writeUInt16LE(seq, 0);
  return b.toString('base64');
}
export async function say(mob: FakeSocket, chunks: number): Promise<void> {
  mob.fire('audio:start', START, () => {});
  await vi.advanceTimersByTimeAsync(0);
  for (let seq = 0; seq < chunks; seq += 1) {
    mob.fire('audio:chunk', { seq, data_b64: voiced(seq), ts_ms: seq * CHUNK_MS });
    await vi.advanceTimersByTimeAsync(CHUNK_MS);
  }
  mob.fire('audio:stop', {}, () => {});
}
export const textOf = (frames: Frame[]): string[] => frames.filter((f) => f.event === 'stt:final').map((f) => f.payload.text ?? '');
export const statuses = (frames: Frame[]): Frame[] => frames.filter((f) => f.event === 'stt:engine-status');
