// How the two windows learn what the built-in speech models are doing.
//
// SPEC-REF:
//   docs/strategy/2026-08-19-local-model-onboarding-design.md §4 (the routes),
//     §5-A/§5-B (the two surfaces that read this store)
//   docs/archive/strategy/2026-08-22-per-language-stt-model-catalog-task.md (LM-CAT):
//     downloads are per-pack ({model_id}), pressing a pack's button under a
//     language records the selection ({lang}), the models root is movable
//     (owner 2026-08-22), one download machine-wide.
//
// ── WHY A POLL, AND WHY NOT A PUSH ───────────────────────────────────────────
// Unchanged from the pre-LM-CAT file: the probe path already reaches the same
// local server; poll fast while something moves, slow when it does not.
//
// ── ONE STORE, TWO READERS ───────────────────────────────────────────────────
// The settings card (§5-A) and the main-window notice (§5-B) must never
// disagree; one module-level `reactive` store, ONE poller per window,
// started by App.vue / LocalModelNotice.
//
// ── WHAT THIS FILE REFUSES TO DO ─────────────────────────────────────────────
// It never turns a failure into a healthy default. No local server, a fetch
// that throws, a body it does not recognise — each leaves `status` alone and
// moves `reach`, because 「I could not ask」 and 「the model is not there」 are
// two different sentences and only one of them has a Download button under it.

import { reactive } from 'vue';
import { CH, fetchSidecarState, onChannel, sidecarBaseUrl, type SidecarStatus } from './bridge';
import {
  asModelsStatus, pushRateSample,
  type ModelSnapshot, type ModelsStatus,
} from './model-status';

/** §4's routes. Constants because they are also written down in a test that
 *  reads the server lane's router — a literal at the call site would make that
 *  anchor a coincidence rather than a check. */
export const MODEL_STATUS_PATH = '/api/stt/model/status';
export const MODEL_DOWNLOAD_PATH = '/api/stt/model/download';
export const MODEL_CANCEL_PATH = '/api/stt/model/cancel';
export const MODEL_ROOT_PATH = '/api/stt/model/root';
export const MODEL_DELETE_PATH = '/api/stt/model/delete';

/** Injectable so the store is testable with no Tauri and no server. Same shape
 *  and same reason as `ProbeTransport`. */
export interface ModelTransport {
  /** `http://127.0.0.1:PORT` of the local FlowMic server, or null when there is
   *  none (the sidecar is still starting, failed, or this build is cloud-only). */
  baseUrl(): Promise<string | null>;
  fetch?: typeof globalThis.fetch;
}

export const defaultModelTransport: ModelTransport = {
  baseUrl: sidecarBaseUrl,
};

/** Could we ask at all? Deliberately FOUR values — see the pre-LM-CAT header
 *  (owner report 2026-08-20: 「no endpoint yet」 must render as connecting,
 *  never as a problem; a 404 IS an answer and wants a different sentence from
 *  silence). */
export type ModelReach = 'unknown' | 'ok' | 'unreachable' | 'answered_unusable';

/** How long one question may stay unanswered (book 07 §8). Before its first
 *  answer the server reads every installed pack once, which was measured at more
 *  than 20 s; a shorter limit turned a slow computer into a refusal. A service
 *  that is not running does not need this limit: that connection fails at once. */
export const MODEL_ANSWER_TIMEOUT_MS = 120_000;

export interface ModelStore {
  /** The full catalog status — the card's world. */
  status: ModelsStatus | null;
  /** The legacy single-model view (the SenseVoice row), kept because the
   *  notice's progress fallback and older tests read it. ALWAYS derived from
   *  `status` in [adopt] — never set independently, so the two cannot
   *  disagree (一个值只回答一个问题: this one answers "the SenseVoice row"). */
  snapshot: ModelSnapshot | null;
  reach: ModelReach;
  /** WHY the last status read failed, verbatim — the technical fold shows it. */
  reachReason: string | null;
  /** Which action is in flight, so the buttons can say so instead of looking
   *  ignored. Empty string = none. */
  busy: '' | 'download' | 'cancel' | 'recheck' | 'root' | 'delete';
  /** Which pack the in-flight ACTION names (client-side; the machine-wide
   *  download truth is `status.busy_model_id`). */
  busyActionModelId: string | null;
  /** The raw reason why the last ACTION did not simply succeed. Rendered inside
   *  the technical fold; cleared on the next press. */
  actionError: string | null;
  /** The sentence above the fold: 「nothing was started」. A pressed button that
   *  did nothing must never be silent, so it is true when the server said no,
   *  or when it failed and the status read afterwards shows no change. Never
   *  after a mere timeout: then the server may still be doing it. */
  nothingHappened: boolean;
  /** Successive server rate readings for the DOWNLOADING pack; [stableRate]
   *  decides whether they add up to a number we will turn into a time. */
  rateSamples: number[];
  /** NR-49b — the languages whose local-model pairing the LAST delete emptied,
   *  verbatim from that delete's `cleared_langs`. Empty at every other moment.
   *
   *  🔴 IT CANNOT BE DERIVED FROM `status`. What `status` holds after a delete
   *  is the selection AFTER the clear; the emptied languages are the keys that
   *  are no longer in it, and a difference needs both sides. Diffing against
   *  the previous poll would make the sentence a function of whether a poll
   *  happened to land — right on a fast machine, silent on a slow one.
   *
   *  Lifetime is the same as [actionError]'s and for the same reason: it is the
   *  result of one press, so the next press clears it. A status POLL does not,
   *  because a poll is not something the user did. */
  clearedLangs: string[];
  /** §5-B: 「记住本次不提醒」. Module state, not storage — dies with the
   *  WebView, which is what "for this session" means. */
  noticeDismissed: boolean;
  /** E5 — the sidecar's own lifecycle phase (`SidecarStatus.phase`), recorded
   *  verbatim from `flowmic://sidecar-state` regardless of whether it is a
   *  wake phase. `null` until the first frame arrives. This is a SEPARATE fact
   *  from `reach`: `reach` answers "did our last HTTP probe get a usable
   *  answer", `sidecarPhase` answers "what does the sidecar's own supervisor
   *  say is happening" — and only the second one can be `'failed'`, a verdict
   *  Rust already reached rather than something this store infers from
   *  silence. */
  sidecarPhase: string | null;
}

export const modelStore = reactive<ModelStore>({
  status: null,
  snapshot: null,
  reach: 'unknown',
  reachReason: null,
  busy: '',
  busyActionModelId: null,
  actionError: null,
  nothingHappened: false,
  rateSamples: [],
  clearedLangs: [],
  noticeDismissed: false,
  sidecarPhase: null,
});

/** Counts what makes an older question worthless: an answered press, a restarted
 *  service. An answer to a question asked before that says how things WERE. */
let epoch = 0;
/** The plain read that is on its way. The poller, the window coming to the front
 *  and a press all want the same answer; a second request would only make a busy
 *  service busier. */
let reading: Promise<void> | null = null;

/** Tests re-arm the module-level store — one copy of the state means one place
 *  to reset. */
export function resetModelStoreForTest(next: Partial<ModelStore> = {}): void {
  epoch += 1;
  reading = null;
  Object.assign(modelStore, {
    status: null,
    snapshot: null,
    reach: 'unknown',
    reachReason: null,
    busy: '',
    busyActionModelId: null,
    actionError: null,
    nothingHappened: false,
    rateSamples: [],
    clearedLangs: [],
    noticeDismissed: false,
    sidecarPhase: null,
  }, next);
}

export function dismissModelNotice(): void {
  modelStore.noticeDismissed = true;
}

/** The models[] entry that is downloading right now, or null. */
export function downloadingSnapshot(status: ModelsStatus | null): ModelSnapshot | null {
  if (status === null || status.busy_model_id === null) return null;
  return status.models.find((m) => m.model_id === status.busy_model_id) ?? null;
}

/** Apply a status the server just handed us.
 *
 *  The rate history is kept ONLY across a continuous download of the SAME
 *  pack: anything else clears it, so a resumed or switched download measures
 *  the link it has now. */
let rateModelId: string | null = null;
function adopt(status: ModelsStatus): void {
  modelStore.status = status;
  modelStore.snapshot = status.legacy;
  modelStore.reach = 'ok';
  // An answer landing — from the poll OR from an action's response — ends the
  // failure the reason was quoting (2026-08-20 no-download logic review).
  modelStore.reachReason = null;
  const dl = downloadingSnapshot(status);
  if (dl !== null && dl.state === 'downloading') {
    if (rateModelId !== dl.model_id) {
      modelStore.rateSamples = [];
      rateModelId = dl.model_id;
    }
    modelStore.rateSamples = pushRateSample(modelStore.rateSamples, dl.rate_bytes_per_sec);
  } else {
    modelStore.rateSamples = [];
    rateModelId = null;
  }
}

/** The ways an ask can end, kept apart because the user's next move differs. */
type CallOutcome =
  /** `body` is the SAME answer `status` was narrowed out of, kept because a
   *  POST may answer with fields that are about the ACTION rather than about
   *  the models — `deleted_model_id`, `freed_bytes`, `cleared_langs`. The
   *  narrowing drops every key it does not know (anti-façade ⑤: a hand-written
   *  predicate makes invisible whatever its literal omits), and putting those
   *  three into `ModelsStatus` would put action results into the type the POLL
   *  also produces, where they would be stale from the moment they landed. */
  | { ok: true; status: ModelsStatus; body: Record<string, unknown> }
  | { ok: false; kind: 'no-endpoint'; reason: string }
  | { ok: false; kind: 'no-answer'; reason: string }
  /** Sent, and our patience ran out. The server may have done it. */
  | { ok: false; kind: 'timeout'; reason: string }
  | { ok: false; kind: 'bad-answer'; reason: string }
  /** The server ANSWERED with a named refusal ({ok:false,error:…}) — a 400 on
   *  a bad folder, a 409 while another pack downloads. Not a reach problem:
   *  the service is healthy, it said no, and the card shows the reason. */
  | { ok: false; kind: 'refused'; reason: string; error: string }
  /** The same shape with a 5xx: it tried and broke, possibly halfway (a delete
   *  that removed one file of two). Not a promise that nothing happened. */
  | { ok: false; kind: 'broke'; reason: string; error: string };

/** `AbortSignal.timeout` rejects with a DOMException of this name. */
function isTimeout(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === 'TimeoutError';
}
function silence(err: unknown): CallOutcome {
  return { ok: false, kind: isTimeout(err) ? 'timeout' : 'no-answer', reason: err instanceof Error ? err.message : String(err) };
}

async function call(
  path: string,
  method: 'GET' | 'POST',
  t: ModelTransport,
  body?: unknown,
): Promise<CallOutcome> {
  const base = await t.baseUrl().catch(() => null);
  if (base === null || base.length === 0) {
    // 🔴 NOT an ask. Nothing was sent, so nothing gets to claim 「it did not
    // answer」.
    return { ok: false, kind: 'no-endpoint', reason: 'no local service endpoint' };
  }
  const doFetch = t.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    // 🔴 NO custom headers, deliberately (2026-08-20 live failure): this fetch
    // crosses origins (tauri.localhost → 127.0.0.1) and a `content-type`
    // header made even the GET preflighted — the sidecar answered the OPTIONS
    // with 405 and every card on every real install read 「Failed to fetch」.
    // The POST body is a JSON string sent as text/plain; the server parses
    // the bytes and never consults the content type. Keeping the request
    // SIMPLE is load-bearing.
    res = await doFetch(`${base}${path}`, {
      method,
      signal: AbortSignal.timeout(MODEL_ANSWER_TIMEOUT_MS),
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
  } catch (err) {
    return silence(err);
  }
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch (err) {
    if (isTimeout(err)) return silence(err); // the head came and the body did not
    // A body that is not even JSON is still an ANSWER — a 404 page, a proxy's
    // HTML. Same class as a wrong shape, not the same as silence.
    return { ok: false, kind: 'bad-answer', reason: err instanceof Error ? err.message : String(err) };
  }
  const status = asModelsStatus(parsed);
  if (status !== null) return { ok: true, status, body: parsed as Record<string, unknown> };
  const o = parsed as Record<string, unknown> | null;
  if (o !== null && typeof o === 'object' && typeof o.error === 'string') {
    const msg = typeof o.message === 'string' ? o.message : '';
    return { ok: false, kind: res.status >= 500 ? 'broke' : 'refused', error: o.error, reason: msg === '' ? o.error : `${o.error}: ${msg}` };
  }
  return { ok: false, kind: 'bad-answer', reason: `unexpected model response (http ${res.status})` };
}

/** One status read. Never throws; a failure moves `reach` and LEAVES the last
 *  status in place — a download that is 60 % done does not become unknown
 *  because one poll missed. */
export function refreshModelStatus(
  t: ModelTransport = defaultModelTransport,
  opts: { verify?: boolean; verifyModelId?: string } = {},
): Promise<void> {
  if (opts.verify === true) return readStatus(t, opts);
  if (reading === null) {
    const mine: Promise<void> = readStatus(t, opts).finally(() => { if (reading === mine) reading = null; });
    reading = mine;
  }
  return reading;
}

/** Ask anew, whatever is still on its way. */
function refreshFromNow(t: ModelTransport): Promise<void> {
  epoch += 1;
  reading = null;
  return refreshModelStatus(t);
}

async function readStatus(
  t: ModelTransport,
  opts: { verify?: boolean; verifyModelId?: string },
): Promise<void> {
  const asked = epoch;
  const q = opts.verify === true
    ? `?verify=1${opts.verifyModelId ? `&model_id=${encodeURIComponent(opts.verifyModelId)}` : ''}`
    : '';
  const r = await call(`${MODEL_STATUS_PATH}${q}`, 'GET', t);
  if (asked !== epoch) return;
  if (r.ok) {
    adopt(r.status);
    return;
  }
  if (r.kind === 'no-endpoint') {
    if (modelStore.status !== null) {
      modelStore.reach = 'unreachable';
      modelStore.reachReason = r.reason;
    }
    return;
  }
  modelStore.reach = r.kind === 'no-answer' || r.kind === 'timeout' ? 'unreachable' : 'answered_unusable';
  modelStore.reachReason = r.reason;
}

/** §5-A's 「重新校验文件」 — the status read WITH `verify=1`, so the button
 *  does what its label says (the server re-hashes rather than answering from
 *  its stat memo). With a modelId it narrows the re-hash to that pack. */
export async function recheckModel(
  t: ModelTransport = defaultModelTransport,
  modelId?: string,
): Promise<void> {
  modelStore.busy = 'recheck';
  modelStore.actionError = null;
  modelStore.nothingHappened = false;
  try {
    await refreshModelStatus(t, { verify: true, ...(modelId ? { verifyModelId: modelId } : {}) });
  } finally {
    modelStore.busy = '';
  }
}

/** The active poller's 「run the next tick now」 hook (2026-08-20 review: an
 *  action's response moves the state, but the next poll is still scheduled on
 *  the OLD cadence — poke it). */
let pokePoller: (() => void) | null = null;

/**
 * The `cleared_langs` of a delete answer, or `[]`.
 *
 * Strings only, and no repair: the server sends bare catalog language codes
 * (`zh`, `ja`), and anything else is a body we do not understand. An unknown
 * code that DID come through would still be rendered — `endonymFor` answers
 * with the code verbatim rather than blanking it — but that is the card's
 * ruling, not this function's business.
 */
export function clearedLangsOf(body: Record<string, unknown>): string[] {
  const raw = body.cleared_langs;
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
}

/** Everything a press can change, as one string to compare before and after. */
function traceOf(modelId: string | null): string {
  const s = modelStore.status;
  if (s === null) return '';
  const m = s.models.find((x) => x.model_id === modelId);
  return JSON.stringify([s.busy_model_id, s.selected_by_lang, s.models_root, m?.state, m?.bytes_done, m?.disk_bytes, m?.error]);
}

async function act(
  path: string,
  which: 'download' | 'cancel' | 'root' | 'delete',
  body: Record<string, unknown>,
  t: ModelTransport,
): Promise<void> {
  modelStore.busy = which;
  modelStore.busyActionModelId = typeof body.model_id === 'string' ? body.model_id : null;
  modelStore.actionError = null;
  modelStore.nothingHappened = false;
  // The report of the PREVIOUS press, gone before this one starts — the same
  // moment `actionError` is dropped and for the same reason. Leaving it up
  // would let a sentence about one delete sit under the result of the next.
  modelStore.clearedLangs = [];
  const before = traceOf(modelStore.busyActionModelId);
  try {
    const r = await call(path, 'POST', t, body);
    if (r.ok) {
      epoch += 1;
      reading = null; // what comes next is about the time after this press
      adopt(r.status);
      // NR-49b — deliberately NOT inside [adopt]: `adopt` also runs on every
      // poll, and a poll body carries no `cleared_langs`, so reading it there
      // would mean either blanking this on the next tick (the sentence would
      // last one second) or leaving the key absent-vs-empty question to a
      // function that cannot tell a POST from a GET.
      if (which === 'delete') modelStore.clearedLangs = clearedLangsOf(r.body);
      pokePoller?.();
    } else if (r.kind === 'refused' || r.kind === 'no-endpoint') {
      // Answered 「no」, or never sent. The reach verdict is NOT touched here: a
      // refused POST says something about the request, not about whether the
      // server is answering — the status read is the one thing entitled to that.
      modelStore.actionError = r.reason;
      modelStore.nothingHappened = true;
    } else {
      // We do not know whether it happened, so ask, and let the status speak.
      await refreshFromNow(t);
      const changed = traceOf(modelStore.busyActionModelId) !== before;
      // Done after all, only the answer got lost: nothing to report.
      if (!changed || r.kind === 'broke') modelStore.actionError = r.reason;
      modelStore.nothingHappened = !changed && modelStore.reach === 'ok' && r.kind !== 'timeout';
      pokePoller?.();
    }
  } finally {
    modelStore.busy = '';
    modelStore.busyActionModelId = null;
  }
}

/**
 * §2-3: THIS is the consent the disclosure page promises — and it names a
 * pack now (LM-CAT). With `lang`, pressing the button under a language also
 * records "use this pack for that language" (§6-1), once the pack is on disk.
 */
export async function startModelDownload(
  modelId: string,
  lang?: string,
  t: ModelTransport = defaultModelTransport,
): Promise<void> {
  await act(MODEL_DOWNLOAD_PATH, 'download', { model_id: modelId, ...(lang ? { lang } : {}) }, t);
}

/**
 * LANG-MATCH — the other consent: 「yes, use the one you suggest for `lang`」.
 * Downloads it if it is missing, only switches if it is here. It records no
 * hand pick, so a later, better suggestion still applies (book 06 §3.1 ③).
 */
export async function acceptSuggestedModel(
  modelId: string,
  lang: string,
  t: ModelTransport = defaultModelTransport,
): Promise<void> {
  await act(MODEL_DOWNLOAD_PATH, 'download', { model_id: modelId, lang, recommended: true }, t);
}

/** Stop at a resumable point (§3: cancel ⇒ `partial`, the `.part` stays). */
export async function cancelModelDownload(
  modelId: string,
  t: ModelTransport = defaultModelTransport,
): Promise<void> {
  await act(MODEL_CANCEL_PATH, 'cancel', { model_id: modelId }, t);
}

/** Owner 2026-08-22: re-point where model packs are downloaded. Refused by
 *  the server while a download is running; already-downloaded files are NOT
 *  moved (the card says so beside the control). */
export async function applyModelsRoot(
  dir: string,
  t: ModelTransport = defaultModelTransport,
): Promise<void> {
  await act(MODEL_ROOT_PATH, 'root', { dir }, t);
}

export async function resetModelsRoot(t: ModelTransport = defaultModelTransport): Promise<void> {
  await act(MODEL_ROOT_PATH, 'root', { reset: true }, t);
}

/**
 * NR-7 (owner ruling 2026-09-02 §5): remove one pack's files and free its
 * bytes.
 *
 * 🔴 THE REFUSAL IS THE SERVER'S, NOT THIS FUNCTION'S. There is deliberately
 * no 「is it in use?」 check here. A check on this side would be a second answer
 * to a question the server already answers from the same computation the card's
 * disabled state renders (`status.in_use_model_ids`), and the day the two
 * disagreed the user would face a control that does nothing and a log that says
 * nothing. The button is disabled for an in-use pack as a courtesy; the guard
 * that matters is `MODEL_DELETE_GUARD` in stt-model-routes.ts.
 *
 * 🔴 NO RESTART. [act] adopts the status body the delete answers with and pokes
 * the poller, so the card re-reads the on-disk state from the SAME response
 * that removed the files — the size chip drops and the row falls back to
 * `absent` without the window being reloaded.
 */
export async function deleteModel(
  modelId: string,
  t: ModelTransport = defaultModelTransport,
): Promise<void> {
  await act(MODEL_DELETE_PATH, 'delete', { model_id: modelId }, t);
}

/** While bytes are moving (1 s: three overlapping views of the server's 5 s
 *  rate window). */
export const POLL_FAST_MS = 1_000;
/** While nothing is moving. */
export const POLL_IDLE_MS = 10_000;

/** The sidecar phases on which the model store re-asks immediately. */
export const MODEL_WAKE_PHASES: ReadonlySet<string> = new Set(['healthy', 'adopted_external']);

/** E5 (2026-09-02) — the subscription's body, split out so a test can drive it
 *  without Tauri. Before this, the sidecar's own lifecycle phase was consumed
 *  ONLY to decide whether to wake the poller early; a TERMINAL phase
 *  (`failed`) was thrown away just as readily as a transient one, so the card
 *  had no way to distinguish "the sidecar has not answered YET" (quiet,
 *  resolves on its own) from "the sidecar already told Rust it gave up"
 *  (never resolves on its own — the card's `knowledge === 'connecting'` face
 *  hid the recheck action exactly where it was needed). `sidecarPhase` is now
 *  recorded unconditionally so LocalModelCard.vue can read it. */
export function onSidecarPhaseForModel(
  phase: string | null | undefined,
  t: ModelTransport,
  detail: string | null = null,
): void {
  modelStore.sidecarPhase = phase ?? null;
  // A `failed` phase already carries a specific, more useful detail than
  // "no local service endpoint" (the `no-endpoint` reason `refreshModelStatus`
  // would otherwise leave in `reachReason` forever, since `status` stays null
  // and that branch is gated on `status !== null`). It is the same field the
  // fold beneath the recheck button already renders, so no template needed a
  // new sink for it.
  if (phase === 'failed' && detail !== null && detail !== '') modelStore.reachReason = detail;
  // Not the read that may still wait for the service that was there before.
  if (MODEL_WAKE_PHASES.has(phase ?? '')) void refreshFromNow(t);
}

/**
 * Start the ONE poller for this window. Returns a stop function.
 * Self-rescheduling timeout (cadence depends on the last answer), plus the
 * window-focus edge and the sidecar-ready edge (2026-08-20).
 */
export function startModelPolling(t: ModelTransport = defaultModelTransport): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  /** The newest tick is the loop; an older one that still waits ends itself. */
  let newest = 0;

  const tick = async (): Promise<void> => {
    // A poke may land while a tick's read is still waiting (for a slow service,
    // many seconds). The poke's own read is the one that counts, and there must
    // never be TWO self-rescheduling loops.
    const me = (newest += 1);
    if (stopped) return;
    await refreshModelStatus(t);
    if (stopped || me !== newest) return;
    const fast = downloadingSnapshot(modelStore.status) !== null;
    timer = setTimeout(() => void tick(), fast ? POLL_FAST_MS : POLL_IDLE_MS);
  };

  const onVisible = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    void refreshModelStatus(t);
  };

  const poke = (): void => {
    if (stopped) return;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    void tick();
  };
  pokePoller = poke;

  void tick();
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  if (typeof window !== 'undefined') window.addEventListener('focus', onVisible);
  const unlistenSidecar = onChannel<SidecarStatus>(CH.sidecarState, (p) =>
    onSidecarPhaseForModel(p?.phase, t, p?.detail ?? null),
  );
  // E5 — `flowmic://sidecar-state` fires only on CHANGE (same shape as the
  // capsule's RV-07 CONNECTION seed, connection-directory.ts). A settings page
  // opened AFTER the sidecar already reached `failed` would otherwise never
  // learn that: nothing changes it further, so no push ever arrives, and
  // `modelStore.sidecarPhase` stays at its initial `null` for the entire
  // session. Registered above, pulled here — same order the capsule's seed
  // comment insists on, for the same reason.
  void fetchSidecarState().then((s) => onSidecarPhaseForModel(s?.phase ?? null, t, s?.detail ?? null));

  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (pokePoller === poke) pokePoller = null;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
    if (typeof window !== 'undefined') window.removeEventListener('focus', onVisible);
    void unlistenSidecar.then((un) => un());
  };
}
