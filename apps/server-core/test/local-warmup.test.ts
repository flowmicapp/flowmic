// 06 §3.1 ⑦ (LANG-MATCH step 2): the model the next press will need is loaded
// before that press, and only where we have a reason to think there will be one.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsRepo } from '../src/db/repos/settings.repo';
import { STREAM_PREVIEW } from '../src/stt/engines/sherpa-stream-preview';
import { armLocalWarmup, rememberedLocalLanguage, warmAfterInstall } from '../src/stt/local-warmup';
import { noteLocalSpokenLanguage, resetLocalSpokenLanguage } from '../src/stt/sherpa/last-spoken';
import { modelsRootPointerPath } from '../src/stt/sherpa/model-manifest';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-28T12:00:00Z');
let env: NodeJS.ProcessEnv;
let file: string;
let warmed: string[];
let routings: { language: string; engine_id: string }[];
let disarm: (() => void) | null = null;
let databaseDown = false;
const settings = {
  read: (_u: string, key: string) => { if (databaseDown) throw new Error('database is locked'); return (key === 'stt.routings' ? { key, value: routings } : null); },
} as unknown as SettingsRepo;
const start = (now = NOW): void => {
  disarm = armLocalWarmup({
    settings, userId: 'u', env, now: () => now, startDelayMs: 1, installedDelayMs: 1,
    warm: async (l) => { warmed.push(l); if (l === 'ko') throw new Error('nothing downloaded'); },
  });
};
const later = (): Promise<void> => new Promise((r) => setTimeout(r, 40));
const wrote = (text: string): void => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'flowmic-warm-'));
  env = { APPDATA: dir, XDG_DATA_HOME: dir } as NodeJS.ProcessEnv;
  file = join(dirname(modelsRootPointerPath(env)), 'stt-last-local-language.json');
  warmed = [];
  routings = [{ language: '*', engine_id: 'sherpa-local' }];
  databaseDown = false;
  resetLocalSpokenLanguage();
});
afterEach(() => { disarm?.(); disarm = null; });

describe('at the start of the app', () => {
  it('🔴 a preview load that kills its process is noted beside it, and only while this service runs', () => {
    const noted = vi.spyOn(STREAM_PREVIEW, 'rememberUnfinishedLoads');
    start();
    expect(noted.mock.calls).toEqual([[join(dirname(file), 'stt-preview-loading.json')]]);
    disarm!();
    disarm = null;
    expect(noted).toHaveBeenLastCalledWith(null);
    noted.mockRestore();
  });

  it('loads for the language that was spoken last, also last week', async () => {
    start();
    noteLocalSpokenLanguage('de-DE');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ lang: 'de', day: '2026-12-28' });
    disarm!();
    resetLocalSpokenLanguage(); // the next start of the service
    start(NOW + 7 * DAY);
    await later();
    expect(warmed).toEqual(['de']);
  });

  it('leaves it when somebody already speaks another language', async () => {
    wrote(JSON.stringify({ lang: 'de', day: '2026-12-27' }));
    start();
    noteLocalSpokenLanguage('fr');
    await later();
    expect(warmed).toEqual([]);
  });

  it('loads nothing for somebody who never used it, or not for weeks', async () => {
    start();
    await later();
    expect(warmed).toEqual([]);
    disarm!();
    wrote(JSON.stringify({ lang: 'de', day: '2026-12-01' }));
    start();
    await later();
    expect(warmed).toEqual([]);
  });

  it('loads nothing when that language goes to another service now', async () => {
    wrote(JSON.stringify({ lang: 'de', day: '2026-12-27' }));
    routings = [{ language: 'de', engine_id: 'deepgram' }, { language: '*', engine_id: 'sherpa-local' }];
    start();
    await later();
    expect(warmed).toEqual([]);
    warmAfterInstall('fr'); // control
    await later();
    expect(warmed).toEqual(['fr']);
  });

  it('🔴 a database that cannot answer costs the warm-up, not the service: nothing is left unhandled', async () => {
    const lost: unknown[] = [];
    const note = (e: unknown): void => { lost.push(e); };
    process.on('unhandledRejection', note);
    try {
      databaseDown = true;
      start();
      warmAfterInstall('fr');
      await later();
      expect(lost).toEqual([]);
      expect(warmed).toEqual([]);
      databaseDown = false; // control: the same call loads as soon as it can ask
      warmAfterInstall('fr');
      await later();
      expect(warmed).toEqual(['fr']);
    } finally { process.off('unhandledRejection', note); }
  });

  it.each(['', '{', '{"lang":"xx","day":"2026-12-28"}', '{"lang":"de"}', '{"lang":"de","day":"soon"}'])('a file that says %j says nothing', (text) => {
    wrote(text);
    expect(rememberedLocalLanguage(env, NOW)).toBeNull();
  });
});

describe('after a download or a pick', () => {
  it('loads for the language it was chosen for; a preview pack, for the one spoken last', async () => {
    start();
    warmAfterInstall('ru');
    await later();
    noteLocalSpokenLanguage('zh');
    warmAfterInstall(null);
    await later();
    expect(warmed).toEqual(['ru', 'zh']);
  });

  it('a load that fails is nobody\'s error: the press says it', async () => {
    start();
    warmAfterInstall('ko');
    await later();
    warmAfterInstall('fr');
    await later();
    expect(warmed).toEqual(['ko', 'fr']);
  });

  it('does nothing when nobody armed it, which is the relay', async () => {
    warmAfterInstall('fr');
    noteLocalSpokenLanguage('fr');
    await later();
    expect(warmed).toEqual([]);
    expect(() => readFileSync(file)).toThrow();
  });
});
