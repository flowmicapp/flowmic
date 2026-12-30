// The store behind the built-in-model card: what it does with an answer, and —
// the half that matters — what it does with a NON-answer.
//
// SPEC-REF: docs/strategy/2026-08-19-local-model-onboarding-design.md §4;
//   docs/archive/strategy/2026-08-22-per-language-stt-model-catalog-task.md (LM-CAT):
//   the wire body is now the full per-language catalog status (legacy snapshot
//   at top level, plus catalog/models/selected_by_lang/spoken_langs/models_root/
//   busy_model_id), actions name a pack ({model_id, lang}), and the folder is
//   movable (POST /api/stt/model/root).
//
// 🔴 THE ASSERTIONS THAT EARN THIS FILE are the ones about failure. Every one of
// them is a shape this repo has shipped before: a read that failed being folded
// into a healthy default (「不知道」 rendered as 「没有」), a button that did
// nothing and said nothing, and a verdict about the whole service being drawn
// from one refused request.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn(), listen: vi.fn() }));

import {
  MODEL_CANCEL_PATH,
  MODEL_DELETE_PATH,
  MODEL_DOWNLOAD_PATH,
  MODEL_ROOT_PATH,
  MODEL_STATUS_PATH,
  POLL_FAST_MS,
  POLL_IDLE_MS,
  applyModelsRoot,
  cancelModelDownload,
  deleteModel,
  dismissModelNotice,
  modelStore,
  onSidecarPhaseForModel,
  recheckModel,
  refreshModelStatus,
  resetModelStoreForTest,
  resetModelsRoot,
  startModelDownload,
  startModelPolling,
  type ModelTransport,
} from './model-client';
import { withVerdicts } from './model-verdict-test-support';

const BASE = 'http://127.0.0.1:34567';
/** The pack every single-pack fixture is about. */
const PACK = 'm';

interface Call { url: string; method: string; headers?: unknown; body?: unknown }

function transport(reply: (url: string) => unknown, calls: Call[] = []): ModelTransport & { calls: Call[] } {
  return {
    calls,
    baseUrl: async () => BASE,
    fetch: (async (url: string, init?: { method?: string; headers?: unknown; body?: unknown }) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET', headers: init?.headers, body: init?.body });
      const body = reply(String(url));
      if (body instanceof Error) throw body;
      return { status: 200, json: async () => body } as unknown as Response;
    }) as unknown as typeof globalThis.fetch,
  };
}

/** One five-state disk snapshot, wire-shaped (the legacy top-level fields and
 *  every `models[]` entry share this exact shape). */
function snap(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    state: 'downloading',
    model_id: PACK,
    dir: 'C:\\models',
    bytes_done: 100,
    bytes_total: 1000,
    files_done: 0,
    files_total: 2,
    current_file: 'model.int8.onnx',
    source: 'hf',
    resumed_from_bytes: 0,
    rate_bytes_per_sec: 500,
    // NR-7: measured occupancy. Defaults to the declared total so a fixture
    // that says nothing about it reads as a pack whose files are all there.
    disk_bytes: 1000,
    error: null,
    ...over,
  };
}

/** One catalog row (facts about the PACK, not about this machine's disk). */
function catEntry(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model_id: id,
    spoken: ['en'],
    tier: 'recommended',
    loader: 'sense-voice',
    license_class: 'osi',
    license: 'Apache-2.0',
    attribution: 'fixture attribution',
    streaming: 'quasi',
    bytes_total: 1000,
    ...over,
  };
}

/**
 * The full LM-CAT status body from partial overrides, mirroring
 * apps/server-core/src/http/stt-model-routes.ts fullStatusBody: the legacy
 * snapshot spread at TOP LEVEL, plus the catalog surface. `legacyOver` edits
 * the one-pack snapshot (which doubles as models[0]); `topOver` edits the
 * catalog-level fields. `busy_model_id` follows the snapshot's state by
 * default, because that is the invariant the real server keeps (a download
 * in flight IS the busy pack).
 */
function body(
  legacyOver: Record<string, unknown> = {},
  topOver: Record<string, unknown> = {},
): Record<string, unknown> {
  const legacy = snap(legacyOver);
  return withVerdicts({
    ...legacy,
    catalog: [catEntry(PACK)],
    models: [legacy],
    selected_by_lang: {},
    spoken_langs: ['en', 'zh', 'fr', 'es', 'de', 'ja', 'ko', 'ru'],
    models_root: { dir: 'C:\\models', default_dir: 'C:\\models', configured: false },
    busy_model_id: legacy.state === 'downloading' ? legacy.model_id : null,
    in_use_model_ids: [],
    ...topOver,
  });
}

describe('model status reads', () => {
  beforeEach(() => resetModelStoreForTest());

  it('adopts a status and says the read landed — and the legacy snapshot is DERIVED, never separate', async () => {
    const t = transport(() => body({ state: 'absent' }));
    await refreshModelStatus(t);
    expect(modelStore.reach).toBe('ok');
    expect(modelStore.status?.catalog).toHaveLength(1);
    expect(modelStore.snapshot?.state).toBe('absent');
    // 一个值只回答一个问题: `snapshot` is `status.legacy` and nothing else, so
    // the card's world and the notice's fallback cannot disagree.
    expect(modelStore.snapshot).toBe(modelStore.status?.legacy);
    expect(t.calls).toEqual([{ url: `${BASE}${MODEL_STATUS_PATH}`, method: 'GET' }]);
  });

  it('🔴 a failed poll does NOT blank a download that is in progress', async () => {
    await refreshModelStatus(transport(() => body({ bytes_done: 600 })));
    expect(modelStore.snapshot?.bytes_done).toBe(600);

    await refreshModelStatus(transport(() => new Error('ECONNREFUSED')));
    // The reading is kept and LABELLED stale by `reach`. Dropping it would make
    // the product forget a 60 %-complete download because one loopback GET
    // missed — and the download is almost certainly still running.
    expect(modelStore.reach).toBe('unreachable');
    expect(modelStore.snapshot?.bytes_done).toBe(600);
    expect(modelStore.status).not.toBeNull();
  });

  it('🔴 a body it does not recognise is 「answered badly」 — an answer arrived, we could not use it', async () => {
    // A 404 page, a proxy, an older sidecar — all ANSWERS. Printing 「did not
    // answer」 for them was the owner's 2026-08-20 report: the sentence was
    // false, and the reader was told to wait for something that had already
    // spoken.
    await refreshModelStatus(transport(() => ({ state: 'verifying', bytes_done: 1 })));
    expect(modelStore.reach).toBe('answered_unusable');
    expect(modelStore.reachReason).toContain('unexpected model response');
    expect(modelStore.snapshot).toBeNull();
  });

  it('🔴 a pre-LM-CAT body (legacy snapshot only, no catalog) is 「answered badly」 too', async () => {
    // The version-mismatch case in the flesh: an older sidecar answers with the
    // single-model shape. That is an ANSWER we cannot render a catalog from —
    // the store must not half-adopt it (a card showing packs from one build and
    // a snapshot from another would be two servers' truths on one screen).
    await refreshModelStatus(transport(() => snap({ state: 'ready' })));
    expect(modelStore.reach).toBe('answered_unusable');
    expect(modelStore.status).toBeNull();
    expect(modelStore.snapshot).toBeNull();
  });

  it('🔴 no endpoint yet ⇒ still 「connecting」, never a failure face', async () => {
    // The cold-start seconds: the window is up in milliseconds, the sidecar
    // publishes its endpoint seconds later. Nothing was ASKED, so nothing may
    // claim 「it did not answer」 — this exact collapse is what made every
    // healthy launch open on an orange warning.
    const calls: Call[] = [];
    const t: ModelTransport = {
      baseUrl: async () => null,
      fetch: (async () => { calls.push({ url: 'x', method: 'x' }); throw new Error('unreachable'); }) as never,
    };
    await refreshModelStatus(t);
    expect(calls).toEqual([]);
    expect(modelStore.reach).toBe('unknown');
    expect(modelStore.reachReason).toBeNull();
  });

  it('a service we HAD reached disappearing is real news — that one is unreachable', async () => {
    await refreshModelStatus(transport(() => body({ state: 'downloading' })));
    expect(modelStore.reach).toBe('ok');
    const gone: ModelTransport = { baseUrl: async () => null };
    await refreshModelStatus(gone);
    expect(modelStore.reach).toBe('unreachable');
    // The reading it had is kept (the stale rule), only the reach moved.
    expect(modelStore.snapshot?.state).toBe('downloading');
  });

  it('a read landing again clears the failure reason', async () => {
    await refreshModelStatus(transport(() => new Error('ECONNREFUSED')));
    expect(modelStore.reachReason).toContain('ECONNREFUSED');
    await refreshModelStatus(transport(() => body({ state: 'ready' })));
    expect(modelStore.reach).toBe('ok');
    expect(modelStore.reachReason).toBeNull();
  });

  it('🔴 a successful ACTION clears the stale failure reason too — the fold must not quote a failure that is over', async () => {
    // 2026-08-20 no-download review: only the poll's success path cleared the
    // reason, so 「poll missed once, then the user pressed download and it
    // worked」 left the dead failure text in the technical fold indefinitely —
    // a healthy card carrying its own obituary.
    await refreshModelStatus(transport(() => new Error('ECONNREFUSED')));
    expect(modelStore.reachReason).toContain('ECONNREFUSED');
    await startModelDownload(PACK, undefined, transport(() => body({ state: 'downloading' })));
    expect(modelStore.reach).toBe('ok');
    expect(modelStore.reachReason).toBeNull();
  });

  it('🔴 「check the files again」 asks WITH verify=1 — the button does what its label says', async () => {
    // The server answers the plain poll from a (size, mtime) memo; `?verify=1`
    // is the route it built precisely for this button, so it re-hashes every
    // file. Until 2026-08-20 nothing passed it, and the button could say
    // 「checked」 without checking — for exactly the corruption the memo cannot
    // see (same length, same mtime, different bytes).
    const t = transport(() => body({ state: 'ready' }));
    await recheckModel(t);
    expect(t.calls.map((c) => c.url)).toEqual([`${BASE}${MODEL_STATUS_PATH}?verify=1`]);
    expect(modelStore.busy).toBe('');
  });

  it('a recheck can be narrowed to one pack (LM-CAT) — the model_id rides the query', async () => {
    // Re-hashing eight packs to answer a question about one is the 10-second
    // cadence problem again, one press at a time.
    const t = transport(() => body({ state: 'ready' }));
    await recheckModel(t, PACK);
    expect(t.calls.map((c) => c.url)).toEqual([`${BASE}${MODEL_STATUS_PATH}?verify=1&model_id=${PACK}`]);
  });

  it('the plain poll does NOT verify — a 10-second cadence of full re-hashes would be pure heat', async () => {
    const t = transport(() => body({ state: 'ready' }));
    await refreshModelStatus(t);
    expect(t.calls.map((c) => c.url)).toEqual([`${BASE}${MODEL_STATUS_PATH}`]);
  });

  it('🔴 waits as long as a slow first answer takes, and only asks once meanwhile', async () => {
    const limits: number[] = [];
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => { limits.push(ms); return new AbortController().signal; });
    try {
      const calls: string[] = [];
      let answer!: (r: unknown) => void;
      const t: ModelTransport = {
        baseUrl: async () => BASE,
        fetch: ((url: string) => { calls.push(String(url)); return new Promise((r) => { answer = r; }); }) as unknown as typeof globalThis.fetch,
      };
      const asks = [refreshModelStatus(t), refreshModelStatus(t), refreshModelStatus(t)];
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      // The first answer of a service that reads 2 GB of packs took over 20 s.
      expect(limits.every((ms) => ms >= 60_000), String(limits)).toBe(true);
      expect(modelStore.reach).toBe('unknown'); // 「starting up」, not 「does not answer」
      answer({ status: 200, json: async () => body({ state: 'ready' }) });
      await Promise.all(asks);
      expect([modelStore.reach, calls.length]).toEqual(['ok', 1]);
      await refreshModelStatus(transport(() => body({ state: 'absent' }))); // and the next one asks again
      expect(modelStore.snapshot?.state).toBe('absent');
    } finally {
      spy.mockRestore();
    }
  });

  it('a service that came back is asked itself, not awaited through the old question', async () => {
    const never: ModelTransport = { baseUrl: async () => BASE, fetch: (() => new Promise(() => {})) as unknown as typeof globalThis.fetch };
    void refreshModelStatus(never);
    const t = transport(() => body({ state: 'ready' }));
    onSidecarPhaseForModel('healthy', t);
    await vi.waitFor(() => expect(modelStore.reach).toBe('ok'));
    expect(t.calls).toHaveLength(1);
  });

  it('🔴 every request is a SIMPLE one — no header may sneak a CORS preflight back in', async () => {
    // The 2026-08-20 live failure: a content-type header on this GET made the
    // browser preflight it, the sidecar answered the OPTIONS with 405, and
    // every real install read 「Failed to fetch」 while the server sat healthy
    // — invisible here because this fake fetch enforces no CORS. So the pin
    // is on the REQUEST SHAPE, the one part of the browser contract a fake
    // can see: no custom headers, on the GET or on any of the POSTs — the
    // POST body is a plain JSON STRING (sent as text/plain), never a shape
    // that would set a content type of its own.
    const t = transport(() => body({ state: 'absent' }));
    await refreshModelStatus(t);
    await startModelDownload(PACK, 'en', t);
    await cancelModelDownload(PACK, t);
    await applyModelsRoot('D:\\FlowMicPacks', t);
    for (const c of t.calls) {
      expect(c.headers, `${c.method} ${c.url} carries headers that would trigger a preflight`).toBeUndefined();
      if (c.method === 'POST') {
        expect(typeof c.body, `${c.url}'s POST body must be a JSON string`).toBe('string');
      }
    }
    expect(t.calls).toHaveLength(4);
  });

  it('the sidecar-ready edge asks immediately; other phases do not', async () => {
    // The wake that turns 「connecting」 into a real answer the moment the
    // service is up, instead of waiting out the 10 s idle interval.
    const t = transport(() => body({ state: 'absent' }));
    onSidecarPhaseForModel('starting', t);
    onSidecarPhaseForModel(null, t);
    await Promise.resolve();
    expect(t.calls).toEqual([]);
    onSidecarPhaseForModel('healthy', t);
    await vi.waitFor(() => expect(modelStore.reach).toBe('ok'));
  });

  // E5 (2026-09-02) — before this, `onSidecarPhaseForModel` threw the phase away
  // the instant it decided whether to wake the poller, so LocalModelCard.vue had
  // no way to distinguish "the sidecar has not answered yet" (quiet, self-
  // resolving) from "the sidecar's own supervisor already gave up" (never
  // resolves on its own). Every one of these fails on the pre-fix body (it never
  // wrote `modelStore.sidecarPhase` at all, so it stayed `null` forever).
  it('records the sidecar phase even when it is not a wake phase', () => {
    const t = transport(() => body({ state: 'absent' }));
    expect(modelStore.sidecarPhase).toBeNull();
    onSidecarPhaseForModel('failed', t);
    expect(modelStore.sidecarPhase).toBe('failed');
    onSidecarPhaseForModel('starting', t);
    expect(modelStore.sidecarPhase).toBe('starting'); // a later push still overwrites it
  });

  it('a failed phase with a detail becomes the technical-fold reachReason', () => {
    const t = transport(() => body({ state: 'absent' }));
    onSidecarPhaseForModel('failed', t, 'port 34567 already in use');
    expect(modelStore.sidecarPhase).toBe('failed');
    expect(modelStore.reachReason).toBe('port 34567 already in use');
  });

  it('a failed phase with NO detail does not fabricate a reason', () => {
    const t = transport(() => body({ state: 'absent' }));
    modelStore.reachReason = 'previous reason';
    onSidecarPhaseForModel('failed', t, null);
    expect(modelStore.reachReason).toBe('previous reason'); // left alone, not blanked
  });

  it('a failed phase still does not wake the poller (it is terminal, not a re-ask signal)', async () => {
    const t = transport(() => body({ state: 'absent' }));
    onSidecarPhaseForModel('failed', t);
    await Promise.resolve();
    expect(t.calls).toEqual([]);
  });
});

describe('the actions', () => {
  beforeEach(() => resetModelStoreForTest());

  it('POSTs the download NAMING the pack and the language, and renders the answer', async () => {
    // LM-CAT §6-1: pressing a pack's button under a language is also the
    // selection — the {lang} in the body is what records it.
    const t = transport(() => body({ state: 'downloading', bytes_done: 5 }));
    await startModelDownload(PACK, 'en', t);
    expect(t.calls.map((c) => ({ url: c.url, method: c.method })))
      .toEqual([{ url: `${BASE}${MODEL_DOWNLOAD_PATH}`, method: 'POST' }]);
    expect(JSON.parse(String(t.calls[0]?.body))).toEqual({ model_id: PACK, lang: 'en' });
    expect(modelStore.snapshot?.state).toBe('downloading');
    expect(modelStore.actionError).toBeNull();
  });

  it('a download with no language names only the pack — it must not invent a selection', async () => {
    const t = transport(() => body({ state: 'downloading' }));
    await startModelDownload(PACK, undefined, t);
    expect(JSON.parse(String(t.calls[0]?.body))).toEqual({ model_id: PACK });
  });

  it('POSTs the cancel, naming the pack', async () => {
    const t = transport(() => body({ state: 'partial' }));
    await cancelModelDownload(PACK, t);
    expect(t.calls.map((c) => ({ url: c.url, method: c.method })))
      .toEqual([{ url: `${BASE}${MODEL_CANCEL_PATH}`, method: 'POST' }]);
    expect(JSON.parse(String(t.calls[0]?.body))).toEqual({ model_id: PACK });
    expect(modelStore.snapshot?.state).toBe('partial');
  });

  it('the folder move POSTs the dir, and the reset POSTs {reset:true} (owner 2026-08-22)', async () => {
    const t = transport(() => body({ state: 'absent' }));
    await applyModelsRoot('D:\\FlowMicPacks', t);
    await resetModelsRoot(t);
    expect(t.calls.map((c) => ({ url: c.url, method: c.method }))).toEqual([
      { url: `${BASE}${MODEL_ROOT_PATH}`, method: 'POST' },
      { url: `${BASE}${MODEL_ROOT_PATH}`, method: 'POST' },
    ]);
    expect(JSON.parse(String(t.calls[0]?.body))).toEqual({ dir: 'D:\\FlowMicPacks' });
    expect(JSON.parse(String(t.calls[1]?.body))).toEqual({ reset: true });
    expect(modelStore.reach).toBe('ok');
  });

  it('NR-7: the delete POSTs the pack id, and the ANSWER is what refreshes the card', async () => {
    // The whole 「no restart」 requirement lives in this one assertion pair: the
    // response to the delete IS the new status, adopted here, so the row the
    // user just emptied re-renders from the same round trip rather than from
    // some later poll. A delete that answered `{ok:true}` and left the card to
    // find out on its own would keep the freed size on screen for up to ten
    // seconds — long enough to read as 「it did not work」.
    await refreshModelStatus(transport(() => body({ state: 'ready', disk_bytes: 4096 })));
    expect(modelStore.status?.models[0]?.disk_bytes).toBe(4096);

    const t = transport(() => body({ state: 'absent', bytes_done: 0, disk_bytes: 0 }));
    await deleteModel(PACK, t);
    expect(t.calls.map((c) => ({ url: c.url, method: c.method })))
      .toEqual([{ url: `${BASE}${MODEL_DELETE_PATH}`, method: 'POST' }]);
    expect(JSON.parse(String(t.calls[0]?.body))).toEqual({ model_id: PACK });
    expect(modelStore.status?.models[0]?.disk_bytes).toBe(0);
    expect(modelStore.status?.models[0]?.state).toBe('absent');
    expect(modelStore.actionError).toBeNull();
    expect(modelStore.busy).toBe('');
  });

  it('🔴 NR-49b: the delete answer says WHICH languages it emptied, and the store keeps them', async () => {
    // The wire fact this rides on: one delete can empty several pairings, and
    // the body the card adopts only shows the selection AFTER the clear — the
    // emptied languages are the keys that are no longer in it, which is not a
    // difference one body can express. So the server names them and this is
    // where they are picked up.
    const t = transport(() => ({
      ...body({ state: 'absent', disk_bytes: 0 }),
      deleted_model_id: PACK,
      freed_bytes: 4096,
      cleared_langs: ['zh', 'ja'],
    }));
    await deleteModel(PACK, t);
    expect(modelStore.clearedLangs).toEqual(['zh', 'ja']);
  });

  it('🔴 NR-49b: a delete that cleared nothing leaves no report behind', async () => {
    const t = transport(() => ({ ...body({ state: 'absent' }), cleared_langs: [] }));
    await deleteModel(PACK, t);
    expect(modelStore.clearedLangs).toEqual([]);
  });

  it('🔴 NR-49b: the report belongs to the LAST press — the next press drops it', async () => {
    // Otherwise a sentence naming two languages sits under the result of a
    // different action, and the reader has no way to tell which press it is
    // about. Same lifetime as `actionError`, for the same reason.
    await deleteModel(PACK, transport(() => ({
      ...body({ state: 'absent' }), cleared_langs: ['zh'],
    })));
    expect(modelStore.clearedLangs).toEqual(['zh']);
    await startModelDownload(PACK, undefined, transport(() => body({ state: 'downloading' })));
    expect(modelStore.clearedLangs).toEqual([]);
  });

  it('🔴 NR-49b: a POLL never touches the report', async () => {
    // It is the result of something the user did. A poll landing a second
    // later must not erase the only sentence that says what the press did —
    // and a poll body carries no `cleared_langs` at all, so a reader that took
    // it from every adopted body would blank it on the next tick.
    await deleteModel(PACK, transport(() => ({
      ...body({ state: 'absent' }), cleared_langs: ['zh', 'ja'],
    })));
    await refreshModelStatus(transport(() => body({ state: 'absent' })));
    expect(modelStore.clearedLangs).toEqual(['zh', 'ja']);
  });

  it('NR-49b: a body without the field is read as 「nothing cleared」, not as a crash', async () => {
    // An older sidecar (the routes ship in the desktop bundle, but a user can
    // be running a sidecar this build did not install). No repair, no guess:
    // the absent field renders no sentence at all.
    const t = transport(() => body({ state: 'absent' }));
    await deleteModel(PACK, t);
    expect(modelStore.clearedLangs).toEqual([]);
  });

  it('NR-7: a refused delete reports the server reason and changes nothing on screen', async () => {
    await refreshModelStatus(transport(() => body({ state: 'ready', disk_bytes: 4096 })));
    const before = modelStore.status;
    await deleteModel(PACK, transport(() => ({
      ok: false, error: 'MODEL_IN_USE', in_use_reason: 'would_open',
      message: "'x' is the model that would open for a language in use",
    })));
    expect(modelStore.actionError).toContain('MODEL_IN_USE');
    // The pack is still there: a refused delete must not blank the row it
    // refused to delete.
    expect(modelStore.status).toBe(before);
    expect(modelStore.status?.models[0]?.disk_bytes).toBe(4096);
    expect(modelStore.reach).toBe('ok');
  });

  /** The press goes wrong as `press` says; a status read answers `reads` (last one repeats). */
  function rough(press: { error: unknown } | { status: number; body: unknown }, reads: unknown[]): ModelTransport & { calls: Call[] } {
    const calls: Call[] = [];
    let n = 0;
    return {
      calls,
      baseUrl: async () => BASE,
      fetch: (async (url: string, init?: { method?: string }) => {
        calls.push({ url: String(url), method: init?.method ?? 'GET' });
        if (init?.method === 'POST') {
          if ('error' in press) throw press.error;
          return { status: press.status, json: async () => press.body } as unknown as Response;
        }
        const answer = reads[Math.min(n, reads.length - 1)];
        n += 1;
        if (answer instanceof Error) throw answer;
        return { status: 200, json: async () => answer } as unknown as Response;
      }) as unknown as typeof globalThis.fetch,
    };
  }
  const timedOut = { error: new DOMException('signal timed out', 'TimeoutError') };

  it('🔴 no answer in time is not 「no」: the status is asked again, and it says the download runs', async () => {
    await refreshModelStatus(transport(() => body({ state: 'absent', bytes_done: 0 })));
    const t = rough(timedOut, [body({ state: 'downloading', bytes_done: 7 })]);
    await startModelDownload(PACK, 'en', t);
    expect(t.calls.map((c) => c.method)).toEqual(['POST', 'GET']);
    expect(modelStore.snapshot?.state).toBe('downloading');
    expect([modelStore.nothingHappened, modelStore.actionError]).toEqual([false, null]);
  });

  it('🔴 no answer in time and nothing to see yet: still never 「nothing was started」', async () => {
    await refreshModelStatus(transport(() => body({ state: 'absent' })));
    await startModelDownload(PACK, 'en', rough(timedOut, [body({ state: 'absent' })]));
    expect(modelStore.nothingHappened).toBe(false);
    expect(modelStore.actionError).toContain('timed out'); // the fold has the reason
    expect(modelStore.reach).toBe('ok');
  });

  it('the connection broke and the status shows no change: that one IS said', async () => {
    await refreshModelStatus(transport(() => body({ state: 'absent' })));
    await startModelDownload(PACK, 'en', rough({ error: new TypeError('Failed to fetch') }, [body({ state: 'absent' })]));
    expect([modelStore.nothingHappened, modelStore.actionError]).toEqual([true, 'Failed to fetch']);
    expect(modelStore.reach).toBe('ok');
  });

  it('the connection broke and the service is gone: that is what is said, and no claim about the press', async () => {
    await refreshModelStatus(transport(() => body({ state: 'absent' })));
    await startModelDownload(PACK, 'en', rough({ error: new TypeError('Failed to fetch') }, [new TypeError('Failed to fetch')]));
    expect([modelStore.nothingHappened, modelStore.reach]).toEqual([false, 'unreachable']);
    expect(modelStore.busy).toBe('');
  });

  it('🔴 a delete that broke halfway is not 「nothing was started」, and keeps its reason', async () => {
    await refreshModelStatus(transport(() => body({ state: 'ready', disk_bytes: 4096 })));
    const broke = { status: 500, body: { ok: false, error: 'MODEL_DELETE_FAILED', message: 'EBUSY' } };
    await deleteModel(PACK, rough(broke, [body({ state: 'partial', disk_bytes: 96 })]));
    expect([modelStore.nothingHappened, modelStore.actionError]).toEqual([false, 'MODEL_DELETE_FAILED: EBUSY']);
    expect(modelStore.snapshot?.state).toBe('partial');
    // Control: broke before the first file, so the same answer IS nothing.
    await deleteModel(PACK, rough(broke, [body({ state: 'partial', disk_bytes: 96 })]));
    expect(modelStore.nothingHappened).toBe(true);
  });

  it('🔴 an answer to a question from before the press does not undo what the press changed', async () => {
    let answerOld!: (r: unknown) => void;
    const slow: ModelTransport = {
      baseUrl: async () => BASE,
      fetch: (() => new Promise((r) => { answerOld = r; })) as unknown as typeof globalThis.fetch,
    };
    const old = refreshModelStatus(slow);
    await Promise.resolve();
    await startModelDownload(PACK, 'en', transport(() => body({ state: 'downloading', bytes_done: 5 })));
    answerOld({ status: 200, json: async () => body({ state: 'absent' }) });
    await old;
    expect(modelStore.snapshot?.state).toBe('downloading');
  });

  it('🔴 a NAMED refusal ({ok:false,error,message}) lands in actionError with both halves, reach untouched', async () => {
    // The server saying no is the healthiest possible answer — a 409 while
    // another pack downloads, a 400 on a bad folder. The card shows the
    // reason; the reach verdict belongs to the poll alone.
    await refreshModelStatus(transport(() => body({ state: 'absent' })));
    const before = modelStore.status;

    await applyModelsRoot('D:\\x', transport(() => ({
      ok: false, error: 'MODEL_ROOT_BUSY', message: 'a download is running',
    })));
    expect(modelStore.actionError).toContain('MODEL_ROOT_BUSY');
    expect(modelStore.actionError).toContain('a download is running');
    expect(modelStore.nothingHappened).toBe(true);
    expect(modelStore.reach).toBe('ok');
    // The refusal carries no status, so the one we had stays — a said-no must
    // not blank the screen either.
    expect(modelStore.status).toBe(before);
    expect(modelStore.busy).toBe('');
  });
});

describe('the rate history', () => {
  beforeEach(() => resetModelStoreForTest());

  it('accumulates while the download runs and is dropped when it stops', async () => {
    const t = transport(() => body({ rate_bytes_per_sec: 500 }));
    await refreshModelStatus(t);
    await refreshModelStatus(t);
    expect(modelStore.rateSamples).toEqual([500, 500]);

    // 🔴 Cleared on ANY non-downloading state: a download resumed ten minutes
    // later must measure the link it has NOW. Carrying the old readings over is
    // how an ETA ends up computed from a network that no longer exists.
    await refreshModelStatus(transport(() => body({ state: 'partial' })));
    expect(modelStore.rateSamples).toEqual([]);
  });

  it('🔴 the history is per PACK — a different download starting must not inherit another link\'s readings', async () => {
    // LM-CAT: the busy pack can change without the store ever seeing a
    // non-downloading gap (cancel a, start b, one poll apart). An ETA for b
    // computed from a's samples is the stale-network lie with a new alias.
    const a = snap({ model_id: 'a', state: 'downloading', rate_bytes_per_sec: 500 });
    const bIdle = snap({ model_id: 'b', state: 'absent', rate_bytes_per_sec: null });
    const withA = body({}, {
      catalog: [catEntry('a'), catEntry('b')],
      models: [a, bIdle], busy_model_id: 'a',
    });
    await refreshModelStatus(transport(() => withA));
    await refreshModelStatus(transport(() => withA));
    expect(modelStore.rateSamples).toEqual([500, 500]);

    const aStopped = snap({ model_id: 'a', state: 'partial', rate_bytes_per_sec: null });
    const bDl = snap({ model_id: 'b', state: 'downloading', rate_bytes_per_sec: 700 });
    await refreshModelStatus(transport(() => body({}, {
      catalog: [catEntry('a'), catEntry('b')],
      models: [aStopped, bDl], busy_model_id: 'b',
    })));
    expect(modelStore.rateSamples).toEqual([700]);
  });
});

describe('the poller', () => {
  beforeEach(() => {
    resetModelStoreForTest();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('polls fast while bytes move and slowly when they do not', async () => {
    // The cadence keys on downloadingSnapshot(status) — the busy pack's row —
    // not on the legacy snapshot's state (LM-CAT: any pack downloading is
    // bytes moving, whichever pack it is).
    const calls: Call[] = [];
    let state = 'downloading';
    const t = transport(() => body({ state }), calls);

    const stop = startModelPolling(t);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.length).toBe(1);

    await vi.advanceTimersByTimeAsync(POLL_FAST_MS);
    expect(calls.length).toBe(2);

    state = 'ready';
    await vi.advanceTimersByTimeAsync(POLL_FAST_MS);
    expect(calls.length).toBe(3);
    // Now idle: one fast interval buys nothing more.
    await vi.advanceTimersByTimeAsync(POLL_FAST_MS);
    expect(calls.length).toBe(3);
    await vi.advanceTimersByTimeAsync(POLL_IDLE_MS);
    expect(calls.length).toBe(4);

    stop();
    await vi.advanceTimersByTimeAsync(POLL_IDLE_MS * 3);
    expect(calls.length, 'a stopped poller must stop').toBe(4);
  });

  it('🔴 a successful action re-arms the poller NOW — 「download」 pressed mid-idle-gap must not freeze the numbers for 10 s', async () => {
    // 2026-08-20 no-download review: the next tick's interval was chosen from
    // the PREVIOUS answer, so pressing download while the poller idled left the
    // byte counter frozen at the POST-time reading for up to POLL_IDLE_MS.
    const calls: Call[] = [];
    let state = 'absent';
    const t = transport(() => body({ state }), calls);

    const stop = startModelPolling(t);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.length).toBe(1); // first read: absent ⇒ idle cadence scheduled

    state = 'downloading';
    await startModelDownload(PACK, undefined, t); // the POST (call 2) adopts `downloading` and pokes
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.length).toBe(3); // the poked status read, not a 10 s wait

    await vi.advanceTimersByTimeAsync(POLL_FAST_MS);
    expect(calls.length).toBe(4); // and the cadence is FAST from here on

    stop();
    await vi.advanceTimersByTimeAsync(POLL_IDLE_MS * 3);
    expect(calls.length).toBe(4);
  });
});

describe('a press while the poll still waits for a slow service', () => {
  beforeEach(() => { vi.useFakeTimers(); resetModelStoreForTest(); });
  afterEach(() => { vi.useRealTimers(); });

  it('🔴 the numbers move at once, and there is still one loop', async () => {
    let gets = 0;
    let answerFirst!: (r: unknown) => void;
    const t: ModelTransport = {
      baseUrl: async () => BASE,
      fetch: ((_url: string, init?: { method?: string }) => {
        const answer = { status: 200, json: async () => body({ state: 'downloading', bytes_done: 10 + gets }) };
        if (init?.method === 'POST') return Promise.resolve(answer);
        gets += 1;
        return gets === 1 ? new Promise((r) => { answerFirst = r; }) : Promise.resolve(answer);
      }) as unknown as typeof globalThis.fetch,
    };
    const stop = startModelPolling(t);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(gets).toBe(1); // it waits, and nobody asks a second time
    await startModelDownload(PACK, 'en', t);
    await vi.advanceTimersByTimeAsync(0);
    expect(gets).toBe(2);
    answerFirst({ status: 200, json: async () => body({ state: 'absent' }) });
    await vi.advanceTimersByTimeAsync(3 * POLL_FAST_MS);
    expect(gets).toBe(5);
    expect(modelStore.snapshot?.state).toBe('downloading');
    stop();
  });
});

describe('the session dismissal', () => {
  it('is remembered in memory, which is exactly what 「this session」 means', () => {
    resetModelStoreForTest();
    expect(modelStore.noticeDismissed).toBe(false);
    dismissModelNotice();
    expect(modelStore.noticeDismissed).toBe(true);
    // A fresh module state — i.e. the next launch — starts over. Persisting it
    // would be a promise to stay quiet about a missing model forever.
    resetModelStoreForTest();
    expect(modelStore.noticeDismissed).toBe(false);
  });
});
