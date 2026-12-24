// Requests no client of ours sends: the table for http-malformed-requests.test.ts.
// Routes, field names and socket events are read out of src/, so a new one is in
// the table on the day it is written.

import { readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = join(dirname(fileURLToPath(import.meta.url)), '../src');
const filesIn = (dir: string): string[] => readdirSync(join(src, dir), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => join(src, dir, f));
const matches = (dir: string, re: RegExp): string[] => [...new Set(filesIn(dir).flatMap((f) => [...readFileSync(f, 'utf8').matchAll(re)].map((m) => m[1]!)))].sort();

export const ROUTES: readonly string[] = matches('http', /['"`](\/api\/[a-z][a-z/-]*[a-z])['"`]/g);
export const SOCKET_EVENTS: readonly string[] = matches('.', /socket\.on\('([a-z]+:?[a-z-]*)'/g).filter((e) => e !== 'disconnect');
const FIELDS: readonly string[] = [...new Set([...matches('http', /\bbody\.([a-zA-Z_]+)/g), ...matches('http', /\bparsed\.([a-zA-Z_]+)/g)])].sort();

const everyFieldIs = (v: unknown): string => JSON.stringify(Object.fromEntries(FIELDS.map((f) => [f, v])));
const nested = (open: string, close: string, n: number): string => open.repeat(n) + close.repeat(n);

export interface Malformed { name: string; body: string | Buffer; type?: string; cut?: boolean }
/** The first rows matter most: an account's rate limit may hide the later ones. */
export const MALFORMED: readonly Malformed[] = [
  { name: 'null', body: 'null' },
  { name: 'a number', body: '7' },
  { name: 'a string', body: '"text"' },
  { name: 'an array', body: '[]' },
  { name: 'an array of null', body: '[null]' },
  { name: 'true', body: 'true' },
  { name: 'deep arrays', body: nested('[', ']', 30_000) },
  { name: 'deep objects', body: `${'{"a":'.repeat(10_000)}1${'}'.repeat(10_000)}` },
  { name: 'every field null', body: everyFieldIs(null) },
  { name: 'every field a number', body: everyFieldIs(-1.5e300) },
  { name: 'every field an array', body: everyFieldIs([null, [], {}]) },
  { name: 'every field an object', body: everyFieldIs({ toString: null, length: -1, endpoint: 5, engine_id: 'constructor' }) },
  { name: 'every field true', body: everyFieldIs(true) },
  { name: 'every field an odd string', body: everyFieldIs('constructor') },
  { name: 'every field a lone surrogate and NUL', body: everyFieldIs('\ud800\u0000') },
  { name: 'every field a list of deep objects', body: everyFieldIs([JSON.parse(`${'{"a":'.repeat(200)}1${'}'.repeat(200)}`)]) },
  { name: 'a nested field with an inherited name', body: '{"routing":{"engine_id":"constructor","endpoint":"x","language":{}},"routings":[{"engine_id":"__proto__","api_key":{},"endpoint":[]}]}' },
  { name: 'an own __proto__', body: '{"__proto__":null,"constructor":null,"hasOwnProperty":1}' },
  { name: 'no body', body: '' },
  { name: 'blanks', body: ' \r\n ' },
  { name: 'not JSON', body: '{"email":' },
  { name: 'a form', body: 'email=a&password=b', type: 'application/x-www-form-urlencoded' },
  { name: 'multipart without a boundary', body: '--x\r\n\r\n', type: 'multipart/form-data' },
  { name: 'a wrong type', body: 'null', type: 'image/png' },
  { name: 'an empty type', body: 'null', type: '' },
  { name: 'a wrong charset', body: Buffer.from('{"email":"a@b.co","password":"x"}', 'utf16le'), type: 'application/json; charset=nonsense' },
  { name: 'bytes that are not UTF-8', body: Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x3a, 0xc0, 0x7d]) },
  { name: 'cut off in the middle', body: '{"email":"a@b.co","pass', cut: true },
];
export const ODD_URLS: readonly string[] = ['/%', '//', '//[', '/api/%E0%A4%A', '/api/updates/latest?platform=%', '/api/ops/users?limit=%E0%A4%A&offset=-1', '/api/ops/users/detail?id=%00', '/api/cloud/usage/events?from[]=1&limit=NaN'];

export interface Answer { status: number; body: string }

/** What a client gets when the other side closes while it is still sending.
 *  Measured with this server: the first three on Windows, the first and the last
 *  on Linux. */
const CLOSED_WHILE_SENDING: readonly string[] = ['ECONNRESET', 'ECONNABORTED', 'ECANCELED', 'EPIPE'];

/** One request on its own connection. A request that is cut off has no answer.
 *
 *  A route may refuse before it reads the body (http/inject-routes.ts answers
 *  401 and closes). The system then may throw the answer away together with the
 *  unread body: on Windows already with a body of this table, on Linux with one of
 *  some megabytes. So when the connection closes under the body, the same request
 *  is made once more and the body is held back: a route that refuses without
 *  reading answers that too. One that reads first, closes without an answer, or is
 *  gone does not, and the first error stands. */
export async function send(port: number, method: string, path: string, headers: Record<string, string>, m?: Malformed): Promise<Answer | null> {
  const body = m === undefined ? null : Buffer.isBuffer(m.body) ? m.body : Buffer.from(m.body, 'utf8');
  const all: Record<string, string> = { ...headers, ...(body === null ? {} : { 'content-type': m!.type ?? 'application/json', 'content-length': String(body.length + (m!.cut === true ? 100 : 0)) }) };
  if (m?.cut === true) {
    return new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => {
        s.write(`${method} ${path} HTTP/1.1\r\nhost: x\r\n${Object.entries(all).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
        s.write(body!, () => setTimeout(() => { s.destroy(); setTimeout(() => resolve(null), 5); }, 5));
      });
      s.on('error', () => resolve(null));
    });
  }
  const once = (holdBack: boolean): Promise<Answer> => new Promise((resolve, reject) => {
    const req = http.request({ port, host: '127.0.0.1', method, path, headers: all, agent: false, timeout: 5_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }); if (holdBack) req.destroy(); });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`no answer: ${method} ${path}`)));
    req.on('error', reject);
    if (holdBack) req.flushHeaders(); else req.end(body ?? undefined);
  });
  try {
    return await once(false);
  } catch (err) {
    if (body === null || body.length === 0 || !CLOSED_WHILE_SENDING.includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    return once(true).catch((again: Error) => { throw new Error(`${(err as Error).message}, and without the body: ${again.message}`); });
  }
}
