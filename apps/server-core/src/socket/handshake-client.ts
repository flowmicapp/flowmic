// NR-207 / NR-20 — what a refusal log line may say about the client.
//
// A refusal line used to name only the reason and the node, so a socket that
// connected every ~74 s and never identified itself could not be told apart
// from any other (ledger NR-207). This file turns the handshake into a few
// CLOSED values that are safe to write to a log that outlives the process:
//
//   · declared_client — the handshake's own `client` marker, only when it is
//     one of the values a client of ours sends (`auth/middleware.ts` reads
//     `client === 'web'`); anything else is 'other', never echoed;
//   · schema_ver      — the handshake's `schema_ver` when it is a positive
//     integer, else null (the same test `negotiateSchemaVer` applies);
//   · credential      — WHICH credentials were presented, never their value;
//   · ua_class        — a coarse class of the User-Agent header. The raw header
//     is never logged: it is free text the caller chose.
//
// Never here: the address, the token, the JWT, an email.

import { EVENT_NAME_SET } from '@flowmic/protocol';

/** The handshake fields this file reads. Structural, like `HandshakeLike`. */
export interface ClientHandshakeLike {
  auth?: Record<string, unknown>;
  headers?: Record<string, string | string[] | undefined>;
}

export type UaClass = 'none' | 'browser' | 'dart' | 'other';
export type CredentialPresented = 'none' | 'token' | 'jwt' | 'token+jwt';

export interface HandshakeClientFacts {
  declared_client: 'web' | 'app' | 'other' | null;
  schema_ver: number | null;
  credential: CredentialPresented;
  ua_class: UaClass;
}

/** Classes, not products: which of our builds sends which class is not asserted here. */
export function uaClassOf(raw: unknown): UaClass {
  const ua = Array.isArray(raw) ? raw[0] : raw;
  if (typeof ua !== 'string' || ua.trim() === '') return 'none';
  if (ua.startsWith('Dart/')) return 'dart';
  if (ua.includes('Mozilla/')) return 'browser';
  return 'other';
}

function present(v: unknown): boolean {
  return typeof v === 'string' && v.length > 0;
}

export function handshakeClientFacts(handshake: ClientHandshakeLike | undefined): HandshakeClientFacts {
  const auth = handshake?.auth ?? {};
  const declared = auth.client;
  const ver = auth.schema_ver;
  const token = present(auth.token);
  const jwt = present(auth.jwt);
  return {
    declared_client:
      declared === undefined || declared === null ? null
        : declared === 'web' || declared === 'app' ? declared
          : 'other',
    schema_ver: typeof ver === 'number' && Number.isInteger(ver) && ver > 0 ? ver : null,
    credential: token && jwt ? 'token+jwt' : token ? 'token' : jwt ? 'jwt' : 'none',
    ua_class: uaClassOf(handshake?.headers?.['user-agent']),
  };
}

/** How many event names an unidentified socket's refusal line keeps. */
export const EVENT_NAMES_KEPT = 4;

/** What a log says instead of an event name that is not one of ours. */
export const UNKNOWN_EVENT = 'unknown event';

/** An event name as a log value: a name the protocol knows, or that it is not
 *  one. The caller chooses the string, so its shape proves nothing: a word that
 *  looks like an event name can be anything. */
export function eventNameForLog(name: unknown): string {
  return typeof name === 'string' && (EVENT_NAME_SET as ReadonlySet<string>).has(name) ? name : UNKNOWN_EVENT;
}
