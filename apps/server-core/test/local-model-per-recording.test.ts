// LANG-MATCH (06 §3.1 ④ ⑤): one recording uses one model from its first leg to
// its last, a model chosen meanwhile starts with the next recording, and the
// model the finished recording used leaves memory once the new one is in.
//
// The real SherpaLocalEngine and the real orchestrator factory run here. Only
// the ladder's answer, the "files intact" check and the native addon are
// replaced: the first two need gigabytes of pinned files, the third is optional.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SttEngineConfig } from '../src/stt/engines/base';
import type { ResolvedModel } from '../src/stt/sherpa/model-resolve';

const world = vi.hoisted(() => ({ answer: null as unknown, further: [] as unknown[], preview: null as unknown, intact: true }));
const didNotLoad = vi.hoisted(() => [] as string[]);
/** What the engine told the owner of the files, in order. */
const toldFiles = vi.hoisted(() => [] as string[]);
vi.mock('../src/stt/sherpa/model-resolve', async (orig) => ({
  ...(await orig<typeof import('../src/stt/sherpa/model-resolve')>()),
  resolveReadyModelForLanguage: async (_l: string, _e: unknown, _s: unknown, except?: ReadonlySet<string>) =>
    [world.answer, ...world.further].find((m) => m !== null && except?.has((m as ResolvedModel).dir) !== true) ?? null,
  noteModelDidNotLoad: (dir: string) => { didNotLoad.push(dir); },
  resolveReadyPreviewForLanguage: async () => world.preview,
}));
vi.mock('../src/stt/sherpa/model-downloader', async (orig) => ({
  ...(await orig<typeof import('../src/stt/sherpa/model-downloader')>()),
  getModelController: (row: { model_id: string }) => ({
    isReady: async () => world.intact,
    loadBegins: () => { toldFiles.push(`${row.model_id} load begins`); },
    loadEnded: () => { toldFiles.push(`${row.model_id} loaded`); },
    noteDamaged: () => { toldFiles.push(`${row.model_id} did not load`); },
  }),
}));

// These packs have no files. model-word-list.test.ts is about the ones that do.
vi.mock('../src/stt/sherpa/model-word-list', () => ({ wordListState: async () => 'ok' }));

import { deriveKey } from '../src/auth/crypto';
import { createDbConnection } from '../src/db/connection';
import { AudioSession } from '../src/stt/audio/session';
import { defaultEngineFactory, makeSttOrchestratorFactory } from '../src/stt/engine-factory';
import { SherpaLocalEngine, warmLocalEngine, type SherpaModule } from '../src/stt/engines/sherpa-local';
import { STREAM_PREVIEW } from '../src/stt/engines/sherpa-stream-preview';
import { lastLocalSpokenLanguage, resetLocalSpokenLanguage } from '../src/stt/sherpa/last-spoken';
import { catalogModelById, CATALOG_SPOKEN_LANGS, SENSE_VOICE_MODEL_ID } from '../src/stt/sherpa/model-catalog';

const KOREAN = 'sherpa-onnx-zipformer-korean-2024-06-24';
const WHISPER = 'sherpa-onnx-whisper-turbo';
let n = 0;
/** A fresh folder per call, so no case meets another's warm recognizer. */
const modelAt = (id: string): ResolvedModel => ({ row: catalogModelById(id)!, dir: `/models-${n += 1}/${id}` });

const loads: string[] = [];
let failNextLoad = false;
const broken = new Set<string>();
const addon = (): SherpaModule => ({
  OfflineRecognizer: class {
    static async createAsync(cfg: unknown): Promise<never> {
      if (failNextLoad) { failNextLoad = false; throw new Error('bad weights'); }
      // Windows joins file paths with "\", which JSON.stringify writes twice.
      const from = /models-\d+[\\/]+[\w.-]+/.exec(JSON.stringify(cfg))![0].replace(/[\\/]+/g, '/');
      if (broken.has(`/${from}`)) throw new Error('std::bad_alloc');
      loads.push(from);
      return {} as never;
    }
  } as never,
});
const loadsOf = (m: ResolvedModel): number => loads.filter((l) => `/${l}` === m.dir).length;
const leg = (local_model: SttEngineConfig['local_model'], language = 'ko'): SherpaLocalEngine =>
  new SherpaLocalEngine({ id: 'sherpa-local', language, sample_rate: 16_000, ...(local_model ? { local_model } : {}) }, { loadAddon: addon });

beforeEach(() => { loads.length = 0; toldFiles.length = 0; didNotLoad.length = 0; failNextLoad = false; world.intact = true; world.further = []; broken.clear(); });

describe('one recording, one model', () => {
  it('a later leg keeps the first leg\'s model after the choice changed; the next recording takes the new one', async () => {
    const before = modelAt(SENSE_VOICE_MODEL_ID);
    const after = modelAt(KOREAN);
    const recording = { current: null };
    world.answer = before;
    const first = leg(recording);
    await first.open();
    world.answer = after; // a download finished, or the user picked another one
    await first.close();
    const second = leg(recording);
    await second.open();
    expect(loadsOf(after), 'nothing of the new model may be loaded inside this recording').toBe(0);
    expect(loadsOf(before), 'and the first one was still warm').toBe(1);
    await second.close();

    const next = leg({ current: null });
    await next.open();
    expect(loadsOf(after)).toBe(1);
    await next.close();
  });

  it('the model that was let go is loaded again when somebody asks for it: it had left memory', async () => {
    const a = modelAt(SENSE_VOICE_MODEL_ID);
    const b = modelAt(KOREAN);
    for (const m of [a, b, a]) {
      world.answer = m;
      const e = leg({ current: null });
      await e.open();
      await e.close();
    }
    expect(loadsOf(a)).toBe(2);
    expect(loadsOf(b)).toBe(1);
  });

  it('a recording still running on the old model keeps it while another one loads the new', async () => {
    const a = modelAt(SENSE_VOICE_MODEL_ID);
    const b = modelAt(KOREAN);
    const recording = { current: null };
    world.answer = a;
    const running = leg(recording);
    await running.open();
    world.answer = b;
    const other = leg({ current: null });
    await other.open();
    const nextLeg = leg(recording); // opened while the first leg still holds the model
    await nextLeg.open();
    expect(loadsOf(a)).toBe(1);
    for (const e of [running, other, nextLeg]) await e.close();
  });

  it('chooses again only when the pinned model is neither in memory nor on disk', async () => {
    const gone = modelAt(SENSE_VOICE_MODEL_ID);
    const left = modelAt(KOREAN);
    world.answer = left;
    world.intact = false;
    const recording = { current: gone as ResolvedModel | null };
    const e = leg(recording);
    await e.open();
    expect(loadsOf(left)).toBe(1);
    expect(recording.current).toBe(left);
    await e.close();
    // Control: with the files intact the pinned one is opened, not the answer.
    world.intact = true;
    const still = modelAt(SENSE_VOICE_MODEL_ID);
    const f = leg({ current: still });
    await f.open();
    expect(loadsOf(still)).toBe(1);
    await f.close();
  });

  it('a model that would not load is not pinned, and the previous one is still warm', async () => {
    const good = modelAt(SENSE_VOICE_MODEL_ID);
    const bad = modelAt(KOREAN);
    world.answer = good;
    const e = leg({ current: null });
    await e.open(); await e.close();
    world.answer = bad;
    failNextLoad = true;
    const recording = { current: null };
    await expect(leg(recording).open()).rejects.toMatchObject({ code: 'STT_ENGINE_NOT_OPEN' });
    expect(recording.current).toBeNull();
    world.answer = good;
    const again = leg({ current: null });
    await again.open(); await again.close();
    expect(loadsOf(good)).toBe(1);
  });

  it('🔴 a downloaded model that does not load: the next one that is here writes the text, and stays for this recording', async () => {
    const bad = modelAt(KOREAN);
    const good = modelAt(SENSE_VOICE_MODEL_ID);
    world.answer = bad;
    world.further = [good];
    broken.add(bad.dir);
    const recording = { current: null as ResolvedModel | null };
    const e = leg(recording);
    await e.open();
    expect(e.state).toBe('open');
    expect(loadsOf(good)).toBe(1);
    expect(recording.current).toBe(good);
    expect(didNotLoad).toEqual([bad.dir]); // so the next press does not try it first
    // 06 §3.1 ⑫: no note "these files are right" outlives a load that failed.
    expect(toldFiles).toEqual([
      `${KOREAN} load begins`, `${KOREAN} did not load`,
      `${SENSE_VOICE_MODEL_ID} load begins`, `${SENSE_VOICE_MODEL_ID} loaded`,
    ]);
    await e.close();
  });

  it('says when it checks and when it loads, for every model it tries', async () => {
    const bad = modelAt(KOREAN);
    world.answer = bad;
    world.further = [modelAt(SENSE_VOICE_MODEL_ID)];
    broken.add(bad.dir);
    const said: string[] = [];
    const e = leg({ current: null });
    await e.open({ onPhase: (phase) => { said.push(`${phase} ${loads.length}`); } });
    expect(said).toEqual(['check 0', 'load 0', 'check 0', 'load 0']);
    expect(loads).toHaveLength(1);
    await e.close();
  });

  it('🔴 loading early says so to the preview: nobody has spoken', async () => {
    world.answer = modelAt(SENSE_VOICE_MODEL_ID);
    world.preview = modelAt(SENSE_VOICE_MODEL_ID);
    const load = vi.spyOn(STREAM_PREVIEW, 'load').mockReturnValue(false);
    await warmLocalEngine('zh', { loadAddon: addon });
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith(world.preview, true));
    load.mockRestore();
    world.preview = null;
  });

  it('🔴 none of them loads: refused, but not as "nothing is set up" (the phone would say: download one)', async () => {
    world.answer = modelAt(KOREAN);
    world.further = [modelAt(SENSE_VOICE_MODEL_ID)];
    for (const m of [world.answer, ...world.further]) broken.add((m as ResolvedModel).dir);
    await expect(leg({ current: null }).open()).rejects.toMatchObject({ code: 'STT_ENGINE_NOT_OPEN', retryable: false });
  });

  it('the add-on itself is missing: no model helps, so no other one is tried and the refusal is the old one', async () => {
    world.answer = modelAt(KOREAN);
    world.further = [modelAt(SENSE_VOICE_MODEL_ID)];
    let asked = 0;
    const e = new SherpaLocalEngine({ id: 'sherpa-local', language: 'ko', sample_rate: 16_000 },
      { loadAddon: () => { asked += 1; throw new Error("Cannot find module 'sherpa-onnx-node'"); } });
    await expect(e.open()).rejects.toMatchObject({ code: 'STT_CONFIG_MISSING' });
    expect(asked).toBe(1);
  });

  it('whisper keeps one copy, not one per language', async () => {
    const m = modelAt(WHISPER);
    world.answer = m;
    for (const lang of ['fr', 'de', 'fr']) {
      const e = leg({ current: null }, lang);
      await e.open(); await e.close();
    }
    expect(loadsOf(m), 'each language needs its own configuration, so each change is a load').toBe(3);
  });
});

describe('the production factory hands the same slot to every leg', () => {
  const legsOf = (engine: 'sherpa-local' | 'openai-whisper'): { session: () => SttEngineConfig['local_model'][] } => {
    const db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('langmatch-test-key') });
    db.users.insert({ id: 'u', display_name: 'U', plan: 'free' });
    const seen: SttEngineConfig[] = [];
    const build = makeSttOrchestratorFactory({
      settings: db.settings, mode: 'standalone',
      engineFactory: ((_id: string, cfg: SttEngineConfig) => { seen.push(cfg); return {}; }) as never,
      managedDefault: () => ({ language: '*', engine_id: engine, endpoint: 'http://127.0.0.1:9' }) as never,
    });
    return {
      session: () => {
        seen.length = 0;
        const { orchestrator } = build(new AudioSession(), 'ko', 'u');
        const spawn = (orchestrator as unknown as { engineFactory: () => unknown }).engineFactory;
        spawn(); spawn();
        return seen.map((c) => c.local_model);
      },
    };
  };

  it('two legs of one recording share it, two recordings do not', () => {
    const s = legsOf('sherpa-local');
    const [a1, a2] = s.session();
    const [b1] = s.session();
    expect(a1).toEqual({ current: null });
    expect(a2).toBe(a1);
    expect(b1).not.toBe(a1);
  });

  it('other engines never receive it', () => {
    expect(legsOf('openai-whisper').session()).toEqual([undefined, undefined]);
  });
});

describe('the language somebody just spoke', () => {
  const record = (language: string, engine: 'sherpa-local' | 'openai-whisper' = 'sherpa-local'): void => {
    const db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('langmatch-test-key') });
    db.users.insert({ id: 'u', display_name: 'U', plan: 'free' });
    makeSttOrchestratorFactory({
      settings: db.settings, mode: 'standalone',
      managedDefault: () => ({ language: '*', engine_id: engine, endpoint: 'http://127.0.0.1:9' }) as never,
    })(new AudioSession(), language, 'u');
  };
  beforeEach(() => resetLocalSpokenLanguage());

  it.each([...CATALOG_SPOKEN_LANGS])('%s is remembered when a recording goes to the built-in engine', (lang) => {
    expect(lastLocalSpokenLanguage()).toBeNull();
    record(lang);
    expect(lastLocalSpokenLanguage()).toBe(lang);
  });

  it('a region is dropped, and "any language" does not overwrite the last answer', () => {
    record('zh-CN');
    record('auto');
    expect(lastLocalSpokenLanguage()).toBe('zh');
  });

  it('building an engine is not speaking: the settings page\'s connection test does it for every row', () => {
    defaultEngineFactory('sherpa-local', { id: 'sherpa-local', language: 'fr', sample_rate: 16_000 });
    expect(lastLocalSpokenLanguage()).toBeNull();
  });

  it('other engines do not count: their languages need no local model', () => {
    record('fr', 'openai-whisper');
    expect(lastLocalSpokenLanguage()).toBeNull();
  });
});
