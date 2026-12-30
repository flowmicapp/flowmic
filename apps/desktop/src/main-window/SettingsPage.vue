<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import Icon from './components/Icon.vue';
import SttSettings from './components/SttSettings.vue';
import LlmSettings from './components/LlmSettings.vue';
import PrefsAppearance from './components/PrefsAppearance.vue';
import DataFlowDisclosure from './components/DataFlowDisclosure.vue';
// UP-3b in-app update — hangs below the existing "About" section, no new page
// (design doc §5.2).
import UpdateCard from './components/UpdateCard.vue';
import OpenSourceLicenses from './components/OpenSourceLicenses.vue';
// L3 account card (0.2.48): the plan / usage / subscription-expiry on the card are
// now answered by the server right now (`/api/me` + `/api/cloud/summary`), no
// longer a snapshot the Cloud Key carried from the moment it was issued. The
// Devices page's cloud card embeds the same component, so the two places never
// need separate fixes again.
import CloudAccountLines from './components/CloudAccountLines.vue';
import NodeLatencyPanel from './components/NodeLatencyPanel.vue';
// ⚠️ owner 2026-08-02 UI batch 1 ③: `TimelineStats` / `DataPortability` /
// `TimelineClear` **moved as a group to the Timeline page** (data operations belong
// next to the data itself). None of the three components changed a single line —
// what changed is only who mounts them; `TimelineClear`'s `@cleared` →
// `stats.refresh()` wiring moved right along with them (stats that don't refresh
// after a clear would keep reporting the pre-clear numbers, which is one of C2's
// acceptance items).
import { S } from '../lib/strings';
import { currentChannel, settingsPending } from './store';
import {
  CH,
  fetchAutostartState,
  fetchCloudStatus,
  fetchSidecarState,
  navigateMain,
  onChannel,
  setAutostartEnabled,
  type AutostartInfo,
  type SidecarStatus,
} from '../lib/bridge';
// 0.3.8 — the OS-owned doors moved out of bridge.ts when the 800-line cap bit.
import LogDirectoryRow from './components/LogDirectoryRow.vue';
import { checkRelayLatency, type NodeLatencyRow } from '../lib/relay-latency';
// 2026-08-30 — maps fetchAutostartState/setAutostartEnabled's machine reason
// CODE to a localized sentence; unmapped reasons (free-form bridge text) pass
// through unchanged. See that file's header for why.
import { autostartFailureText, type AutostartFailure } from '../lib/autostart-reason';
import { settingsSyncNotice } from '../lib/settings-sync-notice';
import {
  asCloudStatus,
  CHANNEL_LABEL,
  EMPTY_CLOUD_STATUS,
  type CloudStatus,
} from '../lib/channel';
import { useCloudAccount } from '../lib/use-cloud-account';
import {
  CAPSULE_AUTOHIDE_KEY,
  capsuleAutoHideOffered,
  capsuleAutoHideValue,
  learnCapsuleShowsByItself,
  readCapsuleAutoHide,
  writeCapsuleAutoHide,
} from '../lib/capsule-autohide';
import { sharePref } from '../lib/prefs-sync';
import { clearPos } from '../lib/capsule-position';
import { localKv } from '../lib/storage';
import InjectDisclosure from './components/InjectDisclosure.vue';
import { SETTINGS_SECTION_DOM, sectionFromEvent } from '../lib/settings-section-jump';
import { APP_VERSION } from '../lib/version';
import { hostPlatform, type HostPlatform } from '../lib/credentials-at-rest';

const props = defineProps<{ platform?: HostPlatform }>();
const settingsPlatform = computed(() => props.platform ?? hostPlatform());
const autostartSupported = computed(
  () => settingsPlatform.value === 'windows' || settingsPlatform.value === 'darwin',
);
const autostartHint = computed(() =>
  settingsPlatform.value === 'darwin'
    ? S.dev_set_prefs_autostart_hint_macos
    : S.set_prefs_autostart_hint,
);

type Sec = 'account' | 'stt' | 'llm' | 'prefs' | 'inject' | 'about' | 'privacy';
// V2-07.8a: a COMPUTED, not a setup-time array — `label: S.set_nav_account`
// evaluated once would keep the nav in the launch language after a switch.
//
// ⚠️ owner 2026-08-02 UI batch 1 ③: the sixth item, "Data", was removed and moved
// as a group to the Timeline page. This array is back to 0.2.38's five-item shape —
// the previous round's note "Data was APPENDED at the end, nothing above it moved"
// is exactly why it can now be cleanly removed: what's deleted is the trailing
// item, "About" becomes the spy's "last section" again, and the other four items'
// positions match the 2026-08-04 real-device execution sheet exactly (the "saved
// locally" badge on the Account row is unchanged).
const SECS = computed<Array<{ id: Sec; label: string }>>(() => [
  { id: 'account', label: S.set_nav_account },
  { id: 'stt', label: S.set_nav_stt },
  { id: 'llm', label: S.set_nav_llm },
  { id: 'prefs', label: S.set_nav_prefs },
  { id: 'about', label: S.set_nav_about },
  // 0.3.0 P1 — APPENDED at the end, same reasoning as the "Data" item that used
  // to live here: the four positions above are the ones the 2026-08-04 real-device
  // sheet names, and appending is the one edit that leaves every one of them
  // where the sheet says it is. Being last in the body costs nothing for
  // reachability — this nav lists every section the moment the page opens.
  { id: 'privacy', label: S.disc_nav },
  // 0.3.33 — APPENDED, for the third time and for the same stated reason: the
  // four positions above are the ones the 2026-08-04 real-device sheet names,
  // and appending is the one edit that leaves every one of them where the sheet
  // says it is.
  { id: 'inject', label: S.set_nav_inject },
]);

const active = ref<Sec>('account');
const cloud = ref<CloudStatus>({ ...EMPTY_CLOUD_STATUS });
/** RV-94 (B4-11): the LAN sidecar's own phase — settings_scope_lan means every
 *  write this page makes targets it, and ONLY it (owner ⑤); `currentChannel`
 *  (active-channel dot elsewhere) says nothing about whether IT is up, so a
 *  cloud-connected user with a dead LAN sidecar would otherwise see a green
 *  footer and a mute "saved locally" with no way to learn why. */
const sidecar = ref<SidecarStatus | null>(null);
const resetDone = ref(false);
/** V2-10 launch at startup. null = unknown state (read failed or not yet read
 *  back) — never render a toggle direction that hasn't been verified (criterion
 *  4). The displayed value always comes from reading the platform's autostart
 *  registration back,
 *  never from settings storage. */
const autostart = ref<AutostartInfo | null>(null);
/** The failure reason is shown verbatim (criterion 1: a registration/read-back
 *  failure must be visible in the UI). The ref keeps the failure, not the
 *  sentence: the sentence is built when it renders, so a language switch made
 *  after the failure reaches it (2026-11-10, the shape FR-D2 fixed for sign-in;
 *  pinned by stored-sentence-language-switch.test.ts). */
const autostartFailure = ref<AutostartFailure | null>(null);
const autostartError = computed(() =>
  autostartFailure.value === null ? null : autostartFailureText(autostartFailure.value),
);
const autostartPending = ref(false);

/** RV-新B — the CURRENT channel (admission-derived, from the CONNECTION frame), not
 *  the deleted `cloud.channel` preference flag which was a constant "local LAN". */
const channelLabel = computed(() => CHANNEL_LABEL[currentChannel.value]);
const signedIn = computed(() => cloud.value.key_set);
// L3: plan/usage/subscription-expiry no longer read from `cloud` (JWT claims) —
// the `planBadge(cloud.plan)` and `formatExpiry(cloud.expires_at)` computeds have
// been deleted; they were the source of those two "snapshot from issuance time"
// lines. The Cloud Key's own exp is still shown, but is now carried by this
// binding to the "Cloud Key valid until" line.
const { card: accountCard, refresh: refreshAccount } = useCloudAccount(cloud);
/** WP2 Card 1 — relay-node latency. Empty until the user asks; never auto-measured
 *  (this page is `v-show`'d, so onMounted would fire on every app start). */
const latNodes = ref<NodeLatencyRow[]>([]);
const latBusy = ref(false);
async function checkRelayNodes(): Promise<void> {
  if (latBusy.value) return;
  latBusy.value = true;
  latNodes.value = [];
  try {
    const rows = await checkRelayLatency();
    if (rows) latNodes.value = rows;
  } finally {
    latBusy.value = false;
  }
}
/** RV-94: 'saved' | 'pending_transient' | 'pending_no_service' — see
 *  lib/settings-sync-notice.ts for why `settingsPending` alone cannot answer
 *  "why, and what should I do". */
const syncNotice = computed(() => settingsSyncNotice(settingsPending.value, sidecar.value?.phase ?? null));

async function loadCloud(): Promise<void> {
  cloud.value = await fetchCloudStatus();
}

function goDevices(): void {
  navigateMain('devices');
}

/** Read back after writing: a store that refused the write must not leave a check mark
 *  the capsule does not follow. */
const capsuleAutoHide = ref(readCapsuleAutoHide(localKv, settingsPlatform.value));
const capsuleAutoHideShown = ref(capsuleAutoHideOffered(settingsPlatform.value));
async function loadCapsuleAutoHide(): Promise<void> {
  await learnCapsuleShowsByItself(settingsPlatform.value);
  capsuleAutoHideShown.value = capsuleAutoHideOffered(settingsPlatform.value);
  capsuleAutoHide.value = readCapsuleAutoHide(localKv, settingsPlatform.value);
}
function toggleCapsuleAutoHide(): void {
  writeCapsuleAutoHide(localKv, !capsuleAutoHide.value);
  capsuleAutoHide.value = readCapsuleAutoHide(localKv, settingsPlatform.value);
  sharePref(CAPSULE_AUTOHIDE_KEY, capsuleAutoHideValue(capsuleAutoHide.value));
}

function resetCapsulePos(): void {
  clearPos(localKv);
  resetDone.value = true;
  window.setTimeout(() => {
    resetDone.value = false;
  }, 1200);
}

/** The precondition for apply-and-persist-immediately is knowing the true value
 *  first: clicking the toggle while the state is unknown is not a "switch", it's
 *  a re-read. */
async function loadAutostart(): Promise<void> {
  const r = await fetchAutostartState();
  if (r.ok) {
    autostart.value = r.info;
  } else {
    autostart.value = null;
    autostartFailure.value = { step: 'read', reason: r.reason };
  }
}

async function toggleAutostart(): Promise<void> {
  if (!autostartSupported.value) return;
  if (autostartPending.value) return;
  if (autostart.value === null) {
    await loadAutostart();
    return;
  }
  autostartPending.value = true;
  autostartFailure.value = null;
  try {
    const r = await setAutostartEnabled(!autostart.value.enabled);
    if (r.ok) {
      // r.info is the real system state after the Rust side reads it back and
      // verifies it, not the value we hoped for.
      autostart.value = r.info;
    } else {
      autostartFailure.value = { step: 'write', reason: r.reason };
      // Even a write that fails partway through must let the display follow the
      // truth (e.g. it got registered but the re-check failed).
      const s = await fetchAutostartState();
      if (s.ok) autostart.value = s.info;
    }
  } finally {
    autostartPending.value = false;
  }
}

/** owner 2026-07-27 (the Settings page tab-group switching effect didn't match
 *  the web version).
 *
 *  The nav is a scroll-spy, so a click had TWO writers racing for `active`: the
 *  click set it, then every frame of the smooth scroll fired `spy()`, which
 *  re-derived it from the position the animation happened to be passing through.
 *  The highlight therefore walked across the intermediate sections and landed
 *  wherever the animation finished — and how far that is depends on the window
 *  height, which is precisely why the wide web window and the narrower PC window
 *  behaved differently. Hold the spy off until the scroll settles: an explicit
 *  click is a statement of intent, not a suggestion. */
let spySuppressed = false;
let settleTimer = 0;

function onSectionJump(ev: Event): void {
  const section = sectionFromEvent(ev);
  // nextTick: the page switch that precedes this event may still be painting.
  if (section !== null) void nextTick(() => scrollTo(section));
}

function scrollTo(id: Sec): void {
  active.value = id;
  const el = document.getElementById(`set-${id}`);
  if (!el) return;
  spySuppressed = true;
  window.clearTimeout(settleTimer);
  // `scrollend` is not available in every WebView2 build we ship against, so a
  // timeout is the floor rather than the optimisation.
  settleTimer = window.setTimeout(() => {
    spySuppressed = false;
  }, 700);
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** Nearest scrollable ancestor (the main-window `.content`), or null. */
function scrollParentOf(el: HTMLElement): HTMLElement | null {
  let p: HTMLElement | null = el.parentElement;
  while (p) {
    const { overflowY } = getComputedStyle(p);
    if (overflowY === 'auto' || overflowY === 'scroll') return p;
    p = p.parentElement;
  }
  return null;
}

function spy(): void {
  if (spySuppressed) return;
  const root = document.getElementById('set-account');
  if (!root) return;
  // Devices/Timeline/Settings are all mounted at once and toggled with v-show,
  // and they SHARE one scroll container (.content) — so this handler also fires
  // while Settings is display:none, and while hidden every getBoundingClientRect()
  // is 0. Every comparison below is then meaningless: the section loop matches
  // all five and latches the LAST one, so the nav would open highlighting About
  // instead of Account. `offsetParent === null` is exactly the display:none state.
  if (root.offsetParent === null) return;
  const scroller = scrollParentOf(root);
  // Bottom of the scroller: the trailing section (About) is shorter than the
  // viewport, so its top NEVER reaches the threshold below — the old spy could
  // not select it at all, and clicking it snapped the highlight back to
  // Preferences. At the end of the scroll the last section is the honest answer,
  // and it is also what the user is actually looking at.
  if (scroller !== null && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) {
    active.value = SECS.value[SECS.value.length - 1]!.id;
    return;
  }
  const top = scroller ? scroller.getBoundingClientRect().top + 24 : 24;
  let current: Sec = SECS.value[0]!.id;
  for (const { id } of SECS.value) {
    const el = document.getElementById(`set-${id}`);
    if (!el) continue;
    if (el.getBoundingClientRect().top <= top + 8) current = id;
  }
  active.value = current;
}

let scroller: HTMLElement | null = null;
let unlistenCloud: (() => void) | null = null;
let unlistenSidecar: (() => void) | null = null;

onMounted(async () => {
  // RV-24: register the listener first, then pull the snapshot — the rule
  // store.ts spells out at its snapshot seed («register first so a frame
  // arriving mid-seed is not lost, then ask for the current state»). A
  // cloud-state push that lands between the pull and the listen is lost for the
  // session; both halves are idempotent.
  unlistenCloud = await onChannel<unknown>(CH.cloudState, (p) => {
    cloud.value = asCloudStatus(p);
  });
  await loadCloud();
  // RV-94: same register-then-pull edge for the LAN sidecar's own phase (this
  // page's syncNotice, not the footer dot's active-channel one).
  unlistenSidecar = await onChannel<SidecarStatus>(CH.sidecarState, (p) => {
    sidecar.value = p;
  });
  sidecar.value = await fetchSidecarState();
  // Re-read the real system autostart state on platforms where the feature is
  // implemented. Linux has no autostart registration to read.
  if (autostartSupported.value) void loadAutostart();
  void loadCapsuleAutoHide();
  await nextTick();
  const anchor = document.getElementById('set-account');
  scroller = anchor ? scrollParentOf(anchor) : null;
  scroller?.addEventListener('scroll', spy, { passive: true });
  spy();
  // Card LLM-NOTICE: the first-run card's two buttons ask for a SECTION, not
  // just the page (lib/settings-section-jump.ts). The listener lives for the
  // page's lifetime because the page is v-show'n, never unmounted, while the
  // window is up — so the jump works from any page, any time.
  window.addEventListener(SETTINGS_SECTION_DOM, onSectionJump);
});

onUnmounted(() => {
  window.removeEventListener(SETTINGS_SECTION_DOM, onSectionJump);
  scroller?.removeEventListener('scroll', spy);
  window.clearTimeout(settleTimer);
  unlistenCloud?.();
  unlistenSidecar?.();
});
</script>

<template>
  <div>
    <div class="page-head">
      <h2>{{ S.settings_title }}</h2>
      <span class="savehint">{{ S.settings_savehint }}</span>
      <span v-if="syncNotice === 'pending_no_service'" class="saved local noservice" style="margin-left:auto">
        <Icon name="inbox" />{{ S.dev_chan_lan_suspended }}
      </span>
      <span v-else-if="syncNotice === 'pending_transient'" class="saved local" style="margin-left:auto">
        <Icon name="inbox" />{{ S.saved_local }}
      </span>
      <span v-else class="saved" style="margin-left:auto"><Icon name="check" />{{ S.saved }}</span>
    </div>
    <!-- RV-94 (B4-11): the other half of "saved locally" — when the locally-hosted
         server-core hasn't started, clearly explain why + what to do, rather than
         leaving the user to guess (owner's own words from the 2026-08-01 real-device
         session). -->
    <div v-if="syncNotice === 'pending_no_service'" class="sync-no-service" role="alert">
      <span>{{ S.saved_local_no_service_hint }}</span>
      <button class="btn ghost sm" type="button" @click="goDevices">
        <Icon name="devices" />{{ S.set_account_goto_devices }}
      </button>
    </div>

    <div class="set-wrap">
      <nav class="set-nav" aria-label="settings sections">
        <button v-for="s in SECS" :key="s.id" type="button" :class="{ on: active === s.id }" @click="scrollTo(s.id)">
          {{ s.label }}
        </button>
      </nav>

      <div class="set-body">
        <!-- Account -->
        <section id="set-account" class="set-sec">
          <h3>{{ S.set_account_title }}</h3>
          <p class="hint">{{ S.set_account_hint }}</p>
          <div class="card pad">
            <div class="acct-line">
              <span class="muted">{{ S.set_account_channel }}</span>
              <b>{{ channelLabel }}</b>
            </div>
            <CloudAccountLines v-if="signedIn" :card="accountCard" @retry="refreshAccount" />
            <div v-else class="acct-line">{{ S.set_account_signed_out }}</div>
            <button class="btn ghost sm" style="margin-top:10px" @click="goDevices">
              <Icon name="devices" />{{ S.set_account_goto_devices }}
            </button>
          </div>
          <NodeLatencyPanel
            v-if="signedIn"
            :nodes="latNodes"
            :busy="latBusy"
            @check="checkRelayNodes"
          />
        </section>

        <!-- Speech recognition: the routing table and this PC's local models.
             🔴 The scenario card that used to hang below it is GONE (owner
             2026-09-03): professions, term packs and custom terms are the
             phone's, they travel with each transcription request, and no server
             stores them. No placeholder and no 「manage this on your phone」
             card is left behind — a section that promises a group of
             functionality it does not have is worse than no section. -->
        <div id="set-stt">
          <SttSettings />
        </div>

        <!-- Language model. The V2-08 scenario-inference CONSENT card used to sit
             here, directly under the endpoint box, so the user could see what
             they were consenting to. owner 2026-09-03 moved the consent to the
             phone (it is the user's authorisation, not the machine's); this end
             keeps only the collection mechanism, which is gated server-side on
             that consent. -->
        <div id="set-llm">
          <LlmSettings />
        </div>

        <!-- Preferences: only genuinely actionable items -->
        <section id="set-prefs" class="set-sec">
          <h3>{{ S.set_prefs_title }}</h3>
          <p class="hint">{{ S.set_prefs_hint }}</p>
          <!-- UI language + theme (V2-07.8a): apply-and-persist-immediately, the
               capsule window follows via UI_PREFS_SYNC -->
          <PrefsAppearance />
          <!-- Launch at startup (V2-10): the whole row is the toggle; state is read
               from the platform's autostart registration, failures are shown loudly -->
          <div
            v-if="autostartSupported"
            data-autostart-setting
            class="card pad prefs-row as-toggle"
            :class="{ busy: autostartPending || autostart === null }"
            @click="toggleAutostart"
          >
            <span class="chk" :class="{ on: autostart?.enabled === true }"><Icon name="check" /></span>
            <div>
              <div class="prefs-label">{{ S.set_prefs_autostart }}</div>
              <div class="muted" style="font-size:12px;margin-top:2px">{{ autostartHint }}</div>
            </div>
          </div>
          <div v-if="autostartSupported && autostart?.registered_cmd" class="autostart-path mono">
            {{ S.set_prefs_autostart_path }}{{ autostart.registered_cmd }}
          </div>
          <div v-if="autostartSupported && autostart?.registered_exe_exists === false" class="log-open-error" role="alert">
            {{ S.set_prefs_autostart_dead }}
          </div>
          <div
            v-if="autostartSupported && autostartError !== null"
            class="log-open-error"
            role="alert"
          >
            {{ autostartError }}
          </div>
          <!-- The capsule goes away once the text has landed (owner 2026-12-30); not on
               macOS and Wayland, lib/capsule-autohide.ts says why -->
          <div
            v-if="capsuleAutoHideShown"
            data-capsule-autohide
            class="card pad prefs-row as-toggle"
            @click="toggleCapsuleAutoHide"
          >
            <span class="chk" :class="{ on: capsuleAutoHide }"><Icon name="check" /></span>
            <div>
              <div class="prefs-label">{{ S.set_prefs_capsule_autohide }}</div>
              <div class="muted" style="font-size:12px;margin-top:2px">{{ S.set_prefs_capsule_autohide_hint }}</div>
            </div>
          </div>
          <div class="card pad prefs-row">
            <div>
              <div class="prefs-label">{{ S.set_prefs_capsule_reset }}</div>
              <div class="muted" style="font-size:12px;margin-top:2px">{{ S.set_prefs_capsule_reset_hint }}</div>
            </div>
            <button class="btn ghost sm" style="margin-left:auto" @click="resetCapsulePos">
              <Icon name="refresh" />{{ resetDone ? S.set_prefs_capsule_reset_done : S.set_prefs_capsule_reset }}
            </button>
          </div>
        </section>


        <!-- About: the true version + a real bridge to the log directory (shows the
             manual path on failure) -->
        <section id="set-about" class="set-sec">
          <h3>{{ S.set_about_title }}</h3>
          <div class="card pad">
            <div class="acct-line">
              <span class="muted">{{ S.set_about_version }}</span>
              <b class="mono">{{ APP_VERSION }}</b>
            </div>
            <OpenSourceLicenses />
            <div class="sub-h" style="margin-top:14px;margin-bottom:6px">{{ S.set_about_log_title }}</div>
            <div class="muted" style="font-size:12.5px;line-height:1.55">{{ S.set_about_log_hint }}</div>
            <LogDirectoryRow />
          </div>
          <!-- UP-3b in-app update (design doc §5.2: "add a block below it, no new
               page"). 🔴 No "check for updates" item added to the tray, not a single
               word added to the capsule — two entry points would mean two state
               sources, and the capsule is the overlay shown while transcribing
               (ambient surfacing never grabs focus = red line). -->
          <div class="card pad" style="margin-top:12px">
            <UpdateCard />
          </div>
        </section>
        <!-- 0.3.0 P1 privacy and data — the core path (audio → recognition → optional
             language-model processing → injection into this PC) plus the
             privacy-policy / terms entry.
             ⚠️ This is now the ONLY surface on this end that describes what
             leaves the machine. Until 2026-09-03 the scenario-inference consent
             card carried one optional feature's disclosure alongside it; that
             card moved to the phone, so nothing else here answers the question
             and this section cannot be trimmed on the assumption that it does. -->
        <section id="set-privacy" class="set-sec">
          <h3>{{ S.disc_title }}</h3>
          <p class="hint">{{ S.disc_entry_sub }}</p>
          <DataFlowDisclosure />
        </section>

        <!-- Injection & input (2026-08-26) — a STANDING disclosure, not a warning
             that fires. It is here because on this day the clipboard became the
             DEFAULT road for injected text (src-tauri/src/inject/text_route.rs):
             what used to be a minority side effect now happens on nearly every
             sentence, and owner ruled the user must be told somewhere they can
             act on it rather than discover their clipboard changing under them.
             Read-only on purpose: there is no toggle, because the alternative
             path is the one that silently loses characters.

             ⚠️ PLACED LAST, matching its position in SECS. That is enforced:
             timeline-data-group.test.ts asserts SECS order equals DOM order,
             because the scroll spy's 「bottom of the scroller ⇒ last section」
             rule reads the array while the user reads the page. This block sat
             above 「About」 for one test run and went red on exactly that. -->
        <section id="set-inject" class="set-sec">
          <h3>{{ S.set_inject_title }}</h3>
          <InjectDisclosure />
        </section>
        <!-- owner 2026-08-02 UI batch 1 ③: the "Data" section moved as a group to the
             Timeline page (TimelinePage.vue's `tl-data` area). **No orphan heading is
             left behind here, and no placeholder card either** — a section with
             nothing but a heading left is worse than no section at all: it promises a
             group of functionality that isn't here. None of the three components
             themselves changed; only their mount point did. -->
      </div>
    </div>
  </div>
</template>

<style scoped>
.acct-line { display: flex; align-items: baseline; gap: 8px; font-size: 13px; margin-bottom: 6px; flex-wrap: wrap; }
.acct-line b { font-weight: 600; }
.prefs-row { display: flex; align-items: center; gap: 14px; }
.prefs-row.as-toggle { cursor: pointer; margin-bottom: 12px; }
.prefs-row.as-toggle.busy { cursor: default; opacity: .6; }
.prefs-label { font-size: 13.5px; font-weight: 600; }
.autostart-path { font-size: 11.5px; color: var(--t3); margin: -6px 2px 10px; word-break: break-all; line-height: 1.5; }
.log-open-error { margin-top: 8px; color: var(--red); font-size: 12px; line-height: 1.5; }
/* RV-94 (B4-11): the actionable notice row for "saved locally" because "the local
   service hasn't started". */
.sync-no-service {
  display: flex; align-items: center; flex-wrap: wrap; gap: 10px;
  margin: -6px 0 14px; padding: 8px 12px; border-radius: 8px;
  background: var(--amber-soft); color: var(--amber-ink); font-size: 12px; line-height: 1.55;
}
.sync-no-service .btn { margin-left: auto; flex-shrink: 0; }
.saved.local.noservice { color: var(--amber-ink); }
</style>
