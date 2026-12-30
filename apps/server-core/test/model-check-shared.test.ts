// 06 §3.1 ⑩ (LANG-MATCH): checking a pack reads all of it, 20 s and more for
// what a computer can have. Everybody who asks meanwhile waits for one reading.

import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => ({ n: 0, done: 0, hold: null as Promise<void> | null }));
vi.mock('../src/stt/sherpa/model-fetch', async (orig) => {
  const real = await orig<typeof import('../src/stt/sherpa/model-fetch')>();
  return {
    ...real,
    isModelComplete: async (...a: Parameters<typeof real.isModelComplete>) => {
      reads.n += 1;
      const answer = await real.isModelComplete(...a);
      reads.done += 1;
      if (reads.hold !== null) await reads.hold;
      return answer;
    },
  };
});

import { ModelVerificationCache } from '../src/stt/sherpa/model-status';
import { MODEL_MEMORY_ENV, modelProcessEnv } from '../src/stt/sherpa/model-process-env';

const BODY = Buffer.from('the model');
const FILES = [{ path: 'model.onnx', size: BODY.length, sha256: createHash('sha256').update(BODY).digest('hex') }];
function pack(): string {
  const dir = mkdtempSync(join(tmpdir(), 'flowmic-check-'));
  writeFileSync(join(dir, 'model.onnx'), BODY);
  return dir;
}
function held(): () => void {
  let release!: () => void;
  reads.hold = new Promise((r) => { release = r; });
  return release;
}
/** The files were read and the answer is held back. A fixed 20 ms was too short on a busy machine: the pack was written before the first read. */
const firstReadDone = (): Promise<void> => vi.waitFor(() => expect(reads.done).toBe(1), { timeout: 4_000, interval: 5 });

describe('checking a pack', () => {
  beforeEach(() => { reads.n = 0; reads.done = 0; reads.hold = null; });

  it('🔴 is one reading for everybody who asks while it runs, the button included', async () => {
    const dir = pack();
    const cache = new ModelVerificationCache(FILES);
    const go = held();
    const asked = [cache.verifyComplete(dir), cache.verifyComplete(dir), cache.verifyComplete(dir, true)];
    await new Promise((r) => setTimeout(r, 20));
    go();
    expect(await Promise.all(asked)).toEqual([true, true, true]);
    expect(reads.n).toBe(1);
    await cache.verifyComplete(dir);
    expect(reads.n).toBe(1); // remembered
    await cache.verifyComplete(dir, true);
    expect(reads.n).toBe(2); // and the button reads again
  });

  it('🔴 does not remember an answer about files that changed during the reading', async () => {
    const dir = pack();
    const cache = new ModelVerificationCache(FILES);
    const go = held();
    const asked = cache.verifyComplete(dir);
    await firstReadDone();
    writeFileSync(join(dir, 'model.onnx'), Buffer.from('something else'));
    go();
    await asked;
    reads.hold = null;
    expect(await cache.verifyComplete(dir)).toBe(false);
  });

  it('starts over after an install, not joining the reading from before', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flowmic-check-'));
    const cache = new ModelVerificationCache(FILES);
    const go = held();
    const before = cache.verifyComplete(dir);
    await firstReadDone();
    writeFileSync(join(dir, 'model.onnx'), BODY);
    cache.invalidate();
    const after = cache.verifyComplete(dir);
    go();
    expect([await before, await after]).toEqual([false, true]);
    reads.hold = null;
    expect(await cache.verifyComplete(dir)).toBe(true); // the older one did not overwrite it
  });
});

describe('the environment of a process that loads models', () => {
  it('has the memory settings on Linux only, and a value set by hand stays', () => {
    expect(modelProcessEnv({ A: '1' }, 'linux')).toEqual({ ...MODEL_MEMORY_ENV, A: '1' });
    expect(modelProcessEnv({ MALLOC_ARENA_MAX: '8' }, 'linux').MALLOC_ARENA_MAX).toBe('8');
    expect(modelProcessEnv({ A: '1' }, 'win32')).toEqual({ A: '1' });
    expect(modelProcessEnv({ A: '1' }, 'darwin')).toEqual({ A: '1' });
  });
});
