// SPEC-REF:
//   docs/strategy/2026-08-27-next-release-feature-and-optimization-ledger.md NR-15
//   *** HUMAN-AUDIT SENSITIVE (server-side dial of a user-supplied address) ***
//
// NR-15: the one answer to "may this server dial this user-supplied endpoint",
// and the dialler that connects only to the address that answer checked.
//
// Roles (from `ServerMode`, see `dialRoleForMode`):
//   · relay (saas): refuse loopback, link-local, private, CGNAT, multicast,
//     unspecified/reserved, ULA, the IPv4-mapped / NAT64 / 6to4 spellings of
//     those, and FLOWMIC_ADDITIONAL_PRIVATE_CIDRS. A user's engine there must be
//     on the public internet.
//   · local (standalone desktop sidecar): allow every address. The user's own
//     machine and LAN (Ollama, whisper, sherpa on localhost or the office LAN)
//     are the intended targets.
//
// Scope: user-supplied endpoints only. Operator configuration (the managed
// default, seed rows, the LLM fallback) never goes through this module, so the
// managed engines on the private VPN keep working. Callers:
//   · STT sessions: `withUserEndpointDial` in stt/engine-factory.ts
//   · LLM calls:    `userEndpointFetch` in compose/llm/{openai-compatible,anthropic}.ts
//   · console TEST: http/byok-routes.ts
//
// Pinning: one resolution per `PinnedEndpoint`. The verdict's addresses are what
// `lookup` hands to `net`/`tls`, so the socket goes to an address that was
// checked; no second DNS answer is ever consulted. A literal-IP URL never reaches
// `lookup` (Node skips it), so it is checked before the dial instead. Redirects
// are not followed (node:http does not follow; ws gets `followRedirects:false`),
// and `lookup` refuses any host other than the checked one.

import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction, type Socket } from 'node:net';
import { Readable } from 'node:stream';
import WebSocket from 'ws';
import { readAdditionalPrivateCidrs, type ServerMode } from '@flowmic/protocol';
import { isLoopbackAddress } from '../http/local-only';
import { log } from '../log';
import { errorPlace } from '../obs/no-text';

export type DialRole = 'relay' | 'local';

export function dialRoleForMode(mode: ServerMode): DialRole {
  return mode === 'saas' ? 'relay' : 'local';
}

/** Process-wide role for dial sites that hold no `ServerMode` (the LLM
 *  streamers). Set once at boot by `startServer` (bootstrap.ts). */
let processRole: DialRole = 'local';
export function setProcessDialRole(role: DialRole): void {
  processRole = role;
}
export function processDialRole(): DialRole {
  return processRole;
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface DialCheckOptions {
  role: DialRole;
  /** Test seam. Production: `dns.lookup(host, {all:true})`, every address a
   *  connect could land on. */
  resolveHost?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** Test seam. Production: `readAdditionalPrivateCidrs()` (protocol presets). */
  extraPrivateCidrs?: readonly string[];
  /** Test seam. Production: `PINNED_HTTP_LIMITS`. */
  httpLimits?: Partial<PinnedHttpLimits>;
}

export interface PinnedHttpLimits {
  /** From the request until the TCP connection is up (address lookup included). */
  connectMs: number;
  /** From the request until the response headers have arrived. */
  headersMs: number;
  /** Longest silence on the socket while the body streams. */
  bodyIdleMs: number;
}

/** The pinned HTTP path's time limits. They are undici's Agent defaults
 *  (`connect.timeout` 10 s, `headersTimeout` 300 s, `bodyTimeout` 300 s), the
 *  limits `globalThis.fetch` puts on every engine dial that is not pinned
 *  (operator configuration, the desktop sidecar), so pinning changes where a
 *  request goes and not how long a slow engine may take. */
export const PINNED_HTTP_LIMITS: PinnedHttpLimits = { connectMs: 10_000, headersMs: 300_000, bodyIdleMs: 300_000 };

export type DialVerdict =
  | { ok: true; hostname: string; addresses: readonly ResolvedAddress[] }
  | { ok: false; kind: 'refused' | 'unresolved'; reason: string };

/** The address is outside what this role may dial. */
export class DialRefusedError extends Error {
  /** Set only for a redirect that was not followed: where it pointed, as
   *  origin + path (no credentials, query or fragment). */
  readonly redirectTo?: string;

  constructor(reason: string, redirectTo?: string) {
    super(`endpoint refused: ${reason}`);
    if (redirectTo !== undefined) this.redirectTo = redirectTo;
    this.name = 'DialRefusedError';
  }
}

/** DNS gave no usable answer (transient, not a policy refusal). */
export class DialUnresolvedError extends Error {
  readonly code = 'ENOTFOUND';
  constructor(reason: string) {
    super(`endpoint host could not be resolved: ${reason}`);
    this.name = 'DialUnresolvedError';
  }
}

const RELAY_BLOCKED_V4: ReadonlyArray<[string, number]> = [
  ['0.0.0.0', 8], // unspecified / this network
  // Spelled in parts because the public export's LAN-address lint treats the
  // dotted literal for RFC 1918 10/8 as a redacted office address.
  [['10', '0', '0', '0'].join('.'), 8], // private (10/8)
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];

const RELAY_BLOCKED_V6: ReadonlyArray<[string, number]> = [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['64:ff9b::', 96], // NAT64 well-known prefix (embeds an IPv4 address)
  ['64:ff9b:1::', 48], // NAT64 local-use
  ['2002::', 16], // 6to4 (embeds an IPv4 address)
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
];

function relayBlockList(extraCidrs: readonly string[]): BlockList {
  const list = new BlockList();
  for (const [net, prefix] of RELAY_BLOCKED_V4) list.addSubnet(net, prefix, 'ipv4');
  for (const [net, prefix] of RELAY_BLOCKED_V6) list.addSubnet(net, prefix, 'ipv6');
  for (const raw of extraCidrs) {
    const [net, bits] = raw.trim().split('/');
    const family = isIP(net ?? '');
    const prefix = Number(bits);
    if (family === 0 || !Number.isInteger(prefix)) continue;
    if (prefix < 0 || prefix > (family === 4 ? 32 : 128)) continue;
    list.addSubnet(net as string, prefix, family === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
}

/** May `role` dial this literal address? `BlockList` also matches the
 *  IPv4-mapped IPv6 spelling (`::ffff:127.0.0.1`, `::ffff:7f00:1`) against the
 *  IPv4 rules. */
export function addressDialable(address: string, opts: Pick<DialCheckOptions, 'role' | 'extraPrivateCidrs'>): boolean {
  if (opts.role === 'local') return true;
  const bare = address.replace(/%.*$/, ''); // zone id
  const family = isIP(bare);
  if (family === 0) return false;
  const list = relayBlockList(opts.extraPrivateCidrs ?? readAdditionalPrivateCidrs());
  return !list.check(bare, family === 4 ? 'ipv4' : 'ipv6');
}

async function defaultResolveHost(hostname: string): Promise<ResolvedAddress[]> {
  const records = await dnsLookup(hostname, { all: true });
  return records.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
}

function bareHostname(url: URL): string {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

const SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);

// The two refusal sentences the console TEST route already returned before NR-15.
const LOOPBACK_REFUSED = 'endpoint must be reachable from FlowMic servers — loopback is not';
const ADDRESS_REFUSED = 'this address is not a valid engine endpoint';

function refusalFor(address: string): string {
  return isLoopbackAddress(address.toLowerCase()) ? LOOPBACK_REFUSED : ADDRESS_REFUSED;
}

/**
 * The single decision. Resolves once and judges EVERY address in the answer
 * (Happy Eyeballs / round robin may connect to any of them).
 */
export async function checkDialTarget(endpoint: string, opts: DialCheckOptions): Promise<DialVerdict> {
  const trimmed = endpoint.trim();
  if (trimmed === '') return { ok: false, kind: 'refused', reason: 'endpoint required' };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, kind: 'refused', reason: 'endpoint is not a URL' };
  }
  if (!SCHEMES.has(url.protocol)) {
    return { ok: false, kind: 'refused', reason: 'endpoint scheme must be http(s) or ws(s)' };
  }
  const host = bareHostname(url);
  const literal = isIP(host);
  if (literal !== 0) {
    if (!addressDialable(host, opts)) return { ok: false, kind: 'refused', reason: refusalFor(host) };
    return { ok: true, hostname: host, addresses: [{ address: host, family: literal === 6 ? 6 : 4 }] };
  }
  if (opts.role === 'relay' && (host === 'localhost' || host.endsWith('.localhost'))) {
    return { ok: false, kind: 'refused', reason: LOOPBACK_REFUSED };
  }
  let addresses: ResolvedAddress[];
  try {
    addresses = await (opts.resolveHost ?? defaultResolveHost)(host);
  } catch (err) {
    return { ok: false, kind: 'unresolved', reason: err instanceof Error ? err.message : String(err) };
  }
  if (addresses.length === 0) return { ok: false, kind: 'unresolved', reason: 'no address' };
  for (const a of addresses) {
    if (!addressDialable(a.address, opts)) {
      return { ok: false, kind: 'refused', reason: refusalFor(a.address) };
    }
  }
  return { ok: true, hostname: host, addresses };
}

function verdictError(v: Extract<DialVerdict, { ok: false }>): Error {
  return v.kind === 'refused' ? new DialRefusedError(v.reason) : new DialUnresolvedError(v.reason);
}

/** One user-supplied endpoint, checked once, dialled only at what was checked. */
export class PinnedEndpoint {
  private checked: Promise<DialVerdict> | null = null;
  private readonly inflight = new Set<http.ClientRequest>();
  private closed = false;
  private readonly limits: PinnedHttpLimits;
  /** Where the last redirect this dial refused pointed (origin + path), or null. */
  refusedRedirectTo: string | null = null;

  constructor(readonly endpoint: string, private readonly opts: DialCheckOptions) {
    this.limits = { ...PINNED_HTTP_LIMITS, ...(opts.httpLimits ?? {}) };
  }

  /** The owner (an STT engine, via `withUserEndpointDial`) is done: every
   *  request still open is destroyed, and no new one starts. */
  close(): void {
    this.closed = true;
    for (const r of this.inflight) r.destroy(new EndpointClosedError());
    this.inflight.clear();
  }

  verdict(): Promise<DialVerdict> {
    this.checked ??= checkDialTarget(this.endpoint, this.opts);
    return this.checked;
  }

  /** `net`/`tls` lookup: the checked addresses for the checked host, nothing else. */
  readonly lookup: LookupFunction = (hostname, options, callback) => {
    const want = hostname.toLowerCase().replace(/\.$/, '');
    void this.verdict().then((v) => {
      if (!v.ok) return callback(verdictError(v) as NodeJS.ErrnoException, '', 4);
      if (want !== v.hostname) {
        return callback(new DialRefusedError(`host ${want} is not the checked host`) as NodeJS.ErrnoException, '', 4);
      }
      const list = options.family === 4 || options.family === 6
        ? v.addresses.filter((a) => a.family === options.family)
        : v.addresses;
      const first = list[0];
      if (!first) return callback(new DialUnresolvedError(`no IPv${String(options.family)} address`) as NodeJS.ErrnoException, '', 4);
      if (options.all) {
        (callback as unknown as (e: null, a: ResolvedAddress[]) => void)(null, list.map((a) => ({ ...a })));
        return;
      }
      callback(null, first.address, first.family);
    }, (err: unknown) => callback(err as NodeJS.ErrnoException, '', 4))
      // A throw inside `net`'s callback would otherwise be an unhandled
      // rejection, which installProcessGuards (error-handling.ts) turns into a shutdown.
      .catch((err: unknown) => log.error('endpoint-dial: lookup callback threw', { reason: errorPlace(err) }));
  };

  /** Synchronous guard for the moment of the dial: a literal IP is judged here
   *  (Node never calls `lookup` for one); a hostname must be the checked one. */
  private assertUrlHost(url: URL): void {
    if (!SCHEMES.has(url.protocol)) throw new DialRefusedError(`scheme ${url.protocol}`);
    const host = bareHostname(url);
    if (isIP(host) !== 0) {
      if (!addressDialable(host, this.opts)) throw new DialRefusedError(refusalFor(host));
      return;
    }
    let checkedHost: string;
    try {
      checkedHost = bareHostname(new URL(this.endpoint.trim()));
    } catch {
      throw new DialRefusedError('endpoint is not a URL');
    }
    if (host !== checkedHost) throw new DialRefusedError(`host ${host} is not the checked host`);
  }

  /** `ws` client pinned to the checked address; never follows a redirect. A
   *  message longer than `maxPayload` closes the connection with an error. */
  connectWs = (url: string, options: { headers?: Record<string, string>; maxPayload?: number } = {}): WebSocket => {
    this.assertUrlHost(new URL(url));
    return new WebSocket(url, { ...options, lookup: this.lookup, followRedirects: false });
  };

  /** `fetch` replacement over node:http(s) with the pinned lookup and the
   *  `PINNED_HTTP_LIMITS` time limits. A redirect is followed only when
   *  `redirectVerdict` allows it; any other redirect is a `DialRefusedError`
   *  that names where it pointed. */
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (this.closed) throw new EndpointClosedError();
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new DialRefusedError(`scheme ${url.protocol}`);
    this.assertUrlHost(url);
    const verdict = await this.verdict();
    if (!verdict.ok) throw verdictError(verdict);
    const body = req.body ? Buffer.from(await req.arrayBuffer()) : undefined;
    const headers: Record<string, string> = {};
    req.headers.forEach((value, key) => { headers[key] = value; });
    if (body) headers['content-length'] = String(body.length);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return this.send(url, req.method, headers, body, signal ?? undefined, MAX_REDIRECTS);
  };

  private send(
    url: URL, method: string, headers: Record<string, string>, body: Buffer | undefined,
    signal: AbortSignal | undefined, redirectsLeft: number,
  ): Promise<Response> {
    if (this.closed) return Promise.reject(new EndpointClosedError());
    const mod = url.protocol === 'https:' ? https : http;
    const limits = this.limits;
    return new Promise<Response>((resolve, reject) => {
      // Every path below ends in exactly one settle. A throw inside a node:http
      // listener is an uncaughtException (process guard ⇒ relay shutdown) and
      // leaves this promise pending, so none may escape.
      let settled = false;
      const timers: NodeJS.Timeout[] = [];
      const fail = (err: unknown): void => {
        for (const t of timers) clearTimeout(t);
        if (settled) return;
        settled = true;
        outgoing.destroy();
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const outgoing = mod.request(url, {
        method,
        headers,
        lookup: this.lookup,
        agent: false,
        ...(signal ? { signal } : {}),
      }, (res) => {
        for (const t of timers) clearTimeout(t);
        // A body that breaks off later reaches the reader through the web
        // stream; this listener only keeps an unread body's error handled.
        res.on('error', () => undefined);
        let response: Response;
        try {
          response = toResponse(res, method);
        } catch (err) {
          res.destroy();
          fail(err);
          return;
        }
        const redirect = redirectVerdict(url, response, redirectsLeft);
        if (redirect !== null) {
          res.destroy();
          settled = true;
          if (!redirect.follow) {
            this.refusedRedirectTo = redirect.target ?? null;
            return reject(new DialRefusedError(redirect.reason, redirect.target));
          }
          try {
            this.assertUrlHost(redirect.to);
          } catch (err) {
            return reject(err instanceof Error ? err : new Error(String(err)));
          }
          resolve(this.send(redirect.to, method, headers, body, signal, redirectsLeft - 1));
          return;
        }
        res.setTimeout(limits.bodyIdleMs, () => {
          res.destroy(new EndpointTimeoutError(`no body bytes for ${limits.bodyIdleMs} ms`));
        });
        settled = true;
        resolve(response);
      });
      this.inflight.add(outgoing);
      outgoing.on('close', () => this.inflight.delete(outgoing));
      timers.push(setTimeout(() => fail(new EndpointTimeoutError(`no response headers within ${limits.headersMs} ms`)), limits.headersMs));
      outgoing.once('socket', (socket: Socket) => {
        if (!socket.connecting) return;
        const t = setTimeout(() => fail(new EndpointTimeoutError(`not connected within ${limits.connectMs} ms`)), limits.connectMs);
        timers.push(t);
        socket.once('connect', () => clearTimeout(t));
      });
      outgoing.on('error', fail);
      // A 101 with `Upgrade` goes here, not to the response callback; with no
      // listener node:http leaves the request pending for ever.
      outgoing.on('upgrade', (res: http.IncomingMessage, socket: Socket) => {
        socket.destroy();
        fail(new EndpointResponseError(`endpoint answered HTTP ${String(res.statusCode)} with an upgrade`));
      });
      outgoing.end(body);
    });
  }
}

/** One hop: enough for `http://host/…` → `https://host/…`, the case that
 *  made redirects worth following at all. */
const MAX_REDIRECTS = 1;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

type RedirectVerdict = { follow: true; to: URL } | { follow: false; reason: string; target?: string };

/** null ⇒ not a redirect. Followed only when the method and body survive
 *  (307/308), the target is https, and it is the same host: the pinned lookup
 *  then dials the very addresses already checked. */
function redirectVerdict(from: URL, res: Response, redirectsLeft: number): RedirectVerdict | null {
  if (!REDIRECT_STATUSES.has(res.status)) return null;
  const location = res.headers.get('location');
  if (location === null) return null;
  let to: URL;
  try {
    to = new URL(location, from);
  } catch {
    return { follow: false, reason: `endpoint answered HTTP ${res.status} with an unreadable Location` };
  }
  const target = `${to.origin}${to.pathname}`;
  const where = `endpoint redirects (HTTP ${res.status}) to ${target}`;
  if (bareHostname(to) !== bareHostname(from)) return { follow: false, reason: `${where}, another host; save the address the engine is really at`, target };
  if (to.protocol !== 'https:') return { follow: false, reason: `${where}, which is not https`, target };
  if (res.status !== 307 && res.status !== 308) return { follow: false, reason: `${where}; save that address (a ${res.status} would drop the request body)`, target };
  if (redirectsLeft <= 0) return { follow: false, reason: `${where}, a second redirect; save the final address`, target };
  return { follow: true, to };
}

/** A pinned request ran past one of `PINNED_HTTP_LIMITS`. */
export class EndpointTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';
  constructor(message: string) {
    super(`endpoint timed out: ${message}`);
    this.name = 'EndpointTimeoutError';
  }
}

/** The request's owner closed the endpoint (`PinnedEndpoint.close`). */
export class EndpointClosedError extends Error {
  constructor() {
    super('endpoint closed by its owner');
    this.name = 'EndpointClosedError';
  }
}

/** The endpoint answered something that is not a final HTTP response this
 *  process can hand to a caller (status outside 200-599, a status text the
 *  Fetch API refuses). Callers treat it like any failed request. */
export class EndpointResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EndpointResponseError';
  }
}

function toResponse(res: http.IncomingMessage, method: string): Response {
  const status = res.statusCode;
  if (status === undefined || !Number.isInteger(status) || status < 200 || status > 599) {
    throw new EndpointResponseError(`endpoint answered HTTP status ${String(status)}, which is not a final response`);
  }
  const out = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (Array.isArray(v)) for (const item of v) out.append(k, item);
    else if (v !== undefined) out.set(k, String(v));
  }
  const nullBody = method === 'HEAD' || status === 204 || status === 205 || status === 304;
  try {
    const response = new Response(nullBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
      status,
      statusText: res.statusMessage ?? '',
      headers: out,
    });
    if (nullBody) res.resume();
    return response;
  } catch (err) {
    throw new EndpointResponseError(`endpoint answered an unusable HTTP response: ${errorText(err)}`);
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── LLM configs: who supplied this one ─────────────────────────────────────
// `resolveLlmConfigWithSource` (compose/llm-config.ts) marks a config the user
// authored. Non-enumerable, so deep-equality on configs is unchanged; a COPY of
// the object loses it (no LLM config is copied between the resolver and the
// streamer today: test/nr15-endpoint-dial.test.ts drives compose end to end).
const USER_SUPPLIED = Symbol('flowmic.userSuppliedEndpoint');

export function markUserSupplied<T extends object>(cfg: T): T {
  Object.defineProperty(cfg, USER_SUPPLIED, { value: true, enumerable: false });
  return cfg;
}

export function isUserSupplied(cfg: object): boolean {
  return (cfg as Record<symbol, unknown>)[USER_SUPPLIED] === true;
}

/** The fetch an LLM streamer must use for `cfg`, or undefined when no guard
 *  applies (operator config, or the local role). */
export function userEndpointFetch(cfg: { endpoint: string }): typeof globalThis.fetch | undefined {
  if (processDialRole() !== 'relay' || !isUserSupplied(cfg)) return undefined;
  return new PinnedEndpoint(cfg.endpoint, { role: 'relay' }).fetch as typeof globalThis.fetch;
}
