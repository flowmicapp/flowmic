// verify/golden/server-db.mjs — open the RUNNING test server's SQLite file
// from a golden scenario.
//
// The server writes to the same file while a scenario reads and seeds it. A
// connection without a busy timeout fails at once with "database is locked"
// when its write meets one of the server's (G24 went red that way under load,
// green alone). The server itself waits 5 s (apps/server-core/src/db/connection.ts,
// `PRAGMA busy_timeout=5000`); a scenario's connection waits the same.
// Drill: scripts/golden-server-db.test.mjs.

import { DatabaseSync } from 'node:sqlite';

export const SERVER_DB_BUSY_TIMEOUT_MS = 5000;

export function openServerDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA busy_timeout=${SERVER_DB_BUSY_TIMEOUT_MS}`);
  return db;
}
