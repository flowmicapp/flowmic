// The setting "the capsule goes away once the text has landed" (owner 2026-12-30).
// Contract: docs/rebuild/07-DESKTOP-SPEC.md §4 and §8;
// docs/decisions/2026-12-30-owner-capsule-hides-after-landing.md.
//
// Kept like the language and the theme: this computer's localStorage, shared by both
// windows; prefs-sync.ts tells the capsule when it changes.

import { invokeSafe } from './bridge';
import { hostPlatform, type HostPlatform } from './credentials-at-rest';
import type { KvStore } from './types';

export const CAPSULE_AUTOHIDE_KEY = 'flowmic.ui.capsule_autohide';

/** Linux only: may the capsule come up by itself in this desktop session? On X11 it may,
 *  on Wayland it may not. `false` until the native side has said yes. */
let linuxShowsByItself = false;

/** Ask the native side (`capsule_style.rs` `capsule_shows_by_itself`, the answer it acts
 *  on when it is told to show the capsule). It cannot change while the app runs. Each web
 *  view asks once, before it uses the functions below. */
export async function learnCapsuleShowsByItself(platform: HostPlatform = hostPlatform()): Promise<void> {
  if (platform !== 'linux') return;
  linuxShowsByItself = (await invokeSafe<boolean>('capsule_shows_by_itself')) === true;
}

/** Only where the capsule can come up by itself: not on macOS (07 §13 MAC-D1), not on
 *  Wayland. Hiding it after every sentence would take it away there for good. */
export function capsuleAutoHideOffered(platform: HostPlatform = hostPlatform()): boolean {
  return platform === 'linux' ? linuxShowsByItself : platform !== 'darwin';
}

/** On unless it was switched off: never set means on, also after an update. */
export function readCapsuleAutoHide(kv: KvStore, platform: HostPlatform = hostPlatform()): boolean {
  return capsuleAutoHideOffered(platform) && kv.get(CAPSULE_AUTOHIDE_KEY) !== 'off';
}

export const capsuleAutoHideValue = (on: boolean): string => (on ? 'on' : 'off');

export function writeCapsuleAutoHide(kv: KvStore, on: boolean): void {
  kv.set(CAPSULE_AUTOHIDE_KEY, capsuleAutoHideValue(on));
}
