// Every HTTP request gets an answer, a malformed one too.
//
// The routes run their asynchronous part through `answering`, the server hands
// every request to `dispatchHttp`, and what a route does not handle itself ends in
// the same plain 500 in both. The process guards (error-handling.ts) stay for
// everything that is not a request.
//
// test/http-malformed-requests.test.ts drives the mounted routes, and fails when a
// route starts work outside this door.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { RateGate } from '../error-handling';
import { log } from '../log';
import { errorPlace } from '../obs/no-text';

/** One line per window and place in the code: how often it happened there rides
 *  on the next line. One failure that repeats must not hide another one (NR-382). */
const LOG_WINDOW_MS = 10_000;
const PLACES_KEPT = 100;
const gates = new Map<string, RateGate>();

function gateFor(place: string): RateGate {
  let gate = gates.get(place);
  if (gate === undefined) {
    if (gates.size >= PLACES_KEPT) gates.clear();
    gate = new RateGate(LOG_WINDOW_MS);
    gates.set(place, gate);
  }
  return gate;
}

/** Every word our own routes are made of. test/http-malformed-requests.test.ts
 *  reads the routes from the sources and fails when one of its words is missing. */
const ROUTE_WORDS: ReadonlySet<string> = new Set(`
  account advance advance-clock anon api audit auth billing breakdown cancel change-plan checkout cloud
  collect confirm confirm-link creem delete detail devices diag download email-verification events
  expire export forgot forward forward-sync go google grants health image inject integrator
  keymeta keys latest limits list llm locate login logout me mint-code mobile model months network node ops
  ops-snapshot orphans paddle password pc ping plan presence probe purchases qr-exchange qr-grant quota recent
  refund refunds register release remove-pc renew reset resolve-token restrict resume revocation-hint revoke
  rooms root send service-checkout service-withdraw services settle site snapshot status stt stt-routings
  subscribe subscription subscriptions summary test timeline updates usage users web webhook withdraw
`.trim().split(/\s+/));

/** Method and path as a log may carry them: without parameters, and a part that
 *  is not a word of our routes (an id, a code, a name, somebody's text) as `:x`. */
export function requestForLog(req: Pick<IncomingMessage, 'method' | 'url'> | undefined): string {
  if (typeof req?.url !== 'string') return 'unknown';
  const parts = req.url.split(/[?#]/, 1)[0]!.split('/').slice(1);
  const kept = parts.slice(0, 8).map((p) => (p === '' || ROUTE_WORDS.has(p) ? p : ':x'));
  return `${req.method ?? '?'} /${kept.join('/')}${parts.length > 8 ? '/…' : ''}`;
}

/** The answer for a request whose route failed: the plain 500 the auth routes
 *  already gave. The log gets the kind and place of the error and which request
 *  it was, nothing the request carried. */
function failed(res: ServerResponse, err: unknown): void {
  const place = errorPlace(err);
  const suppressed = gateFor(place).tryAcquire();
  if (suppressed !== null) log.error('http: a request failed and was answered with an error', { request: requestForLog(res.req), error: place, suppressedSinceLastLine: suppressed });
  try {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'SETTINGS_SYNC_FAIL', message: 'internal error' }));
    } else if (!res.writableEnded) {
      res.destroy(); // half an answer went out; the client must not take it for a whole one
    }
  } catch { /* the connection is gone, and with it whoever wanted the answer */ }
}

/** Run a route's asynchronous part. Whatever it does not handle is answered. */
export function answering(res: ServerResponse, work: () => Promise<unknown>): void {
  let running: Promise<unknown>;
  try { running = work(); } catch (err) { failed(res, err); return; }
  void running.catch((err: unknown) => failed(res, err));
}

/** The listener of the HTTP server: the handler, a 404 for what it does not own. */
export function dispatchHttp(handler: (req: IncomingMessage, res: ServerResponse) => boolean): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    try {
      if (handler(req, res)) return;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    } catch (err) {
      failed(res, err);
    }
  };
}

/** A JSON body whose fields can be read. Anything that is not an object, like
 *  anything that is not JSON, has no fields. */
export function jsonObject(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
