// NR-15 — one dial check for user-supplied engine endpoints, used by the console
// TEST and by every real dial (STT engines, LLM streamers), with the connection
// pinned to the address that was checked. Module: src/net/endpoint-dial.ts.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import type { SttEngineId } from '@flowmic/protocol';
import {
  addressDialable,
  checkDialTarget,
  DialRefusedError,
  markUserSupplied,
  PinnedEndpoint,
  processDialRole,
  setProcessDialRole,
  type DialCheckOptions,
  type ResolvedAddress,
} from '../src/net/endpoint-dial';
import { defaultEngineFactory, makeSttOrchestratorFactory, withUserEndpointDial } from '../src/stt/engine-factory';
import type { Routing } from '../src/stt/engine-router';
import { SttEngineError, type SttEngine } from '../src/stt/engines/base';
import type { SettingRow, SettingsRepo } from '../src/db/repos/settings.repo';
import { AudioSession } from '../src/stt/audio/session';
import { streamOpenAiCompatible } from '../src/compose/llm/openai-compatible';
import { streamAnthropic } from '../src/compose/llm/anthropic';
import type { LlmEvent } from '../src/compose/llm/types';
import { resolveLlmConfigWithSource } from '../src/compose/llm-config';
import { isUserSupplied } from '../src/net/endpoint-dial';
import { startServer, type BootstrapHandle } from '../src/bootstrap';
import { loadConfig } from '../src/config';
import { createDbConnection } from '../src/db/connection';
import { deriveKey } from '../src/auth/crypto';
import { createComposeFactory, type ComposeRun } from '../src/compose';

const resolvesTo = (...addresses: string[]): ((h: string) => Promise<ResolvedAddress[]>) =>
  async () => addresses.map((address) => ({ address, family: address.includes(':') ? 6 as const : 4 as const }));

// ── a local HTTP engine that counts what reached it ─────────────────────────
interface Hit { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer }
let server: http.Server;
let port: number;
let hits: Hit[];
let reply: (req: http.IncomingMessage, res: http.ServerResponse) => void;

beforeEach(async () => {
  hits = [];
  reply = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"text":"pinned ok"}'); };
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      hits.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
      reply(req, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  setProcessDialRole('local');
  await new Promise<void>((r) => server.close(() => r()));
});

describe('checkDialTarget — the two roles', () => {
  const relay: DialCheckOptions = { role: 'relay', extraPrivateCidrs: ['203.0.113.0/24'] };
  const local: DialCheckOptions = { role: 'local', extraPrivateCidrs: ['203.0.113.0/24'] };

  it('relay refuses every non-public class, including the mapped / NAT64 / 6to4 spellings and the configured extra range', () => {
    const refused = [
      '127.0.0.1', '127.9.9.9', '0.0.0.0', '10.1.2.3', '100.64.0.1', '100.127.255.254', '169.254.169.254',
      '172.16.0.1', '172.31.255.255', '10.0.0.68', '224.0.0.1', '239.255.255.250', '255.255.255.255',
      '203.0.113.7', // FLOWMIC_ADDITIONAL_PRIVATE_CIDRS
      '::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1',
      '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '::ffff:10.0.0.1',
      '64:ff9b::7f00:1', '2002:7f00:1::1', '::7f00:1',
    ];
    for (const a of refused) expect(addressDialable(a, relay), a).toBe(false);
    for (const a of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111']) {
      expect(addressDialable(a, relay), a).toBe(true);
    }
  });

  it('local (desktop sidecar) keeps loopback and LAN engines', async () => {
    for (const a of ['127.0.0.1', '::1', '100.64.7.5', '10.0.0.68', '10.0.0.2']) expect(addressDialable(a, local), a).toBe(true);
    expect((await checkDialTarget('http://localhost:11434/v1', { ...local, resolveHost: resolvesTo('127.0.0.1') })).ok).toBe(true);
    expect((await checkDialTarget('http://localhost:11434/v1', { ...relay, resolveHost: resolvesTo('127.0.0.1') })).ok).toBe(false);
    expect((await checkDialTarget('http://100.64.7.68:10095', local)).ok).toBe(true);
  });

  it('the configured extra range comes from FLOWMIC_ADDITIONAL_PRIVATE_CIDRS when the caller passes none', async () => {
    const prior = process.env.FLOWMIC_ADDITIONAL_PRIVATE_CIDRS;
    process.env.FLOWMIC_ADDITIONAL_PRIVATE_CIDRS = '198.51.100.0/24';
    try {
      expect(addressDialable('198.51.100.9', { role: 'relay' })).toBe(false);
      expect(addressDialable('198.51.101.9', { role: 'relay' })).toBe(true);
    } finally {
      if (prior === undefined) delete process.env.FLOWMIC_ADDITIONAL_PRIVATE_CIDRS; else process.env.FLOWMIC_ADDITIONAL_PRIVATE_CIDRS = prior;
    }
  });
});

describe('PinnedEndpoint — the dial goes to the address that was checked', () => {
  it('resolves once; both dials land on that answer even if DNS would now say something else', async () => {
    let calls = 0;
    const answers = ['127.0.0.1', '192.0.2.1']; // a second answer would be a black hole
    const dial = new PinnedEndpoint(`http://engine.pinned.invalid:${port}/v1`, {
      role: 'local',
      resolveHost: async () => [{ address: answers[calls++] ?? '192.0.2.1', family: 4 }],
    });
    const a = await dial.fetch(`http://engine.pinned.invalid:${port}/v1/a`, { method: 'POST', body: 'x' });
    const b = await dial.fetch(`http://engine.pinned.invalid:${port}/v1/b`);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await a.json()).toEqual({ text: 'pinned ok' });
    expect(calls).toBe(1);
    expect(hits.map((h) => h.url)).toEqual(['/v1/a', '/v1/b']);
    expect(hits[0]?.headers.host).toBe(`engine.pinned.invalid:${port}`);
  });

  it('relay refuses a hostname that resolves to loopback: nothing reaches the server', async () => {
    const dial = new PinnedEndpoint(`http://engine.attacker.example:${port}/v1`, { role: 'relay', resolveHost: resolvesTo('127.0.0.1') });
    await expect(dial.fetch(`http://engine.attacker.example:${port}/v1/x`, { method: 'POST', body: 'x' })).rejects.toBeInstanceOf(DialRefusedError);
    expect(hits).toHaveLength(0);
  });

  it('a redirect to another host is not followed (RL-3: it is refused by name)', async () => {
    reply = (req, res) => {
      if (req.url === '/v1/start') { res.writeHead(302, { location: 'http://169.254.169.254/latest' }); res.end(); return; }
      res.writeHead(200); res.end('second');
    };
    const dial = new PinnedEndpoint(`http://engine.pinned.invalid:${port}/v1`, { role: 'local', resolveHost: resolvesTo('127.0.0.1') });
    await expect(dial.fetch(`http://engine.pinned.invalid:${port}/v1/start`)).rejects.toBeInstanceOf(DialRefusedError);
    expect(hits.map((h) => h.url)).toEqual(['/v1/start']);
  });

  it('refuses a host other than the checked one, and a literal address outside the role', async () => {
    const dial = new PinnedEndpoint(`http://engine.pinned.invalid:${port}/v1`, { role: 'relay', resolveHost: resolvesTo('93.184.216.34') });
    expect(() => dial.connectWs(`ws://other.invalid:${port}/`)).toThrow(DialRefusedError);
    expect(() => dial.connectWs(`ws://127.0.0.1:${port}/`)).toThrow(DialRefusedError);
    await expect(dial.fetch(`http://127.0.0.1:${port}/v1`)).rejects.toBeInstanceOf(DialRefusedError);
    expect(hits).toHaveLength(0);
  });

  it('a websocket opens through the pinned lookup', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const wsPort = (wss.address() as AddressInfo).port;
    try {
      const dial = new PinnedEndpoint(`ws://engine.pinned.invalid:${wsPort}/`, { role: 'local', resolveHost: resolvesTo('127.0.0.1') });
      const ws = dial.connectWs(`ws://engine.pinned.invalid:${wsPort}/`, { headers: { authorization: 'Bearer k' } });
      await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
      ws.close();
    } finally {
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});

// ── STT: the production chain ───────────────────────────────────────────────
function settingsWith(routings: unknown[]): SettingsRepo {
  return {
    readAll: (): SettingRow[] => [],
    read: (_u, key): SettingRow | null =>
      key === 'stt.routings' ? ({ key, value: routings, updated_at: '' } as unknown as SettingRow) : null,
    write: (): SettingRow => { throw new Error('unused'); },
    remove: (): boolean => false,
  };
}

/** The engine the production factory hands the orchestrator for this leg. */
function legEngine(mode: 'saas' | 'standalone', routings: unknown[], managed: Routing | null = null): SttEngine {
  const build = makeSttOrchestratorFactory({ settings: settingsWith(routings), mode, managedDefault: () => managed });
  const { orchestrator } = build(new AudioSession(), 'en', 'u1');
  return (orchestrator as unknown as { engineFactory: () => SttEngine }).engineFactory();
}

async function runLeg(engine: SttEngine): Promise<{ finals: string[]; errors: string[] }> {
  const finals: string[] = [];
  const errors: string[] = [];
  (engine as unknown as NodeJS.EventEmitter).on('final', (ev: { text: string }) => finals.push(ev.text));
  (engine as unknown as NodeJS.EventEmitter).on('error', (err: SttEngineError) => errors.push(err.code));
  await engine.open?.();
  engine.push(Buffer.alloc(3200), 0);
  await engine.flush();
  return { finals, errors };
}

describe('STT session dial (makeSttOrchestratorFactory → defaultEngineFactory)', () => {
  const userRow = (): Routing => ({ language: 'en', engine_id: 'custom-openai-compatible' as SttEngineId, endpoint: `http://127.0.0.1:${port}/v1`, api_key: 'sk-user' });

  it('relay: a user-authored row at a loopback address is refused at open, non-retryable, before any request', async () => {
    const engine = legEngine('saas', [userRow()]);
    const err = await engine.open!().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(SttEngineError);
    expect((err as SttEngineError).code).toBe('SETTINGS_SCHEMA_INVALID');
    expect((err as SttEngineError).retryable).toBe(false);
    expect(hits).toHaveLength(0);
  });

  it('positive control, standalone (desktop sidecar): the same row reaches the local engine', async () => {
    const { finals, errors } = await runLeg(legEngine('standalone', [userRow()]));
    expect(errors).toEqual([]);
    expect(finals).toEqual(['pinned ok']);
    expect(hits).toHaveLength(1);
  });

  it('relay: operator configuration (seed row, managed default) on a private address is not checked', async () => {
    const seed = await runLeg(legEngine('saas', [{ ...userRow(), provenance: 'seed' }]));
    expect(seed.finals).toEqual(['pinned ok']);
    const managed = await runLeg(legEngine('saas', [], { ...userRow(), api_key: 'platform-key' }));
    expect(managed.finals).toEqual(['pinned ok']);
    expect(hits).toHaveLength(2);
  });

  it('the pinned fetch carries the real engine request (multipart body, key header) to the checked address', async () => {
    const factory = withUserEndpointDial(defaultEngineFactory, { role: 'local', resolveHost: resolvesTo('127.0.0.1') });
    const engine = factory('custom-openai-compatible', {
      id: 'custom-openai-compatible', language: 'en', sample_rate: 16_000,
      endpoint: `http://engine.pinned.invalid:${port}/v1`, api_key: 'sk-user',
    });
    const { finals, errors } = await runLeg(engine);
    expect(errors).toEqual([]);
    expect(finals).toEqual(['pinned ok']);
    expect(hits[0]?.headers.authorization).toBe('Bearer sk-user');
    expect(String(hits[0]?.headers['content-type'])).toMatch(/^multipart\/form-data; boundary=/);
    expect(hits[0]?.body.includes(Buffer.from('RIFF'))).toBe(true);
  });
});

// ── LLM: the streamers ──────────────────────────────────────────────────────
async function collect(gen: AsyncGenerator<LlmEvent>): Promise<LlmEvent[]> {
  const out: LlmEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe('LLM dial (compose/llm streamers)', () => {
  const sse = (_req: http.IncomingMessage, res: http.ServerResponse): void => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  };
  const cfg = () => ({ protocol: 'openai-compatible' as const, endpoint: `http://127.0.0.1:${port}/v1`, api_key: 'sk-user', model: 'm' });

  it('relay: a user-authored config at a loopback address yields LLM_INVALID_MODEL and sends nothing', async () => {
    reply = sse;
    setProcessDialRole('relay');
    const events = await collect(streamOpenAiCompatible({ cfg: markUserSupplied(cfg()), system: 's', user: 'u', fetch: globalThis.fetch }));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'error', code: 'LLM_INVALID_MODEL' });
    const anthropic = await collect(streamAnthropic({ cfg: markUserSupplied({ ...cfg(), protocol: 'anthropic' as const }), system: 's', user: 'u' }));
    expect(anthropic).toEqual([expect.objectContaining({ kind: 'error', code: 'LLM_INVALID_MODEL' })]);
    expect(hits).toHaveLength(0);
  });

  it('positive controls: an operator config on the relay, and a user config on the desktop, both reach the engine', async () => {
    reply = sse;
    setProcessDialRole('relay');
    const operator = await collect(streamOpenAiCompatible({ cfg: cfg(), system: 's', user: 'u' }));
    setProcessDialRole('local');
    const desktop = await collect(streamOpenAiCompatible({ cfg: markUserSupplied(cfg()), system: 's', user: 'u' }));
    expect(operator.at(-1)).toMatchObject({ kind: 'done', full: 'hi' });
    expect(desktop.at(-1)).toMatchObject({ kind: 'done', full: 'hi' });
    expect(hits).toHaveLength(2);
  });

  it('streams an SSE body through the pinned fetch', async () => {
    reply = sse;
    const dial = new PinnedEndpoint(`http://llm.pinned.invalid:${port}/v1`, { role: 'local', resolveHost: resolvesTo('127.0.0.1') });
    const events = await collect(streamOpenAiCompatible({
      cfg: { ...cfg(), endpoint: `http://llm.pinned.invalid:${port}/v1` }, system: 's', user: 'u', fetch: dial.fetch as typeof fetch,
    }));
    expect(events.at(-1)).toMatchObject({ kind: 'done', full: 'hi' });
    expect(hits[0]?.url).toBe('/v1/chat/completions');
  });

  it('resolveLlmConfigWithSource marks a user row, never a seed row or the managed default', () => {
    const repo = (value: unknown): SettingsRepo => ({
      readAll: () => [],
      read: (_u, key) => (key === 'llm.config' && value !== undefined ? ({ key, value, updated_at: '' } as unknown as SettingRow) : null),
      write: () => { throw new Error('unused'); },
      remove: () => false,
    });
    const user = resolveLlmConfigWithSource(repo(cfg()), 'u', () => null);
    expect(user.source).toBe('user');
    expect(isUserSupplied(user.cfg)).toBe(true);
    const seed = resolveLlmConfigWithSource(repo({ ...cfg(), provenance: 'seed' }), 'u', () => null);
    expect(seed.source).toBe('seed');
    expect(isUserSupplied(seed.cfg)).toBe(false);
    const managed = resolveLlmConfigWithSource(repo(undefined), 'u', () => cfg());
    expect(managed.source).toBe('managed-default');
    expect(isUserSupplied(managed.cfg)).toBe(false);
  });
});

describe('compose end to end: a saved user llm.config reaches the streamer still marked', () => {
  const runCompose = async (): Promise<unknown> => {
    const db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('nr15-compose-key') });
    db.users.insert({ id: 'u-nr15', display_name: 'N', plan: 'free' });
    db.settings.write('u-nr15', 'llm.config', { protocol: 'openai-compatible', endpoint: `http://127.0.0.1:${port}/v1`, model: 'm', api_key: 'sk-user' });
    const factory = createComposeFactory({ settings: db.settings, usage: { recordLlmUsage: () => {} } });
    const run = factory({ userId: 'u-nr15', task: 'organize', sourceText: 'hello there', sourceLang: 'en' }) as ComposeRun;
    try { for await (const _c of run.run({ task: 'organize', source_text: 'hello there', source_lang: 'en' })) { /* drain */ } } catch (e) { return e; }
    return null;
  };

  it('relay: refused with LLM_INVALID_MODEL and nothing sent; desktop: the same row reaches the engine', async () => {
    reply = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"Hello there."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    };
    setProcessDialRole('relay');
    const refused = await runCompose();
    expect((refused as { code?: string } | null)?.code).toBe('LLM_INVALID_MODEL');
    expect(hits).toHaveLength(0);
    setProcessDialRole('local');
    await runCompose();
    expect(hits.length).toBeGreaterThan(0);
  });
});

describe('boot sets the process role from the server mode', () => {
  let handle: BootstrapHandle | null = null;
  afterEach(async () => { await handle?.close(); handle = null; });

  it('saas ⇒ relay, standalone ⇒ local', async () => {
    handle = await startServer(loadConfig({ mode: 'saas', secret: 'nr15-boot-secret-32-bytes-minimum!!', port: 0, dbPath: ':memory:', mockBilling: false, trustedProxies: [] }));
    expect(processDialRole()).toBe('relay');
    await handle.close();
    handle = await startServer(loadConfig({ mode: 'standalone', secret: 'nr15-boot-secret-32-bytes-minimum!!', port: 0, dbPath: ':memory:' }));
    expect(processDialRole()).toBe('local');
  });
});
