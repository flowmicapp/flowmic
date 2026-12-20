#!/usr/bin/env node
// Drill for verify/golden/server-db.mjs: a golden scenario's connection to the
// running server's database waits for the server's write instead of failing
// with "database is locked" (TL-2 item 7; G24 went red that way under load).
//
// A worker holds a real write transaction on a WAL file (the server's journal
// mode, apps/server-core/src/db/schema.ts) for about 300 ms; meanwhile the
// main thread writes through openServerDb. Positive control: the same write
// through a bare `new DatabaseSync` fails, so the lock is really held.
// Every golden scenario that opens the server's file goes through the helper.
//
// REVERSE CONTROL: drop the busy_timeout PRAGMA from openServerDb -> "the
// helper's write waits for the server's" goes red with "database is locked".
//
// Exit 0 = pass, 1 = fail (contract of scripts/run-script-tests.mjs).

import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

import { openServerDb } from '../verify/golden/server-db.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
let checks = 0;
function check(ok, what) {
  checks += 1;
  if (ok) console.log(`  PASS ${what}`);
  else { failures += 1; console.log(`  FAIL ${what}`); }
}

/** Start a worker that holds a write transaction for `holdMs`; resolves once
 *  the lock is held, with a promise for the worker's end. */
function holdWrite(file, holdMs) {
  const shared = new SharedArrayBuffer(4);
  const state = new Int32Array(shared);
  const worker = new Worker(`
    const { workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const state = new Int32Array(workerData.shared);
    const db = new DatabaseSync(workerData.file);
    db.exec('BEGIN IMMEDIATE');
    db.prepare('UPDATE t SET v = v + 1 WHERE id = 1').run();
    Atomics.store(state, 0, 1); Atomics.notify(state, 0);
    Atomics.wait(state, 0, 1, workerData.holdMs);
    db.exec('COMMIT');
    db.close();
  `, { eval: true, workerData: { shared, file, holdMs } });
  const done = new Promise((res, rej) => { worker.once('exit', res); worker.once('error', rej); });
  const deadline = Date.now() + 10_000;
  while (Atomics.load(state, 0) === 0 && Date.now() < deadline) Atomics.wait(state, 0, 0, 50);
  return { held: Atomics.load(state, 0) === 1, done };
}

const tmp = mkdtempSync(path.join(tmpdir(), 'golden-server-db-'));
try {
  const file = path.join(tmp, 'server.sqlite');
  const setup = new DatabaseSync(file);
  setup.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER); INSERT INTO t VALUES (1, 0), (2, 0);');
  setup.close();

  console.log('\nwhile the server holds a write:');
  const bare = new DatabaseSync(file);
  const a = holdWrite(file, 300);
  let bareError = null;
  try {
    bare.prepare('UPDATE t SET v = v + 1 WHERE id = 2').run();
  } catch (e) {
    bareError = e.message;
  }
  await a.done;
  bare.close();
  check(a.held && /database is locked/.test(bareError ?? ''), `positive control: a bare connection's write fails at once (${bareError})`);

  const db = openServerDb(file);
  const b = holdWrite(file, 300);
  const t0 = Date.now();
  let helperError = null;
  try {
    db.prepare('UPDATE t SET v = v + 1 WHERE id = 2').run();
  } catch (e) {
    helperError = e.message;
  }
  const waited = Date.now() - t0;
  await b.done;
  check(b.held && helperError === null, `the helper's write waits for the server's instead of failing (${helperError ?? `waited ${waited} ms`})`);
  check(db.prepare('SELECT v FROM t WHERE id = 1').get().v === 2, '...and sees the server\'s committed write');
  db.close();

  console.log('\nwiring:');
  const dir = path.join(ROOT, 'verify', 'golden');
  const bareOpens = readdirSync(dir).filter((f) => /^g\d+-.*\.mjs$/.test(f) && !/lock-loop/.test(f))
    .filter((f) => /new DatabaseSync\(/.test(readFileSync(path.join(dir, f), 'utf8')));
  check(bareOpens.length === 0, `no golden scenario opens the server's database without the helper (found: ${JSON.stringify(bareOpens)})`);
  for (const f of ['g17-paddle-billing-chain', 'g24-billing-budget', 'g26-site-demo', 'g30-payer-matrix', 'g31-integrator-arm', 'g32-continuous-minutes-cap', 'g34-trial-cap-enforced', 'g35-engine-failure-not-charged']) {
    check(/openServerDb\(dbPath\)/.test(readFileSync(path.join(dir, `${f}.mjs`), 'utf8')), `${f} opens it through openServerDb`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`\nFAIL golden-server-db: ${failures}/${checks} failed`);
  process.exit(1);
}
console.log(`\nPASS golden-server-db: ${checks}/${checks} checks`);
process.exit(0);
