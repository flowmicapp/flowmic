// Who is told that this server reads compressed sound (04 SPEC §3.3-a (c) and §3.3-f).
//
// SPEC-REF: src/socket/handlers/mobile-ack-fields.ts `serverCapabilityAck`
//
// Over a real socket, on every kind of admission: a client that did not ask must get the
// ack it always got, and one that did must hear it on the reconnect as well, which is
// where a phone spends its life.
//
// REVERSE CONTROLS (2026-12-28, each seen red, then put back): the bit announced to
// everybody → "coming back" and "the cloud instance" are red; `opusCodecReady()` not
// asked → "to nobody once no decoder can be made" is red.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { CAPABILITY_AUDIO_CHUNK_OPUS, SERVER_RECOVERY_CAPABILITIES } from '@flowmic/protocol';
import { startServer, type BootstrapHandle } from '../src/bootstrap';
import { loadConfig } from '../src/config';
import { serverCapabilityAck } from '../src/socket/handlers/mobile-ack-fields';
import { newOpusDecoder, opusCodecReady } from '../src/stt/audio/opus-codec';

type Ack = Record<string, unknown>;
let server: BootstrapHandle | null = null;
const sockets: ClientSocket[] = [];
beforeEach(() => { vi.stubEnv('FLOWMIC_AUDIO_OPUS_ENABLED', '1'); }); // off by default: audio-opus-off.test.ts
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const s of sockets.splice(0)) s.disconnect();
  await server?.close();
  server = null;
});

async function start(mode: 'standalone' | 'saas'): Promise<string> {
  server = await startServer(loadConfig({
    mode, secret: 'audio-opus-wire-secret-32-bytes-xx', port: 0, dbPath: ':memory:', mockBilling: false, trustedProxies: [],
  }));
  return `http://127.0.0.1:${server.port}`;
}
function connect(url: string, auth: Ack = {}): Promise<ClientSocket> {
  const s = ioClient(url, { transports: ['websocket'], auth, forceNew: true, reconnection: false });
  sockets.push(s);
  return new Promise((resolve, reject) => { s.on('connect', () => resolve(s)); s.on('connect_error', reject); });
}
function ack(s: ClientSocket, event: string, payload: unknown): Promise<Ack> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${event} ack timeout`)), 15_000);
    s.emit(event, payload, (r: Ack) => { clearTimeout(t); resolve(r); });
  });
}
async function shortCode(url: string): Promise<string> {
  const reg = await ack(await connect(url), 'pc:register', { device_name: 'Opus PC', client_instance_id: 'inst-opuswire012345' });
  return reg.short_code as string;
}

const ASKS = { client_caps: ['some.other_name', CAPABILITY_AUDIO_CHUNK_OPUS] };
const OLD = [...SERVER_RECOVERY_CAPABILITIES];
const NEW = [...OLD, CAPABILITY_AUDIO_CHUNK_OPUS];

describe('the ack says `audio.chunk_opus` to whoever asked, and to nobody else', () => {
  it('pairing with a code, and coming back', async () => {
    const url = await start('standalone');
    expect(opusCodecReady()).toBe(true); // startServer loaded it before it listened
    const a = await ack(await connect(url), 'mobile:pair', { short_code: await shortCode(url), mobile_name: 'asks' });
    expect(a.capabilities).toEqual(OLD); // a client that did not ask
    const token = a.mobile_token as string;
    expect((await ack(await connect(url, { token }), 'mobile:reconnect', { token })).capabilities).toEqual(OLD);
    expect((await ack(await connect(url, { token }), 'mobile:reconnect', { token, client_caps: ['stt.segment_not_transcribed'] })).capabilities).toEqual(OLD);
    expect((await ack(await connect(url, { token }), 'mobile:reconnect', { token, ...ASKS })).capabilities).toEqual(NEW);
  }, 60_000);

  it('pairing with a code that asks', async () => {
    const url = await start('standalone');
    const a = await ack(await connect(url), 'mobile:pair', { short_code: await shortCode(url), mobile_name: 'asks', ...ASKS });
    expect(a.capabilities).toEqual(NEW);
  }, 60_000);

  it('the cloud instance', async () => {
    const url = await start('saas');
    const res = await fetch(`${url}/api/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'opus@b.co', password: 'longenough1' }),
    });
    const { token: jwt } = await res.json() as { token: string };
    const plain = await ack(await connect(url, { jwt }), 'mobile:pair', { cloud_instance: true, mobile_name: 'plain' });
    const asks = await ack(await connect(url, { jwt }), 'mobile:pair', { cloud_instance: true, mobile_name: 'asks', ...ASKS });
    expect([plain.capabilities, asks.capabilities]).toEqual([OLD, NEW]);
  }, 60_000);

  it('to nobody once no decoder can be made', () => { // last: it stays off in this process
    expect(serverCapabilityAck(ASKS.client_caps).capabilities).toEqual(NEW);
    const Wasm = (globalThis as unknown as { WebAssembly: { Instance: unknown } }).WebAssembly;
    const real = Wasm.Instance;
    Wasm.Instance = function Refuses() { throw new RangeError('out of memory'); };
    try { expect(newOpusDecoder()).toBeNull(); } finally { Wasm.Instance = real; }
    expect(serverCapabilityAck(ASKS.client_caps).capabilities).toEqual(OLD);
  });
});
