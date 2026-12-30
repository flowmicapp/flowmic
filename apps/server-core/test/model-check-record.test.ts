// 06 §3.1 ⑫: a downloaded pack is read in full once, not at every start of the
// app. Every `new ModelVerificationCache` / controller here is a new start.

import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => ({ n: 0, hold: null as Promise<void> | null }));
vi.mock('../src/stt/sherpa/model-fetch', async (orig) => {
  const real = await orig<typeof import('../src/stt/sherpa/model-fetch')>();
  return {
    ...real,
    isModelComplete: async (...a: Parameters<typeof real.isModelComplete>) => {
      reads.n += 1;
      if (reads.hold !== null) await reads.hold;
      return real.isModelComplete(...a);
    },
  };
});

import { CHECK_RECORD_FILE } from '../src/stt/sherpa/model-check-record';
import { SherpaModelController } from '../src/stt/sherpa/model-downloader';
import { ModelVerificationCache } from '../src/stt/sherpa/model-status';

const BODY = Buffer.from('the model');
const FILES = [
  { path: 'model.onnx', size: BODY.length, sha256: createHash('sha256').update(BODY).digest('hex') },
  { path: 'tokens.txt', size: BODY.length, sha256: createHash('sha256').update(BODY).digest('hex') },
];
function pack(): string {
  const dir = mkdtempSync(join(tmpdir(), 'flowmic-record-'));
  for (const f of FILES) writeFileSync(join(dir, f.path), BODY);
  return dir;
}
const start = (dir: string, force = false): Promise<boolean> => new ModelVerificationCache(FILES).verifyComplete(dir, force);
const recorded = (dir: string): boolean => existsSync(join(dir, CHECK_RECORD_FILE));

describe('a pack that was checked once', () => {
  beforeEach(() => { reads.n = 0; reads.hold = null; });

  it('is not read again at the next start', async () => {
    const dir = pack(); // no note: from 0.5.13, or put there by hand
    expect(await start(dir)).toBe(true);
    expect(reads.n).toBe(1);
    expect(await start(dir)).toBe(true);
    expect(reads.n).toBe(1);
  });

  it('is read again when a file changed: the size, the time, or the file itself', async () => {
    const dir = pack();
    const f = join(dir, 'model.onnx');
    await start(dir);
    utimesSync(f, new Date(), new Date(Date.now() - 60_000));
    expect(await start(dir)).toBe(true);
    expect(reads.n).toBe(2);

    // Same size, same time, another file with other bytes: what a copy tool leaves.
    const { mtimeMs } = statSync(f);
    writeFileSync(`${f}.new`, Buffer.from('the m0del'));
    utimesSync(`${f}.new`, mtimeMs / 1000, mtimeMs / 1000);
    utimesSync(f, mtimeMs / 1000, mtimeMs / 1000);
    await start(dir);
    const before = reads.n;
    renameSync(`${f}.new`, f);
    expect(await start(dir)).toBe(false);
    expect(reads.n).toBe(before + 1);
    expect(recorded(dir)).toBe(false);

    rmSync(f);
    expect(await start(dir)).toBe(false);
  });

  it('is read again after a copy of the whole folder that keeps the times', async () => {
    const dir = pack();
    await start(dir);
    const copy = join(mkdtempSync(join(tmpdir(), 'flowmic-record-')), 'pack');
    cpSync(dir, copy, { recursive: true, preserveTimestamps: true });
    expect(recorded(copy)).toBe(true);
    await start(copy);
    expect(reads.n).toBe(2);
  });

  it('is read in full by the button, also while a start is only looking', async () => {
    const dir = pack();
    await start(dir);
    const cache = new ModelVerificationCache(FILES);
    const [looked, pressed] = await Promise.all([cache.verifyComplete(dir), cache.verifyComplete(dir, true)]);
    expect([looked, pressed, reads.n]).toEqual([true, true, 2]);
  });

  it('a note that cannot be read, or is about another list of files, counts as none', async () => {
    const dir = pack();
    await start(dir);
    writeFileSync(join(dir, CHECK_RECORD_FILE), '{"v":1,"sta');
    await start(dir);
    expect(reads.n).toBe(2);
    // The catalog now expects other bytes: the same files are wrong files.
    const other = FILES.map((f) => ({ ...f, sha256: 'ab'.repeat(32) }));
    expect(await new ModelVerificationCache(other).verifyComplete(dir)).toBe(false);
    expect(recorded(dir)).toBe(false);
  });

  it('a load that failed or took the app with it: read in full, and damage says "failed"', async () => {
    const dir = pack();
    const make = (): SherpaModelController => new SherpaModelController(dir, { files: FILES, sources: [] });
    const first = make();
    expect(await first.isReady()).toBe(true);
    first.loadBegins(); // and the process is gone
    expect(recorded(dir)).toBe(false);
    const second = make();
    expect(await second.isReady()).toBe(true);
    expect(reads.n).toBe(2);
    second.loadBegins();
    second.loadEnded();
    expect(recorded(dir)).toBe(true);

    // Bytes that went bad without a trace in size, time or number.
    const note = readFileSync(join(dir, CHECK_RECORD_FILE), 'utf8');
    const f = join(dir, 'model.onnx');
    const t = statSync(f, { bigint: true }).mtimeNs;
    writeFileSync(f, Buffer.from('the m0del'));
    writeFileSync(join(dir, CHECK_RECORD_FILE), note.replace(String(t), String(statSync(f, { bigint: true }).mtimeNs)));
    const third = make();
    expect(await third.isReady()).toBe(true); // it cannot be seen from outside
    third.loadBegins();
    third.noteDamaged('the files did not load');
    const s = await third.snapshot();
    expect([s.state, s.error?.code]).toEqual(['failed', 'MODEL_INTEGRITY_MISMATCH']);
    expect(await make().isReady()).toBe(false);
  });
});
