// A real relay with the website trial switched on, for the tests of what a
// visitor without an account may spend there.
//
// Everything between the browser and the language model is the production code:
// the identity comes from POST /api/web/anon, the room from POST /api/web/rooms,
// the phone from mobile:pair. Two things are local stand-ins, both reached
// through a production environment variable: Cloudflare's siteverify and the
// language model, which counts the requests it gets. Nothing here calls out.

import { vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { startServer, type BootstrapHandle, type BootstrapOverrides } from '../../src/bootstrap';
import { loadConfig } from '../../src/config';
import { signJwt } from '../../src/auth/jwt';

export const DEMO_PAYER = 'u-demo-payer';
const ORIGIN = 'http://localhost:5173';
const SECRET = 'trial-room-rig-secret-32-bytes-min-xx';

export interface TrialRig {
  url: string;
  handle: BootstrapHandle;
  /** One entry per request the model stand-in received: the user text it was sent. */
  modelCalls: string[];
  /** The same requests as they came over the wire, byte for byte. */
  modelBodies: string[];
  /** What the model stand-in answers from here on. */
  modelAnswer: { text: string; finish: string };
  post(path: string, body: unknown, headers?: Record<string, string>): Promise<{ status: number; body: Record<string, any> }>;
  connect(auth?: Record<string, unknown>): Promise<ClientSocket>;
  /** Identity + room, as the website card makes them. */
  openRoom(pageUid?: string): Promise<DemoRoom>;
  /** A phone browser without an account, paired into [room]. */
  pairPhone(room: DemoRoom, uid: string, auth?: Record<string, unknown>): Promise<{ socket: ClientSocket; ack: Record<string, any> }>;
  /** The anonymous account id behind a browser id. */
  anonIdOf(uid: string): string;
  /** Write that [anonId] has used [ms] of speech, last counted at [atMs]. */
  seedUsed(anonId: string, ms: number, atMs?: number): void;
  /** Move the moment [anonId]'s speech was last counted. */
  setLastUsed(anonId: string, atMs: number): void;
  /** A signed-in handshake for an account row the test inserted. */
  jwtFor(userId: string): string;
  close(): Promise<void>;
}

export interface DemoRoom { anon_token: string; room_token: string; code: string; pcid: string }

export function rpc<T = Record<string, any>>(s: ClientSocket, event: string, payload: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${event} ack timeout`)), 4000);
    s.emit(event, payload, (r: T) => { clearTimeout(t); resolve(r); });
  });
}

export interface ComposeOutcome { kind: 'done' | 'error'; frame: Record<string, any> }

let requestSeq = 0;
/** Send one `compose:start` the way the phone does (no ack callback) and wait for its terminal event. */
export function compose(s: ClientSocket, payload: Record<string, unknown>): Promise<ComposeOutcome> {
  const request_id = `r-${++requestSeq}`;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no compose:done and no compose:error')), 4000);
    const settle = (kind: ComposeOutcome['kind']) => (frame: Record<string, any>): void => {
      if (frame.request_id !== request_id) return;
      clearTimeout(t); s.off('compose:done', done); s.off('compose:error', error);
      resolve({ kind, frame });
    };
    const done = settle('done'); const error = settle('error');
    s.on('compose:done', done); s.on('compose:error', error);
    s.emit('compose:start', { task: 'translate', target_lang: 'en', ...payload, request_id });
  });
}

/** Press the button. The ack is `{ok:true}` or the refusal; the recording stays open. */
export function startSpeech(s: ClientSocket, more: Record<string, unknown> = {}): Promise<Record<string, any>> {
  return rpc(s, 'audio:start', {
    sample_rate: 16_000, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', delivery: 'inject', source_lang: 'en', ...more,
  });
}

/** Say [ms] of sound into a recording [startSpeech] opened, and let go. */
export async function finishSpeech(s: ClientSocket, ms: number): Promise<void> {
  const step = 100;
  for (let seq = 0; seq * step < ms; seq += 1) {
    s.emit('audio:chunk', { seq, data_b64: Buffer.alloc(32 * step).toString('base64'), ts_ms: seq * step });
  }
  await rpc(s, 'audio:stop', {});
}

/** Everything the relay writes from here on; the caller restores the mocks. */
export function logged(): string[] {
  const lines: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk: unknown) => { lines.push(String(chunk)); return true; });
  }
  for (const m of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  }
  return lines;
}

function listen(srv: Server): Promise<number> {
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve((srv.address() as AddressInfo).port)));
}

export async function startTrialRig(
  opts: { dbPath?: string; payer?: string; env?: Record<string, string>; overrides?: BootstrapOverrides; mode?: 'saas' | 'standalone' } = {},
): Promise<TrialRig> {
  const modelCalls: string[] = [];
  const modelBodies: string[] = [];
  const modelAnswer = { text: 'We meet this afternoon.', finish: 'stop' };
  const model = createServer((req, res) => {
    if (req.url?.endsWith('/audio/transcriptions')) {
      req.resume();
      req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"text":"we meet this afternoon"}'); });
      return;
    }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const messages = (JSON.parse(raw) as { messages: { role: string; content: string }[] }).messages;
      const asked = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
      if (asked !== 'ping') { modelCalls.push(asked); modelBodies.push(raw); } // the relay's own probe at start
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: modelAnswer.text }, finish_reason: modelAnswer.finish }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 6 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  const siteverify = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: !raw.includes('response=bad'), hostname: 'localhost', action: 'try' }));
    });
  });
  const [modelPort, verifyPort] = [await listen(model), await listen(siteverify)];
  const env: Record<string, string> = {
    FLOWMIC_WEB_ANON_ENABLED: '1',
    FLOWMIC_TURNSTILE_SECRET: 'rig',
    FLOWMIC_TURNSTILE_VERIFY_URL: `http://127.0.0.1:${verifyPort}/siteverify`,
    FLOWMIC_TRIAL_IP_SALT: 'rig-salt',
    FLOWMIC_MANAGED_LLM_ENABLED: '1',
    FLOWMIC_MANAGED_LLM_PROTOCOL: 'openai-compatible',
    FLOWMIC_MANAGED_LLM_ENDPOINT: `http://127.0.0.1:${modelPort}/v1`,
    FLOWMIC_MANAGED_LLM_MODEL: 'rig-model',
    FLOWMIC_STT_POOL: JSON.stringify([{
      id: 'rig', provider: 'custom-openai-compatible', model: 'rig', api: `http://127.0.0.1:${modelPort}/v1`,
      api_key: 'rig', enabled: true, priority: 1,
    }]),
    ...(opts.env ?? {}),
  };
  const before = new Map(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);

  const sockets: ClientSocket[] = [];
  const handle = await startServer(loadConfig({
    mode: opts.mode ?? 'saas', secret: SECRET, port: 0, dbPath: opts.dbPath ?? ':memory:', mockBilling: false,
    trustedProxies: [], demoPayerUserId: opts.payer ?? DEMO_PAYER,
  }), opts.overrides ?? {});
  const db = handle.db;
  if (db.users.findById(DEMO_PAYER) === null) {
    db.users.insert({ id: DEMO_PAYER, display_name: 'Site demo', plan: 'free' });
  }
  const url = `http://127.0.0.1:${handle.port}`;

  const rig: TrialRig = {
    url, handle, modelCalls, modelBodies, modelAnswer,
    async post(path, body, headers = {}) {
      const res = await fetch(`${url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() as Record<string, any> };
    },
    connect(auth = {}) {
      const s = ioClient(url, { transports: ['websocket'], auth, forceNew: true, reconnection: false });
      sockets.push(s);
      return new Promise((resolve, reject) => {
        s.on('connect', () => resolve(s));
        s.on('connect_error', reject);
      });
    },
    async openRoom(pageUid = 'wb-00000000000000f0') {
      const anon = await rig.post('/api/web/anon', { turnstile: 'ok', device_uid: pageUid });
      if (anon.status !== 200) throw new Error(`anon ${anon.status} ${JSON.stringify(anon.body)}`);
      const room = await rig.post('/api/web/rooms', { auth: { kind: 'anon_token' } }, { authorization: `Bearer ${anon.body.anon_token}` });
      if (room.status !== 200) throw new Error(`room ${room.status} ${JSON.stringify(room.body)}`);
      return { anon_token: anon.body.anon_token, room_token: room.body.room_token, code: room.body.code, pcid: room.body.pcid };
    },
    async pairPhone(room, uid, auth = {}) {
      const socket = await rig.connect(auth);
      const ack = await rpc(socket, 'mobile:pair', {
        short_code: room.code, pcid: room.pcid, client: 'web', device_uid: uid, mobile_name: 'Rig phone',
      });
      if (ack.error !== undefined) throw new Error(`mobile:pair ${JSON.stringify(ack)}`);
      return { socket, ack };
    },
    anonIdOf: (uid) => {
      const row = db.trials.findByDeviceUid(uid);
      if (row === null) throw new Error(`no trial identity for ${uid}`);
      return row.anon_user_id;
    },
    seedUsed(anonId, ms, atMs = Date.now()) {
      const key = handle.billing.usagePeriodKey(anonId, atMs);
      db.usage.increment(anonId, key, { stt_minutes: ms / 60_000 });
      rig.setLastUsed(anonId, atMs);
    },
    setLastUsed(anonId, atMs) {
      db.raw.prepare('UPDATE usage_records SET updated_at=? WHERE user_id=?').run(new Date(atMs).toISOString(), anonId);
    },
    jwtFor: (userId) => signJwt({ sub: userId, plan: 'free' }, { secret: Buffer.from(SECRET, 'utf8') }),
    async close() {
      for (const s of sockets) s.disconnect();
      await handle.close();
      await Promise.all([model, siteverify].map((srv) => new Promise((r) => { srv.closeAllConnections(); srv.close(r); })));
      for (const [k, v] of before) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    },
  };
  return rig;
}
