// 05 §1.0 / 07 §5: a new database is written in one commit. One by one they are
// about 70 waits for the disk, and the desktop waits for the service meanwhile.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/connection';
import { INIT_SQL } from '../src/db/schema';

const dirs: string[] = [];
const file = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'flowmic-new-db-'));
  dirs.push(dir);
  return join(dir, 'flowmic.sqlite');
};
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** Commits in the write-ahead log: a frame that ends one names the size of the
 *  database after it (bytes 4 to 7 of its header, sqlite.org/fileformat2.html §4.1). */
function commits(path: string): number {
  const wal = readFileSync(`${path}-wal`);
  const page = wal.readUInt32BE(8);
  let n = 0;
  for (let at = 32; at + 24 <= wal.length; at += 24 + page) if (wal.readUInt32BE(at + 4) !== 0) n += 1;
  return n;
}
const schemaOf = (db: DatabaseSync): unknown =>
  db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all();

describe('a new database', () => {
  it('is written in one commit, in WAL, and the second start writes nothing', () => {
    const path = file();
    const db = openDatabase(path);
    expect(commits(path)).toBe(1);
    expect(db.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
    // Not still inside it: another connection sees the tables and can write.
    const other = openDatabase(path);
    expect(commits(path)).toBe(1);
    other.exec("INSERT INTO users (id, email) VALUES ('u', 'u@example.test')");
    expect(db.prepare('SELECT count(*) AS n FROM users').get()).toMatchObject({ n: 1 });
    other.close();
    db.close();
  });

  it('has the same tables as one that was made statement by statement', () => {
    const stepwise = file();
    const raw = new DatabaseSync(stepwise);
    raw.exec(INIT_SQL); // it has tables now, so openDatabase takes the other way
    raw.close();
    const a = openDatabase(stepwise);
    const b = openDatabase(file());
    expect(schemaOf(b)).toEqual(schemaOf(a));
    a.close();
    b.close();
  });
});
