// 06 §3.1 ⑫: ".checked.json" says "these files are right" across a power cut, so
// it is only written about files that are on the disk and not just in memory.

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const NOTE = '.checked.json';
/** Every flush, and whether the note was there already at that moment. */
const disk = vi.hoisted(() => ({ flushed: [] as { path: string; noted: boolean }[], broken: false, mayNotOpen: '' }));
vi.mock('node:fs/promises', async (orig) => {
  const real = await orig<typeof import('node:fs/promises')>();
  return {
    ...real,
    open: async (path: string, ...rest: unknown[]) => {
      if (disk.mayNotOpen !== '' && path.endsWith(disk.mayNotOpen)) throw Object.assign(new Error('no'), { code: 'EPERM' });
      const h = await (real.open as (...a: unknown[]) => ReturnType<typeof real.open>)(path, ...rest);
      const sync = h.sync.bind(h);
      h.sync = async () => {
        const folder = path.endsWith('.onnx') || path.endsWith('.txt') ? join(path, '..') : path;
        disk.flushed.push({ path, noted: existsSync(join(folder, NOTE)) });
        if (disk.broken) throw new Error('the disk says no');
        await sync();
      };
      return h;
    },
  };
});

const BODY = Buffer.from('the model');
const FILES = ['model.onnx', 'tokens.txt'].map((path) =>
  ({ path, size: BODY.length, sha256: createHash('sha256').update(BODY).digest('hex') }));
vi.mock('../src/stt/sherpa/model-fetch', async (orig) => ({
  ...await orig<typeof import('../src/stt/sherpa/model-fetch')>(),
  fetchSherpaModel: async (dir: string) => { for (const f of FILES) writeFileSync(join(dir, f.path), BODY); },
}));

import { SherpaModelController } from '../src/stt/sherpa/model-downloader';

const make = (dir: string): SherpaModelController =>
  new SherpaModelController(dir, { files: FILES, sources: [] });
const folder = (): string => mkdtempSync(join(tmpdir(), 'flowmic-on-disk-'));
const noted = (dir: string): boolean => existsSync(join(dir, NOTE));
/** Windows cannot flush a folder. */
const all = (dir: string): string[] =>
  [...FILES.map((f) => join(dir, f.path)), ...(process.platform === 'win32' ? [] : [dir])].sort();

describe('a pack is noted as checked', () => {
  beforeEach(() => { disk.flushed = []; disk.broken = false; disk.mayNotOpen = ''; });

  it('after a download: every file and the folder are on the disk first', async () => {
    const dir = folder();
    const c = make(dir);
    await c.ensure();
    expect((await c.snapshot()).state).toBe('ready');
    expect(noted(dir)).toBe(true);
    expect(disk.flushed.map((f) => f.path).sort()).toEqual(all(dir));
    expect(disk.flushed.filter((f) => f.noted)).toEqual([]);
  });

  it('after a full read at the start: the same', async () => {
    const dir = folder();
    for (const f of FILES) writeFileSync(join(dir, f.path), BODY); // written, and the app was gone before it noted them
    expect(await make(dir).isReady()).toBe(true);
    expect(noted(dir)).toBe(true);
    expect(disk.flushed.map((f) => f.path).sort()).toEqual(all(dir));
    expect(disk.flushed.filter((f) => f.noted)).toEqual([]);
  });

  it('not when the disk does not confirm it: the pack is ready and is read again at the next start', async () => {
    disk.broken = true;
    const dir = folder();
    const c = make(dir);
    await c.ensure();
    expect((await c.snapshot()).state).toBe('ready');
    expect(noted(dir)).toBe(false);
    c.loadBegins();
    c.loadEnded(); // the engine having read it says nothing about the disk
    expect(noted(dir)).toBe(false);
  });

  it('also when we may not write to a file: then it is not a download of ours', async () => {
    const dir = folder();
    for (const f of FILES) writeFileSync(join(dir, f.path), BODY);
    const c = make(dir);
    expect(await c.isReady()).toBe(true);
    disk.flushed = [];
    const { flushFiles } = await import('../src/stt/sherpa/model-check-record');
    disk.mayNotOpen = 'model.onnx';
    expect(await flushFiles(dir, FILES)).toBe(true);
    expect(disk.flushed.map((f) => f.path)).not.toContain(join(dir, 'model.onnx'));
  });
});
