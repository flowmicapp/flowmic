// The last step of every way out of the service (06 §3.1 ⑦ ⑧): the preview
// process goes first, and a native load that nobody can interrupt is not waited
// for. Importing index.ts starts nothing: it boots only as the entry file.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { leave } from '../src/index';
import { duringNativeWork, nativeWorkRunning } from '../src/stt/engines/sherpa-addon';
import { STREAM_PREVIEW } from '../src/stt/engines/sherpa-stream-preview';

describe('🔴 leave()', () => {
  const steps: string[] = [];
  beforeEach(() => {
    steps.length = 0;
    vi.spyOn(STREAM_PREVIEW, 'stop').mockImplementation(() => { steps.push('preview stopped'); });
    vi.spyOn(process, 'kill').mockImplementation((pid, sig) => { steps.push(`${pid === process.pid ? 'self' : pid} ${sig}`); return true; });
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { steps.push(`exit ${code}`); }) as never);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('nothing native is running: the preview, then an ordinary exit with the code', () => {
    leave(1);
    expect(steps).toEqual(['preview stopped', 'exit 1']);
  });

  it('a model is loading: the process ends at once, before an exit that would wait for it', async () => {
    let done: () => void = () => undefined;
    const load = duringNativeWork(() => new Promise<void>((r) => { done = r; }));
    expect(nativeWorkRunning()).toBe(true);
    leave(0);
    expect(steps.slice(0, 2)).toEqual(['preview stopped', 'self SIGKILL']);
    done();
    await load;
    steps.length = 0;
    leave(0);
    expect(steps).toEqual(['preview stopped', 'exit 0']);
  });

  it('the closed pipe and the signals both leave through it', () => {
    const src = readFileSync(join(__dirname, '../src/index.ts'), 'utf8');
    const main = src.slice(src.indexOf('async function main()'), src.indexOf('function isEntrypoint()'));
    expect(main.match(/\bleave\(/g)).toHaveLength(3);
    expect(main).not.toContain('process.exit(');
  });
});
