// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ⑧ (LANG-MATCH step 2)
//
// Loading an offline model takes seconds, so it is done before the first press
// where we can tell which model that press will need: the one for the language
// last spoken on this computer, and the one just downloaded or picked.
//
// Armed by index.ts, for the local service only. Unarmed (the relay, every test
// that does not ask for it) nothing is written and nothing is loaded.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SettingsRepo } from '../db/repos/settings.repo';
import { log } from '../log';
import { errorPlace } from '../obs/no-text';
import { warmLocalEngine } from './engines/sherpa-local';
import { STREAM_PREVIEW } from './engines/sherpa-stream-preview';
import { loadRoutings } from './engine-factory';
import { selectRoutingWithSource } from './engine-router';
import { onLocalSpokenLanguage, lastLocalSpokenLanguage } from './sherpa/last-spoken';
import { CATALOG_SPOKEN_LANGS } from './sherpa/model-catalog';
import { modelsRootPointerPath } from './sherpa/model-manifest';

const REMEMBER_FILE = 'stt-last-local-language.json';
const PREVIEW_NOTE_FILE = 'stt-preview-loading.json';
/** Somebody who has not used the built-in engine for this long gets no model
 *  loaded into memory at every start. */
const FORGET_AFTER_DAYS = 14;
const DAY_MS = 86_400_000;
/** After the port is up, so starting the app is not slower for it. */
const START_DELAY_MS = 3_000;
/** A finished download is still being closed when its hook runs. */
const INSTALLED_DELAY_MS = 1_000;

export interface LocalWarmupDeps {
  settings: SettingsRepo;
  userId: string;
  env?: NodeJS.ProcessEnv;
  /** Test seams; production loads the real engine at the real delays. */
  warm?: (language: string) => Promise<void>;
  startDelayMs?: number;
  installedDelayMs?: number;
  now?: () => number;
}

interface Armed { warmSoon(language: string | null, delayMs: number): void; installedDelayMs: number }
let armed: Armed | null = null;

function rememberPath(env: NodeJS.ProcessEnv): string {
  return join(dirname(modelsRootPointerPath(env)), REMEMBER_FILE);
}

/** The language of the last recording the built-in engine got, if recent. */
export function rememberedLocalLanguage(env: NodeJS.ProcessEnv, now: number): string | null {
  try {
    const { lang, day } = JSON.parse(readFileSync(rememberPath(env), 'utf8')) as { lang?: unknown; day?: unknown };
    if (typeof lang !== 'string' || !CATALOG_SPOKEN_LANGS.includes(lang) || typeof day !== 'string') return null;
    return now - Date.parse(day) <= FORGET_AFTER_DAYS * DAY_MS ? lang : null;
  } catch {
    return null; // never used, or unreadable: the first press loads the model
  }
}

function remember(lang: string, env: NodeJS.ProcessEnv, now: number): void {
  const p = rememberPath(env);
  try {
    const next = JSON.stringify({ lang, day: new Date(now).toISOString().slice(0, 10) });
    try { if (readFileSync(p, 'utf8') === next) return; } catch { /* first time */ }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(`${p}.tmp`, next);
    renameSync(`${p}.tmp`, p);
  } catch (err) {
    log.warn('stt warm-up: could not remember the language', { at: errorPlace(err) });
  }
}

/** Returns the disarm function. */
export function armLocalWarmup(deps: LocalWarmupDeps): () => void {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const warm = deps.warm ?? warmLocalEngine;
  const run = async (language: string): Promise<void> => {
    // Everything is inside the try: nobody awaits this, and in the computer's
    // local service an unhandled rejection ends the process (book 22 §6).
    try {
      // Asked at the moment of loading: the user may have moved this language
      // to another service since.
      const routed = selectRoutingWithSource(language, loadRoutings(deps.settings, deps.userId))?.routing.engine_id;
      if (routed !== 'sherpa-local') return;
      const startedAt = now();
      await warm(language);
      log.info('stt warm-up: model ready before the first press', { language, load_ms: now() - startedAt });
    } catch (err) {
      // Mostly "nothing downloaded for this language". The press itself says so
      // to the user; here nobody asked.
      log.info('stt warm-up: nothing loaded', { language, at: errorPlace(err) });
    }
  };
  const me: Armed = {
    installedDelayMs: deps.installedDelayMs ?? INSTALLED_DELAY_MS,
    warmSoon: (language, delayMs) => {
      const lang = language ?? lastLocalSpokenLanguage() ?? rememberedLocalLanguage(env, now());
      if (lang === null) return;
      setTimeout(() => {
        // Somebody was faster and speaks another language: that press loads its
        // own model, and ours would only push it out again.
        const spoken = lastLocalSpokenLanguage();
        if (language === null && spoken !== null && spoken !== lang) return;
        if (armed === me) void run(lang);
      }, delayMs).unref();
    },
  };
  armed = me;
  STREAM_PREVIEW.rememberUnfinishedLoads(join(dirname(rememberPath(env)), PREVIEW_NOTE_FILE));
  onLocalSpokenLanguage((lang) => remember(lang, env, now()));
  me.warmSoon(null, deps.startDelayMs ?? START_DELAY_MS);
  return () => {
    if (armed !== me) return;
    armed = null;
    STREAM_PREVIEW.rememberUnfinishedLoads(null);
    onLocalSpokenLanguage(null);
  };
}

/** A pack was installed or picked. `language` = the one it was chosen for; null
 *  (a preview pack) = the one spoken last. */
export function warmAfterInstall(language: string | null): void {
  armed?.warmSoon(language, armed.installedDelayMs);
}
