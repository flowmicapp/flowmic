// The desktop once gave up on a service that had been silent for 10 s, and the
// log did not say what it was doing. Opening the database now says so.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createDbConnection } from '../src/db/connection';
import { log } from '../src/log';

const encryptionKey = Buffer.alloc(32, 1);
const folder = (): string => mkdtempSync(join(tmpdir(), 'flowmic-db-log-'));
const lines = (): unknown[][] => vi.mocked(log.info).mock.calls.filter((c) => c[0].startsWith('database: '));
afterEach(() => { vi.restoreAllMocks(); });

it('one line before the database is opened and one after, with the time', () => {
  vi.spyOn(log, 'info').mockImplementation(() => undefined);
  const db = createDbConnection({ dbPath: join(folder(), 'a.db'), encryptionKey });
  expect(lines()).toEqual([['database: opening'], ['database: open', { ms: expect.any(Number) }]]);
  db.raw.close();
});

it('also when it does not open: the time, and the reason goes on as before', () => {
  vi.spyOn(log, 'info').mockImplementation(() => undefined);
  expect(() => createDbConnection({ dbPath: folder(), encryptionKey })).toThrow(/unable to open database file/);
  expect(lines()).toEqual([['database: opening'], ['database: not opened', { ms: expect.any(Number) }]]);
});
