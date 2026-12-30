// Compressed sound is switched off unless FLOWMIC_AUDIO_OPUS_ENABLED is exactly `1`
// (04 SPEC §3.3-f), and then this server is, to a client, the server it was before.
//
// SPEC-REF: src/stt/audio/opus-codec.ts `loadOpusCodec` and `opusSwitchedOn`,
//           src/socket/handlers/audio.handler.ts `audio:chunk`
//
// What "the server it was before" does with a compressed piece was measured on main at
// 99a6dca95 (2026-12-28, own-server and cloud mode, over a socket) before it was written
// here: no answer, not even to a sender that asks for one, no error, and neither
// `fed_frames` nor `drops` on the receipt counts it.
//
// REVERSE CONTROLS (2026-12-28, each seen red, then put back):
//   - the setting ignored                            → all of "off" is red
//   - the ability withheld, but pieces still taken   → "a compressed piece" is red
//   - anything but `0` and empty turns it on         → "yes" and its like are red

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { CAPABILITY_AUDIO_CHUNK_OPUS, SERVER_RECOVERY_CAPABILITIES } from '@flowmic/protocol';
import { startServer, type BootstrapHandle } from '../src/bootstrap';
import { loadConfig } from '../src/config';
import { log } from '../src/log';
import { newOpusDecoder } from '../src/stt/audio/opus-codec';
import { LIBOPUS_WASM } from '../src/stt/audio/vendor/libopus-wasm.mjs';
import { newOpusEncoder, opusPieces } from './helpers/opus-encoder.mjs';

const SETTING = 'FLOWMIC_AUDIO_OPUS_ENABLED';
const START = { sample_rate: 16000, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', source_lang: 'en', send_policy: 'direct' };
type Ack = Record<string, unknown>;
type Wasm = { compile: (bytes: Uint8Array) => Promise<unknown>; Instance: new (...a: unknown[]) => object };
const Wasm = (globalThis as unknown as { WebAssembly: Wasm }).WebAssembly;

let engine: Server;
let server: BootstrapHandle | null = null;
const sockets: ClientSocket[] = [];
const TONE = Int16Array.from({ length: 32_000 }, (_, i) => Math.round(8_000 * Math.sin(i / 6)));
const RAW = Array.from({ length: 10 }, (_, k) => ({ data_b64: Buffer.from(TONE.slice(k * 3_200, (k + 1) * 3_200).buffer).toString('base64') }));
const SMALL = opusPieces(newOpusEncoder(), TONE);

beforeAll(async () => {
  engine = createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"text":"words"}'); }); });
  await new Promise<void>((ok) => { engine.listen(0, '127.0.0.1', ok); });
});
afterAll(() => { engine.close(); });
afterEach(async () => {
  for (const s of sockets.splice(0)) s.disconnect();
  await server?.close();
  server = null;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const connect = (url: string): Promise<ClientSocket> => new Promise((resolve, reject) => {
  const s = ioClient(url, { transports: ['websocket'], forceNew: true, reconnection: false });
  sockets.push(s);
  s.on('connect', () => resolve(s));
  s.on('connect_error', reject);
});
const ask = (s: ClientSocket, event: string, payload: unknown): Promise<Ack> => s.timeout(15_000).emitWithAck(event, payload) as Promise<Ack>;

/** A server started with [setting], and a phone on it that asked for the ability. */
async function phoneOn(setting: string | undefined) {
  vi.stubEnv(SETTING, setting);
  vi.stubEnv('FLOWMIC_STT_POOL', JSON.stringify([{ id: 't', provider: 'custom-openai-compatible', model: 't', api: `http://127.0.0.1:${(engine.address() as AddressInfo).port}/v1`, api_key: 't', enabled: true, priority: 1 }]));
  const compile = vi.spyOn(Wasm, 'compile');
  const warned = vi.spyOn(log, 'warn');
  server = await startServer(loadConfig({ mode: 'standalone', secret: 'audio-opus-off-secret-32-bytes-xxx', port: 0, dbPath: ':memory:', mockBilling: false, trustedProxies: [] }));
  const url = `http://127.0.0.1:${server.port}`;
  const { short_code } = await ask(await connect(url), 'pc:register', { device_name: 'PC', client_instance_id: 'inst-opusoff0123456' });
  const phone = await connect(url);
  const paired = await ask(phone, 'mobile:pair', { short_code, mobile_name: 'asks', client_caps: [CAPABILITY_AUDIO_CHUNK_OPUS] });
  /** What the phone hears of a recording made of [pieces]. */
  const record = async (pieces: object[]) => {
    const heard: { event: string; body: Ack }[] = [];
    let answers = 0;
    phone.onAny((event: string, body: Ack) => { heard.push({ event, body }); });
    const final = new Promise<Ack>((ok) => { phone.once('stt:final', ok); });
    await ask(phone, 'audio:start', START);
    pieces.forEach((p, seq) => { phone.emit('audio:chunk', { seq, ts_ms: seq * 200, ...p }, () => { answers += 1; }); });
    await ask(phone, 'audio:stop', {});
    const { text, fed_frames, drops } = await final;
    phone.offAny();
    return { text, fed_frames, drops, answers, errors: heard.filter((h) => h.event === 'stt:error').length };
  };
  return {
    record,
    capabilities: paired.capabilities,
    compiled: () => compile.mock.calls.filter(([b]) => b.length === LIBOPUS_WASM.bytes).length,
    warnings: () => warned.mock.calls.filter((c) => JSON.stringify(c).includes(SETTING)),
  };
}
const NOTHING = { fed_frames: 0, drops: 0, answers: 0, errors: 0 };
const mixed = SMALL.map((p, i) => (i % 2 === 1 ? p : RAW[i]!));

describe('off', () => {
  for (const [name, setting] of [['not set', undefined], ['empty', ''], ['0', '0']] as const) {
    it(`${name}: not announced, no decoder, and nothing in the log`, async () => {
      const it_ = await phoneOn(setting);
      expect(it_.capabilities).toEqual([...SERVER_RECOVERY_CAPABILITIES]);
      expect([it_.compiled(), it_.warnings(), newOpusDecoder()]).toEqual([0, [], null]);
    }, 60_000);
  }

  for (const setting of ['yes', 'true', 'on', '2', ' 1']) {
    it(`"${setting}" is off too, and the log says which setting was not understood, once`, async () => {
      const it_ = await phoneOn(setting);
      expect(it_.capabilities).toEqual([...SERVER_RECOVERY_CAPABILITIES]);
      expect(it_.compiled()).toBe(0);
      expect(it_.warnings()).toHaveLength(1);
      expect(JSON.stringify(it_.warnings())).not.toContain(`"${setting}"`);
    }, 60_000);
  }

  it('a compressed piece is a frame this server does not know: unanswered, not fed, not counted', async () => {
    const it_ = await phoneOn(undefined);
    expect(await it_.record(SMALL)).toEqual({ ...NOTHING, text: '' });
    expect(await it_.record(SMALL.map((p) => ({ data_b64: '', ...p })))).toEqual({ ...NOTHING, text: '' });
    expect(await it_.record(mixed)).toMatchObject({ ...NOTHING, fed_frames: 5 });
    // Raw sound is what it was, also when a compressed spelling lies beside it.
    expect(await it_.record(RAW)).toMatchObject({ ...NOTHING, fed_frames: 10, text: expect.stringMatching(/words/i) as string });
    expect(await it_.record(RAW.map((p, i) => ({ ...SMALL[i], ...p })))).toMatchObject({ ...NOTHING, fed_frames: 10 });
    expect(it_.compiled()).toBe(0);
  }, 60_000);
});

it('on (positive control): `1` announces it, and the same pieces are heard', async () => {
  const it_ = await phoneOn('1');
  expect(it_.capabilities).toEqual([...SERVER_RECOVERY_CAPABILITIES, CAPABILITY_AUDIO_CHUNK_OPUS]);
  expect([it_.compiled(), it_.warnings()]).toEqual([1, []]);
  expect(await it_.record(SMALL)).toMatchObject({ ...NOTHING, fed_frames: 10 });
  expect(await it_.record(mixed)).toMatchObject({ ...NOTHING, fed_frames: 10 });
}, 60_000);
