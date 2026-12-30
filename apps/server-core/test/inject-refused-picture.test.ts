// NR-429 — a picture from a phone that is no longer paired. The phone writes the
// whole picture before it reads an answer; the refusal has to be there when it
// does. Answered at once and cut, bytes were left unread, the connection was
// reset and the 401 was lost: the row read as a network fault.
//
// SPEC-REF: docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §3.2
//
// A real server and a real TCP client that behaves as the phone's `HttpClient`
// does: everything out first, then the answer.
//
// REVERSE CONTROL (seen red): `discardBody` taken out of the 401 arm of
// src/http/inject-routes.ts and `req.destroy()` put back unconditional.

import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io';
import { MAX_INJECT_UPLOAD_BYTES, tryHandleInjectRoutes } from '../src/http/inject-routes';
import { InjectPendingRegistry } from '../src/socket/inject-pending';
import type { Registry } from '../src/room/registry';
import type { RoomStore } from '../src/room/store';

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise((r) => s.close(r)); }
});

async function serve(refusedBodyLimitMs?: number): Promise<{ port: number; persist: ReturnType<typeof vi.fn>; toPc: string[] }> {
  const persist = vi.fn(() => null);
  const toPc: string[] = [];
  const server = createServer((req, res) => {
    tryHandleInjectRoutes(req, res, {
      registry: { reconnectMobile: () => null } as unknown as Registry,
      store: { getPc: () => ({ emit: (e: string) => toPc.push(e) }), getMobiles: () => [] } as unknown as RoomStore<Socket>,
      pending: new InjectPendingRegistry(),
      persist,
      ...(refusedBodyLimitMs !== undefined ? { refusedBodyLimitMs } : {}),
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as AddressInfo).port, persist, toPc };
}

interface Heard { status: number | null; code: string | null; sent: number; ms: number }

/** Send `bytes` in pieces of `piece`, `gapMs` apart, reading nothing until all of
 *  it is out (or the connection broke). `readEarly` reads from the start; `stay`
 *  goes on sending after the answer, until the server hangs up. */
function phone(port: number, bytes: number, opts: { piece?: number; gapMs?: number; readEarly?: boolean; stay?: boolean } = {}): Promise<Heard> {
  const piece = opts.piece ?? 64 * 1024;
  const began = Date.now();
  return new Promise((resolve) => {
    let answer = '';
    let sent = 0;
    let over = false;
    const s = connect(port, '127.0.0.1');
    if (!opts.readEarly) s.pause();
    const end = (): void => {
      if (over) return;
      over = true;
      s.destroy();
      const status = /^HTTP\/1\.1 (\d+)/.exec(answer);
      const code = /"error":"([A-Z_]+)"/.exec(answer);
      resolve({ status: status ? Number(status[1]) : null, code: code ? code[1]! : null, sent, ms: Date.now() - began });
    };
    s.on('data', (d) => { answer += d.toString('utf8'); if (answer.includes('}') && !opts.stay) end(); });
    s.on('error', end);
    s.on('close', end);
    s.on('connect', () => {
      s.write(`POST /api/inject/image HTTP/1.1\r\nhost: x\r\nauthorization: Bearer gone\r\ncontent-type: application/json\r\ncontent-length: ${bytes}\r\n\r\n`);
      const next = (): void => {
        if (over) return;
        if (sent >= bytes) { s.resume(); return; }
        const n = Math.min(piece, bytes - sent);
        s.write(Buffer.alloc(n, 0x41), (err) => {
          if (err) { end(); return; }
          sent += n;
          if (opts.gapMs) setTimeout(next, opts.gapMs); else next();
        });
      };
      next();
    });
  });
}

describe('a picture from a phone that is no longer paired', () => {
  it.each([['300 KB', 300_000], ['1 MB', 1_000_000], ['4 MB', 4_000_000]])(
    '%s: the refusal arrives, every time, and nothing of the picture is kept',
    async (_name, bytes) => {
      const h = await serve();
      // A pause between the pieces, as on a network: on this machine alone the
      // kernel swallows 4 MB before the server has said a word.
      for (let i = 0; i < 5; i += 1) {
        expect(await phone(h.port, bytes, { gapMs: 1 })).toMatchObject({ status: 401, code: 'AUTH_TOKEN_INVALID', sent: bytes });
      }
      expect(h.persist).not.toHaveBeenCalled();
      expect(h.toPc).toEqual([]);
    },
  );

  it('a small body, and none at all, are refused at once', async () => {
    const h = await serve();
    for (const bytes of [0, 40]) {
      const r = await phone(h.port, bytes);
      expect(r).toMatchObject({ status: 401, code: 'AUTH_TOKEN_INVALID' });
      expect(r.ms).toBeLessThan(1_000);
    }
  });

  // Whether the cut-off sender still hears the 401 is not promised: it is more
  // than any phone sends. What is promised is that the reading stops.
  it('somebody who announces more than the size limit is cut off at the limit, not after it all', async () => {
    const h = await serve();
    const r = await phone(h.port, MAX_INJECT_UPLOAD_BYTES * 20, { readEarly: true });
    expect(r.sent).toBeGreaterThanOrEqual(MAX_INJECT_UPLOAD_BYTES * 0.9);
    expect(r.sent).toBeLessThan(MAX_INJECT_UPLOAD_BYTES * 3);
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('somebody who sends slowly on purpose is answered at the time limit and cut off', async () => {
    const h = await serve(400);
    const r = await phone(h.port, 1_000_000, { piece: 100, gapMs: 20, readEarly: true, stay: true });
    expect(r).toMatchObject({ status: 401, code: 'AUTH_TOKEN_INVALID' });
    expect(r.ms).toBeGreaterThanOrEqual(380);
    expect(r.ms).toBeLessThan(3_000);
  });
});
