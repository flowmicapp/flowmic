// RL-3 — the relay's dial check judges the host an engine really dials, and a
// refusal raised by the dial is reported as a setting, not as a network drop.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import type { SttEngineId } from '@flowmic/protocol';
import { DialRefusedError, type DialCheckOptions } from '../src/net/endpoint-dial';
import { defaultEngineFactory, userDialTarget, withUserEndpointDial } from '../src/stt/engine-factory';
import type { EngineFactory } from '../src/stt/engine-router';
import { SttEngineError, type SttEngine } from '../src/stt/engines/base';
import { coldOpenErrorVerdict } from '../src/stt/cold-open-verdict';
import { tryHandleByokRoutes, type ByokRoutesDeps } from '../src/http/byok-routes';
import type { AuthService } from '../src/auth/auth-service';
import type { SettingsRepo } from '../src/db/repos/settings.repo';
import { makeAuthRateLimiters, RegisterRateLimiter } from '../src/auth/register-rate-limit';

/** Relay role whose DNS records every hostname asked and answers nothing. */
function recordingRelay(): { opts: DialCheckOptions; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    opts: { role: 'relay', extraPrivateCidrs: [], resolveHost: async (h) => { asked.push(h); throw new Error(`ENOTFOUND ${h}`); } },
  };
}

async function openError(engine: SttEngine): Promise<unknown> {
  return engine.open!().then(() => null, (e: unknown) => e);
}

describe('the dial check judges the host the engine dials', () => {
  it('userDialTarget: fixed-host engines answer their vendor URL, the others the stored endpoint', () => {
    expect(userDialTarget('deepgram', 'http://127.0.0.1:1/')).toBe('wss://api.deepgram.com/v1/listen');
    expect(userDialTarget('openai-realtime', 'http://127.0.0.1:1/')).toBe('wss://api.openai.com/v1/realtime');
    for (const id of ['funasr', 'openai-whisper', 'custom-openai-compatible', 'funspeech-http', 'soniox'] as SttEngineId[]) {
      expect(userDialTarget(id, ' https://asr.example.com/v1 '), id).toBe('https://asr.example.com/v1');
    }
    expect(userDialTarget('custom-openai-compatible', undefined)).toBe('');
  });

  for (const [id, host] of [['deepgram', 'api.deepgram.com'], ['openai-realtime', 'api.openai.com']] as const) {
    it(`${id}: a stray stored loopback endpoint is not judged; the vendor host is`, async () => {
      const { opts, asked } = recordingRelay();
      const engine = withUserEndpointDial(defaultEngineFactory, opts)(id, {
        id, language: 'en', sample_rate: 16_000, endpoint: 'http://127.0.0.1:1/', api_key: 'k',
      });
      const err = await openError(engine);
      expect(asked).toEqual([host]);
      expect((err as SttEngineError).code).toBe('STT_NETWORK_DROP'); // DNS said nothing: not a setting
    });
  }

  it('positive control: a stored loopback endpoint on an engine that dials it is refused as a setting', async () => {
    const { opts, asked } = recordingRelay();
    const engine = withUserEndpointDial(defaultEngineFactory, opts)('funasr', {
      id: 'funasr', language: 'en', sample_rate: 16_000, endpoint: 'ws://127.0.0.1:1/',
    });
    const err = await openError(engine);
    expect(asked).toEqual([]);
    expect((err as SttEngineError).code).toBe('SETTINGS_SCHEMA_INVALID');
  });
});

describe('a refusal raised by the dial during open is a setting', () => {
  it('DialRefusedError from the engine\'s open reaches the phone as SETTINGS_SCHEMA_INVALID, not STT_NETWORK_DROP', async () => {
    const refusing: EngineFactory = (id) => Object.assign(new EventEmitter(), {
      id, state: 'closed',
      open: () => Promise.reject(new DialRefusedError('host other.example is not the checked host')),
      push: () => undefined, flush: () => Promise.resolve(), close: () => Promise.resolve(),
    }) as unknown as SttEngine;
    const opts: DialCheckOptions = { role: 'relay', extraPrivateCidrs: [], resolveHost: async () => [{ address: '93.184.216.34', family: 4 }] };
    const engine = withUserEndpointDial(refusing, opts)('funasr', {
      id: 'funasr', language: 'en', sample_rate: 16_000, endpoint: 'wss://asr.example.com/ws',
    });
    const frame = coldOpenErrorVerdict(await openError(engine));
    expect(frame.code).toBe('SETTINGS_SCHEMA_INVALID');
    expect(frame.retryable).toBe(false);
  });
});

// ── the console TEST route ───────────────────────────────────────────────────
let server: http.Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
});

async function byokTestServer(extra: Partial<ByokRoutesDeps> = {}): Promise<string> {
  const auth = {
    verifyToken: (t: string) => (t.startsWith('good-') ? { ok: true, sub: t.slice(5) } : { ok: false, error: 'AUTH_TOKEN_INVALID' }),
    getUser: (id: string) => ({ id, restricted_at: null, restriction_reason: null }),
  } as unknown as AuthService;
  const settings = { read: () => null, readAll: () => [], write: () => { throw new Error('unused'); }, remove: () => false } as unknown as SettingsRepo;
  const deps: ByokRoutesDeps = { auth, settings, verifiedEmail: { emailVerifiedAt: () => 1 }, byokTestLimiter: new RegisterRateLimiter(), ...extra };
  server = http.createServer((req, res) => {
    if (!tryHandleByokRoutes(req, res, deps)) { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function postTest(url: string, routing: unknown, user = 'u1'): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${url}/api/cloud/stt-routings/test`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer good-${user}` }, body: JSON.stringify({ routing }),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

describe('console TEST route judges the same target', () => {
  it('deepgram with a stray loopback endpoint: the vendor host is checked, not the stored one', async () => {
    const { opts, asked } = recordingRelay();
    const url = await byokTestServer({ endpointDial: { resolveHost: opts.resolveHost!, extraPrivateCidrs: [] } });
    const r = await postTest(url, { language: 'en', engine_id: 'deepgram', endpoint: 'http://127.0.0.1:9/v1', api_key: 'k' });
    expect(asked).toEqual(['api.deepgram.com']);
    expect(String(r.json.message)).toMatch(/could not be resolved/);
  });
});

describe('console TEST route: a per-account brake', () => {
  it('the production budget is 10 per minute per account', () => {
    let t = 0;
    const lim = makeAuthRateLimiters(() => t).byokTest;
    for (let i = 0; i < 10; i++) { expect(lim.check('u1').allowed).toBe(true); lim.record('u1'); }
    expect(lim.check('u1').allowed).toBe(false);
    expect(lim.check('u2').allowed).toBe(true);
    t = 60_001;
    expect(lim.check('u1').allowed).toBe(true);
  });

  it('past the budget the route answers 429 before reading the body or dialling; another account is not affected', async () => {
    const { opts, asked } = recordingRelay();
    const url = await byokTestServer({
      byokTestLimiter: new RegisterRateLimiter({ maxAttempts: 2, windowMs: 60_000 }),
      endpointDial: { resolveHost: opts.resolveHost!, extraPrivateCidrs: [] },
    });
    const routing = { language: 'en', engine_id: 'custom-openai-compatible', endpoint: 'https://asr.example.com/v1' };
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await postTest(url, routing)).status);
    expect(statuses).toEqual([400, 400, 429]); // 400 = the fake DNS answered nothing
    expect(asked).toHaveLength(2);
    const third = await postTest(url, routing);
    expect(typeof third.json.retry_after_ms).toBe('number');
    expect((await postTest(url, routing, 'u2')).status).toBe(400);
  });
});
