// Runs before every test file (vitest.config.ts `setupFiles`): keeps each database that a
// statement was prepared on until the file is done.
//
// In the Node of the production relays (22.11.0) a statement does not keep its database alive.
// Once the DatabaseSync is garbage collected, the statement throws "statement has been
// finalized". Many tests open one in a function, hand a repo back and drop the connection, so a
// different one of them went red from run to run. The relay does not do that: it holds its one
// connection for its whole life (`DbConnection.raw`, src/db/connection.ts).
import { DatabaseSync } from 'node:sqlite';

const kept = new Set<DatabaseSync>();
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function keepOpen(this: DatabaseSync, sql: string) {
  kept.add(this);
  return prepare.call(this, sql);
};
