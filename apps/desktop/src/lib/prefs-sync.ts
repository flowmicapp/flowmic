// A preference changed in one window; the other one follows. Contract:
// docs/rebuild/07-DESKTOP-SPEC.md §8, "两个窗口之间".
//
// THE VALUE TRAVELS WITH THE EVENT. The two windows are two web processes. The event can
// arrive before the other process sees the write to the shared localStorage; reading the
// store then gave the old value, and nothing ever asked again (measured with 0.5.17 on
// Linux: 7 of 30 clicks on a busy machine). The store is for the next start.

import { notifyPrefsChanged, onChannel, UI_PREFS_SYNC } from './bridge';
import { followOtherWindow } from './storage';

/** Per key, the newest change this window made or was told of. Events may overtake each
 *  other, and a window hears its own; neither may bring an older value back. */
const newest = new Map<string, number>();
let last = 0;

/** Call it after the write. `value` is what is in effect here now. */
export function sharePref(key: string, value: string): void {
  last = Math.max(Date.now(), last + 1);
  newest.set(key, last);
  notifyPrefsChanged({ key, value, at: last });
}

/** `cb` reads its preference as always, through `localKv`. An event without a value means
 *  only "read again". */
export function onPrefsChanged(cb: () => void): Promise<() => void> {
  return onChannel(UI_PREFS_SYNC, (p: unknown) => {
    const { key, value, at } = (p ?? {}) as { key?: unknown; value?: unknown; at?: unknown };
    if (typeof key === 'string' && typeof value === 'string' && typeof at === 'number' && at > (newest.get(key) ?? 0)) {
      newest.set(key, at);
      followOtherWindow(key, value);
    }
    cb();
  });
}
