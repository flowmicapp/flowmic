// NR-354 — the handshake answers AUTH_TOKEN_INVALID only when the token was looked
// up and is not there. When OUR lookup failed (a database fault), nothing was
// learned about the token, and the answer is AUTH_TOKEN_UNVERIFIABLE: a phone
// deletes its pairing on the first and keeps it on the second.
//
// SPEC-REF: docs/rebuild/04-PROTOCOL-SPEC.md §2, docs/rebuild/18 §4.4
//
// REVERSE CONTROL (seen red): each `refuseUnchecked` taken back out of
// auth/middleware.ts. The first arm then answers AUTH_TOKEN_INVALID; the two
// read-through arms answer nothing at all.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authMiddleware, type TokenLookup, type TokenReadThroughSeam } from '../src/auth/middleware';
import { authRefusalLog } from '../src/auth/refusal-log';
import { createDbConnection } from '../src/db/connection';
import { deriveKey } from '../src/auth/crypto';
import { tokenLookupOver } from '../src/bootstrap';
import { log } from '../src/log';

const TOKEN = 'fm_' + 'a'.repeat(64);
const SENTENCE = 'database is locked while reading the words of somebody';

const nobody: TokenLookup = { findPcByToken: () => null, findMobileByToken: () => null };
const broken: TokenLookup = {
  findPcByToken: () => { throw new Error(SENTENCE); },
  findMobileByToken: () => null,
};
/** Absent on the first look, broken on the second: the look after the rows landed. */
function brokenAfter(first: number): TokenLookup {
  let n = 0;
  return { findPcByToken: () => { n += 1; if (n > first) throw new Error(SENTENCE); return null; }, findMobileByToken: () => null };
}
/** The database reads the first table and fails on the second. */
const brokenMobile: TokenLookup = { findPcByToken: () => null, findMobileByToken: () => { throw new Error(SENTENCE); } };

/** The answer the client gets, or 'NO ANSWER' after every callback has run. */
async function handshake(lookup: TokenLookup, readThrough?: TokenReadThroughSeam, token: string = TOKEN): Promise<{ answer: string; answers: number; auth: unknown }> {
  const socket = { handshake: { auth: { token } }, data: {} as Record<string, unknown> };
  const said: string[] = [];
  authMiddleware(lookup, undefined, readThrough)(socket, (e) => { said.push(e ? e.message : 'admitted'); });
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
  return { answer: said[0] ?? 'NO ANSWER', answers: said.length, auth: socket.data.auth };
}

const landed: TokenReadThroughSeam = { resolve: async () => true, resolveDetailed: async () => 'landed' };
const landedNarrow: TokenReadThroughSeam = { resolve: async () => true };
const absent: TokenReadThroughSeam = { resolve: async () => false, resolveDetailed: async () => 'writer-confirmed-absent' };

let warn: ReturnType<typeof vi.spyOn>;
const stray: unknown[] = [];
const onStray = (e: unknown): void => { stray.push(e); };
beforeEach(() => {
  authRefusalLog.resetForTests();
  warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
  stray.length = 0;
  process.on('unhandledRejection', onStray);
});
afterEach(() => { process.off('unhandledRejection', onStray); warn.mockRestore(); });

describe('a lookup that failed is not a token that is gone', () => {
  it.each([
    ['the first lookup', broken, undefined],
    ['the second table of the first lookup', brokenMobile, undefined],
    ['the lookup after the rows landed', brokenAfter(1), landed],
    ['the same, behind the older seam', brokenAfter(1), landedNarrow],
  ])('%s fails: AUTH_TOKEN_UNVERIFIABLE, answered once', async (_name, lookup, readThrough) => {
    const r = await handshake(lookup, readThrough);
    expect(r).toEqual({ answer: 'AUTH_TOKEN_UNVERIFIABLE', answers: 1, auth: undefined });
    expect(stray).toEqual([]);
  });

  it('a token that was looked up and is not there is still AUTH_TOKEN_INVALID', async () => {
    expect((await handshake(nobody)).answer).toBe('AUTH_TOKEN_INVALID');
    expect((await handshake(nobody, absent)).answer).toBe('AUTH_TOKEN_INVALID');
    expect((await handshake(broken, undefined, 'not-a-token')).answer).toBe('AUTH_TOKEN_INVALID');
  });

  it('the line names the kind and the place of the fault, and never repeats its sentence', async () => {
    await handshake(broken);
    expect(warn).toHaveBeenCalledTimes(1);
    const [text, fields] = warn.mock.calls[0]! as [string, Record<string, unknown>];
    expect(text).toBe('auth: refused');
    expect(fields).toMatchObject({ code: 'AUTH_TOKEN_UNVERIFIABLE', where: 'handshake-token' });
    expect(String(fields.error)).toMatch(/^Error at .*auth-lookup-fault\.test/);
    const line = JSON.stringify(warn.mock.calls);
    expect(line).not.toContain('locked');
    expect(line).not.toContain(TOKEN.slice(0, 8));
  });

  it('the production lookups over a real database: there, then closed under it', async () => {
    const db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('test-secret-32-bytes-or-more-xx') });
    const lookup = tokenLookupOver(db);
    expect((await handshake(lookup)).answer).toBe('AUTH_TOKEN_INVALID');
    db.close();
    expect((await handshake(lookup)).answer).toBe('AUTH_TOKEN_UNVERIFIABLE');
  });
});
