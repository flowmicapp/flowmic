// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ⑨ (LANG-MATCH step 2)
//
// Fetching a pack as one release archive. For some packs that is the fallback
// after the per-file sources failed; for others it is the only source there is,
// so it has to resume, show progress and survive a cancel like a file does.
//
// Until this module the archive went to the system's temp directory, started
// from zero every time, was left behind when anything failed, and was unpacked
// with spawnSync, which stopped the whole local service until tar was done.

import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ModelFile } from './model-manifest-types';
import type { ModelArchive } from './model-catalog';
import { fetchPart, freeBytesAt, NotEnoughSpace, requireSpace, SPARE_BYTES } from './model-part';

const UNPACK_DIR = '.unpack';
/** Less than this and a write has just failed for want of room. */
const NO_ROOM_LEFT = 4 * 1024 * 1024;

/** Where the archive of a pack lies while it is on its way. Kept after a cancel
 *  or a failure, because that is what the next attempt continues from. */
export function archivePartPath(dir: string, archive: ModelArchive): string {
  return join(dir, `${archive.root}.tar.bz2.part`);
}

export function archiveBytesOnDisk(dir: string, archive: ModelArchive): number {
  try { return statSync(archivePartPath(dir, archive)).size; } catch { return 0; }
}

/** The default of 64 KB made checking a pack several times slower: each block is
 *  a trip to the thread pool and back. */
const HASH_BLOCK_BYTES = 1024 * 1024;

export async function sha256File(p: string, signal?: AbortSignal): Promise<string> {
  const h = createHash('sha256');
  await pipeline(createReadStream(p, { highWaterMark: HASH_BLOCK_BYTES }), h, ...(signal ? [{ signal }] : []));
  return h.digest('hex');
}

/**
 * Download what is missing of the archive, check it, and put the pack's files
 * into `dir`. `onResumed` fires once the server has said whether it continues.
 * `freeAt` is a test seam: how much room there is. */
export async function installFromArchive(
  dir: string,
  files: readonly ModelFile[],
  archive: ModelArchive,
  opts: { signal?: AbortSignal; onResumed?: (from: number) => void; freeAt?: typeof freeBytesAt } = {},
): Promise<void> {
  const part = archivePartPath(dir, archive);
  const freeAt = opts.freeAt ?? freeBytesAt;
  // Asked for both at once: an archive that fits and cannot be unpacked is a
  // long download for nothing.
  const unpacked = files.reduce((sum, f) => sum + (f.size ?? 0), 0);
  await requireSpace(dir, Math.max(0, (archive.size ?? 0) - archiveBytesOnDisk(dir, archive)) + unpacked, freeAt);
  await downloadArchive(part, archive, opts);
  if (archive.sha256 !== undefined) {
    const got = await sha256File(part, opts.signal);
    if (got !== archive.sha256) {
      // Nothing to continue from: the bytes are wrong, not short.
      rmSync(part, { force: true });
      throw new Error(`archive sha256 mismatch: ${got}`);
    }
  }
  const work = join(dir, UNPACK_DIR);
  const full = async (): Promise<boolean> => ((await freeAt(dir)) ?? Infinity) < NO_ROOM_LEFT;
  rmSync(work, { recursive: true, force: true });
  await requireSpace(dir, unpacked, freeAt); // the download took minutes; somebody else wrote too
  mkdirSync(work, { recursive: true });
  try {
    try {
      // Only our files: some archives carry the same model a second time, larger.
      const members = files.map((f) => `${archive.root}/${f.path}`);
      await unpack(dir, `${archive.root}.tar.bz2.part`, members, opts.signal).catch(async (e: unknown) => {
        if (opts.signal?.aborted || await full()) throw e;
        await unpack(dir, `${archive.root}.tar.bz2.part`, [], opts.signal); // named in another way in there
      });
    } catch (e) {
      // tar says only "status 2". Its files are still there, so a full disk still is one.
      if (!opts.signal?.aborted && await full()) throw new NotEnoughSpace(unpacked + SPARE_BYTES, 0);
      // With no digest to blame the bytes on, a full-size archive tar refuses
      // would be "already here" on every retry. Start it over instead.
      if (archive.sha256 === undefined && !opts.signal?.aborted) rmSync(part, { force: true });
      throw e;
    }
    for (const f of files) {
      const from = join(work, archive.root, f.path);
      if (!existsSync(from)) throw new Error(`archive missing member ${f.path}`);
      mkdirSync(dirname(join(dir, f.path)), { recursive: true });
      renameSync(from, join(dir, f.path));
    }
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
  rmSync(part, { force: true });
}

async function downloadArchive(
  part: string,
  archive: ModelArchive,
  opts: { signal?: AbortSignal; onResumed?: (from: number) => void },
): Promise<void> {
  await fetchPart({
    url: archive.url, part, size: archive.size, signal: opts.signal, label: 'archive', ...(opts.onResumed ? { onStart: opts.onResumed } : {}),
  });
}

/** Windows ships bsdtar, which reads .tar.bz2. A GNU tar that happens to come
 *  first on PATH (Git for Windows) looks for a separate bzip2 program. */
function tarProgram(): string {
  if (process.platform !== 'win32') return 'tar';
  const own = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  return existsSync(own) ? own : 'tar';
}

/** Runs IN `dir` with relative names: GNU tar reads `C:\\x` as a host name. Every
 *  failure says "tar extraction", also when there is no tar: `classifyDownloadError`
 *  must not take it for a server we cannot reach. */
function unpack(dir: string, name: string, members: readonly string[], signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(tarProgram(), ['-xjf', name, '-C', UNPACK_DIR, ...members], {
      cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, ...(signal ? { signal } : {}),
    });
    let failed: Error | null = null; // no such program, or aborted
    let said = ''; // GNU tar names the bzip2 it did not find; it says so here only
    child.stderr.setEncoding('utf8').on('data', (t: string) => { if (said.length < 200) said += t; });
    child.once('error', (err) => {
      failed = err;
      if (child.pid === undefined) reject(new Error(`tar extraction failed (${err.message})`));
    });
    // After an abort too: only when tar is gone may its directory be removed.
    child.once('close', (code) => {
      if (failed !== null) reject(failed);
      else if (code === 0) resolve();
      else reject(new Error(`tar extraction failed (status ${code ?? 'n/a'}): ${said.slice(0, 200).replace(/\s+/g, ' ').trim()}`));
    });
  });
}
