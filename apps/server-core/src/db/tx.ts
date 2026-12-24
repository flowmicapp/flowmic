// SPEC-REF:
//   ./anon-cleanup.ts (the caller this exists for: archive-then-delete has to be
//     one indivisible step or the archive is a promise rather than a record)
//   ./repos/usage-effects.repo.ts · ../node/forward-ledger.ts (the two places
//     that already hand-roll this exact BEGIN/COMMIT/ROLLBACK block)
//
// One synchronous transaction, as a value that can be passed to something that
// must not know what a database is.
//
// ── WHY A RUNNER AND NOT `db.exec('BEGIN')` AT THE CALL SITE ───────────────
// `db/anon-cleanup.ts` is written against repos, never against `DatabaseSync` —
// that is what lets its tests drive it with a stub and what keeps the sweep's
// rules readable in one screen. Handing it a `DatabaseSync` to open a
// transaction on would undo that for one statement. Handing it a function does
// not.
//
// 🔴 THERE IS NO DEFAULT, AND THERE MUST NOT BE. The obvious convenience here
// is `tx = (run) => run()` when no runner is supplied — and it is exactly the
// "friendly empty default" CLAUDE.md's anti-façade rule ② forbids: every caller
// would still compile, every test would still be green, and atomicity — the ONE
// thing this file exists to provide — would be silently absent wherever someone
// forgot to wire it.

import type { DatabaseSync } from 'node:sqlite';

/** Run `body` inside one transaction; commit its value or roll back its throw.
 *  🔴 `body` MUST BE SYNCHRONOUS. An async one returns at its first `await`, and
 *  everything it writes afterwards would stand outside the transaction. The type
 *  refuses a body that returns a promise; one that gets here anyway is rolled
 *  back and thrown out. */
export type TransactionRunner = <T>(body: () => Synchronous<T>) => T;
type Synchronous<T> = T extends PromiseLike<unknown> ? never : T;

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === 'function';
}

export function makeTransactionRunner(db: DatabaseSync): TransactionRunner {
  return <T>(body: () => Synchronous<T>): T => {
    // IMMEDIATE, like every other transaction in this server: the write lock is
    // taken up front rather than on the first write, so a second writer is
    // refused at the start instead of halfway through.
    //
    // 🔴 SQLITE HAS NO NESTED `BEGIN`. A caller that is already inside a
    // transaction must NOT wrap itself in this one — see usage-effects.repo.ts
    // `claimInCallerTransaction` for the shape that exists to avoid it.
    db.exec('BEGIN IMMEDIATE');
    let out: T;
    try {
      out = body();
      if (isPromiseLike(out)) {
        out.then(undefined, () => undefined); // its own failure is not a second one
        throw new TypeError('transaction: the body returned a promise; it must be synchronous');
      }
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* the transaction is already gone; the original error is the one that
           matters and rethrowing this one would hide it */
      }
      throw err;
    }
    // A COMMIT that fails is not a failure of `body`, and it propagates as itself.
    // 🔴 BUT THE TRANSACTION MUST NOT STAY OPEN BEHIND IT (NR-383). SQLite leaves
    // it open after some failures of COMMIT (a deferred constraint, a full disk),
    // and then every later write on this connection would join it: read back as
    // done, and gone when the process ends. If SQLite closed it already, the
    // ROLLBACK is refused, which changes nothing.
    try {
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* closed already */
      }
      throw err;
    }
    return out;
  };
}
