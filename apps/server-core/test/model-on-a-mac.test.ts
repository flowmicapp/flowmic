// 06 §3.1 ⑪: the packs that do not work on a Mac. They are not offered, not
// suggested and not opened there; one that is on the disk already can be seen and
// deleted. Everywhere else nothing changes.
//
// The packs are the real catalogue's, with small files in place of the real ones.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STT_MODEL_DELETE_PATH, STT_MODEL_DOWNLOAD_PATH, STT_MODEL_STATUS_PATH, tryHandleSttModelRoutes,
} from '../src/http/stt-model-routes';
import {
  CATALOG_SPOKEN_LANGS, isPreviewModel, MODEL_CATALOG, SENSE_VOICE_MODEL_ID, worksHere, type CatalogModel,
} from '../src/stt/sherpa/model-catalog';
import { getModelController, resetSherpaModelControllers } from '../src/stt/sherpa/model-downloader';
import { MODEL_LANGUAGE_CHOICES, modelChoiceFor } from '../src/stt/sherpa/model-language-choice';
import { resolveModelDir } from '../src/stt/sherpa/model-manifest';
import {
  languageModelVerdicts, localEngineCanServe, recommendedModelId, resolveReadyModelForLanguage, resolveReadyPreviewForLanguage,
} from '../src/stt/sherpa/model-resolve';
import { assertSelectable, readModelSelection } from '../src/stt/sherpa/model-selection';
import { onPlatform } from './helpers/platform';

const ZIP_ZH = 'sherpa-onnx-zipformer-zh-en-2023-11-22';
const ZIP_EN = 'sherpa-onnx-zipformer-en-2023-06-26';
const X_ASR = 'sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03';
const X_ASR_LIVE = 'sherpa-onnx-x-asr-480ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05';
const RU_LIVE = 'sherpa-onnx-streaming-zipformer-small-ru-vosk-int8-2025-08-16';
const FR_LIVE = 'sherpa-onnx-streaming-zipformer-fr-2023-04-14';
const ULTRA = 'sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8';
const MOONSHINE = 'sherpa-onnx-moonshine-tiny-en-int8';
const NOT_ON_A_MAC = [
  ZIP_ZH, ZIP_EN, X_ASR, X_ASR_LIVE, RU_LIVE, FR_LIVE,
  'sherpa-onnx-zipformer-ja-reazonspeech-2024-08-01', 'sherpa-onnx-zipformer-korean-2024-06-24',
  'sherpa-onnx-zipformer-ru-int8-2025-04-20',
].sort();
const GB16 = 15_900;
const GB4 = 3_900;
const TEXT = Buffer.alloc(16);
const SMALL: readonly CatalogModel[] = MODEL_CATALOG.map((m) => ({
  ...m, files: [{ path: 'tokens.txt', size: 16, sha256: createHash('sha256').update(TEXT).digest('hex'), role: 'tokens' as const }],
}));

let env: NodeJS.ProcessEnv;
beforeEach(() => {
  resetSherpaModelControllers();
  const dir = mkdtempSync(join(tmpdir(), 'flowmic-mac-models-'));
  env = { APPDATA: dir, XDG_DATA_HOME: dir } as NodeJS.ProcessEnv;
});
function install(...ids: string[]): void {
  for (const id of ids) {
    const dir = resolveModelDir(id, env);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'tokens.txt'), TEXT);
  }
}
/** What 0.5.13 left behind: a pick on the disk, written before we knew. */
function pickedBefore(lang: string, id: string): void {
  const dir = join(env['XDG_DATA_HOME']!, 'FlowMic');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'stt-model-selection.json'), JSON.stringify({ selected_by_lang: { [lang]: id } }));
}
const seams = (memoryMb = GB16): Parameters<typeof languageModelVerdicts>[1] =>
  ({ catalog: SMALL, choices: MODEL_LANGUAGE_CHOICES, memoryMb });
const opens = async (lang: string): Promise<string | null> =>
  (await resolveReadyModelForLanguage(lang, env, seams()))?.row.model_id ?? null;

async function ask(method: string, url: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage;
  Object.assign(req, { method, url, headers: {}, socket: { remoteAddress: '127.0.0.1' } });
  return new Promise((done) => {
    let status = 0;
    const res = {
      statusCode: 0, setHeader() {}, once() { return res; },
      writeHead(code: number) { status = code; return res; },
      end(text?: string) { done({ status: status || res.statusCode, body: text ? JSON.parse(text) as Record<string, unknown> : {} }); },
    } as unknown as ServerResponse;
    tryHandleSttModelRoutes(req, res, {
      env, busyController: () => null,
      controllerFor: (row) => getModelController(SMALL.find((m) => m.model_id === row.model_id)!, env),
    });
  });
}
const listed = (body: Record<string, unknown>, field: 'catalog' | 'models'): string[] =>
  (body[field] as { model_id: string }[]).map((m) => m.model_id);

describe('on a Mac', () => {
  onPlatform('darwin');

  it('exactly these packs are out', () => {
    expect(MODEL_CATALOG.filter((m) => !worksHere(m)).map((m) => m.model_id).sort()).toEqual(NOT_ON_A_MAC);
  });

  it.each([
    ['zh', SENSE_VOICE_MODEL_ID, SENSE_VOICE_MODEL_ID],
    ['ja', SENSE_VOICE_MODEL_ID, SENSE_VOICE_MODEL_ID],
    ['ko', SENSE_VOICE_MODEL_ID, SENSE_VOICE_MODEL_ID],
    ['en', ULTRA, SENSE_VOICE_MODEL_ID],
  ])('%s: suggests %s, with 4 GB %s', (lang, big, small) => {
    expect(recommendedModelId(lang, { memoryMb: GB16 })).toBe(big);
    expect(recommendedModelId(lang, { memoryMb: GB4 })).toBe(small);
  });

  it('every language still has a suggestion that works, and the others keep theirs', () => {
    for (const lang of CATALOG_SPOKEN_LANGS) {
      const id = recommendedModelId(lang, { memoryMb: GB16 });
      expect(NOT_ON_A_MAC, lang).not.toContain(id);
      expect(id, lang).not.toBeNull();
      if (lang !== 'zh') expect(id, lang).toBe(modelChoiceFor(lang, 'desktop')!.final);
    }
  });

  it('no separate preview pack opens, whatever is on the disk', async () => {
    install(X_ASR_LIVE, RU_LIVE, FR_LIVE);
    const preview = async (lang: string): Promise<string | null> =>
      (await resolveReadyPreviewForLanguage(lang, env, seams()))?.row.model_id ?? null;
    for (const lang of CATALOG_SPOKEN_LANGS) expect(await preview(lang), lang).toBeNull();
  });

  it.each([['zh', ZIP_ZH], ['en', ZIP_EN], ['zh', X_ASR]])('%s: %s is the only one here, so none opens, and SenseVoice or better is suggested', async (lang, id) => {
    install(id);
    pickedBefore(lang, id);
    expect(await opens(lang)).toBeNull();
    expect(await opens('auto'), 'nor when no language is named').toBeNull();
    expect((await languageModelVerdicts(env, seams()))[lang]).toEqual({
      recommended: lang === 'zh' ? SENSE_VOICE_MODEL_ID : ULTRA, opens: null, worth_replacing: false,
    });
  });

  it.each([
    ['zh', ZIP_ZH, SENSE_VOICE_MODEL_ID],
    ['zh', X_ASR, SENSE_VOICE_MODEL_ID],
    ['en', ZIP_EN, MOONSHINE],
  ])('%s: the saved pick is %s; a working pack that is here (%s) is used without asking', async (lang, id, working) => {
    install(id, working);
    pickedBefore(lang, id);
    expect(readModelSelection(env)).toEqual({});
    expect(await opens(lang)).toBe(working);
  });

  it('nobody can pick one', () => {
    expect(() => assertSelectable('zh', ZIP_ZH)).toThrow(/does not work/);
    expect(() => assertSelectable('zh', SENSE_VOICE_MODEL_ID)).not.toThrow();
    expect(localEngineCanServe('zh', env, { selection: {} })).toBe(true);
  });

  it('the list leaves them out, and shows the one that is on the disk so that it can be deleted', async () => {
    expect(listed((await ask('GET', STT_MODEL_STATUS_PATH)).body, 'catalog').filter((id) => NOT_ON_A_MAC.includes(id))).toEqual([]);
    install(ZIP_ZH);
    pickedBefore('zh', ZIP_ZH);
    const { body } = await ask('GET', STT_MODEL_STATUS_PATH);
    for (const field of ['catalog', 'models'] as const) {
      expect(listed(body, field).filter((id) => NOT_ON_A_MAC.includes(id)), field).toEqual([ZIP_ZH]);
    }
    const row = (id: string): unknown => (body['catalog'] as { model_id: string }[]).find((m) => m.model_id === id);
    expect(row(ZIP_ZH)).toMatchObject({ works_here: false });
    expect(row(SENSE_VOICE_MODEL_ID)).toMatchObject({ works_here: true });
    expect(body['in_use_model_ids']).toEqual([]);
    const gone = await ask('POST', STT_MODEL_DELETE_PATH, { model_id: ZIP_ZH });
    expect(gone.status).toBe(200);
    expect(existsSync(resolveModelDir(ZIP_ZH, env))).toBe(false);
    expect(listed(gone.body, 'catalog')).not.toContain(ZIP_ZH);
  });

  it('a download of one is refused and nothing starts', async () => {
    const start = vi.spyOn(getModelController(SMALL.find((m) => m.model_id === X_ASR)!, env), 'start');
    const out = await ask('POST', STT_MODEL_DOWNLOAD_PATH, { model_id: X_ASR, lang: 'zh', recommended: true });
    expect([out.status, out.body['error']]).toEqual([404, 'MODEL_UNKNOWN']);
    expect(start).not.toHaveBeenCalled();
  });
});

describe.each(['linux', 'win32'] as const)('on %s nothing changes', (platform) => {
  onPlatform(platform);

  it('every pack is listed, suggested and opened as before', async () => {
    expect(MODEL_CATALOG.filter((m) => !worksHere(m))).toEqual([]);
    for (const lang of CATALOG_SPOKEN_LANGS) {
      expect(recommendedModelId(lang, { memoryMb: GB16 }), lang).toBe(modelChoiceFor(lang, 'desktop')!.final);
    }
    install(ZIP_ZH, X_ASR_LIVE);
    pickedBefore('zh', ZIP_ZH);
    expect(await opens('zh')).toBe(ZIP_ZH);
    expect((await resolveReadyPreviewForLanguage('zh', env, seams()))?.row.model_id).toBe(X_ASR_LIVE);
    expect(listed((await ask('GET', STT_MODEL_STATUS_PATH)).body, 'catalog')).toEqual(MODEL_CATALOG.map((m) => m.model_id));
    expect(MODEL_CATALOG.some(isPreviewModel), 'control').toBe(true);
  });
});
