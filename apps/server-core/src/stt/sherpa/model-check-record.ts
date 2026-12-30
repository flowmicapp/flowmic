// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ⑫
//
// "These files were read from the first byte to the last and they are right",
// kept across restarts. Reading a pack costs 10 s and more on an ordinary disk,
// and every start of the app did it for every downloaded pack.
//
// The note lies in the pack's own folder, so it goes when the pack is deleted.
// It holds one string that names each file, what the catalog expects in it, and
// its size, time and number on the disk. Anything else than exactly that string
// means: read the files. A pack from 0.5.13 has no note, and neither have files
// somebody put there by hand; both are read once and noted then. The number on
// the disk is in it because a copy can keep size and time.
//
// What it cannot see: a file that goes bad on the disk without being written.
// Hence the button "Re-check files" never asks it, and the engine takes the note
// away before it loads a pack and puts it back when the pack has loaded
// (`SherpaModelController.loadBegins`): after a load that failed or took the
// process with it, the files are read again.
//
// Before a note is written the files are put on the disk itself (`flushFiles`).
// Just written, their bytes may be in memory only, and that is where the check
// read them: after a power cut a file can have the right size and time and hold
// zeros, and the note would vouch for it.

import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { log } from '../../log';
import { errorPlace } from '../../obs/no-text';

export const CHECK_RECORD_FILE = '.checked.json';

export function readCheckRecord(dir: string): string | null {
  try {
    const { v, stamp } = JSON.parse(readFileSync(join(dir, CHECK_RECORD_FILE), 'utf8')) as { v?: unknown; stamp?: unknown };
    return v === 1 && typeof stamp === 'string' ? stamp : null;
  } catch {
    return null;
  }
}

/**
 * Make sure that `files` are on the disk and not only in memory. False = that is
 * not certain, so do not note them. Costs next to nothing when they already are.
 */
export async function flushFiles(dir: string, files: readonly { path: string }[]): Promise<boolean> {
  const windows = process.platform === 'win32';
  try {
    for (const f of files) {
      // Windows flushes a file only for somebody who may write to it. One we may
      // not write to was put there by somebody else: not a download of ours.
      const h = await open(join(dir, f.path), windows ? 'r+' : 'r').catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'EPERM' || err.code === 'EACCES') return null;
        throw err;
      });
      if (h === null) continue;
      try { await h.sync(); } finally { await h.close(); }
    }
    // The names too: a download gives a file its real name at the end. Windows
    // cannot do this for a folder and keeps the names in its own journal.
    if (!windows) {
      for (const folder of new Set([dir, ...files.map((f) => dirname(join(dir, f.path)))])) {
        const h = await open(folder, 'r');
        try { await h.sync(); } finally { await h.close(); }
      }
    }
    return true;
  } catch (err) {
    log.warn('sherpa model: could not make sure that the files are on the disk', { at: errorPlace(err) });
    return false;
  }
}

/** A folder we may not write to keeps working: it is read at every start. */
export function writeCheckRecord(dir: string, stamp: string): void {
  const p = join(dir, CHECK_RECORD_FILE);
  try {
    writeFileSync(`${p}.tmp`, JSON.stringify({ v: 1, stamp }));
    renameSync(`${p}.tmp`, p);
  } catch (err) {
    log.warn('sherpa model: could not note that the files were checked', { at: errorPlace(err) });
  }
}

export function dropCheckRecord(dir: string): void {
  try {
    rmSync(join(dir, CHECK_RECORD_FILE), { force: true });
  } catch (err) {
    log.warn('sherpa model: could not take the note of the last check away', { at: errorPlace(err) });
  }
}
