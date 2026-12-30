// 06 §3.1 ②: the word list is looked at right before a model is loaded, because
// the add-on ends the whole process over a bad one or one it cannot open.
//
// Real files, the real check of a pack, the real engine. The add-on is a stand-in
// that does what the real one does: it reads the word list itself, and a wrong
// one is the end of the process (counted here instead of happening).

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '../src/stt/sherpa/model-resolve';

/** Files another program holds: every way of reading them fails. */
const held = vi.hoisted(() => new Set<string>());
/** Taken in the middle: opening them worked, reading them does not. */
const taken = vi.hoisted(() => new Set<string>());
vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>();
  const createReadStream = (p: string): unknown => real.createReadStream(taken.has(p) ? `${p}/taken` : p);
  return { ...real, createReadStream };
});
const candidates = vi.hoisted(() => [] as unknown[]);
const didNotLoad = vi.hoisted(() => [] as string[]);
vi.mock('node:fs/promises', async (orig) => {
  const real = await orig<typeof import('node:fs/promises')>();
  const busy = (p: unknown): void => {
    if (held.has(String(p))) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
  };
  const readFile = async (p: string, ...rest: []): Promise<unknown> => { busy(p); return real.readFile(p, ...rest); };
  const open = async (p: string, ...rest: []): Promise<unknown> => { busy(p); return real.open(p, ...rest); };
  return { ...real, readFile, open };
});
// The ladder's order comes from the test; whether a pack is ready is the real answer.
vi.mock('../src/stt/sherpa/model-resolve', async (orig) => ({
  ...(await orig<typeof import('../src/stt/sherpa/model-resolve')>()),
  resolveReadyModelForLanguage: async (_l: string, _e: unknown, _s: unknown, except?: ReadonlySet<string>) => {
    for (const m of candidates as ResolvedModel[]) if (except?.has(m.dir) !== true && await getModelController(m.row).isReady()) return m;
    return null;
  },
  resolveReadyPreviewForLanguage: async () => null,
  noteModelDidNotLoad: (dir: string) => { didNotLoad.push(dir); },
}));

import { SherpaLocalEngine, type SherpaModule } from '../src/stt/engines/sherpa-local';
import { StreamPreviewHost } from '../src/stt/engines/sherpa-stream-preview';
import { catalogModelById, SENSE_VOICE_MODEL_ID } from '../src/stt/sherpa/model-catalog';
import { getModelController, resetSherpaModelControllers } from '../src/stt/sherpa/model-downloader';
import { resolveModelDir } from '../src/stt/sherpa/model-manifest';

const FIRST = 'sherpa-onnx-zipformer-korean-2024-06-24';
const PREVIEW = 'sherpa-onnx-x-asr-480ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05';
const AT = new Date('2026-12-01T10:00:00Z');
const wordsOf = (id: string): string => `a 0\nb 1\n${id} 2\n`;

/** A pack with this row's files, only small, and with their true checksums. */
function install(id: string): ResolvedModel & { words: string } {
  const row = catalogModelById(id)!;
  const dir = resolveModelDir(id);
  mkdirSync(dir, { recursive: true });
  let words = '';
  const files = row.files.map((f) => {
    const content = Buffer.from(f.role === 'tokens' ? wordsOf(id) : `weights of ${f.path}`);
    writeFileSync(join(dir, f.path), content);
    utimesSync(join(dir, f.path), AT, AT); // whole seconds: utimes can put them back exactly
    if (f.role === 'tokens') words = join(dir, f.path);
    return { ...f, size: content.length, sha256: createHash('sha256').update(content).digest('hex') };
  });
  return { row: { ...row, files }, dir, words };
}

const loaded: string[] = [];
let processEnded = 0;
const addon = (): SherpaModule => ({
  OfflineRecognizer: class {
    static async createAsync(cfg: { modelConfig: { tokens: string } }): Promise<never> {
      const words = cfg.modelConfig.tokens;
      const id = [FIRST, SENSE_VOICE_MODEL_ID].find((x) => words.includes(x))!;
      if (held.has(words) || readFileSync(words, 'utf8') !== wordsOf(id)) { processEnded += 1; throw new Error('the process has ended'); }
      loaded.push(id);
      return {} as never;
    }
  } as never,
});
const press = async (language = 'ko'): Promise<string> => {
  const e = new SherpaLocalEngine({ id: 'sherpa-local', language, sample_rate: 16_000 }, { loadAddon: addon });
  try { await e.open(); await e.close(); return 'ok'; } catch (err) { return (err as { code: string }).code; }
};
const cardOf = async (m: ResolvedModel): Promise<[string, string | undefined]> => {
  const s = await getModelController(m.row).snapshot();
  return [s.state, s.error?.code];
};

let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'flowmic-words-'));
  for (const k of ['APPDATA', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'HOME', 'FLOWMIC_HOME']) vi.stubEnv(k, home);
  resetSherpaModelControllers();
  held.clear(); taken.clear(); candidates.length = 0; loaded.length = 0; didNotLoad.length = 0; processEnded = 0;
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

describe('🔴 a word list that went wrong after the pack was checked', () => {
  it.each([
    ['is empty', (p: string) => writeFileSync(p, '')],
    ['is cut', (p: string) => writeFileSync(p, readFileSync(p).subarray(0, 5))],
    ['is another one of the same size and time', (p: string) => {
      writeFileSync(p, Buffer.alloc(statSync(p).size, 'z'));
      utimesSync(p, AT, AT);
    }],
    ['is gone', (p: string) => rmSync(p)],
  ])('%s: the next model writes the text, and the card calls the pack damaged', async (_name, spoil) => {
    const first = install(FIRST);
    const second = install(SENSE_VOICE_MODEL_ID);
    candidates.push(first, second);
    // Both were checked, and the check is remembered. The damage comes between
    // "this one is ready" and the load.
    expect(await getModelController(first.row).isReady()).toBe(true);
    const c = getModelController(first.row);
    const ready = c.isReady.bind(c);
    let asked = 0;
    c.isReady = async () => { const yes = await ready(); if ((asked += 1) === 1) spoil(first.words); return yes; };

    expect(await press()).toBe('ok');
    expect(processEnded).toBe(0);
    expect(loaded).toEqual([SENSE_VOICE_MODEL_ID]);
    expect(await cardOf(first)).toEqual(['failed', 'MODEL_INTEGRITY_MISMATCH']);
    expect(await cardOf(second)).toEqual(['ready', undefined]);
    // Mended (the card's "try again" does that): it is the first choice again.
    writeFileSync(first.words, wordsOf(FIRST));
    expect(await cardOf(first)).toEqual(['ready', undefined]);
    expect(didNotLoad, 'its files decide, not a note that lasts until the restart').toEqual([]);
    expect(await press()).toBe('ok');
    expect(loaded).toEqual([SENSE_VOICE_MODEL_ID, FIRST]);
  });

  it('nothing else is installed: refused by name, and the service lives', async () => {
    const only = install(FIRST);
    candidates.push(only);
    expect(await getModelController(only.row).isReady()).toBe(true);
    writeFileSync(only.words, Buffer.alloc(statSync(only.words).size, 'z'));
    utimesSync(only.words, AT, AT);
    expect(await getModelController(only.row).isReady(), 'the remembered check cannot see it').toBe(true);
    expect(await press()).toBe('STT_ENGINE_NOT_OPEN');
    expect(processEnded).toBe(0);
  });
});

describe('🔴 a word list another program holds', () => {
  it('is not damaged: another model this time, this one again with the next press', async () => {
    const first = install(FIRST);
    const second = install(SENSE_VOICE_MODEL_ID);
    candidates.push(first, second);
    expect(await getModelController(first.row).isReady()).toBe(true);
    held.add(first.words);
    expect(await press()).toBe('ok');
    expect(processEnded).toBe(0);
    expect(loaded).toEqual([SENSE_VOICE_MODEL_ID]);
    expect(await cardOf(first)).toEqual(['ready', undefined]);
    expect(didNotLoad).toEqual([]);
    held.clear();
    expect(await press()).toBe('ok');
    expect(loaded).toEqual([SENSE_VOICE_MODEL_ID, FIRST]);
  });

  it('during the check of the whole pack: not ready now, an answer nobody remembers', async () => {
    const first = install(FIRST);
    const second = install(SENSE_VOICE_MODEL_ID);
    candidates.push(first, second);
    taken.add(first.words);
    expect(await getModelController(first.row).isReady()).toBe(false);
    taken.clear();
    held.add(first.words);
    expect(await getModelController(first.row).isReady()).toBe(false);
    expect(await press()).toBe('ok');
    expect(loaded).toEqual([SENSE_VOICE_MODEL_ID]);
    expect((await cardOf(first))[1]).toBeUndefined();
    held.clear(); // same size, same time
    expect(await press()).toBe('ok');
    expect(loaded).toEqual([SENSE_VOICE_MODEL_ID, FIRST]);
  });
});

describe('the preview pack', () => {
  const speak = async (h: StreamPreviewHost, m: ResolvedModel): Promise<void> => {
    const e = new SherpaLocalEngine({ id: 'sherpa-local', language: 'zh', sample_rate: 16_000 },
      { loadAddon: addon, previewHost: h, resolvePreview: async () => m });
    await e.open();
    await new Promise((r) => setTimeout(r, 100));
    await e.close();
  };
  it('🔴 is not started with a wrong word list; one that is loaded already does not need the file', async () => {
    candidates.push(install(SENSE_VOICE_MODEL_ID));
    const m = install(PREVIEW);
    let started = 0;
    const h = new StreamPreviewHost(() => { started += 1; throw new Error('no child in this test'); });
    writeFileSync(m.words, '');
    await speak(h, m);
    expect(started).toBe(0);
    expect(await cardOf(m)).toEqual(['failed', 'MODEL_INTEGRITY_MISMATCH']);
    // Loaded: asked for, although the file is still wrong.
    h.holds = () => true;
    await speak(h, m);
    expect(started).toBe(1);
  });
});
