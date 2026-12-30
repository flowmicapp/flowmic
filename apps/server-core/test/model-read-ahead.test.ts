// 06 §3.1 ⑫: the files are read ahead while the engine computes. How much time
// that saves was measured on Windows; here: that it is done, ends, and never
// gets in the way of a load.

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const started = vi.hoisted(() => [] as Array<{ stopped: boolean; done: Promise<number> }>);
vi.mock('../src/stt/sherpa/model-read-ahead', async (orig) => {
  const real = await orig<typeof import('../src/stt/sherpa/model-read-ahead')>();
  return {
    readAhead: (...a: Parameters<typeof real.readAhead>) => {
      const run = real.readAhead(...a);
      const seen = { stopped: false, done: run.done };
      started.push(seen);
      return { done: run.done, stop: () => { seen.stopped = true; run.stop(); } };
    },
  };
});

import { SherpaModelController } from '../src/stt/sherpa/model-downloader';

const FILES = [{ path: 'tokens.txt', size: 3 }, { path: 'encoder.onnx', size: 9_000_000 }];
function controller(present = FILES): SherpaModelController {
  const dir = mkdtempSync(join(tmpdir(), 'flowmic-ahead-'));
  for (const f of present) writeFileSync(join(dir, f.path), Buffer.alloc(f.size));
  started.length = 0;
  return new SherpaModelController(dir, { files: FILES, sources: [] });
}

describe('files of a pack that is being loaded', () => {
  it('are read once, to the last byte', async () => {
    const c = controller();
    expect(started).toHaveLength(0);
    c.loadBegins();
    expect(started).toHaveLength(1);
    expect(await started[0]!.done).toBe(9_000_003);
  });

  it('are left alone once the load is over, whichever way it ended', async () => {
    for (const end of [(c: SherpaModelController) => c.loadEnded(), (c: SherpaModelController) => c.noteDamaged()]) {
      const c = controller();
      c.loadBegins();
      end(c);
      expect(started[0]!.stopped).toBe(true);
      expect(await started[0]!.done).toBeLessThan(9_000_003);
    }
  });

  it('may be missing: the load finds that out, not this', async () => {
    const c = controller([FILES[0]!]);
    c.loadBegins();
    expect(await started[0]!.done).toBe(3);
  });
});
