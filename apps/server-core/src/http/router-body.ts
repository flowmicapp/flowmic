// Extracted verbatim from router.ts to keep that production mount below the
// 800-line limit before W6 changes. Parsing and response behavior are unchanged.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { jsonObject } from './answer';

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(json);
}

export function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 64_000) raw = raw.slice(0, 64_000);
    });
    req.on('end', () => {
      if (raw.trim() === '') return resolve({});
      resolve(jsonObject(raw));
    });
    req.on('error', () => resolve({}));
  });
}
