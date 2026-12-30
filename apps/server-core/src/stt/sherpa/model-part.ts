// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ⑩ (LANG-MATCH)
//
// Fetching what is missing of one file into its `.part`, for a single model file
// and for a whole archive alike. The rule: bytes we have are only thrown away
// when they are known to be wrong, and a `.part` that cannot be continued costs
// the user no press of its own.

import { createWriteStream, existsSync, rmSync, statSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const sizeOf = (p: string): number => (existsSync(p) ? statSync(p).size : 0);

/** The size the server announces for the body, or null. A compressed answer
 *  announces the compressed one, which says nothing about ours. */
function announcedSize(res: Response): number | null {
  if (res.headers.has('content-encoding')) return null;
  const n = Number(res.headers.get('content-length') ?? '');
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** `bytes 100-199/200` -> where the answer starts and how long the file is. */
function rangeOf(res: Response): { from: number; total: number | null } | null {
  const m = /^bytes (\d+)-\d+\/(\d+|\*)$/.exec(res.headers.get('content-range') ?? '');
  return m === null ? null : { from: Number(m[1]), total: m[2] === '*' ? null : Number(m[2]) };
}

export interface PartRequest {
  url: string;
  part: string;
  /** The size the finished file must have, where we know it. */
  size?: number | undefined;
  signal?: AbortSignal | undefined;
  /** What a refused answer is called in the error, e.g. `archive HTTP 503`. */
  label?: string;
  /** The server has said whether it continues; 0 = from the start. */
  onStart?: (resumedFrom: number) => void;
}

/** Ends with a `.part` of the right size, or throws. */
export async function fetchPart(q: PartRequest): Promise<number> {
  const label = q.label === undefined ? '' : `${q.label} `;
  let start = sizeOf(q.part);
  if (q.size !== undefined && start === q.size) { q.onStart?.(start); return start; } // all of it is here
  let res = await ask(q, start);
  if (start > 0 && (res.status === 416 || (res.status === 206 && (rangeOf(res)?.from ?? start) !== start))) {
    // What we have is not the beginning of what they have. Asking again now is
    // the same as the press the user would otherwise have to make.
    await res.body?.cancel();
    rmSync(q.part, { force: true });
    start = 0;
    res = await ask(q, 0);
  }
  if (!res.ok) throw new Error(`${label}HTTP ${res.status}`);
  if (!res.body) throw new Error('empty body');
  const append = res.status === 206 && start > 0;
  try {
    // A login page of the network answers 200 to everything.
    if (/^text\/html\b/i.test(res.headers.get('content-type') ?? '')) {
      throw new Error(`${label}HTTP ${res.status}: a web page came instead of the file`);
    }
    const coming = append ? rangeOf(res)?.total ?? null : announcedSize(res);
    if (q.size !== undefined && coming !== null && coming !== q.size) throw new Error(`${label}size ${coming} != ${q.size}`);
  } catch (err) {
    await res.body.cancel(); // before a byte of ours was touched
    throw err;
  }
  q.onStart?.(append ? start : 0);
  await pipeline(
    Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
    createWriteStream(q.part, { flags: append ? 'a' : 'w' }),
    ...(q.signal ? [{ signal: q.signal }] : []),
  );
  const got = sizeOf(q.part);
  if (q.size !== undefined && got !== q.size) {
    if (got > q.size) rmSync(q.part, { force: true }); // too long: nothing to continue
    throw new Error(`${label}size ${got} != ${q.size}`);
  }
  return got;
}

function ask(q: PartRequest, start: number): Promise<Response> {
  return fetch(q.url, {
    headers: start > 0 ? { Range: `bytes=${start}-` } : {},
    redirect: 'follow',
    ...(q.signal ? { signal: q.signal } : {}),
  });
}

// ── is there room for it? ───────────────────────────────────────────────────

/** Never fill a disk to the last byte: our own database lives on it too. An
 *  archive also holds a few small files that no list of ours names. */
export const SPARE_BYTES = 64 * 1024 * 1024;

/** Found before writing; to the user the same as a write that failed for want
 *  of room (classifyDownloadError). */
export class NotEnoughSpace extends Error {
  constructor(readonly neededBytes: number, freeBytes: number) {
    super(`not enough space: ${neededBytes} bytes needed, ${freeBytes} free`);
    this.name = 'NotEnoughSpace';
  }
}

/** Free bytes for us where `dir` is, or null when the system does not say (some
 *  network folders answer 0 of 0). */
export async function freeBytesAt(dir: string): Promise<number | null> {
  try {
    const s = await statfs(dir);
    return s.blocks > 0 ? s.bavail * s.bsize : null;
  } catch {
    return null;
  }
}

/** `writes`: bytes still to be written. Throws {@link NotEnoughSpace}. */
export async function requireSpace(
  dir: string, writes: number, freeAt: typeof freeBytesAt = freeBytesAt,
): Promise<void> {
  if (writes <= 0) return;
  const free = await freeAt(dir);
  const needed = writes + SPARE_BYTES;
  if (free !== null && free < needed) throw new NotEnoughSpace(needed, free);
}
