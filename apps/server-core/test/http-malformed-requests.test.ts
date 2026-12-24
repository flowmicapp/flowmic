// Malformed requests are answered, and the next ordinary request works.
//
// SPEC-REF: docs/rebuild/03-SYSTEM-ARCHITECTURE.md
//
// The real server in both modes, every route and every socket event found in
// src/, each with the table in malformed-requests.ts, as nobody and as a signed-in
// account. After each one: nothing reached the process guards, and an ordinary
// request works.
//
// Reverse control: in http/answer.ts let `answering` run `void work()`, or let
// `dispatchHttp` call the handler without the try, or let `jsonObject` return
// what it parsed.

import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { signJwt } from '../src/auth/jwt';
import { startServer, type BootstrapHandle } from '../src/bootstrap';
import { loadConfig } from '../src/config';
import { answering, dispatchHttp, jsonObject, requestForLog } from '../src/http/answer';
import { log } from '../src/log';
import { MALFORMED, ODD_URLS, ROUTES, send, SOCKET_EVENTS } from './malformed-requests';

const SECRET = 'malformed-requests-secret-32-bytes-min';
const NODE_SECRET = 'malformed-requests-node-secret-32-bytes';
const dir = mkdtempSync(join(tmpdir(), 'flowmic-malformed-'));

/** What reached the process guards (error-handling.ts) instead of an answer. */
const fatal: string[] = [];
const EVENTS = ['uncaughtException', 'unhandledRejection'] as const;
const before = new Map<string, NodeJS.UncaughtExceptionListener[]>();
beforeAll(() => {
  for (const e of EVENTS) {
    before.set(e, process.listeners(e as 'uncaughtException'));
    process.removeAllListeners(e);
    process.on(e as 'uncaughtException', (err: unknown) => { fatal.push(`${e}: ${err instanceof Error ? err.stack?.split('\n').slice(0, 3).join(' ') : String(err)}`); });
  }
  for (const [k, v] of Object.entries({
    FLOWMIC_NODE_ID: 'srvny', FLOWMIC_NODE_ROLE: 'writer', FLOWMIC_NODE_SHARED_SECRET: NODE_SECRET, FLOWMIC_NODE_SNAPSHOT_SECRET: `${NODE_SECRET}-read`,
    FLOWMIC_NODE_OUTBOX_PATH: join(dir, 'outbox.db'), FLOWMIC_GOOGLE_CLIENT_ID: 'x.apps.googleusercontent.com', FLOWMIC_GOOGLE_JWKS_URL: 'http://127.0.0.1:9/jwks',
    FLOWMIC_TEST_BENCH: '1', FLOWMIC_MAIL_ENABLED: '1', FLOWMIC_MAIL_PROVIDER: 'file', FLOWMIC_MAIL_FILE_DIR: dir, FLOWMIC_MAIL_FROM: 'a@b.co', FLOWMIC_MAIL_RESET_BASE_URL: 'https://x.invalid/reset',
    FLOWMIC_UPDATE_MANIFEST_PATH: join(dir, 'updates.json'), FLOWMIC_LOG_PATH: '',
  })) vi.stubEnv(k, v);
  for (const k of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => undefined);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterAll(() => {
  for (const e of EVENTS) { process.removeAllListeners(e); for (const l of before.get(e) ?? []) process.on(e as 'uncaughtException', l); }
  vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true });
});

const singleNode = (): void => { for (const k of ['ID', 'ROLE', 'SHARED_SECRET', 'SNAPSHOT_SECRET', 'OUTBOX_PATH']) vi.stubEnv(`FLOWMIC_NODE_${k}`, undefined); };

let n = 0;
/** A verified administrator nobody has used: no rate limit of an account or an
 *  address stands between a row of the table and the route. */
function somebody(server: BootstrapHandle): Record<string, string> {
  n += 1;
  const user = server.db.users.insert({ id: `u-${n}`, email: `u${n}@b.co`, display_name: 'U', is_admin: true });
  server.db.emailVerification.markVerified(user.id, Date.now());
  return { authorization: `Bearer ${signJwt({ sub: user.id, plan: user.plan }, { secret: Buffer.from(SECRET, 'utf8') })}` };
}
const from = (): string => `203.${(n += 1) >> 16 & 255}.${n >> 8 & 255}.${n & 255}`;

async function sweepRoutes(server: BootstrapHandle, saas: boolean): Promise<Map<string, Set<number>>> {
  const port = server.port;
  const statuses = new Map<string, Set<number>>();
  const bad: string[] = [];
  const check = async (what: string): Promise<void> => {
    const ok = await send(port, 'GET', '/api/health', {});
    await new Promise((r) => setImmediate(r));
    if (ok?.status !== 200) bad.push(`${what}: the next request got ${ok?.status}`);
    if (fatal.length > 0) bad.push(`${what}: ${fatal.splice(0).join(' | ')}`);
  };
  const one = async (method: string, path: string, who: string, m?: (typeof MALFORMED)[number]): Promise<void> => {
    if (bad.length >= 12) return; // enough to read; an unanswered request costs its whole time limit
    const headers = {
      ...(saas ? { 'x-forwarded-for': from() } : {}),
      ...(who === 'account' ? { ...somebody(server), 'x-flowmic-node-secret': NODE_SECRET, 'x-flowmic-node-id': 'srvjp', 'x-flowmic-client-verify': 'SUCCESS' } : {}),
    };
    const what = `${method} ${path} (${who}, ${m?.name ?? 'no body'})`;
    try {
      const a = await send(port, method, path, headers, m);
      if (a) statuses.set(path, (statuses.get(path) ?? new Set()).add(a.status));
    } catch (err) { bad.push(`${what}: ${(err as Error).message}`); }
    await check(what);
  };
  for (const who of ['nobody', 'account']) {
    for (const path of ROUTES) {
      for (const m of MALFORMED) await one('POST', path, who, m);
      for (const method of ['GET', 'DELETE', 'OPTIONS']) await one(method, path, who);
    }
    for (const path of ODD_URLS) { await one('GET', path, who); await one('POST', path, who, MALFORMED[0]); }
  }
  expect(bad.slice(0, 40), `${bad.length} failures`).toEqual([]);
  return statuses;
}

describe('the client of this file', () => {
  const big: (typeof MALFORMED)[number] = { name: 'big', body: Buffer.alloc(4_000_000, 0x20) };
  const against = async (handler: RequestListener): Promise<string> => {
    const server = createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      return await send((server.address() as AddressInfo).port, 'POST', '/x', {}, big).then((a) => `answer ${a?.status}`, () => 'no answer');
    } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  };
  it('hears a refusal given before the body was read', async () => {
    // What the picture route does with a phone it does not know.
    expect(await against((req, res) => { res.once('finish', () => req.destroy()); res.writeHead(401); res.end('{}'); })).toBe('answer 401');
    // The loss itself, on every system: under a body the connection is reset, and only a request that holds it back is answered.
    expect(await against((req, res) => {
      const refuse = setTimeout(() => { res.writeHead(401); res.end('{}'); }, 50);
      req.on('data', () => { clearTimeout(refuse); req.socket.resetAndDestroy(); });
    })).toBe('answer 401');
  });
  it('still says so when nobody answered', async () => {
    expect(await Promise.all([
      against((req) => { req.destroy(); }), // at once
      against((req) => { req.on('data', () => req.destroy()); }), // while reading
      against((req) => { req.resume().on('end', () => req.socket.destroy()); }), // after reading
    ])).toEqual(['no answer', 'no answer', 'no answer']);
  }, 30_000);
});

describe('every HTTP route answers what it cannot read', () => {
  const reached = new Set<string>();
  const note = (s: Map<string, Set<number>>): void => { for (const [path, set] of s) if ([...set].some((x) => x !== 404)) reached.add(path); };

  it('cloud form', async () => {
    const server = await startServer(loadConfig({
      mode: 'saas', secret: SECRET, port: 0, dbPath: ':memory:', mockBilling: false, trustedProxies: ['127.0.0.1'], siteAnalyticsEnabled: true,
      creem: { enabled: true, webhookSecret: 'whsec_x', serviceProductId: 'prod_x' },
    }));
    try { note(await sweepRoutes(server, true)); } finally { await server.close(); }
  }, 600_000);

  it("a person's own computer", async () => {
    singleNode();
    const server = await startServer(loadConfig({ mode: 'standalone', secret: SECRET, port: 0, dbPath: ':memory:', mockBilling: true }));
    try { note(await sweepRoutes(server, false)); } finally { await server.close(); }
  }, 600_000);

  it('the two servers together had every route mounted', () => {
    // One names no route (a comment); the other's payment provider is switched off, and its handler also serves the one above that is on.
    const absent = ['/api/cloud/billing/eventsomething', '/api/paddle/webhook'];
    expect(ROUTES.length).toBeGreaterThan(80);
    expect(ROUTES.filter((r) => !reached.has(r))).toEqual(absent);
  });
});

describe('every socket event drops what it cannot read', () => {
  const PAYLOADS: readonly unknown[] = [null, [], [null], {}, 7, 'text', true, { token: {}, text: [], room_id: null, email: 5, password: null, language: 9, session_id: [] }];
  const connect = (port: number, auth: Record<string, unknown>): Promise<ClientSocket> => new Promise((resolve, reject) => {
    const s = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], auth, forceNew: true, reconnection: false });
    s.on('connect', () => resolve(s)); s.on('connect_error', reject);
  });
  const ask = (s: ClientSocket, event: string, payload: unknown): Promise<Record<string, unknown>> => s.timeout(5000).emitWithAck(event, payload) as Promise<Record<string, unknown>>;

  it.each(['saas', 'standalone'] as const)('%s: as nobody, as a computer and as a phone', async (mode) => {
    singleNode();
    const server = await startServer(loadConfig({ mode, secret: SECRET, port: 0, dbPath: ':memory:', mockBilling: false, ...(mode === 'saas' ? { trustedProxies: [] } : {}) }));
    const bad: string[] = [];
    try {
      const jwt = mode === 'saas' ? { jwt: somebody(server)['authorization']!.slice('Bearer '.length) } : {};
      const roles: Record<string, () => Promise<ClientSocket>> = {
        nobody: () => connect(server.port, {}),
        account: () => connect(server.port, jwt),
        computer: async () => { const s = await connect(server.port, jwt); expect((await ask(s, 'pc:register', { device_name: 'PC', client_instance_id: 'inst-malformed0123' })).error).toBeUndefined(); return s; },
        phone: async () => {
          const pc = await connect(server.port, jwt);
          const reg = await ask(pc, 'pc:register', { device_name: 'PC', client_instance_id: 'inst-malformed0123' });
          const s = await connect(server.port, {});
          expect((await ask(s, 'mobile:pair', { short_code: reg.short_code, ...(reg.pcid ? { pcid: reg.pcid } : {}), mobile_name: 'Phone' })).error).toBeUndefined();
          return s;
        },
      };
      for (const [role, make] of Object.entries(roles)) {
        for (const event of SOCKET_EVENTS) {
          let s = await make();
          for (const payload of PAYLOADS) {
            if (bad.length >= 12) break;
            if (!s.connected) s = await make();
            s.emit(event, payload);
            s.emit(event, payload, () => undefined);
            s.emit(event);
            const health = await send(server.port, 'GET', '/api/health', {});
            await new Promise((r) => setImmediate(r));
            const what = `${role} ${event} ${JSON.stringify(payload)}`;
            if (health?.status !== 200) bad.push(`${what}: the next request got ${health?.status}`);
            if (fatal.length > 0) bad.push(`${what}: ${fatal.splice(0).join(' | ')}`);
          }
          s.disconnect();
        }
      }
    } finally { await server.close(); }
    expect(SOCKET_EVENTS.length).toBeGreaterThan(30);
    expect(bad.slice(0, 40), `${bad.length} failures`).toEqual([]);
  }, 600_000);

  // What a signed-in account stored is read back much later, at its next recording.
  it('an account whose stored engine rows make no sense records', async () => {
    singleNode();
    const server = await startServer(loadConfig({ mode: 'saas', secret: SECRET, port: 0, dbPath: ':memory:', mockBilling: false, trustedProxies: [] }));
    const bad: string[] = [];
    const codes = new Set<string>();
    try {
      const good = { language: '*', engine_id: 'funasr', endpoint: 'ws://127.0.0.1:9', api_key: 'k' };
      const rows: unknown[] = [null, 5, [], {}, ...['constructor', '__proto__', 'toString', '', 5, null, {}].map((engine_id) => ({ ...good, engine_id })),
        ...['endpoint', 'api_key', 'language', 'model'].flatMap((k) => [null, 5, {}, []].map((v) => ({ ...good, [k]: v })))];
      for (const row of rows) {
        const { authorization } = somebody(server) as { authorization: string };
        const saved = await send(server.port, 'POST', '/api/cloud/stt-routings', { authorization }, { name: 'rows', body: JSON.stringify({ routings: [row], enabled: true }) });
        const s = await connect(server.port, { jwt: authorization.slice('Bearer '.length) });
        expect((await ask(s, 'mobile:pair', { cloud_instance: true, mobile_name: 'Phone' })).error).toBeUndefined();
        const errors: string[] = [];
        s.on('stt:error', (e: { code: string }) => errors.push(e.code));
        const started = await ask(s, 'audio:start', { sample_rate: 16000, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', source_lang: 'zh' });
        codes.add(String(started.error ?? started.ok));
        s.emit('audio:chunk', { seq: 0, data: Buffer.alloc(3200, 1).toString('base64'), ts_ms: 0 });
        await new Promise((r) => setTimeout(r, 60));
        s.emit('audio:stop', {}, () => undefined);
        await new Promise((r) => setTimeout(r, 60));
        errors.forEach((c) => codes.add(c));
        const health = await send(server.port, 'GET', '/api/health', {});
        if (health?.status !== 200 || fatal.length > 0) bad.push(`${JSON.stringify(row)} (${saved?.status}): ${fatal.splice(0).join(' | ')}`);
        s.disconnect();
      }
    } finally { await server.close(); }
    expect(bad, `${bad.length} failures`).toEqual([]);
    expect([...codes], 'recordings really ran').toEqual(expect.arrayContaining(['true', 'STT_NETWORK_DROP', 'SETTINGS_SCHEMA_INVALID']));
  }, 120_000);
});

describe('the one door (http/answer.ts)', () => {
  const httpDir = join(dirname(fileURLToPath(import.meta.url)), '../src/http');
  it('no route starts asynchronous work that nothing waits for', () => {
    // These two catch everything themselves, and the request is answered without them.
    const own = /void (dispatchResetMail|dispatchRegistrationVerification)\(/;
    const loose = readdirSync(httpDir).filter((f) => f !== 'answer.ts').flatMap((f) => readFileSync(join(httpDir, f), 'utf8').split('\n')
      .map((l, i) => ({ l, at: `${f}:${i + 1}` })).filter(({ l }) => /^\s*void [a-zA-Z(]/.test(l) && !own.test(l)).map(({ l, at }) => `${at} ${l.trim()}`));
    expect(loose, 'use answering(res, …)').toEqual([]);
  });

  type Res = Parameters<typeof answering>[0];
  const res = (over: object = {}): Res & { out: unknown[] } => {
    const out: unknown[] = [];
    return { out, headersSent: false, writableEnded: false, writeHead: (s: number) => { out.push(s); }, end: (b: string) => { out.push(b); }, destroy: () => { out.push('destroyed'); }, ...over } as never;
  };
  const plain = [500, '{"error":"SETTINGS_SYNC_FAIL","message":"internal error"}'];
  it.each([
    ['a rejection', (r: Res) => answering(r, async () => { throw new Error('x'); }), plain],
    ['a throw before the first await', (r: Res) => answering(r, () => { throw new Error('x'); }), plain],
    ['a throw in the handler', (r: Res) => dispatchHttp(() => { throw new Error('x'); })({} as never, r), plain],
    ['nobody owns it', (r: Res) => dispatchHttp(() => false)({} as never, r), [404, '{"error":"not_found"}']],
  ])('%s', async (_n, act, want) => {
    const r = res(); act(r); await new Promise((x) => setImmediate(x));
    expect(r.out).toEqual(want);
  });
  it('half an answer is broken off, a whole one is left alone, and a dead connection is no second failure', async () => {
    for (const [over, want] of [[{ headersSent: true }, ['destroyed']], [{ headersSent: true, writableEnded: true }, []], [{ writeHead: () => { throw new Error('gone'); } }, []]] as const) {
      const r = res(over); answering(r, async () => { throw new Error('x'); }); await new Promise((x) => setImmediate(x));
      expect(r.out).toEqual(want);
    }
    expect(fatal.splice(0)).toEqual([]);
  });
  it('the log says which request failed, without what it carried, once per place and window', async () => {
    const lines = vi.spyOn(log, 'error').mockImplementation(() => {});
    try {
      const here = async (): Promise<never> => { throw new Error('a password'); };
      const there = async (): Promise<never> => { throw new TypeError('a password'); };
      const fail = async (work: () => Promise<never>, url: string): Promise<void> => {
        answering(res({ req: { method: 'POST', url } }), work); await new Promise((x) => setImmediate(x));
      };
      await fail(here, '/api/login?password=hunter2');
      await fail(here, '/api/register');
      await fail(there, '/api/cloud/devices/7f3a9c/Anna%20Smith?x=1');
      expect(lines.mock.calls.map((c) => c[1])).toEqual([
        { request: 'POST /api/login', error: expect.stringMatching(/^Error at .*http-malformed-requests/), suppressedSinceLastLine: 0 },
        { request: 'POST /api/cloud/devices/:x/:x', error: expect.stringMatching(/^TypeError at /), suppressedSinceLastLine: 0 },
      ]);
      expect(JSON.stringify(lines.mock.calls)).not.toMatch(/password|hunter2|Anna|7f3a9c/);
    } finally { lines.mockRestore(); }
  });
  it('every route of ours is named in full, and nothing else is', () => {
    // One path found in the sources stands only in a comment, as an example.
    const ours = ROUTES.filter((url) => !url.endsWith('/eventsomething'));
    expect(ours.length).toBeGreaterThan(50);
    expect(ours.map((url) => requestForLog({ method: 'GET', url }))).toEqual(ours.map((url) => `GET ${url}`));
    for (const word of ['john', 'john-smith', 'deadbeef', 'qwertyuiopasdfghjklzxcvb', 'constructor', 'LOGIN', '7f3a9c', '%61pi']) {
      expect(requestForLog({ method: 'GET', url: `/api/me/${word}` })).toBe('GET /api/me/:x');
    }
  });
  it('a body that is not an object has no fields', () => {
    for (const raw of ['null', '7', '"x"', '[1]', 'true', '{']) expect(jsonObject(raw)).toEqual({});
    expect(jsonObject('{"a":1}')).toEqual({ a: 1 });
  });
});
