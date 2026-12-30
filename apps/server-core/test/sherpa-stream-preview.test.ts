// 06 §3.1 ⑧ (LANG-MATCH step 2): a small streaming pack writes the preview, the
// final model writes the transcript, and neither gets in the other's way.
//
// The child is a REAL process. Only the native addon is replaced, by a
// small module on disk whose "recogniser" reports how many samples it heard.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { InterimResult } from '../src/stt/engines/base';
import { SherpaLocalEngine, type SherpaLocalDeps } from '../src/stt/engines/sherpa-local';
import { StreamPreviewHost } from '../src/stt/engines/sherpa-stream-preview';
import { catalogModelById } from '../src/stt/sherpa/model-catalog';
import type { ResolvedModel } from '../src/stt/sherpa/model-resolve';

// These packs have no files. model-word-list.test.ts is about the ones that do.
vi.mock('../src/stt/sherpa/model-word-list', () => ({ wordListState: async () => 'ok' }));

const FR = 'sherpa-onnx-streaming-zipformer-fr-2023-04-14';
const ZH = 'sherpa-onnx-x-asr-480ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05';
let n = 0;
const pack = (id: string): ResolvedModel => ({ row: catalogModelById(id)!, dir: `/preview-${n += 1}` });

/** `load`: runs in the constructor. `decode`: runs for every piece of audio. */
function addonFile(load = '', decode = ''): string {
  const file = join(mkdtempSync(join(tmpdir(), 'flowmic-preview-')), 'addon.cjs');
  writeFileSync(file, `
    const spin = (ms) => { const end = performance.now() + ms; while (performance.now() < end); };
    exports.OnlineRecognizer = class {
      constructor(config) { this.config = config; ${load} }
      createStream() {
        const s = { heard: 0, waiting: false, acceptWaveform(w) { s.heard += w.samples.length; s.waiting = true; } };
        return s;
      }
      isReady(s) { return s.waiting; }
      decode(s) { s.waiting = false; ${decode} }
      getResult(s) { return { text: 'HEARD ' + s.heard }; }
    };`);
  return file;
}
const host = (file: string): StreamPreviewHost => new StreamPreviewHost(() => file);
const second = Buffer.alloc(32_000, 1); // one second of 16 kHz mono
const until = async (ok: () => boolean, ms = 15_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('it never happened');
    await new Promise((r) => setTimeout(r, 5));
  }
};
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('the preview pack in its own process', () => {
  it('gives the text so far while audio comes in, including the audio from before it was loaded', async () => {
    const texts: string[] = [];
    // The load ends only after the caller has gone on: one that held the caller
    // up would wait for a file that never comes. No clock, so no busy machine.
    const goneOn = join(mkdtempSync(join(tmpdir(), 'flowmic-preview-on-')), 'on');
    const h = host(addonFile(`const end = Date.now() + 12_000;
      while (!require('node:fs').existsSync(${JSON.stringify(goneOn)})) if (Date.now() > end) throw new Error('the caller is held up');`));
    const s = h.open(pack(ZH), (t) => texts.push(t))!;
    s.push(second);
    s.push(second);
    writeFileSync(goneOn, '');
    await until(() => texts.at(-1) === 'HEARD 32000');
    s.end();
    h.release();
  }, 30_000);

  it('🔴 after end() not one more text arrives', async () => {
    const texts: string[] = [];
    const h = host(addonFile('', 'spin(20);'));
    const s = h.open(pack(ZH), (t) => texts.push(t))!;
    s.push(second);
    await until(() => texts.length === 1);
    for (let i = 0; i < 10; i += 1) s.push(second);
    s.end();
    const seen = texts.length;
    await pause(400);
    expect(texts.length).toBe(seen);
    // Control: the same host still works for the next recording.
    const next: string[] = [];
    h.open(pack(ZH), (t) => next.push(t))!.push(second);
    await until(() => next.length === 1);
    h.release();
  });

  it('🔴 slower than speech: it stops for this recording, and only for this one', async () => {
    // 50 ms of audio per push, 60 ms of work for each.
    const texts: string[] = [];
    const h = host(addonFile('', 'spin(60);'));
    const m = pack(ZH);
    const s = h.open(m, (t) => texts.push(t))!;
    for (let i = 0; i < 100; i += 1) s.push(Buffer.alloc(1_600));
    await until(() => texts.length > 20);
    await pause(1_500 + 60 * 50);
    // Judged after 3 s of audio = 60 pushes; the last 40 are never worked on.
    expect(texts.length).toBeLessThan(62);
    const next: string[] = [];
    h.open(m, (t) => next.push(t))!.push(second);
    await until(() => next.length === 1);
    h.release();
  }, 20_000);

  it('a pack that will not load gives no preview, and is not tried again on every press', async () => {
    const h = host(addonFile('throw new Error("bad weights");'));
    const m = pack(ZH);
    const s = h.open(m, () => { throw new Error('there is nothing to say'); });
    s?.push(second);
    await until(() => h.open(m, () => undefined) === null);
    // Control: another pack is another question.
    expect(h.load(pack(ZH))).toBe(true);
    h.release();
  });

  it('release() keeps a pack somebody is using', async () => {
    const texts: string[] = [];
    const h = host(addonFile());
    const s = h.open(pack(ZH), (t) => texts.push(t))!;
    s.push(second);
    await until(() => texts.length === 1);
    h.release();
    s.push(second);
    await until(() => texts.length === 2);
    s.end();
    h.release();
    s.push(second);
    await pause(100);
    expect(texts.length).toBe(2);
  });

  it('a pack that only gets ready does not end the preview somebody is speaking into', async () => {
    const h = host(addonFile());
    const [fr, zh] = [pack(FR), pack(ZH)];
    const texts: string[] = [];
    const s = h.open(fr, (t) => texts.push(t))!;
    s.push(second);
    await until(() => texts.length === 1);
    expect(h.load(zh, true)).toBe(false); // the warm-up of the start, late
    s.push(second);
    await until(() => texts.length === 2, 3_000);
    expect(texts[1]).toBe('HEARD 32000');
    s.end();
    // Nobody speaks any more: now it may have the place.
    expect(h.load(zh, true)).toBe(true);
    expect(h.holds(zh.dir)).toBe(true);
    h.release();
  });
});

describe('ending the preview while it loads, and the preview that ends by itself', () => {
  /** Each load leaves its process id behind. */
  const counted = (load: string, decode = ''): { file: string; list: string; pids: () => number[] } => {
    const dir = mkdtempSync(join(tmpdir(), 'flowmic-preview-pids-'));
    const list = join(dir, 'pids');
    const file = addonFile(`require('node:fs').appendFileSync(${JSON.stringify(list)}, process.pid + '\\n'); ${load}`, decode);
    return { file, list, pids: () => (existsSync(list) ? readFileSync(list, 'utf8').split('\n').slice(0, -1).map(Number) : []) }; // whole lines: the file exists before its first one
  };
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const note = (): string => join(mkdtempSync(join(tmpdir(), 'flowmic-preview-note-')), 'loading.json');

  it('🔴 another language in the middle of the load: that process ends at once, and the next pack loads', async () => {
    const slow = counted('spin(20_000);');
    const h = host(slow.file);
    h.load(pack(FR));
    await until(() => slow.pids().length === 1);
    h.release();
    await until(() => !alive(slow.pids()[0]!), 3_000);
    h.load(pack(ZH));
    await until(() => slow.pids().length === 2);
    h.load(pack(FR)); // not even asked to go first
    await until(() => slow.pids().length === 3 && !alive(slow.pids()[1]!), 3_000);
    h.stop();
    await until(() => !alive(slow.pids()[2]!), 3_000);
  });

  it.each([
    ['a C++ exception nobody catches', 'process.abort();'],
    ['the add-on ends the process', 'process.reallyExit(255);'],
    ['the system ends it for its memory', "process.kill(process.pid, 'SIGKILL');"],
  ])('🔴 %s while loading: no preview, and the service goes on', async (_name, load) => {
    const bad = counted(load);
    const h = host(bad.file);
    const m = pack(ZH);
    const s = h.open(m, () => undefined);
    s!.push(second);
    await until(() => h.open(m, () => undefined) === null);
    s!.push(second); // into nothing, and not an error
    s!.end();
    expect(bad.pids()).toHaveLength(1);
  }, 30_000); // an abort goes through the system's crash handler, slow on a busy machine

  it('🔴 it ends in the middle of a recording: silence, one new start with the next one, and after a second time none', async () => {
    const dies = counted('', 'if (s.heard > 40_000) process.abort();');
    const h = host(dies.file);
    const m = pack(ZH);
    for (const run of [1, 2]) {
      const texts: string[] = [];
      const s = h.open(m, (t) => texts.push(t));
      expect(s, `recording ${run}`).not.toBeNull();
      s!.push(second);
      await until(() => texts.length === 1);
      s!.push(second); s!.push(second);
      await until(() => !h.holds(m.dir));
      s!.push(second); // into nothing, and not an error
      s!.end();
      expect(texts.length).toBeLessThan(3);
    }
    expect(h.open(m, () => undefined)).toBeNull();
    expect(dies.pids()).toHaveLength(2);
    // Deleted and downloaded again: a new pack, with its own two chances.
    await h.forget(m.dir);
    const s = h.open(m, () => undefined)!;
    s.push(second); s.push(second); s.push(second);
    await until(() => !h.holds(m.dir));
    expect(h.load(m)).toBe(true);
    h.stop();
  }, 60_000);

  it('🔴 it ended once while in use and then does not load: that was the second time', async () => {
    const flag = join(mkdtempSync(join(tmpdir(), 'flowmic-preview-second-')), 'bad');
    const h = host(addonFile(`if (require('node:fs').existsSync(${JSON.stringify(flag)})) throw new Error('bad weights');`, 'if (s.heard > 20_000) process.reallyExit(3);'));
    const m = pack(ZH);
    const s = h.open(m, () => undefined)!;
    s.push(second); s.push(second);
    await until(() => !h.holds(m.dir));
    writeFileSync(flag, '');
    expect(h.load(m)).toBe(true);
    await until(() => !h.holds(m.dir));
    expect(h.load(m)).toBe(false);
  }, 30_000);

  it('🔴 a load that never finished is not started by itself after a restart; a recording may, and success forgets it', async () => {
    const path = note();
    const m = pack(ZH);
    // First run: the service disappears during the load (the note stays).
    const first = host(counted('process.abort();').file);
    first.rememberUnfinishedLoads(path);
    first.load(m, true);
    await until(() => !first.load(m, true));
    expect(readFileSync(path, 'utf8')).toBe(JSON.stringify({ pack: m.dir.slice(1) }));
    // Second run, nobody speaks.
    const good = counted('');
    const second_ = host(good.file);
    second_.rememberUnfinishedLoads(path);
    expect(second_.load(m, true)).toBe(false);
    expect(good.pids()).toHaveLength(0);
    // Control: another pack is another question.
    expect(second_.load(pack(FR), true)).toBe(true);
    await until(() => !existsSync(path));
    writeFileSync(path, JSON.stringify({ pack: m.dir.slice(1) }));
    // Somebody speaks.
    const texts: string[] = [];
    second_.open(m, (t) => texts.push(t))!.push(second);
    await until(() => texts.length === 1);
    expect(existsSync(path)).toBe(false);
    second_.stop();
    // Third run: by itself again.
    const third = host(good.file);
    third.rememberUnfinishedLoads(path);
    expect(third.load(m, true)).toBe(true);
    third.stop();
  });

  it('ending it ourselves before it was ready is not a failed load', async () => {
    const path = note();
    const slow = counted('spin(20_000);');
    const h = host(slow.file);
    h.rememberUnfinishedLoads(path);
    const m = pack(ZH);
    h.load(m, true);
    await until(() => slow.pids().length === 1);
    expect(existsSync(path)).toBe(true);
    h.release();
    expect(existsSync(path)).toBe(false);
    expect(h.load(m, true)).toBe(true);
    h.stop();
  });

  it('🔴 forget() waits until the process is gone, and gives a pack that failed a new chance', async () => {
    const slow = counted('spin(20_000);');
    const h = host(slow.file);
    const m = pack(ZH);
    h.load(m);
    await until(() => slow.pids().length === 1);
    await h.forget(m.dir);
    expect(alive(slow.pids()[0]!)).toBe(false);
    const bad = host(addonFile('throw new Error("bad weights");'));
    bad.load(m);
    await until(() => !bad.load(m));
    await bad.forget(m.dir);
    expect(bad.load(m)).toBe(true);
    bad.stop();
  });

  it('🔴 forget() also waits for a process that was already told to go', async () => {
    const slow = counted('spin(20_000);');
    const h = host(slow.file);
    const m = pack(ZH);
    h.load(m);
    await until(() => slow.pids().length === 1);
    h.release(); // another language, and in the same moment the pack is deleted
    await h.forget(m.dir);
    expect(alive(slow.pids()[0]!)).toBe(false);
  });

  it('🔴 the service is killed during the load: the child notices and goes', async () => {
    const slow = counted('spin(30_000);');
    // A service of its own, killed the hard way. It runs the child's real source.
    const src = readFileSync(join(__dirname, '../src/stt/engines/sherpa-stream-preview.ts'), 'utf8');
    const child = /const CHILD_SOURCE = `\n([\s\S]*?)\n`;/.exec(src)![1]!;
    const service = join(mkdtempSync(join(tmpdir(), 'flowmic-preview-parent-')), 'service.cjs');
    writeFileSync(service, `
      const c = require('node:child_process').spawn(process.execPath, ['--input-type=commonjs', '-e', ${JSON.stringify(child)}, String(process.pid)],
        { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' });
      c.send({ addon: ${JSON.stringify(slow.file)}, config: {}, maxWorkShare: 1, judgeAfterMs: 1 });
      setInterval(() => { if (require('node:fs').existsSync(${JSON.stringify(slow.list)})) process.kill(process.pid, 'SIGKILL'); }, 20);`);
    try { execFileSync(process.execPath, [service], { stdio: 'ignore' }); } catch { /* killed: that is the case */ }
    await until(() => !alive(slow.pids()[0]!), 3_000);
  });
});

describe('a recording with a preview pack', () => {
  const engine = (language: string, over: SherpaLocalDeps): { e: SherpaLocalEngine; log: string[] } => {
    const log: string[] = [];
    const e = new SherpaLocalEngine({ id: 'sherpa-local', language, sample_rate: 16_000 }, {
      openRecognizer: async () => ({
        createStream: () => ({ acceptWaveform() { /* the final model hears all of it at the end */ } }),
        decodeAsync: async () => ({ text: 'the transcript' }),
        decode() { /* sync form, unused */ },
        getResult: () => ({ text: 'the transcript' }),
      }) as never,
      ...over,
    });
    e.on('interim', (r: InterimResult) => log.push(`preview:${r.text}`));
    e.on('final', (r: { text: string }) => log.push(`final:${r.text}`));
    e.on('error', (err: Error) => log.push(`error:${err.message}`));
    return { e, log };
  };
  /** Loud enough to pass the silence gate. */
  const speech = (): Buffer => {
    const b = Buffer.alloc(32_000);
    for (let i = 0; i < b.length; i += 2) b.writeInt16LE((i >> 1) % 40 < 20 ? 9_000 : -9_000, i);
    return b;
  };

  it('shows the preview while speaking; the transcript is the final model\'s and comes last', async () => {
    const h = host(addonFile());
    const m = pack(ZH);
    const { e, log } = engine('zh', { previewHost: h, resolvePreview: async () => m });
    await e.open();
    e.push(speech());
    await until(() => log.length > 0);
    e.push(speech());
    await until(() => log.includes('preview:HEARD 32000'));
    for (let i = 0; i < 5; i += 1) e.push(speech());
    await e.flush();
    await pause(200);
    expect(log.at(-1)).toBe('final:the transcript');
    expect(log.filter((l) => l.startsWith('final'))).toHaveLength(1);
    await e.close();
    h.release();
  });

  it('what was said before the pack was found is in the preview too', async () => {
    const h = host(addonFile());
    let found: (m: ResolvedModel) => void = () => undefined;
    const { e, log } = engine('zh', { previewHost: h, resolvePreview: () => new Promise((r) => { found = r; }) });
    await e.open();
    e.push(speech());
    found(pack(ZH));
    await until(() => log.includes('preview:HEARD 16000'));
    await e.close();
    h.release();
  });

  it('a pack that writes only capitals is shown in lower case', async () => {
    const h = host(addonFile());
    const { e, log } = engine('fr', { previewHost: h, resolvePreview: async () => pack(FR) });
    await e.open();
    await pause(20); // the pack is found before anybody has said a word
    e.push(speech());
    await until(() => log.length > 0);
    expect(log[0]).toBe('preview:heard 16000');
    await e.close();
    h.release();
  });

  it.each([
    // Without a pack this engine's own preview, from the final model, is what it was.
    ['no pack for the language', async (): Promise<ResolvedModel | null> => null, addonFile(), ['preview:the transcript']],
    ['asking for it fails', async (): Promise<ResolvedModel | null> => { throw new Error('disk'); }, addonFile(), ['preview:the transcript']],
    ['it does not load', async (): Promise<ResolvedModel | null> => pack(ZH), addonFile('throw new Error("bad weights");'), []],
  ])('%s: the transcript comes all the same', async (_name, resolvePreview, file, previews) => {
    const { e, log } = engine('zh', { previewHost: host(file), resolvePreview });
    await e.open();
    await pause(20); // the question is answered before anybody has said a word
    e.push(speech());
    await pause(150);
    await e.flush();
    expect(log).toEqual([...previews, 'final:the transcript']);
    await e.close();
  });
});
