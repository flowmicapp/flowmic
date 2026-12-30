// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ⑫
//
// While the engine loads a pack it first computes for some seconds and only then
// asks for the weights, page by page. This reads the files meanwhile, so that
// they are in the system's file cache when it asks. Measured on Windows with the
// 465 MB English pack and a cold cache: 20 to 25 s without, 15 to 17 s with it.
//
// It is only about time: it keeps nothing, and what goes wrong here is nothing.

import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelFile } from './model-manifest-types';

export interface ReadAhead {
  stop(): void;
  /** Bytes read when it ended. Never rejects. */
  readonly done: Promise<number>;
}

export function readAhead(dir: string, files: readonly ModelFile[]): ReadAhead {
  let stopped = false;
  const run = async (): Promise<number> => {
    let bytes = 0;
    const buffer = Buffer.allocUnsafe(4 * 1024 * 1024); // one, not one per read
    for (const f of [...files].sort((a, b) => (b.size ?? 0) - (a.size ?? 0))) {
      if (stopped) break;
      try {
        const h = await open(join(dir, f.path), 'r');
        try {
          for (let n = 1; n > 0 && !stopped; bytes += n) n = (await h.read(buffer, 0, buffer.length, null)).bytesRead;
        } finally {
          await h.close();
        }
      } catch {
        // The engine will meet the same file and say what is wrong with it.
      }
    }
    return bytes;
  };
  return { stop: () => { stopped = true; }, done: run() };
}
