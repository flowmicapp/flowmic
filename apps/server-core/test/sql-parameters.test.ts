// Every SQL statement of the relay binds with plain `?` or with names, never with `?1`.
//
// The production relays run Node 22.11.0. Its node:sqlite does not bind plain values to
// numbered parameters: it throws "column index out of range" (ERR_SQLITE_ERROR, errcode 25).
// Newer versions accept them, so a test run on a newer Node cannot see the fault. Relay 0.5.11
// carried one such statement and was taken back 100 seconds after it went live (2026-12-24).
//
// This reads the source, so it says the same on every Node. The other half, the built relay
// running on the production Node, is `verify/golden/g36-production-node.mjs`.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../..');
// packages/stt-cloud is not part of the open source tree: read where it is there.
const DIRS = ['apps/server-core/src', 'packages/protocol/src',
  ...['packages/stt-cloud/src'].filter((d) => existsSync(path.join(ROOT, d)))];
const sources = DIRS.flatMap((d) => readdirSync(path.join(ROOT, d), { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.ts')).map((f) => path.join(d, f)));

/** String and template literals that hold a statement, with `//` lines left out. */
function numbered(text: string): string[] {
  const code = text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  return (code.match(/`[^`]*`|'[^'\n]*'|"[^"\n]*"/g) ?? [])
    .filter((s) => /\b(SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH)\b/.test(s) && /\?\d/.test(s));
}

it('no statement numbers its parameters', () => {
  expect(sources.length).toBeGreaterThan(300);
  // The search can see one: the statement 0.5.11 shipped, in one line and in several.
  expect(numbered("db.prepare('SELECT ?1');\ndb.prepare(`INSERT INTO t\n  SELECT ?1, ?2`);")).toHaveLength(2);
  expect(sources.flatMap((f) => numbered(readFileSync(path.join(ROOT, f), 'utf8')).map((s) => `${f}: ${s}`))).toEqual([]);
});
