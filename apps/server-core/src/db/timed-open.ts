// SPEC-REF: docs/rebuild/07-DESKTOP-SPEC.md §5 (the desktop waits 30 s for this service)
//
// One line in the log before the database is opened and one after. SQLite says
// nothing while it waits for a lock somebody else holds: 5 s for most of them
// (`busy_timeout`), about 10 s for those it needs to look at the "-shm" file first,
// which ends with "locking protocol". Without these lines that looks like a
// service that stopped for no reason.

import { log } from '../log';

export function timedOpen<T>(open: () => T): T {
  const since = Date.now();
  log.info('database: opening');
  let said = 'database: not opened';
  try {
    const db = open();
    said = 'database: open';
    return db;
  } finally {
    log.info(said, { ms: Date.now() - since });
  }
}
