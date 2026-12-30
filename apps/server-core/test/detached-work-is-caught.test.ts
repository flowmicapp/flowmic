// NR-477 — a rejection nobody handles ends the relay for everybody on it
// (error-handling.ts `installProcessGuards`). What the scanner sees and what it
// cannot see are described in detached-work-scan.ts.
//
// IF THIS FAILS ON YOUR CHANGE: put `.catch(…)` at the end of the promise, or move
// the call into the listener's `try`. A name goes on the list below only when the
// function handles every failure of its own; say how.
//
// REVERSE CONTROL (seen red): `.catch(refuseUnchecked)` taken off
// `confirmedMobiles(…).then(finish)` in pc.handler.ts, and the first lookup of
// `pc:reconnect` moved back in front of its `try`.

import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detachedWork, unguardedAsyncListeners } from './detached-work-scan';

const SRC = join(__dirname, '../src');

/** Work that is started and not waited for, whose function never rejects. */
const NEVER_REJECTS: Record<string, readonly [string, string][]> = {
  'billing/service-sweep.ts': [['runOnce()', 'its whole body is in a try that logs']],
  'db/reaper.ts': [['runOnce()', 'not a promise; the timer comes from bootstrap-sweeps.ts, which wraps it in timerWork']],
  'db/retention.ts': [['runOnce()', 'the same']],
  'engine/stt-session-outbox.ts': [['next.then(', 'the frames in the chain run in runSafely']],
  'engine/stt-session.ts': [['this.orchestrator.close()', 'closing the engine is the only wait in it, and that is caught']],
  'http/auth-routes.ts': [['dispatchRegistrationVerification(', 'sending and storing each have a catch that logs']],
  'http/password-reset-routes.ts': [['dispatchResetMail(', 'its whole body is in a try that logs']],
  'node/node-runtime.ts': [['revocationFollower?.sweep()', 'each round is caught in runSweep']],
  'node/revocation-follower.ts': [
    ['triggerPull()', 'each pull is caught'], ['loop()', 'each question to the writer is caught'], ['watchdog()', 'it only waits and calls runSweep'],
  ],
  'room/registry.ts': [['settled.then(', '`settled` swallows both outcomes; the caller holds the real one']],
  'status/status-probes.ts': [['runOnce()', 'each probe is caught in runTarget']],
  'stt/engine-session.ts': [['this.hooks.closeEngine(leg)', 'engine.close() is caught inside'], ['this.attemptReconnect()', 'its whole body is in a try']],
  'stt/engines/sherpa-local.ts': [['this.startStreamPreview()', 'its whole body is in a try that logs']],
  'stt/engines/sherpa-stream-preview.ts': [['here.gone.then(', '`gone` is only ever resolved, and the callback deletes from a set']],
  'stt/local-warmup.ts': [['run(', 'its whole body is in a try that logs']],
  'stt/orchestrator-core.ts': [['this.closeEngine(engine)', 'engine.close() is caught inside']],
  'stt/orchestrator-stall.ts': [['host.closeEngine(leg)', 'engine.close() is caught inside']],
};

const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => f.split(sep).join('/'));
const read = (f: string): string => readFileSync(join(SRC, f), 'utf8');
/** Every file is parsed once; on a busy machine that takes some seconds. */
const scanned = files.map((f) => ({ f, work: detachedWork(f, read(f)), listeners: unguardedAsyncListeners(f, read(f)) }));

describe('nothing is started without somebody to catch it', () => {
  it('every promise nobody waits for has a catch, or is on the list', () => {
    const found = scanned.flatMap(({ f, work }) => work
      .filter((d) => !(NEVER_REJECTS[f] ?? []).some(([start]) => d.text.startsWith(start)))
      .map((d) => `${f}:${d.line} ${d.text}`));
    expect(found).toEqual([]);
  });

  it('the list names nothing that is gone', () => {
    const gone = Object.entries(NEVER_REJECTS).flatMap(([f, rows]) => {
      const here = scanned.find((s) => s.f === f)?.work ?? [];
      return rows.filter(([start]) => !here.some((d) => d.text.startsWith(start))).map(([start]) => `${f} ${start}`);
    });
    expect(gone).toEqual([]);
  });

  it('an async listener does its work inside a try', () => {
    expect(scanned.flatMap(({ f, listeners }) => listeners.map((d) => `${f}:${d.line} ${d.text}`))).toEqual([]);
  });

  it('the net under the socket listeners is laid before the first of them', () => {
    const body = read('bootstrap-connection-handlers.ts');
    const net = body.indexOf('  wrapSocketHandlers(socket);');
    expect(net).toBeGreaterThan(0);
    const before = body.slice(body.indexOf('  } = deps;'), net).replace(/\/\/.*$/gm, '');
    expect(before).not.toMatch(/\bregister\w+Handlers\(socket|socket\.on\(|arm\w+\(socket/);
  });
});

describe('the scanner itself', () => {
  const seen = (code: string): string[] => detachedWork('x.ts', code).map((d) => d.text);
  it('sees the shapes that ended the process', () => {
    expect(seen('void ask().then(finish);')).toHaveLength(1);
    expect(seen('void send();')).toHaveLength(1);
    expect(seen('ask().then(finish);')).toHaveLength(1);
    expect(seen('void ask().then(finish).finally(done);')).toHaveLength(1);
  });
  it('lets the handled ones through', () => {
    expect(seen('void ask().then(finish).catch(refuse);')).toEqual([]);
    expect(seen('void ask().then(finish, refuse);')).toEqual([]);
    expect(seen('void ask().catch(refuse).finally(done);')).toEqual([]);
    expect(seen('const p = ask().then(finish);')).toEqual([]);
  });
  it('a function that is only called `then` is not a promise', () => {
    expect(seen('const settled = (then: () => void): void => { off(); then(); };')).toEqual([]);
    expect(seen('then(); p.then(ok);')).toEqual(['p.then(ok)']);
    expect(seen('void then(ok, refuse);')).toEqual(['then(ok, refuse)']); // two arguments of a bare call catch nothing
  });
  it('an async listener: work before the try is seen, inside it is not', () => {
    const at = (code: string): number => unguardedAsyncListeners('x.ts', code).length;
    expect(at("socket.on('a', async (p) => { const r = repo.find(p); try { use(r); } catch (e) { safeAck(ack, e); } });")).toBe(1);
    expect(at("socket.on('a', async (p) => { await wait(); });")).toBe(1);
    expect(at("socket.on('a', async (p) => { if (!getAuth(socket)) return safeAck(ack, 1); try { await use(p); } catch (e) { safeAck(ack, e); } });")).toBe(0);
    expect(at("socket.on('a', (p) => { repo.find(p); });")).toBe(0);
  });
});
