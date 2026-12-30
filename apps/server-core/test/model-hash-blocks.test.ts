// 06 §3.1 ⑩ (LANG-MATCH): a pack is checked by reading all of it, and in the
// stream's default blocks of 64 KB that took several times as long.

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const blocks = vi.hoisted(() => [] as number[]);
vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>();
  return {
    ...real,
    createReadStream: (...args: Parameters<typeof real.createReadStream>) => {
      const s = real.createReadStream(...args);
      const push = s.push.bind(s);
      s.push = (chunk: Buffer | null): boolean => { if (chunk !== null) blocks.push(chunk.length); return push(chunk); };
      return s;
    },
  };
});

import { sha256File } from '../src/stt/sherpa/model-archive';

const dir = mkdtempSync(join(tmpdir(), 'flowmic-hash-'));
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('the checksum of a model file', () => {
  it('is right, and the file is read in blocks of a megabyte', async () => {
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 7, 'a quick brown fox');
    writeFileSync(join(dir, 'f'), bytes);
    expect(await sha256File(join(dir, 'f'))).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(blocks).toEqual([1024 * 1024, 1024 * 1024, 1024 * 1024, 7]);
  });
});
