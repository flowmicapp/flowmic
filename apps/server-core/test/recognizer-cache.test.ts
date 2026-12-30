// LANG-MATCH (06 §3.1 ⑤): at most one idle recognizer stays in memory, the old
// one is dropped only after the new one has loaded, and nothing keeps a dropped
// one alive.
//
// The last case is the one that stands in for real memory: it asks a WeakRef,
// after the module's own collection, whether the dropped object is really gone.
// What it cannot say is how much native memory comes back; that was measured by
// hand with a real pack (numbers in sherpa/recognizer-cache.ts).

import { describe, expect, it, vi } from 'vitest';
import { collectNow, RecognizerCache } from '../src/stt/sherpa/recognizer-cache';

const model = (name: string): { name: string } => ({ name });

describe('RecognizerCache', () => {
  it('reuses a warm model and joins a load that is still running', async () => {
    const cache = new RecognizerCache<{ name: string }>(() => {});
    const load = vi.fn(async () => model('a'));
    const [one, two] = await Promise.all([cache.acquire('a', load), cache.acquire('a', load)]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(two.recognizer).toBe(one.recognizer);
    one.release(); two.release();
    await cache.acquire('a', load);
    expect(load, 'idle but newest: still warm for the next recording').toHaveBeenCalledTimes(1);
  });

  it('drops the idle model once another one has loaded, not before', async () => {
    const collect = vi.fn();
    const cache = new RecognizerCache<{ name: string }>(collect);
    (await cache.acquire('a', async () => model('a'))).release();
    let finish!: (v: { name: string }) => void;
    const loading = cache.acquire('b', () => new Promise((r) => { finish = r; }));
    expect(cache.has('a'), 'the new one is not there yet').toBe(true);
    finish(model('b'));
    await loading;
    expect(cache.has('a')).toBe(false);
    expect(collect).toHaveBeenCalledTimes(1);
  });

  it('never drops a model a recording still holds; it goes when that recording ends', async () => {
    const cache = new RecognizerCache<{ name: string }>(() => {});
    const recording = await cache.acquire('a', async () => model('a'));
    const other = await cache.acquire('b', async () => model('b'));
    expect(cache.has('a')).toBe(true);
    recording.release();
    recording.release(); // a second close() must not release somebody else's hold
    expect(cache.has('a')).toBe(false);
    other.release();
    expect(cache.has('b'), 'the newest stays warm').toBe(true);
  });

  it('a failed load is forgotten and leaves the previous model warm', async () => {
    const cache = new RecognizerCache<{ name: string }>(() => {});
    (await cache.acquire('a', async () => model('a'))).release();
    await expect(cache.acquire('b', async () => { throw new Error('bad file'); })).rejects.toThrow('bad file');
    expect(cache.has('a')).toBe(true);
    expect(cache.has('b')).toBe(false);
    expect((await cache.acquire('b', async () => model('b'))).recognizer.name).toBe('b');
  });

  it('after a drop and a collection the old model is really gone', async () => {
    const cache = new RecognizerCache<{ name: string }>(() => {});
    const refs: Record<string, WeakRef<object>> = {};
    const open = async (key: string): Promise<void> => {
      const lease = await cache.acquire(key, async () => {
        const made = { name: key, weights: new Array(1_000).fill(key) };
        refs[key] = new WeakRef(made);
        return made;
      });
      lease.release();
    };
    await open('a');
    await open('b');
    await new Promise((r) => setTimeout(r, 20)); // let the async frames above finish
    collectNow();
    expect(refs['b']!.deref(), 'control: what the cache keeps survives the same collection').toBeDefined();
    expect(refs['a']!.deref()).toBeUndefined();
  });

  it('a load asked for earlier that ends later does not push out the model in use since', async () => {
    const cache = new RecognizerCache<{ id: string }>(() => {});
    let finishWarmUp!: (r: { id: string }) => void;
    const warmUp = cache.acquire('zh', () => new Promise((r) => { finishWarmUp = r; })); // start of the app
    const spoken = await cache.acquire('en', async () => ({ id: 'en' })); // somebody speaks English meanwhile
    finishWarmUp({ id: 'zh' });
    (await warmUp).release();
    spoken.release();
    expect([cache.has('en'), cache.has('zh')]).toEqual([true, false]);
  });
});
