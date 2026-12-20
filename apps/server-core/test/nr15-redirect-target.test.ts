// SITE-2 — a refused redirect names where it pointed in a field of its own, so a
// client never has to read the English sentence to learn the address. Origin and
// path only: no credentials, no query string, no fragment.
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialRefusedError, PinnedEndpoint } from '../src/net/endpoint-dial';
import { tryHandleByokRoutes, type ByokRoutesDeps } from '../src/http/byok-routes';
import type { AuthService } from '../src/auth/auth-service';
import type { SettingsRepo } from '../src/db/repos/settings.repo';
import { RegisterRateLimiter } from '../src/auth/register-rate-limit';

const HOST = 'engine.pinned.invalid';
const servers: Array<net.Server | http.Server> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

/** A TCP server whose every answer is a redirect to `location`. */
async function redirectingServer(status: number, location: string): Promise<number> {
  const server = net.createServer((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', () => socket.end(`HTTP/1.1 ${status} Moved\r\nLocation: ${location}\r\nContent-Length: 0\r\n\r\n`));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}

const local = { role: 'local' as const, resolveHost: async () => [{ address: '127.0.0.1', family: 4 as const }] };

describe('PinnedEndpoint: a refused redirect carries its target', () => {
  it('a 301 to https on the same host: the target is origin + path, nothing after it', async () => {
    const port = await redirectingServer(301, `https://user:secret@${HOST}/v1/x?token=abc#frag`);
    const dial = new PinnedEndpoint(`http://${HOST}:${port}/v1`, local);
    const err = await dial.fetch(`http://${HOST}:${port}/v1/x`, { method: 'POST', body: 'x' }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(DialRefusedError);
    expect((err as DialRefusedError).redirectTo).toBe(`https://${HOST}/v1/x`);
    expect(dial.refusedRedirectTo).toBe(`https://${HOST}/v1/x`);
  });

  it('a redirect to another host names that host', async () => {
    const port = await redirectingServer(302, 'https://elsewhere.example/api/asr?k=1');
    const dial = new PinnedEndpoint(`http://${HOST}:${port}/v1`, local);
    await dial.fetch(`http://${HOST}:${port}/v1/x`).catch(() => undefined);
    expect(dial.refusedRedirectTo).toBe('https://elsewhere.example/api/asr');
  });

  it('control: a refusal that is not a redirect carries no target', async () => {
    const dial = new PinnedEndpoint(`http://${HOST}:1/v1`, { role: 'relay', resolveHost: async () => [{ address: '93.184.216.34', family: 4 }] });
    const err = await dial.fetch('http://127.0.0.1:1/v1').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(DialRefusedError);
    expect((err as DialRefusedError).redirectTo).toBeUndefined();
    expect(dial.refusedRedirectTo).toBeNull();
  });
});

// ── the console TEST route ───────────────────────────────────────────────────
async function byokTestServer(): Promise<string> {
  const auth = {
    verifyToken: (t: string) => (t.startsWith('good-') ? { ok: true, sub: t.slice(5) } : { ok: false, error: 'AUTH_TOKEN_INVALID' }),
    getUser: (id: string) => ({ id, restricted_at: null, restriction_reason: null }),
  } as unknown as AuthService;
  const settings = { read: () => null, readAll: () => [], write: () => { throw new Error('unused'); }, remove: () => false } as unknown as SettingsRepo;
  const deps: ByokRoutesDeps = { auth, settings, verifiedEmail: { emailVerifiedAt: () => 1 }, byokTestLimiter: new RegisterRateLimiter() };
  const server = http.createServer((req, res) => {
    if (!tryHandleByokRoutes(req, res, deps)) { res.writeHead(404); res.end(); }
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function postTest(url: string, routing: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${url}/api/cloud/stt-routings/test`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer good-u1' }, body: JSON.stringify({ routing }),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

describe('console TEST route: the answer for a redirecting engine', () => {
  // The relay role will not dial loopback, and the test server is on loopback:
  // the route's own dial check is answered with the local server's address.
  const reach = (): void => {
    vi.spyOn(PinnedEndpoint.prototype, 'verdict').mockResolvedValue({
      ok: true, hostname: HOST, addresses: [{ address: '127.0.0.1', family: 4 }],
    });
  };

  it('names the target in `redirect_to` and keeps the old text in `message`', async () => {
    reach();
    const port = await redirectingServer(301, `https://${HOST}/v1/audio/transcriptions?sig=zzz`);
    const url = await byokTestServer();
    const r = await postTest(url, { language: 'en', engine_id: 'custom-openai-compatible', endpoint: `http://${HOST}:${port}/v1`, api_key: 'k' });
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(false);
    expect(r.json.redirect_to).toBe(`https://${HOST}/v1/audio/transcriptions`);
    expect(String(r.json.message)).toContain(`endpoint redirects (HTTP 301) to https://${HOST}/v1/audio/transcriptions`);
    expect(JSON.stringify(r.json)).not.toMatch(/sig=zzz|secret/);
  });

  it('control: an engine that is simply down has no `redirect_to`', async () => {
    reach();
    const closed = net.createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    const url = await byokTestServer();
    const r = await postTest(url, { language: 'en', engine_id: 'custom-openai-compatible', endpoint: `http://${HOST}:${port}/v1`, api_key: 'k' });
    expect(r.json.ok).toBe(false);
    expect('redirect_to' in r.json).toBe(false);
  });
});
