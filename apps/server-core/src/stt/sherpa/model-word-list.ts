// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ②
//
// A look at a pack's word list (tokens.txt) right before the pack is loaded.
//
// sherpa-onnx answers a bad model file with an error, and a word list that is
// wrong or cannot be opened by ending the whole process. The check of the whole
// pack may be hours old by then: it is remembered, and between it and this
// moment another program can hold the file or a sync tool can empty it.
//
// One limit, seen on Windows: Node opens files with backup semantics, so in a
// process whose backup privilege is switched on (a remote administrator shell,
// not an app started the usual way) it can read a file that another program
// holds exclusively, while sherpa-onnx cannot.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CatalogModel } from './model-catalog';

export type WordListState =
  | 'ok'
  /** Not what the catalog lists, or not there: waiting does not mend it. */
  | 'damaged'
  /** It could not be read just now, which says nothing about its content. */
  | 'unreadable';

export async function wordListState(row: CatalogModel, dir: string): Promise<WordListState> {
  for (const f of row.files) {
    if (f.role !== 'tokens') continue;
    let bytes: Buffer;
    try {
      bytes = await readFile(join(dir, f.path));
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'damaged' : 'unreadable';
    }
    if (f.size !== undefined && bytes.length !== f.size) return 'damaged';
    if (f.sha256 !== undefined && createHash('sha256').update(bytes).digest('hex') !== f.sha256) return 'damaged';
  }
  return 'ok';
}
