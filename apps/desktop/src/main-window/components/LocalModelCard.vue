<!-- Settings ▸ Speech recognition ▸ local speech model packs, per speaking
     language (LM-CAT, docs/archive/strategy/2026-08-22-per-language-stt-model-catalog-task.md;
     design book 2026-08-19-local-model-onboarding-design.md §5-A).

     ── WHAT CHANGED FROM THE SINGLE-MODEL CARD ──────────────────────────────
     Until LM-CAT there was exactly one downloadable model (SenseVoice) and
     this card was its five-state face. There is now a CATALOG: per speaking
     language, up to three packs (recommended / multilingual / compact), each
     with a licence CLASS rendered from data — the FunASR row must never wear
     the words "open source" (task §3-6) — and a latency column of its own.
     The user picks which pack to download; nothing fetches on its own
     (DISC-2 still holds: the button is the consent).

     ── FIVE STATES PER PACK, PLUS THE KNOWLEDGE FACES ───────────────────────
     absent / partial / downloading / ready / failed are §3's five, now one
     per pack. 「connecting」/「unknown」 stay states of our KNOWLEDGE — only
     one of 「不知道」 and 「没有」 may have a Download button under it.

     ── DELETING A PACK (NR-7, owner ruling 2026-09-02 §5) ───────────────────
     Three requirements, and each lands in a different layer on purpose:
       · the SIZE is on screen before the press — the per-row 「Downloaded N MB」
         chip, measured by the server from the files (`disk_bytes`), not read
         off the manifest;
       · a pack that is NOT in use can be deleted and the card updates with no
         restart — the delete response carries the fresh status body and
         `model-client.ts` adopts it;
       · the pack IN USE may not be deleted — and the enforcement is the SERVER
         guard (`MODEL_DELETE_GUARD` in stt-model-routes.ts), which a stale
         render of this card cannot get past. The button below is disabled from
         `status.in_use_model_ids`, the same computation that guard runs.
     The sentence that tells a reader WHY the delete control on the in-use pack
     is refused is `model_delete_in_use`, rendered under that row. It shipped with
     card WP2-COPY-1; until then the control was disabled and silent, because no
     catalogue key said it and no string on this surface may be authored here
     (owner ruling 2026-09-01: product copy goes through the rewrite pipeline).
     🔴 NR-49 (owner ruling 2026-09-16 §1): there used to be TWO server holds
     and this key had to be true under either. `recognizer_loaded` is gone — a
     pack spoken with this session may now be deleted — so the only hold left
     is the ladder one, and the sentence's 「give that spoken language a
     different pack first」 is now the literal remedy rather than the safest
     thing sayable about two different refusals.
     🔴 SAME RULING, SECOND HALF: deleting a pack CLEARS every per-language
     pairing that named it (server: model-selection.ts `clearModelSelectionFor`).
     That is why no string had to be authored for it — the emptiness is rendered
     by the chips that stop appearing: the deleted row loses the in-use chip it
     would otherwise keep wearing over zero bytes on disk, and the strip above
     the rows goes on answering 「what would open if I spoke this now」 from the
     ladder, so a language that falls through to another ready pack SAYS so
     instead of swapping engines behind the reader.
     🔴 AND SINCE NR-49b THE OTHER LANGUAGES ARE NAMED. One delete can empty
     SEVERAL pairings while the rows above can only show the language currently
     picked, so the delete answers with `cleared_langs` and the line under the
     rows reads them back by their own names. The card cannot work that list out
     for itself: what it holds after the delete is the selection AFTER the
     clear, and a difference needs both sides.

     ── THE DOWNLOAD FOLDER IS THE USER'S (owner 2026-08-22) ─────────────────
     The root row edits where packs are stored. Changing it does NOT move
     already-downloaded files, and the note under the control says so — a
     folder control that silently strands gigabytes would be worse than none. -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import Icon from './Icon.vue';
import LocalModelOffer from './LocalModelOffer.vue';
import { S } from '../../lib/strings';
import { getLocale } from '../../lib/strings/locale';
import { SETTINGS_MSG } from '../../lib/strings/settings';
import { ENDONYM_LOCALE, endonymFor, modelCardLangOptions, statedLanguageName } from '../../lib/spoken-langs';
import { LOCAL_MODEL_CARD_ID, requestedModelLang } from '../../lib/model-card-focus';
import { modelOfferFor } from '../../lib/model-offer';
import {
  applyModelsRoot,
  cancelModelDownload,
  deleteModel,
  downloadingSnapshot,
  modelStore,
  recheckModel,
  resetModelsRoot,
  startModelDownload,
} from '../../lib/model-client';
import {
  catalogRowsFor,
  ETA_MINUTES_MAX,
  ETA_SECONDS_MIN,
  etaFrom,
  formatMb,
  formatMbCoarse,
  formatRate,
  isPreviewPack,
  modelInUse,
  percentDone,
  snapshotForModel,
  sourceLabel,
  readyPackForLang,
  verdictFor,
  type CatalogEntry,
  type ModelSnapshot,
} from '../../lib/model-status';

const status = computed(() => modelStore.status);

/** The knowledge faces (unchanged rules from the single-model card): never
 *  been able to ask ⇒ `connecting` (quiet); asked and failed ⇒ `unknown`
 *  (orange line underneath says which failure). A status we DID get stays on
 *  screen when one poll misses, with `stale` beside it.
 *
 *  E5 (2026-09-02) — a FOURTH face, `sidecar_failed`, checked before
 *  `connecting`. Without it, a sidecar the Rust supervisor had already given
 *  up on (`SidecarStatus.phase === 'failed'`) fell into `connecting` purely
 *  because `status` was still null and `reach` had never had reason to leave
 *  `'unknown'` (every HTTP probe against a dead sidecar answers `no-endpoint`,
 *  which `refreshModelStatus` only turns into `reach = 'unreachable'` once a
 *  status had ALREADY been read once — see that function's own `no-endpoint`
 *  branch). `connecting` is deliberately quiet and hides the recheck action
 *  (the row below is gated on `knowledge !== 'connecting'`) because it is
 *  meant to resolve on its own within seconds — a terminal `failed` verdict
 *  never will, so it needs both its own sentence and the action visible. */
const knowledge = computed(() =>
  status.value !== null
    ? 'ok'
    : modelStore.sidecarPhase === 'failed'
      ? 'sidecar_failed'
      : modelStore.reach === 'unknown'
        ? 'connecting'
        : 'unknown',
);
const stale = computed(() => modelStore.reach === 'unreachable');
const answeredBadly = computed(() => modelStore.reach === 'answered_unusable');

// ── which speaking language the picker shows ────────────────────────────────
//
// The endonym derivation moved to lib/spoken-langs.ts VERBATIM on 2026-08-27
// when the routing table needed the same names: a second copy of it here would
// have been the second language registry CLAUDE.md forbids by name.

/** LANG-MATCH: the language somebody last SPOKE to the built-in engine, when
 *  the server has heard one; otherwise the reader's own UI language where it
 *  maps onto a spoken key.
 *  zh-TW keeps its OWN entry (a script, not a ninth acoustic key: it shows
 *  the zh packs plus the shared-model note, task §3-1), so a reader whose
 *  interface is zh-TW and who spoke Chinese stays on it. */
function defaultLang(): string {
  const ui = getLocale();
  const spoken = status.value?.last_spoken_lang ?? null;
  if (spoken !== null && spoken in ENDONYM_LOCALE) return ui === 'zh-TW' && spoken === 'zh' ? ui : spoken;
  if (ui === 'zh-TW') return 'zh-TW';
  const base = ui.split('-')[0] ?? 'en';
  return base in ENDONYM_LOCALE ? base : 'en';
}
/** What the reader asked to see, by the picker or by the routing table's
 *  button. `null` = nobody asked, so the card follows [defaultLang]. */
const asked = ref<string | null>(null);
const lang = computed<string>({
  get: () => asked.value ?? defaultLang(),
  set: (v) => { asked.value = v; },
});
/** The catalog key the visible selection maps to (zh-TW → zh). */
const langKey = computed(() => (lang.value === 'zh-TW' ? 'zh' : lang.value));

const langOptions = computed(() => modelCardLangOptions(status.value?.spoken_langs));

// 🔴 The routing table's 「go and download one」 lands here (§2-3). It is
// COPIED into `lang`, not rendered from — a card that rendered straight off the
// request would refuse to let the reader navigate away from the language they
// were sent to, and they arrived here precisely to look around.
watch(requestedModelLang, (req) => {
  if (req === null) return;
  const wanted = req.lang;
  // An empty request (the fallback row, which is about no one language) scrolls
  // the card into view and leaves the picker alone rather than guessing.
  if (wanted === '') return;
  if (langOptions.value.some((o) => o.value === wanted)) lang.value = wanted;
});

// ── the packs of the chosen language ────────────────────────────────────────

interface PackRow {
  entry: CatalogEntry;
  /** Draws the text while you speak; never the one that recognises. */
  preview: boolean;
  snap: ModelSnapshot | null;
  face: string;
  /** The user's own pick for this language, whether or not it can open. */
  selected: boolean;
  /** The server's answer: this is what opens for the language right now. */
  opens: boolean;
  /** The one we suggest for the language: the only row that says so. */
  best: boolean;
  /** NR-7 — bytes this pack occupies RIGHT NOW, server-measured. `0` means
   *  「nothing of it is on disk」, and that is the whole condition for whether
   *  a delete control exists on the row: there is no such thing as deleting a
   *  pack that was never downloaded, and a Delete button under 「Not
   *  downloaded」 would be a control that cannot do anything. */
  diskBytes: number;
  /** NR-7 — the server's verdict, not ours (see `modelInUse`). */
  inUse: boolean;
}

const rows = computed<PackRow[]>(() => {
  const verdict = verdictFor(status.value, langKey.value);
  return catalogRowsFor(status.value, langKey.value).map((entry) => {
    const snap = snapshotForModel(status.value, entry.model_id);
    return {
      entry,
      preview: isPreviewPack(entry),
      snap,
      // A pack the server listed no snapshot for renders 「unknown」, never an
      // invented 「absent」 with a Download button under it.
      face: snap?.state ?? 'unknown',
      selected: status.value?.selected_by_lang[langKey.value] === entry.model_id,
      opens: verdict?.opens === entry.model_id,
      best: verdict?.recommended === entry.model_id,
      diskBytes: snap?.disk_bytes ?? 0,
      inUse: modelInUse(status.value, entry.model_id),
    };
  });
});

const STATE_LABEL = computed<Record<string, string>>(() => ({
  ready: S.model_state_ready,
  absent: S.model_state_absent,
  partial: S.model_state_partial,
  downloading: S.model_state_downloading,
  failed: S.model_state_failed,
  unknown: S.model_state_unknown,
}));
const TIER_LABEL = computed<Record<string, string>>(() => ({
  lite: S.model_tier_lite,
  multilingual: S.model_tier_multilingual,
}));
/** 「Recommended」 is said once per language and only by the verdict: the
 *  catalog's own `tier` marks several packs that way for one language, and two
 *  recommendations are none. */
function tierLabel(row: PackRow): string | null {
  if (row.best) return S.model_tier_recommended;
  return row.entry.tier === 'recommended' ? null : (TIER_LABEL.value[row.entry.tier] ?? null);
}
/** 🔴 Keyed by license_class DATA (task §3-6): the funasr label carries "not
 *  open source" and no code path can hand that row the OSI words. */
const LIC_LABEL = computed<Record<string, string>>(() => ({
  osi: S.model_lic_osi,
  'cc-by': S.model_lic_ccby,
  'funasr-model': S.model_lic_funasr,
}));
const STREAM_LABEL = computed<Record<string, string>>(() => ({
  offline: S.model_stream_offline,
  quasi: S.model_stream_quasi,
  streaming: S.model_stream_quasi, // the reader sees the same thing: text while speaking
}));
/** A download, a resume or a retry. For a model it also means 「use this one for
 *  this language」; a preview pack has nothing to be chosen for, so no language
 *  travels with it. */
function fetchPack(row: PackRow): void {
  void startModelDownload(row.entry.model_id, row.preview ? undefined : langKey.value);
}

/** One download machine-wide: every other pack's download control stands down
 *  while one runs, with the reason on the row (`model_busy_other`). */
const busyId = computed(() => status.value?.busy_model_id ?? null);
const actionBusy = computed(() => modelStore.busy !== '');
function rowLocked(id: string): boolean {
  return actionBusy.value || (busyId.value !== null && busyId.value !== id);
}

function sizedDownloadLabel(entry: CatalogEntry): string {
  return entry.bytes_total === null
    ? S.model_dl
    : SETTINGS_MSG.modelDownloadSize(formatMbCoarse(entry.bytes_total));
}
function resumeLabel(row: PackRow): string {
  const pct = percentDone(row.snap?.bytes_done ?? 0, row.snap?.bytes_total ?? null);
  return pct === null ? S.model_resume : SETTINGS_MSG.modelResume(`${pct}%`);
}

// ── the one in-flight download's quantity (§2-4 / §2-6) ─────────────────────

const dl = computed(() => downloadingSnapshot(status.value));
const pct = computed(() => percentDone(dl.value?.bytes_done ?? 0, dl.value?.bytes_total ?? null));
const pctText = computed(() => (pct.value === null ? null : `${pct.value}%`));
const doneText = computed(() => formatMb(dl.value?.bytes_done ?? 0));
const totalText = computed(() =>
  dl.value?.bytes_total == null ? S.model_total_unknown : formatMb(dl.value.bytes_total),
);
const rateText = computed(() =>
  dl.value?.rate_bytes_per_sec == null ? null : formatRate(dl.value.rate_bytes_per_sec),
);
const sourceText = computed(() => sourceLabel(dl.value?.source ?? null));
const resumedText = computed(() =>
  (dl.value?.resumed_from_bytes ?? 0) > 0
    ? SETTINGS_MSG.modelResumedFrom(formatMb(dl.value!.resumed_from_bytes))
    : null,
);
const filesText = computed(() => {
  const s = dl.value;
  if (!s || s.files_total <= 0) return null;
  return SETTINGS_MSG.modelFiles(Math.min(s.files_done + 1, s.files_total), s.files_total);
});
/** Every byte is here and the pack is still not ready: it is being checked and
 *  unpacked, which takes minutes for a large archive on Windows. */
const settling = computed(() => dl.value?.bytes_total != null && dl.value.bytes_done >= dl.value.bytes_total);
const etaText = computed(() => {
  const s = dl.value;
  if (!s || settling.value) return null;
  const v = etaFrom(s.bytes_done, s.bytes_total, modelStore.rateSamples);
  if (v.kind === 'no-total') return S.model_eta_no_total;
  if (v.kind === 'estimating') return S.model_eta_estimating;
  if (v.seconds < ETA_SECONDS_MIN) return S.model_eta_lt_min;
  const minutes = Math.max(1, Math.round(v.seconds / 60));
  return minutes > ETA_MINUTES_MAX ? S.model_eta_over_hour : SETTINGS_MSG.modelEtaMinutes(minutes);
});

// ── the folder, which the user may move (owner 2026-08-22) ──────────────────
//
// 🔴 Text + copy button, not an 「open folder」 button — same refusal as the
// old card ("a page that could NAME a handle could name one it does not own").
const root = computed(() => status.value?.models_root ?? null);
const editingRoot = ref(false);
const rootInput = ref('');
function startRootEdit(): void {
  rootInput.value = root.value?.dir ?? '';
  editingRoot.value = true;
}
async function saveRoot(): Promise<void> {
  await applyModelsRoot(rootInput.value);
  // Close only on success: a refused folder keeps the editor open with the
  // server's reason in the fold, so the press visibly did not "work".
  if (modelStore.actionError === null) editingRoot.value = false;
}
async function resetRoot(): Promise<void> {
  await resetModelsRoot();
  if (modelStore.actionError === null) editingRoot.value = false;
}

const copied = ref(false);
const copyFailed = ref(false);
async function copyDir(): Promise<void> {
  copyFailed.value = false;
  try {
    await navigator.clipboard.writeText(root.value?.dir ?? '');
    copied.value = true;
    setTimeout(() => { copied.value = false; }, 1200);
  } catch {
    copyFailed.value = true;
  }
}

/** The 「currently in use」 strip (owner 2026-08-27 §2-4): which pack would
 *  actually open if this language were spoken right now.
 *
 *  🔴 NOT `selected_by_lang` on its own. A selection is a preference; it can
 *  name a pack that was never downloaded, was cancelled halfway, or failed
 *  verification. Rendering the preference under the words 「currently in use」
 *  would put a model name on screen for a language that cannot be transcribed —
 *  R11 in one line. `readyPackForLang` looks up the server's own answer, so
 *  this strip answers the question it asks. */
const inUse = computed(() => readyPackForLang(status.value, langKey.value));
/** Nothing in use has two reasons, and only one of them is cured by a
 *  download: 「not here yet」, or 「we have none that is good enough」. */
const nothingInUse = computed(() =>
  modelOfferFor(status.value, langKey.value)?.kind === 'no-model'
    ? SETTINGS_MSG.modelOfferNone(statedLanguageName(langKey.value))
    : S.model_in_use_none,
);

/**
 * NR-49b — 「deleting this pack also emptied these languages」.
 *
 * 🔴 IT NAMES LANGUAGES THE READER MAY NOT BE LOOKING AT, and that is the whole
 * point: the rows above are one language at a time, so a delete that emptied
 * three pairings is visible in one of them and silent in the other two. The
 * list comes from the delete's own answer (`modelStore.clearedLangs`) rather
 * than from any diff this card could do — after adopting that answer the card
 * holds the state AFTER the clear, and the emptied languages are exactly the
 * keys that are no longer in it.
 *
 * 🔴 ENDONYMS, NEVER THE BARE CODE. `zh`/`ja` are wire values; a user reading
 * 「zh、ja」 is being shown our data model (owner 2026-08-22: not one internal
 * word on screen). `endonymFor` answers with the code verbatim for a language
 * the registry does not know — deliberately, because a blank in this list would
 * under-report what was emptied.
 */
const clearedLangNames = computed(() => modelStore.clearedLangs.map(endonymFor));

/** The separator between the names is punctuation, not copy — 「, 」 in Latin
 *  scripts, 「、」 in CJK — and the platform already knows which. A catalogue key
 *  would have made a comma a sentence for nine translators to render. The
 *  fallback is for a runtime without `Intl.ListFormat`: this list must never be
 *  the reason the card throws and renders nothing at all. */
function joinNames(names: string[]): string {
  try {
    return new Intl.ListFormat(getLocale(), { style: 'narrow', type: 'unit' }).format(names);
  } catch {
    return names.join(', ');
  }
}

/** How much room a pack that found the disk full needs. */
function roomNeeded(row: PackRow): number | undefined {
  const err = row.snap?.error;
  return row.face === 'failed' && err?.code === 'MODEL_DISK_FULL' ? err.needed_bytes : undefined;
}
const diskFull = computed(() => rows.value.some((r) => roomNeeded(r) !== undefined));

/** What to do about a failed download. A full disk is not a network problem. Neither
 *  is an archive that arrived and could not be unpacked, and we have no sentence for
 *  that one: the row keeps its state and its button, the reason is in the fold below. */
function failedNext(row: PackRow): string | null {
  if (row.snap?.error?.code === 'MODEL_DOWNLOAD_FAILED') return null;
  const needed = roomNeeded(row);
  return needed === undefined ? S.model_failed_next : S.model_failed_disk_full.replace('{size}', formatMbCoarse(needed));
}

const clearedNote = computed(() =>
  clearedLangNames.value.length === 0
    ? null
    : S.model_cleared_langs.replace('{langs}', joinNames(clearedLangNames.value)),
);

/** Per-pack errors of the visible language, for the technical fold. */
const rowErrors = computed(() =>
  rows.value
    .filter((r) => r.snap?.error)
    .map((r) => `${r.entry.model_id} — ${r.snap!.error!.code}: ${r.snap!.error!.message}`),
);
</script>

<!--
  ── THE LAYERS, AND WHY THEY ARE IN THIS ORDER (owner 2026-08-27 §2-4) ───────
  The owner's words about the previous version were 「全是文字、很乱、不知道点
  哪」— all prose, no structure, nowhere obvious to click. Every string and every
  state below is the same one it was; what changed is that the screen now
  answers questions in the order a person asks them:

    ① which language am I setting up      → the picker, first and prominent
    ② what is in use for it RIGHT NOW     → one strip, green or red, no prose
    ③ what else could I use               → pack rows, one primary button each
    ④ what is happening right now         → progress, in a bounded sub-block
    ⑤ where do the files live             → collapsed; it is a rare answer
    ⑥ what exactly went wrong             → the technical fold, unchanged

  🔴 ② IS NEW AND IT IS THE OWNER'S EMPTY-STATE RULING. A fresh machine used to
  present a list of packs with no statement anywhere about whether the language
  could be transcribed at all; the answer had to be assembled by the reader from
  five chips. It is now one sentence, and when the answer is 「nothing」 it is red
  and says what to do — the same wording family the routing table uses upstairs,
  so a user who saw it there recognises it here.
-->
<template>
  <div class="sub-h">{{ S.model_title }}</div>
  <div class="card model-card" :id="LOCAL_MODEL_CARD_ID">
    <!-- WHY there is a download at all (shard note ④) + what the picker is. -->
    <p class="sub why">{{ S.model_why }}</p>
    <p class="sub why">{{ S.model_pick_note }}</p>

    <!-- The reading's health, one line, four different sentences (E5 adds
         sidecar_failed — checked first, since it is the one honest verdict
         Rust already reached rather than one this store infers from silence). -->
    <p v-if="knowledge === 'sidecar_failed'" class="sub warn">{{ S.model_sidecar_failed }}</p>
    <p v-else-if="knowledge === 'connecting'" class="sub">{{ S.model_connecting_note }}</p>
    <p v-else-if="stale" class="sub warn">{{ S.model_unreachable }}</p>
    <p v-else-if="answeredBadly" class="sub warn">{{ S.model_answered_badly }}</p>
    <p v-else-if="knowledge === 'unknown'" class="sub warn">{{ S.model_state_unknown }}</p>

    <template v-if="status !== null">
      <!-- ① which speaking language. Given its own bordered band rather than a
           line of body text: it is the control everything below depends on, and
           a reader who misses it reads the whole card for the wrong language. -->
      <div class="langband">
        <label class="langlabel" for="fm-model-lang">{{ S.model_lang_label }}</label>
        <select id="fm-model-lang" v-model="lang" class="langsel">
          <option v-for="o in langOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
      </div>
      <p v-if="lang === 'zh-TW'" class="sub zhtw">{{ S.model_lang_zhtw_note }}</p>

      <!-- ② what is in use for this language RIGHT NOW -->
      <div class="inuse-strip" :class="inUse === null ? 'none' : 'have'">
        <div class="sub strip-h">{{ S.model_in_use_title }}</div>
        <div v-if="inUse !== null" class="strip-body">
          <span class="chip ready">{{ S.model_state_ready }}</span>
          <span class="mono strip-id">{{ inUse.model_id }}</span>
        </div>
        <div v-else class="strip-body">
          <span class="strip-none">{{ nothingInUse }}</span>
        </div>
      </div>

      <LocalModelOffer :language="langKey" />

      <!-- ③ the packs. One card row each; one primary action, right-aligned. -->
      <p v-if="rows.length === 0" class="sub empty-packs">{{ S.model_no_packs }}</p>
      <div v-for="row in rows" :key="row.entry.model_id" class="pack" :class="{ current: row.opens }">
        <div class="row phead">
          <span v-if="tierLabel(row)" class="chip tier">{{ tierLabel(row) }}</span>
          <span class="chip state" :class="row.face">{{ STATE_LABEL[row.face] }}</span>
          <span v-if="row.opens" class="chip inuse">{{ S.model_in_use }}</span>
          <span class="spacer"></span>
          <!-- ONE primary action per row, at the right edge where a scanning
               eye looks for the verb. The five arms are mutually exclusive by
               `face`, so this is a single button, not a toolbar. -->
          <template v-if="!row.entry.works_here"></template>
          <button v-else-if="row.face === 'absent'" class="btn pri sm" type="button"
                  :disabled="rowLocked(row.entry.model_id)"
                  :title="busyId !== null && busyId !== row.entry.model_id ? S.model_busy_other : ''"
                  @click="fetchPack(row)">
            {{ modelStore.busy === 'download' && modelStore.busyActionModelId === row.entry.model_id ? S.model_starting : sizedDownloadLabel(row.entry) }}
          </button>
          <button v-else-if="row.face === 'partial'" class="btn pri sm" type="button"
                  :disabled="rowLocked(row.entry.model_id)"
                  @click="fetchPack(row)">
            {{ resumeLabel(row) }}
          </button>
          <button v-else-if="row.face === 'failed'" class="btn pri sm" type="button"
                  :disabled="rowLocked(row.entry.model_id)"
                  @click="fetchPack(row)">
            {{ S.model_retry }}
          </button>
          <button v-else-if="row.face === 'downloading'" class="btn ghost sm" type="button"
                  :disabled="actionBusy"
                  @click="cancelModelDownload(row.entry.model_id)">
            {{ S.model_cancel }}
          </button>
          <button v-else-if="row.face === 'ready' && !row.preview && !row.opens" class="btn ghost sm" type="button"
                  :disabled="actionBusy"
                  @click="fetchPack(row)">
            {{ S.model_use }}
          </button>
          <!-- NR-7 (owner ruling 2026-09-02 §5). The SECOND control on the
               row, and the rule above still holds: this is not a second
               primary. It exists only where there is something to delete
               (`diskBytes > 0`), it is ghost-weight and last, and it carries
               the destructive class rather than the primary one.
               🔴 DISABLED, NOT HIDDEN, for the pack in use. Hiding it would
               answer 「why can I delete that one and not this one?」 with
               nothing at all; the answer is the sentence rendered directly
               under this row. The refusal that MATTERS is still the server's:
               MODEL_DELETE_GUARD in
               apps/server-core/src/http/stt-model-routes.ts, which a stale
               render of this row cannot get past. -->
          <button v-if="row.diskBytes > 0" class="btn ghost sm danger" type="button"
                  :disabled="rowLocked(row.entry.model_id) || row.inUse"
                  @click="deleteModel(row.entry.model_id)">
            <Icon name="trash" />{{ S.op_delete }}
          </button>
        </div>
        <!-- NR-7 — WHY the control above is refused, under the control that is
             refused. Same pair of conditions the button has. Reasoning, and why
             one sentence covers both of the server's holds: this file's NR-7 note
             above the script block.
             🔴 KEEP THIS COMMENT SHORT AND PLAIN: an SFC template comment is
             RENDERED into the SSR output, so prose written here is matched by
             every content assertion in local-model-card.test.ts. A longer draft
             of this very comment turned two unrelated tests red — one on a
             catalogue key it named, one on an ordinary English word that another
             test forbids on screen. Explanations belong in the script block. -->
        <p v-if="row.diskBytes > 0 && row.inUse" class="sub delete-why">{{ S.model_delete_in_use }}</p>
        <!-- The facts, as chips. Licence stays keyed off `license_class` DATA —
             the funasr row must never wear the OSI words (task §3-6). -->
        <div class="row pmeta">
          <span class="chip meta" :class="{ funasr: row.entry.license_class === 'funasr-model' }">
            {{ LIC_LABEL[row.entry.license_class] }}</span>
          <span class="chip meta">{{ STREAM_LABEL[row.entry.streaming] }}</span>
          <span class="chip meta" v-if="row.entry.bytes_total !== null">{{ formatMbCoarse(row.entry.bytes_total) }}</span>
          <!-- NR-7: 「删除前提示大小」 — the size ON THIS DISK, server-measured,
               standing beside the pack's declared size rather than replacing it.
               The two answer different questions (「how big is this pack」 vs
               「how much of my disk does it hold」) and they differ in exactly the
               cases that matter: a half-finished download, an abandoned `.part`,
               a manifest revision that dropped a file. It is the number the
               delete control frees, and it is on screen before the press.
               Label is the existing `model_downloaded` key, which already sits
               in front of a measured byte count in the progress block below —
               the formatted count itself is a number, not copy. -->
          <span class="chip meta" v-if="row.diskBytes > 0">{{ S.model_downloaded }} {{ formatMbCoarse(row.diskBytes) }}</span>
        </div>
        <p class="sub attr">{{ row.entry.attribution }}</p>
        <!-- De-emphasised: the id is what a support conversation needs, not what
             a choice is made on. It was in the heading and competing with it. -->
        <p class="mono mid pid">{{ row.entry.model_id }}</p>

        <!-- ④ the in-flight quantity, as its own bounded block on the row that
             is downloading — it used to run on as more loose lines under the
             buttons — most of what 「很乱」 named. -->
        <div class="dlblock" v-if="row.face === 'downloading' && dl && dl.model_id === row.entry.model_id">
          <div class="sub strip-h">{{ settling ? S.model_checking : S.model_state_downloading }}</div>
          <div class="bar" :class="{ indeterminate: pct === null || settling }">
            <div v-if="pct !== null && !settling" class="fill" :style="{ width: pct + '%' }"></div>
          </div>
          <div class="row nums">
            <span class="pctv" v-if="pctText">{{ pctText }}</span>
            <span class="sub">{{ S.model_downloaded }} {{ doneText }} / {{ totalText }}</span>
            <span class="sub" v-if="rateText && !settling">· {{ rateText }}</span>
            <span class="sub" v-if="etaText">· {{ etaText }}</span>
          </div>
          <div class="row nums" v-if="filesText || dl.current_file">
            <span class="sub" v-if="filesText">{{ filesText }}</span>
            <span class="mono mid" v-if="dl.current_file">{{ dl.current_file }}</span>
          </div>
          <div class="row nums" v-if="sourceText">
            <span class="sub">{{ S.model_source }}: {{ sourceText }}</span>
          </div>
          <p class="sub" v-if="sourceText">{{ S.model_source_note }}</p>
          <p class="sub" v-if="resumedText">{{ resumedText }}</p>
          <p class="sub">{{ S.model_cancel_note }}</p>
        </div>
        <p v-if="row.face === 'failed' && row.entry.works_here && failedNext(row)" class="sub">{{ failedNext(row) }}</p>
      </div>

      <!-- NR-49b — which languages the last delete left without a pack. Under
           the rows, not inside one: the languages it names are usually not the
           one on screen. Reasoning is in the script block. -->
      <p v-if="clearedNote" class="sub cleared-langs">{{ clearedNote }}</p>

      <!-- What `ready` certifies (and does not — §3's closing warning),
           whenever this language has a verified pack. -->
      <p v-if="rows.some((r) => r.face === 'ready' && !r.preview && r.entry.works_here)" class="sub">{{ S.model_verified }}</p>

      <!-- the second exit, always stated -->
      <p class="sub">{{ S.model_manual }}</p>

      <p v-if="modelStore.nothingHappened" class="sub warn">{{ S.model_action_failed }}</p>

      <!-- ⑤ the movable download folder, demoted into a fold. Every control and
           every sentence is unchanged; what changed is that a question asked
           once a year no longer occupies the same rank as the ones asked every
           time. It is NOT hidden — the fold is closed, not absent, because
           `model_manual` promises the folder is 「below」 and a promise the
           screen does not keep is the failure this repo names most often.
           ⚠️ `open` while the editor is up: a refused folder must leave the
           editor visible with the reason beside it, and a collapsed fold would
           swallow the refusal. And after a full disk: the sentence in that pack's
           row sends the reader to the folder control by its name. -->
      <details class="fold storage" v-if="root" :open="editingRoot || diskFull">
        <summary class="sub">{{ S.model_storage_title }}</summary>
        <div class="row dir">
          <span class="sub">{{ S.model_root_title }}</span>
          <code class="mono path">{{ root.dir }}</code>
          <button class="btn ghost sm" type="button" @click="copyDir()">
            <Icon name="copy" />{{ copied ? S.model_copied : S.model_copy }}
          </button>
          <button v-if="!editingRoot" class="btn ghost sm" type="button"
                  :disabled="actionBusy || busyId !== null"
                  :title="busyId !== null ? S.model_busy_other : ''"
                  @click="startRootEdit()">
            {{ S.model_root_change }}
          </button>
        </div>
        <div class="row dir" v-if="editingRoot">
          <input class="rootin" v-model="rootInput" type="text" spellcheck="false" />
          <button class="btn pri sm" type="button" :disabled="actionBusy" @click="saveRoot()">
            {{ S.model_root_apply }}
          </button>
          <button class="btn ghost sm" type="button" :disabled="actionBusy" @click="editingRoot = false">
            {{ S.model_root_cancel }}
          </button>
          <button class="btn ghost sm" type="button" :disabled="actionBusy || !root?.configured" @click="resetRoot()">
            {{ S.model_root_reset }}
          </button>
        </div>
        <p class="sub">{{ S.model_root_note }}</p>
      </details>
      <p v-if="copyFailed" class="sub warn">{{ S.model_copy_failed }}</p>
    </template>

    <!-- OUTSIDE the status guard, deliberately: the unreachable sentence tells
         the reader to press this button, so it must exist in exactly the state
         that shows that sentence (a failed FIRST read included). It is also
         the re-ask for a stale reading. Only the quiet launch seconds go
         without it — nothing has failed there yet. -->
    <div class="row acts" v-if="knowledge !== 'connecting'">
      <button class="btn ghost sm" type="button" :disabled="actionBusy"
              @click="recheckModel()">
        <Icon name="refresh" />{{ modelStore.busy === 'recheck' ? S.model_checking : S.model_recheck }}
      </button>
    </div>

    <!-- ⑥ The machine truth, kept and folded rather than dropped. -->
    <details class="fold" v-if="rowErrors.length > 0 || modelStore.actionError || modelStore.reachReason">
      <summary class="sub">{{ S.model_detail }}</summary>
      <p class="mono detail" v-for="e in rowErrors" :key="e">{{ e }}</p>
      <p class="mono detail" v-if="modelStore.actionError">{{ modelStore.actionError }}</p>
      <p class="mono detail" v-if="modelStore.reachReason">{{ modelStore.reachReason }}</p>
    </details>
  </div>
</template>

<style scoped>
.model-card { padding: 12px 14px; }
.why { line-height: 1.6; margin: 0 0 8px; }
.row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
/* ① The picker is a band, not a line of text: everything below is about
   whatever it says, so it has to read as a heading for the rest. */
.langband { display: flex; align-items: center; gap: 10px; margin: 10px 0 8px;
  padding: 8px 10px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface-inset); }
.langlabel { font-size: 12px; font-weight: 600; color: var(--t2); }
.langsel { font-size: 13px; padding: 5px 10px; border-radius: 8px; border: 1px solid var(--line);
  background: var(--surface); color: var(--t1); flex: 0 1 220px; }
.zhtw { margin: 0 0 8px; }
/* ② One strip, one answer. Green when something would open, red when nothing
   would — the same two colours the routing table uses for the same fact. */
.inuse-strip { border: 1px solid var(--line); border-left-width: 3px; border-radius: 10px;
  padding: 8px 10px; margin-bottom: 10px; }
.inuse-strip.have { border-left-color: var(--green); background: var(--green-soft); }
.inuse-strip.none { border-left-color: var(--red); background: var(--red-soft); }
.strip-h { font-weight: 600; margin-bottom: 4px; }
.strip-body { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.strip-id { font-size: 11.5px; color: var(--t2); word-break: break-all; }
.strip-none { font-size: 12px; color: var(--red-ink); line-height: 1.6; }
.empty-packs { margin: 8px 0; line-height: 1.6; }
.pack { border: 1px solid var(--line); border-radius: 10px; padding: 10px; margin-top: 8px;
  background: var(--surface); }
.pack.current { border-color: var(--green); }
.phead { margin-bottom: 6px; }
/* Pushes the row's single primary action to the right edge. */
.spacer { flex: 1 1 auto; }
/* NR-7 — the refused-delete sentence sits directly under the row whose control
   is refused, tight against it, so the two read as one statement. */
.delete-why { margin: 4px 0 0; }
/* NR-49b — the result of a press, not a state of the card: amber ink, the same
   「nothing broke, but something changed under you」 register the partial/absent
   chips use, and no border, so it does not read as a second refusal box. */
.cleared-langs { margin: 10px 0 0; color: var(--amber-ink); line-height: 1.6; }
.pmeta { margin-top: 2px; }
.acts { margin-top: 10px; }
.dir { margin-top: 10px; }
.attr { margin: 6px 0 0; font-size: 11px; color: var(--t3); }
.mid { font-size: 11.5px; color: var(--t3); }
.pid { margin: 2px 0 0; word-break: break-all; }
/* ④ The progress readout is a block with edges, not more loose lines. */
.dlblock { margin-top: 10px; padding: 8px 10px; border: 1px solid var(--brand-line);
  border-radius: 8px; background: var(--brand-soft); }
.storage summary { font-weight: 600; }
/* Same colour vocabulary as the rest of the product: green = done, amber =
   not done but nothing broke, red = failed, slate = we do not know. */
.chip { font-size: 11.5px; border-radius: 999px; padding: 2px 10px; border: 1px solid var(--line); color: var(--t2); }
.chip.ready { background: var(--green-soft); border-color: var(--green); color: var(--green-ink); }
.chip.absent, .chip.partial { background: var(--amber-soft); border-color: var(--amber-line); color: var(--amber-ink); }
.chip.downloading { background: var(--brand-soft); border-color: var(--brand-line); color: var(--brand-ink); }
.chip.failed { background: var(--red-soft); border-color: var(--red); color: var(--red-ink); }
.chip.unknown, .chip.streaming { background: var(--off-chip-bg); color: var(--t3); }
.chip.tier { background: var(--surface-inset); }
/* Licence / latency / size, promoted from run-on prose to chips so the row can
   be compared with its neighbours at a glance. Same neutral colour for all
   three: they are facts, not verdicts. */
.chip.meta { background: var(--surface-inset); font-size: 11px; }
/* 🔴 `.funasr` carried NO rule before this redesign — a class binding with no
   stylesheet consumer, which is the anti-façade rule's smallest form. It now
   has one: the not-open-source row is amber, so the licence distinction the
   `license_class` field exists to preserve is visible and not only readable.
   The WORDS still come from LIC_LABEL data; this only stops the one row that
   carries a restriction from looking identical to the two that do not. */
.chip.meta.funasr { background: var(--amber-soft); border-color: var(--amber-line); color: var(--amber-ink); }
.chip.inuse { background: var(--green-soft); border-color: var(--green); color: var(--green-ink); }
/* NR-7: the one destructive control on the card. Red INK only — a filled red
   button would out-shout the row's primary action, which is the one a reader
   is normally looking for. `:disabled` keeps the browser's own dimming, so the
   in-use pack's refused control does not also read as available. */
.btn.danger { color: var(--red-ink); }
.btn.danger:disabled { color: var(--t3); }
.bar { height: 6px; border-radius: 999px; background: var(--surface-inset); overflow: hidden; margin-top: 8px; }
.fill { height: 100%; background: var(--brand); border-radius: 999px; }
.bar.indeterminate {
  background: repeating-linear-gradient(115deg, var(--brand-soft) 0 10px, var(--surface-inset) 10px 20px);
}
.pctv { font-size: 12px; font-weight: 700; color: var(--t1); }
.warn { color: var(--amber-ink); }
.path { font-size: 11.5px; color: var(--t2); background: var(--surface-inset); border-radius: 6px;
  padding: 2px 8px; user-select: text; word-break: break-all; }
.rootin { flex: 1 1 260px; font-size: 12px; font-family: ui-monospace, Consolas, monospace; padding: 5px 8px;
  border-radius: 8px; border: 1px solid var(--line); background: var(--surface-inset); color: var(--t1); }
.fold { margin-top: 10px; }
.fold summary { cursor: pointer; }
.detail { font-size: 11.5px; color: var(--t3); margin-top: 6px; user-select: text; word-break: break-all; }
</style>
