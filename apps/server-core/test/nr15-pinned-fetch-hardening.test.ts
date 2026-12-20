// RL-3 — the pinned HTTP path of src/net/endpoint-dial.ts against endpoints that
// answer badly: every call settles, nothing escapes as an uncaught exception.
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DialRefusedError, EndpointClosedError, EndpointResponseError, EndpointTimeoutError, PINNED_HTTP_LIMITS, PinnedEndpoint,
} from '../src/net/endpoint-dial';
import { SttEngineError } from '../src/stt/engines/base';
import { defaultEngineFactory, withUserEndpointDial } from '../src/stt/engine-factory';

const HOST = 'engine.pinned.invalid';
const servers: net.Server[] = [];
const sockets = new Set<net.Socket>();

afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

/** A TCP server that answers the first request bytes with `onRequest`. */
async function rawServer(onRequest: (socket: net.Socket) => void): Promise<number> {
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('data', () => onRequest(socket));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}

function dialFor(port: number): { dial: PinnedEndpoint; url: string } {
  const dial = new PinnedEndpoint(`http://${HOST}:${port}/v1`, {
    role: 'local',
    resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  return { dial, url: `http://${HOST}:${port}/v1/x` };
}

/** Settles within `ms`, or fails the test naming the hang. */
async function settled<T>(p: Promise<T>, ms = 2_000): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const hang = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`did not settle in ${ms} ms`)), ms); });
  try {
    return await Promise.race([p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error })), hang]);
  } finally {
    clearTimeout(timer);
  }
}

const answer = (raw: string) => (socket: net.Socket): void => { socket.write(raw); };

describe('pinned fetch: a response node:http accepts but the Fetch API does not', () => {
  it('status 99 rejects (node:http itself may refuse it)', async () => {
    const { dial, url } = dialFor(await rawServer(answer('HTTP/1.1 099 Low\r\nContent-Length: 2\r\n\r\nok')));
    const r = await settled(dial.fetch(url, { method: 'POST', body: 'x' }));
    expect(r.ok).toBe(false);
  });

  for (const status of [699, 999]) {
    it(`status ${status} rejects with EndpointResponseError`, async () => {
      const { dial, url } = dialFor(await rawServer(answer(`HTTP/1.1 ${status} Odd\r\nContent-Length: 2\r\n\r\nok`)));
      const r = await settled(dial.fetch(url, { method: 'POST', body: 'x' }));
      expect(r.ok).toBe(false);
      expect((r as { error: unknown }).error).toBeInstanceOf(EndpointResponseError);
    });
  }

  it('a control character in the status text rejects', async () => {
    const { dial, url } = dialFor(await rawServer(answer('HTTP/1.1 200 O\x01K\r\nContent-Length: 2\r\n\r\nok')));
    const r = await settled(dial.fetch(url));
    expect(r.ok).toBe(false);
    expect((r as { error: unknown }).error).toBeInstanceOf(EndpointResponseError);
  });
});

describe('pinned fetch: 1xx answers', () => {
  it('101 with Upgrade rejects and releases the socket', async () => {
    let closed = false;
    const { dial, url } = dialFor(await rawServer((socket) => {
      socket.on('close', () => { closed = true; });
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    }));
    const r = await settled(dial.fetch(url));
    expect(r.ok).toBe(false);
    expect((r as { error: unknown }).error).toBeInstanceOf(EndpointResponseError);
    await new Promise((res) => setTimeout(res, 50));
    expect(closed).toBe(true);
  });

  it('101 without Upgrade rejects', async () => {
    const { dial, url } = dialFor(await rawServer(answer('HTTP/1.1 101 Switching Protocols\r\n\r\n')));
    const r = await settled(dial.fetch(url));
    expect(r.ok).toBe(false);
  });

  it('a lone 100 Continue followed by a close rejects', async () => {
    const { dial, url } = dialFor(await rawServer((socket) => { socket.write('HTTP/1.1 100 Continue\r\n\r\n'); setTimeout(() => socket.destroy(), 20); }));
    const r = await settled(dial.fetch(url, { method: 'POST', body: 'x' }));
    expect(r.ok).toBe(false);
  });

  it('positive control: 103 Early Hints then 200 resolves with the body', async () => {
    const { dial, url } = dialFor(await rawServer(answer('HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')));
    const r = await settled(dial.fetch(url));
    expect(r.ok).toBe(true);
    const res = (r as { value: Response }).value;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });
});

describe('pinned fetch: the connection breaks', () => {
  it('a reset before any answer rejects', async () => {
    const { dial, url } = dialFor(await rawServer((socket) => socket.resetAndDestroy()));
    const r = await settled(dial.fetch(url, { method: 'POST', body: 'x' }));
    expect(r.ok).toBe(false);
  });

  it('a body cut off half way: the response resolves, reading it rejects', async () => {
    const { dial, url } = dialFor(await rawServer((socket) => {
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort');
      setTimeout(() => socket.destroy(), 20);
    }));
    const r = await settled(dial.fetch(url));
    expect(r.ok).toBe(true);
    const body = await settled((r as { value: Response }).value.arrayBuffer());
    expect(body.ok).toBe(false);
  });

  it('a 204 whose connection resets after the headers does not escape', async () => {
    const { dial, url } = dialFor(await rawServer((socket) => {
      socket.write('HTTP/1.1 204 No Content\r\n\r\n');
      setTimeout(() => socket.resetAndDestroy(), 20);
    }));
    const r = await settled(dial.fetch(url));
    expect(r.ok).toBe(true);
    await new Promise((res) => setTimeout(res, 80));
  });
});

describe('pinned fetch: time limits and the owner closing', () => {
  /** A server that reads the request and then holds the socket; resolves when the socket closes. */
  async function holdingServer(first = ''): Promise<{ port: number; closed: Promise<void> }> {
    let markClosed: () => void = () => undefined;
    const closed = new Promise<void>((r) => { markClosed = r; });
    const port = await rawServer((socket) => {
      socket.on('close', () => markClosed());
      if (first) socket.write(first);
    });
    return { port, closed };
  }
  const limited = (port: number, httpLimits: Record<string, number>): { dial: PinnedEndpoint; url: string } => {
    const dial = new PinnedEndpoint(`http://${HOST}:${port}/v1`, {
      role: 'local', resolveHost: async () => [{ address: '127.0.0.1', family: 4 }], httpLimits,
    });
    return { dial, url: `http://${HOST}:${port}/v1/x` };
  };

  it('production limits are undici\'s defaults', () => {
    expect(PINNED_HTTP_LIMITS).toEqual({ connectMs: 10_000, headersMs: 300_000, bodyIdleMs: 300_000 });
  });

  it('no connection within the limit: rejects (TEST-NET-1, RFC 5737, where this network leaves it unanswered)', async (ctx) => {
    const blackhole = '192.0.2.1';
    const silent = await new Promise<boolean>((r) => {
      const s = net.connect(81, blackhole);
      const t = setTimeout(() => { s.destroy(); r(true); }, 300);
      s.once('error', () => { clearTimeout(t); r(false); });
      s.once('connect', () => { clearTimeout(t); s.destroy(); r(false); });
    });
    if (!silent) ctx.skip();
    const dial = new PinnedEndpoint(`http://${HOST}:81/v1`, {
      role: 'local', resolveHost: async () => [{ address: blackhole, family: 4 }], httpLimits: { connectMs: 100 },
    });
    const r = await settled(dial.fetch(`http://${HOST}:81/v1/x`), 1_000);
    expect(r.ok).toBe(false);
    expect((r as { error: unknown }).error).toBeInstanceOf(EndpointTimeoutError);
  });

  it('no headers within the limit: rejects and the socket is released', async () => {
    const { port, closed } = await holdingServer();
    const { dial, url } = limited(port, { headersMs: 100 });
    const r = await settled(dial.fetch(url, { method: 'POST', body: 'x' }));
    expect(r.ok).toBe(false);
    expect((r as { error: unknown }).error).toBeInstanceOf(EndpointTimeoutError);
    expect((await settled(closed)).ok).toBe(true);
  });

  it('a body that stops: reading it rejects and the socket is released', async () => {
    const { port, closed } = await holdingServer('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npart');
    const { dial, url } = limited(port, { bodyIdleMs: 100 });
    const r = await settled(dial.fetch(url));
    expect(r.ok).toBe(true);
    const body = await settled((r as { value: Response }).value.arrayBuffer());
    expect(body.ok).toBe(false);
    expect((await settled(closed)).ok).toBe(true);
  });

  it('the owner closing the endpoint ends a request that is waiting', async () => {
    const { port, closed } = await holdingServer();
    const { dial, url } = limited(port, {});
    const pending = settled(dial.fetch(url, { method: 'POST', body: 'x' }));
    await new Promise((res) => setTimeout(res, 50));
    dial.close();
    expect((await pending).ok).toBe(false);
    expect((await settled(closed)).ok).toBe(true);
    await expect(dial.fetch(url)).rejects.toBeInstanceOf(EndpointClosedError);
  });

  it('an STT engine built by withUserEndpointDial releases its request when it closes', async () => {
    const { port, closed } = await holdingServer();
    const factory = withUserEndpointDial(defaultEngineFactory, { role: 'local', resolveHost: async () => [{ address: '127.0.0.1', family: 4 }] });
    const engine = factory('custom-openai-compatible', {
      id: 'custom-openai-compatible', language: 'en', sample_rate: 16_000, endpoint: `http://${HOST}:${port}/v1`, api_key: 'k',
    });
    (engine as unknown as NodeJS.EventEmitter).on('error', () => undefined);
    await engine.open!();
    engine.push(Buffer.alloc(3200), 0);
    const flushing = engine.flush().catch(() => undefined);
    await new Promise((res) => setTimeout(res, 100));
    await engine.close();
    expect((await settled(closed)).ok).toBe(true);
    await flushing;
  });

  it('the caller\'s abort signal ends a request that is streaming its body', async () => {
    const { port, closed } = await holdingServer('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npart');
    const { dial, url } = limited(port, {});
    const ac = new AbortController();
    const r = await settled(dial.fetch(url, { signal: ac.signal }));
    expect(r.ok).toBe(true);
    const reading = settled((r as { value: Response }).value.arrayBuffer());
    ac.abort();
    expect((await reading).ok).toBe(false);
    expect((await settled(closed)).ok).toBe(true);
  });
});

describe('pinned fetch: redirects', () => {
  const redirecting = (status: number, location: string) => (socket: net.Socket): void => {
    socket.write(`HTTP/1.1 ${status} Moved\r\nLocation: ${location}\r\nContent-Length: 0\r\n\r\n`);
  };
  /** Records whether a TLS ClientHello (first byte 0x16) arrived. */
  async function tlsHelloSink(): Promise<{ port: number; hello: () => boolean }> {
    let seen = false;
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.once('data', (d: Buffer) => { seen = d[0] === 0x16; socket.destroy(); });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { port: (server.address() as AddressInfo).port, hello: () => seen };
  }

  for (const status of [307, 308]) {
    it(`${status} from http to https on the same host is followed, to the pinned address`, async () => {
      const sink = await tlsHelloSink();
      const { dial, url } = dialFor(await rawServer(redirecting(status, `https://${HOST}:${sink.port}/v1/x`)));
      const r = await settled(dial.fetch(url, { method: 'POST', body: 'x' }));
      expect(r.ok).toBe(false); // the sink speaks no TLS; reaching it is the proof
      expect(sink.hello()).toBe(true);
    });
  }

  it('a redirect to another host is refused, naming where it pointed; nothing is dialled there', async () => {
    const { dial, url } = dialFor(await rawServer(redirecting(302, 'http://169.254.169.254/latest')));
    const r = await settled(dial.fetch(url));
    expect(r.ok).toBe(false);
    const err = (r as { error: unknown }).error;
    expect(err).toBeInstanceOf(DialRefusedError);
    expect(String((err as Error).message)).toMatch(/169\.254\.169\.254.*another host/);
  });

  it('a 307 to plain http on the same host is refused as not https', async () => {
    const { dial, url } = dialFor(await rawServer(redirecting(307, `http://${HOST}:1/v1/x`)));
    const r = await settled(dial.fetch(url));
    expect((r as { error: unknown }).error).toBeInstanceOf(DialRefusedError);
    expect(String(((r as { error: unknown }).error as Error).message)).toMatch(/not https/);
  });

  it('a 301 to https on the same host is refused, telling which address to save', async () => {
    const { dial, url } = dialFor(await rawServer(redirecting(301, `https://${HOST}/v1/x`)));
    const r = await settled(dial.fetch(url, { method: 'POST', body: 'x' }));
    expect((r as { error: unknown }).error).toBeInstanceOf(DialRefusedError);
    expect(String(((r as { error: unknown }).error as Error).message)).toMatch(/https:\/\/engine\.pinned\.invalid\/v1\/x; save that address/);
  });

  for (const id of ['custom-openai-compatible', 'openai-whisper', 'funspeech-http'] as const) {
  it(`${id}: a refused redirect is a setting (SETTINGS_SCHEMA_INVALID, not retryable)`, async () => {
    const port = await rawServer(redirecting(307, 'https://elsewhere.example/v1/audio/transcriptions'));
    const factory = withUserEndpointDial(defaultEngineFactory, { role: 'local', resolveHost: async () => [{ address: '127.0.0.1', family: 4 }] });
    const engine = factory(id, {
      id, language: 'en', sample_rate: 16_000, endpoint: `http://${HOST}:${port}/v1`, api_key: 'k',
    });
    const errors: SttEngineError[] = [];
    (engine as unknown as NodeJS.EventEmitter).on('error', (e: SttEngineError) => errors.push(e));
    await engine.open!();
    engine.push(Buffer.alloc(3200), 0);
    await engine.flush();
    expect(errors.map((e) => [e.code, e.retryable])).toEqual([['SETTINGS_SCHEMA_INVALID', false]]);
    await engine.close();
  });
  }
});
