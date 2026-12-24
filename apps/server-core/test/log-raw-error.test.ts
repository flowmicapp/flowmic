// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §5, the POLISH-NO-STORE block:
// a log says where and what kind an exception was, never its sentence.
//
// This test reads the SOURCE TREE. It fails when a logging call is handed the
// raw words of an exception, so the next one cannot be added unnoticed. The
// scanner and what it cannot see are described in raw-error-log-scan.ts.
//
// Reverse control: put `error: err.message` back into any `log.*` call under
// src/ and the first test names the file, the line and the expression.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { errorFrames, errorPlace, PROVIDER_ERROR_TYPES } from '../src/obs/no-text';
import { rawErrorLogs } from './raw-error-log-scan';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../../..');
const roots = ['apps/server-core/src', 'packages/stt-cloud/src'];

/** The sentences that MAY be printed, each because of where it comes from. An
 *  entry that no longer matches anything fails the test, so the list only holds
 *  what is really there. Adding one needs the same kind of reason: the sentence
 *  is written by this program about its own configuration, or it belongs to work
 *  that never touches a person's words. */
const ALLOWED: ReadonlyArray<{ file: string; found: string; why: string }> = [
  { file: 'apps/server-core/src/index.ts', found: 'err.message', why: 'the server did not start: a configuration sentence, printed before any client can connect' },
  { file: 'apps/server-core/src/compose/llm-fallback.ts', found: 'vendorError', why: 'an environment variable of the operator that is not valid' },
  { file: 'apps/server-core/src/http/account-auth.ts', found: 'error', why: 'a closed list of refusal names (ActingIdentityError), not an exception' },
  { file: 'apps/server-core/src/stt/sherpa/model-downloader.ts', found: 'classified.message', why: 'a file download on the owner\'s own computer; no speech is involved' },
  { file: 'apps/server-core/src/stt/sherpa/model-downloader.ts', found: 'this.lastError?.message', why: 'the same download' },
  { file: 'apps/server-core/src/stt/sherpa/model-downloader.ts', found: 'snap.error?.message', why: 'the same download' },
];

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
}

describe('no logging call is handed the words of an exception', () => {
  // The private package is not part of the public source tree.
  const files = roots.map((r) => join(repo, r)).filter((d) => existsSync(d)).flatMap(tsFiles);
  const hits = files.flatMap((f) => {
    const file = relative(repo, f).split(sep).join('/');
    return rawErrorLogs(file, readFileSync(f, 'utf8')).map((h) => ({ file, ...h }));
  });

  it('every hit in the source tree is on the list above, and the list has nothing left over', () => {
    expect(files.length).toBeGreaterThan(200); // the walk really walked
    const allowed = (h: { file: string; found: string }): boolean => ALLOWED.some((a) => a.file === h.file && h.found === a.found);
    expect(hits.filter((h) => !allowed(h)).map((h) => `${h.file}:${h.line}  ${h.found}`), 'log errorPlace(err) (obs/no-text.ts) instead').toEqual([]);
    expect(ALLOWED.filter((a) => !hits.some((h) => h.file === a.file && h.found === a.found)), 'an entry that matches nothing').toEqual([]);
  });

  it.each([
    ['a field', `try { f(); } catch (e) { log.warn('x', { error: e instanceof Error ? e.message : String(e) }); }`],
    ['String()', `try { f(); } catch (why) { log.error('x', { error: String(why) }); }`],
    ['a template', 'try { f(); } catch (e) { console.error(`x ${(e as Error).message}`); }'],
    ['the exception itself', `p.catch((err) => console.error('x', err));`],
    ['a stack', `try { f(); } catch (e) { logger.error('x', { stack: (e as Error).stack }); }`],
    ['a const above it', `try { f(); } catch (e) { const message = (e as Error).message; log.warn('x', { message }); }`],
    ['a helper', `try { f(); } catch (e) { log.warn('x', { error: messageOf(e) }); }`],
    ['stderr', 'try { f(); } catch (e) { process.stderr.write(`${(e as Error).message}`); }'],
    ['JSON.stringify', `try { f(); } catch (e) { log.warn('x', { d: JSON.stringify(e) }); }`],
    ['toString()', `try { f(); } catch (e) { log.warn('x', { d: (e as Error).toString() }); }`],
    ['a cause', `try { f(); } catch (e) { log.warn('x', { c: (e as Error).cause }); }`],
    ['a variable assigned later', `let why = ''; try { f(); } catch (e) { why = (e as Error).message; log.warn('x', { reason: why }); }`],
    ['a destructured message', `try { f(); } catch (e) { const { message } = e as Error; log.warn('x', { message }); }`],
    ['an error event', `ws.on('error', (why) => log.warn('x', { why }));`],
    ['the second function of then', `p.then(ok, (why) => log.warn('x', { why }));`],
    ['a console method by name', `try { f(); } catch (e) { console['error'](e); }`],
    ['a callback that ends in a log line', `try { f(); } catch (e) { deps.onFailed?.(id, (e as Error).message); }`],
  ])('control: %s is found', (_name, source) => {
    expect(rawErrorLogs('x.ts', source)).toHaveLength(1);
  });

  it.each([
    ['errorPlace', `try { f(); } catch (e) { log.warn('x', { error: errorPlace(e) }); }`],
    ['a code', `try { f(); } catch (e) { log.warn('x', { code: e instanceof ServerError ? e.code : 'other' }); }`],
    ['a comparison', `try { f(); } catch (e) { const known = e === null; log.warn('x', { known }); }`],
    ['an answer to the client', `try { f(); } catch (e) { ack({ error: (e as Error).message }); }`],
  ])('control: %s is not', (_name, source) => {
    expect(rawErrorLogs('x.ts', source)).toEqual([]);
  });
});

describe('errorPlace — what is left of an exception still tells an operator what happened', () => {
  it('names the kind, the code, the numbers, the place and the kinds of its causes', () => {
    const inner = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443 zorblatt'), { code: 'ECONNREFUSED' });
    const outer = Object.assign(new TypeError('fetch failed zorblatt', { cause: inner }), { status: 502, errcode: 13 });
    expect(errorPlace(outer)).toMatch(/^TypeError status=502 errcode=13 at .*log-raw-error\.test\.ts:\d+:\d+\)?; cause: Error ECONNREFUSED$/);
  });

  it('a timeout keeps its name', () => {
    expect(errorPlace(new DOMException('zorblatt', 'TimeoutError'))).toMatch(/^TimeoutError at /);
  });

  it('a message that imitates stack lines, or a code that is a sentence, does not get through', () => {
    const e = Object.assign(new Error('x\n    at zorblatt (quuxle:1:1)\n    at zorblatt (quuxle:2:2)'), { code: 'zorblatt said' });
    expect(`${errorPlace(e)} ${errorFrames(e).join(' ')}`).not.toMatch(/zorblatt|quuxle/);
    e.message = 'changed afterwards'; // the stack still holds the old sentence
    expect(errorPlace(e)).toBe('Error at an unknown place');
  });

  it('a cause that points at itself ends', () => {
    const e = new Error('x'); e.cause = e;
    expect(errorPlace(e).match(/cause: Error/g)).toHaveLength(3);
  });
});

describe('the copy of the provider\'s error types', () => {
  const soniox = join(repo, 'packages/stt-cloud/src/engines/soniox.ts');
  it.skipIf(!existsSync(soniox))('is the list the adapter classifies by', () => {
    const block = /const SONIOX_ERROR_TYPES[^{]*\{([\s\S]*?)\n\};/.exec(readFileSync(soniox, 'utf8'))![1]!;
    const keys = [...block.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]!);
    expect(keys.length).toBeGreaterThan(10);
    expect([...PROVIDER_ERROR_TYPES].sort()).toEqual(keys.sort());
  });
});
