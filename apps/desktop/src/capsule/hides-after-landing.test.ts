// The capsule comes up while somebody speaks and goes away once the text has landed
// (owner 2026-12-30). Rules 1 to 8 = docs/decisions/2026-12-30-owner-capsule-hides-after-landing.md,
// contract = docs/rebuild/07-DESKTOP-SPEC.md §4.
//
// Driven the way production drives it: the handlers `initCapsule` registers, the real
// 150 ms tick, the shared store the settings page writes. `shown()` reads what the native
// window was last told, not a flag of ours.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, Array<(p: unknown) => void>>();
const asked: string[] = [];
const store = new Map<string, string>();
let platform = 'windows';
vi.mock('../lib/credentials-at-rest', async (orig) => ({ ...((await orig()) as object), hostPlatform: () => platform }));
vi.mock('../lib/bridge', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  const shell = new Proxy({}, { get: (_t, name) => (...a: unknown[]) => { asked.push([String(name), ...a].join(' ')); return Promise.resolve(null); } });
  return {
    ...real,
    capsule: shell,
    appendForensic: () => {},
    onChannel: async (channel: string, cb: (p: unknown) => void) => {
      handlers.set(channel, [...(handlers.get(channel) ?? []), cb]);
      return () => {};
    },
  };
});

import { CH, UI_PREFS_SYNC } from '../lib/bridge';
import { CAPSULE_AUTOHIDE_KEY } from '../lib/capsule-autohide';
import { dismiss, initCapsule, state } from './controller';
import { vis } from './capsule-state';
import { REINJECT_FACE_MS, useRowReinject } from './use-row-reinject';

const PHONE = { connected: true, registered: true, mobiles: 1, channel: 'lan', primary: true, room_uuid: 'room-1' };
const GONE = { ...PHONE, mobiles: 0 };

const send = (channel: string, payload: unknown): void => {
  const to = handlers.get(channel);
  if (!to) throw new Error(`nobody listens on ${channel}`);
  for (const h of to) h(payload);
};
const after = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const shown = (): boolean => asked.filter((a) => a === 'surface' || a === 'hide').at(-1) === 'surface';

const press = (mode = 'realtime'): void => send(CH.audioStart, { sample_rate: 16000, channels: 1, encoding: 'pcm_s16le', mode, source_lang: 'en' });
const release = (): void => send(CH.audioStop, {});
const cancel = (): void => send(CH.audioStop, { discard: true });
const hear = (text: string, idx = 0): void => send(CH.sttInterim, { segment_idx: idx, text });
const recognise = (text: string, idx = 0, isSegment = false): void => send(CH.sttFinal, { segment_idx: idx, text, is_segment: isSegment });

let n = 0;
/** One delivery as this PC reports it: its row first, then the verdict. */
function deliver(text: string, verdict: Record<string, unknown> = {}, source: string | null = null): string {
  const id = `row-${(n += 1)}`;
  send(CH.historyUpdated, {
    channel: 'lan',
    item: { id, entry_type: 'transcript', mode: 'realtime', output_text: text, source_text: source, created_at: '2026-12-30T10:00:00Z', status: 'injected' },
  });
  send(CH.injectResult, { ok: true, mode: 'clipboard', inject_target: { window_title: 'Letter' }, row_id: id, channel: 'lan', ...verdict });
  return id;
}
const FAILED = { ok: false, mode: 'cached', error: 'INJECT_FOCUS_LOST', inject_target: undefined };
const say = (text: string): void => { press(); hear(text); release(); recognise(text); };
const turn = (on: boolean): void => { store.set(CAPSULE_AUTOHIDE_KEY, on ? 'on' : 'off'); send(UI_PREFS_SYNC, {}); };

let onFromTheStart = false;
beforeAll(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  });
  await initCapsule();
  onFromTheStart = vis.hidesByItself();
});
beforeEach(async () => {
  platform = 'windows';
  store.clear(); // never set: the state of everybody who updates
  send(UI_PREFS_SYNC, {});
  send(CH.connection, GONE);
  await after(4_000);
  asked.length = 0;
  send(CH.connection, PHONE);
  await after(300);
});

describe('rule 1: up while speaking, gone after the confirmation', () => {
  it('a phone connecting does not bring it up, nor does its next routine frame', async () => {
    send(CH.connection, PHONE);
    await after(15_000);
    expect(asked).not.toContain('surface');
  });

  it('pressing brings it up in the same instant, without waiting for a tick', () => {
    press();
    expect(shown()).toBe(true);
  });

  it('"Injected" stands 0.8 s, then the window goes', async () => {
    say('hello there');
    await after(300);
    deliver('hello there');
    await after(750);
    expect(state.form).toBe('just_injected');
    expect(shown()).toBe(true);
    await after(200);
    expect(shown()).toBe(false);
    expect(state.visible).toBe(false);
    await after(10_000);
    expect(shown()).toBe(false);
  });

  it('"Sent to the other computer" stands 3 s, then the window goes', async () => {
    say('hello there');
    deliver('hello there', { to_other_computer: true });
    await after(2_850);
    expect(state.form).toBe('just_injected');
    expect(shown()).toBe(true);
    await after(300);
    expect(shown()).toBe(false);
  });

  it('it goes with the confirmation still drawn, so the idle form never flashes', async () => {
    say('hello there');
    deliver('hello there');
    let formAtHide = '';
    for (let i = 0; i < 20 && formAtHide === ''; i += 1) {
      await after(50);
      if (!shown()) formAtHide = state.form;
    }
    expect(formAtHide).toBe('just_injected');
  });
});

describe('rule 2: every ok answer is a landing', () => {
  it.each([['unknown'], ['editable'], [undefined]])('focus evidence %s', async (focus_evidence) => {
    say('hello there');
    deliver('hello there', { focus_evidence });
    await after(1_000);
    expect(shown()).toBe(false);
  });
});

describe('rule 3: what did not land stays', () => {
  it.each<[string, Record<string, unknown>]>([
    ['not injected', FAILED],
    ['not certain', { ...FAILED, error: 'INJECT_SUBMISSION_UNCERTAIN' }],
    ['failed outright', { ok: false, mode: 'sendinput', error: 'INJECT_FAILED', inject_target: undefined }],
  ])('%s: until the ×', async (_what, verdict) => {
    say('hello there');
    deliver('hello there', verdict);
    await after(60_000);
    expect(shown()).toBe(true);
    dismiss();
    await after(5_000);
    expect(shown()).toBe(false);
  });

  it('until the next text lands', async () => {
    say('one');
    deliver('one', FAILED);
    await after(10_000);
    say('two');
    deliver('two');
    await after(700);
    expect(shown()).toBe(true);
    await after(300);
    expect(shown()).toBe(false);
  });

  it('a next press with nothing said does not take it away', async () => {
    say('one');
    deliver('one', FAILED);
    await after(3_000);
    press();
    await after(300);
    cancel();
    await after(10_000);
    expect(shown()).toBe(true);
  });

  it('until the phone leaves; its return does not bring it back', async () => {
    say('one');
    deliver('one', FAILED);
    await after(3_000);
    send(CH.connection, GONE);
    await after(300);
    expect(shown()).toBe(false);
    send(CH.connection, PHONE);
    await after(3_000);
    expect(shown()).toBe(false);
  });

  it('the phone in the background: gone, and back with the phone', async () => {
    say('one');
    deliver('one', FAILED);
    await after(3_000);
    send(CH.audioPause, {});
    await after(300);
    expect(shown()).toBe(false);
    send(CH.connection, PHONE); // the routine frame keeps coming
    await after(3_000);
    expect(shown()).toBe(false);
    send(CH.audioResume, {});
    expect(shown()).toBe(true);
  });

  it('a result that fails while the phone is in the background is there when it returns', async () => {
    say('one');
    send(CH.audioPause, {});
    await after(300);
    deliver('one', FAILED);
    await after(3_000);
    expect(shown()).toBe(false);
    send(CH.audioResume, {});
    expect(shown()).toBe(true);
  });

  it('a phone that opens its speaking page again brings it back too', async () => {
    say('one');
    deliver('one', FAILED);
    send(CH.audioPause, {});
    await after(3_000);
    send(CH.connection, { ...PHONE, presence_epoch: 901 });
    await after(300);
    expect(shown()).toBe(true);
  });

  it('recognised words without a result stay, through the watchdog and after it', async () => {
    say('a draft that waits on the phone');
    await after(60_000);
    expect(shown()).toBe(true);
    expect(state.speaking).toBe(false); // the × works
    deliver('a draft that waits on the phone'); // "send" on the phone
    await after(700);
    expect(shown()).toBe(true);
    await after(300);
    expect(shown()).toBe(false);
  });

  it('a preview whose final never comes stays too', async () => {
    press();
    hear('half a sentence');
    release();
    await after(20_000);
    expect(shown()).toBe(true);
  });

  it('a new room does not inherit it', async () => {
    say('one');
    deliver('one', FAILED);
    await after(3_000);
    send(CH.connection, { ...PHONE, room_uuid: 'room-2' });
    await after(300);
    expect(shown()).toBe(false);
  });
});

describe('rule 4: nothing was said', () => {
  it('sliding up to cancel takes it away at once, also with a preview on screen', async () => {
    press();
    hear('never mi');
    await after(300);
    cancel();
    await after(150);
    expect(shown()).toBe(false);
  });

  it('an empty final takes it away', async () => {
    press();
    release();
    await after(1_000);
    expect(shown()).toBe(true);
    recognise('');
    await after(150);
    expect(shown()).toBe(false);
  });

  it('silence without any answer takes it away after the 6 s watchdog', async () => {
    press();
    release();
    await after(5_800);
    expect(shown()).toBe(true);
    await after(400);
    expect(shown()).toBe(false);
  });

  it('a model that is still loading is not silence', async () => {
    press();
    release();
    for (let i = 0; i < 6; i += 1) {
      send(CH.sttEngineStatus, { provider: 'local', status: 'loading' });
      await after(5_000);
    }
    expect(shown()).toBe(true);
  });
});

describe('rule 5: not while anything is still spoken or waited for', () => {
  it('the late result of one sentence, while the next is being spoken', async () => {
    say('one');
    press();
    await after(300);
    deliver('one');
    for (let i = 0; i < 10; i += 1) { send(CH.sttLevel, { level: 0.4 }); await after(1_000); }
    expect(shown()).toBe(true);
    dismiss(); // refused: somebody is speaking
    await after(300);
    expect(shown()).toBe(true);
    release();
    recognise('two');
    deliver('two');
    await after(1_000);
    expect(shown()).toBe(false);
  });

  it('the late result of one sentence, while the next is waited for', async () => {
    say('one');
    say('two');
    await after(300);
    deliver('one');
    await after(3_000);
    expect(shown()).toBe(true);
    deliver('two');
    await after(700);
    expect(shown()).toBe(true);
    await after(300);
    expect(shown()).toBe(false);
  });

  it('a sentence whose closing final comes after the next press', async () => {
    press();
    release();
    press();
    recognise('one');
    deliver('one');
    for (let i = 0; i < 4; i += 1) { send(CH.sttLevel, { level: 0.4 }); await after(1_000); }
    expect(shown()).toBe(true);
    release();
    await after(1_000);
    expect(shown()).toBe(true);
    recognise('two', 1);
    deliver('two');
    await after(1_000);
    expect(shown()).toBe(false);
  });

  it('a result that comes after its sentence was given up on is not counted for the next', async () => {
    say('one');
    await after(7_000); // given up on, stays
    say('two');
    deliver('one');
    await after(2_000);
    expect(shown()).toBe(true);
    deliver('two');
    await after(1_000);
    expect(shown()).toBe(false);
  });

  it('a long recording that is typed piece by piece while the button is held', async () => {
    press();
    for (let i = 0; i < 4; i += 1) {
      hear(`piece ${i}`, i);
      await after(1_000);
      recognise(`piece ${i}`, i, true);
      deliver(`piece ${i}`);
      await after(3_000);
      expect(shown()).toBe(true);
    }
    release();
    await after(500);
    recognise('', 4); // it ended in a pause: nothing more is coming
    await after(1_000);
    expect(shown()).toBe(false);
  });

  it('a piece that failed keeps the window after the last one, unless that one landed', async () => {
    press();
    recognise('piece 0', 0, true);
    deliver('piece 0', FAILED);
    release();
    recognise('', 1);
    await after(10_000);
    expect(shown()).toBe(true);
  });

  it('translate and organize wait for one text, with its other wording', async () => {
    press('organize');
    recognise('first part.', 0, true);
    await after(1_000);
    release();
    recognise('second part.', 1);
    await after(9_000); // the phone's model is at work, longer than the watchdog
    expect(shown()).toBe(true);
    deliver('1. First. 2. Second.', {}, 'first part. second part.');
    await after(700);
    expect(shown()).toBe(true);
    await after(300);
    expect(shown()).toBe(false);
  });

  it('and that one text settles all of its pieces, also when its row names none of them', async () => {
    press('organize');
    recognise('first part.', 0, true);
    release();
    recognise('second part.', 1);
    deliver('1. Edited by hand.');
    await after(1_000);
    expect(shown()).toBe(false);
  });

  it('a late translation is matched by what was said, not taken for the next sentence', async () => {
    const translate = (text: string): void => { press('translate'); release(); recognise(text); };
    translate('eins');
    await after(7_000); // given up on, stays
    translate('zwei');
    deliver('one', {}, 'eins');
    await after(2_000);
    expect(shown()).toBe(true);
    deliver('two', {}, 'zwei');
    await after(1_000);
    expect(shown()).toBe(false);
  });

  it('one draft sent by hand answers for all the sentences in it', async () => {
    say('one thing');
    say('Another thing');
    await after(300);
    deliver('One thing, another thing.');
    await after(1_000);
    expect(shown()).toBe(false);
  });

  it('while it waits after a result, the wait still ends by itself', async () => {
    say('one');
    press();
    release(); // and nothing ever comes for this one
    deliver('one');
    await after(5_000);
    expect(shown()).toBe(true);
    await after(1_500);
    expect(shown()).toBe(false);
    expect(state.speaking).toBe(false);
  });

  it('words that come after the watchdog gave up bring it back until they land', async () => {
    press();
    release();
    await after(8_000);
    expect(shown()).toBe(false);
    recognise('it took a while');
    expect(shown()).toBe(true);
    await after(300);
    deliver('it took a while');
    await after(1_000);
    expect(shown()).toBe(false);
  });

  it('the same word twice: the first landing answers for one of them, the failure of the other stays', async () => {
    say('yes');
    say('yes');
    deliver('yes');
    await after(2_000);
    expect(shown()).toBe(true); // the second is still waited for
    deliver('yes', FAILED);
    await after(20_000);
    expect(shown()).toBe(true);
    say('yes');
    deliver('yes');
    await after(1_000);
    expect(shown()).toBe(false);
  });

  it('a short sentence is not answered by a longer one that contains it', async () => {
    say('Good, let us go');
    say('Good');
    deliver('Good, let us go');
    await after(2_000);
    expect(shown()).toBe(true);
    deliver('Good', FAILED);
    await after(20_000);
    expect(shown()).toBe(true);
  });

  it('a typed text landing first can hide it, and the failure of the sentence itself brings it back', async () => {
    say('the spoken one');
    deliver('typed on the phone');
    await after(2_000);
    expect(shown()).toBe(false);
    deliver('the spoken one', FAILED);
    expect(shown()).toBe(true); // at once
    await after(20_000);
    expect(shown()).toBe(true);
  });

  it('the same when both sentences were taken for one draft', async () => {
    say('go');
    say('now');
    deliver('Go there now.'); // typed; it happens to contain both
    await after(2_000);
    deliver('now', FAILED);
    await after(2_000);
    expect(shown()).toBe(true);
  });

  it('a sentence settled by a guess holds up nothing afterwards', async () => {
    say('no');
    deliver('Edited on the phone');
    await after(2_000);
    say('two');
    deliver('Now edited again'); // contains the first one, answers for the second
    await after(1_000);
    expect(shown()).toBe(false);
    await after(20_000);
    expect(shown()).toBe(false);
  });

  it('6 s without a frame while the button is down: the next words show it is still down', async () => {
    press();
    hear('piece 0', 0);
    recognise('piece 0', 0, true);
    deliver('piece 0');
    await after(8_000);
    expect(shown()).toBe(false); // nothing is heard, nothing is left
    for (let i = 1; i < 3; i += 1) {
      if (i === 1) hear(`piece ${i}`, i); // a piece may also come without a preview
      recognise(`piece ${i}`, i, true);
      deliver(`piece ${i}`);
      await after(3_000);
      expect(shown(), `piece ${i}`).toBe(true);
      if (i === 1) { await after(5_000); expect(shown()).toBe(false); }
    }
    release();
    recognise('last piece', 3);
    await after(2_000);
    expect(shown()).toBe(true);
    deliver('last piece');
    await after(1_000);
    expect(shown()).toBe(false);
  });

  it('a late last piece of the recording before does not count as letting the button go', async () => {
    say('one');
    press();
    release();
    press();
    recognise('late one'); // closes the released recording, not this one
    deliver('late one');
    deliver('one');
    await after(8_000);
    hear('still speaking');
    recognise('still speaking', 0, true);
    deliver('still speaking');
    await after(2_000);
    expect(shown()).toBe(true);
  });

  it('a new press ends the confirmation, and a cancel right after it does not bring it back', async () => {
    say('one');
    deliver('one', { to_other_computer: true });
    await after(300);
    press();
    cancel();
    await after(300);
    expect(shown()).toBe(false);
  });
});

describe('rule 6: the tray', () => {
  it('brings it up and leaves it up until the next text lands', async () => {
    send(CH.traySummon, {});
    expect(shown()).toBe(true);
    await after(60_000);
    expect(shown()).toBe(true);
    say('one');
    deliver('one');
    await after(1_000);
    expect(shown()).toBe(false);
  });

  it('without a phone it does nothing, also not later when one connects', async () => {
    send(CH.connection, GONE);
    send(CH.traySummon, {});
    await after(300);
    send(CH.connection, PHONE);
    await after(3_000);
    expect(asked).not.toContain('surface');
  });

  it('a press right after the × shows it, without waiting for the 2 s repair', async () => {
    send(CH.traySummon, {});
    await after(300);
    dismiss();
    press();
    expect(shown()).toBe(true);
  });

  it('× closes it again', async () => {
    send(CH.traySummon, {});
    await after(300);
    dismiss();
    await after(5_000);
    expect(shown()).toBe(false);
  });
});

describe('deliveries nobody spoke', () => {
  it.each<[string, Record<string, unknown>]>([
    ['a typed text', {}],
    ['a picture', { entry_kind: 'image' }],
    ['a typed text that failed', FAILED],
    ['an old text the PC holds back', { ...FAILED, error: 'INJECT_DEFERRED_NOT_AUTOINJECTED' }],
  ])('%s does not bring it up', async (_what, verdict) => {
    deliver('typed', verdict);
    await after(5_000);
    expect(asked).not.toContain('surface');
  });

  it('a picture that lands while a sentence is waited for does not end that wait', async () => {
    say('one');
    deliver('', { entry_kind: 'image' });
    await after(3_000);
    expect(shown()).toBe(true);
  });

  it('while the window is up they follow the same rule', async () => {
    send(CH.traySummon, {});
    await after(3_000);
    deliver('', { entry_kind: 'image' });
    await after(700);
    expect(shown()).toBe(true);
    await after(300);
    expect(shown()).toBe(false);
  });
});

describe('re-inject from the row', () => {
  const click = async (status: string): Promise<void> => {
    const row = useRowReinject(async () => ({ ran: true, status }));
    await row.reinjectLine(state.recent[0]!);
  };

  it('landed: gone once the check mark has stood', async () => {
    say('one');
    deliver('one', FAILED);
    await after(5_000);
    await click('injected');
    await after(REINJECT_FACE_MS - 300);
    expect(shown()).toBe(true);
    await after(600);
    expect(shown()).toBe(false);
  });

  it('not landed: stays', async () => {
    say('one');
    deliver('one', FAILED);
    await after(5_000);
    await click('cached');
    await after(20_000);
    expect(shown()).toBe(true);
  });
});

describe('rule 7: the switch', () => {
  it('is read when the capsule starts, before anybody changes anything', () => {
    expect(onFromTheStart).toBe(true);
  });

  it('off: the capsule is there while the phone is, as before', async () => {
    turn(false);
    expect(state.phonePresent).toBe(true);
    await after(150);
    expect(shown()).toBe(true); // back at once
    say('one');
    deliver('one');
    await after(10_000);
    expect(shown()).toBe(true);
  });

  it('on again: gone at once when idle, kept when something did not land', async () => {
    turn(false);
    await after(300);
    turn(true);
    await after(150);
    expect(shown()).toBe(false);

    turn(false);
    say('one');
    deliver('one', FAILED);
    await after(3_000);
    turn(true);
    await after(3_000);
    expect(shown()).toBe(true);
  });

  it('on in the middle of a sentence: stays until that one lands', async () => {
    turn(false);
    press();
    hear('one');
    await after(300);
    turn(true);
    await after(1_000);
    expect(shown()).toBe(true);
    release();
    recognise('one');
    deliver('one');
    await after(1_000);
    expect(shown()).toBe(false);
  });

  it('off without a phone brings nothing up', async () => {
    send(CH.connection, GONE);
    turn(false);
    await after(3_000);
    expect(asked).not.toContain('surface');
  });

  it('a × from before does not survive switching it off', async () => {
    send(CH.traySummon, {});
    dismiss();
    turn(false);
    await after(150);
    expect(shown()).toBe(true);
    say('one');
    deliver('one');
    await after(3_000);
    expect(shown()).toBe(true);
  });
});

describe('the switch reaches the capsule while its store still has the old value', () => {
  // The window's web process may see the write to the shared store later than the event.
  it('off, then on, each from the event alone', async () => {
    const at = Date.now();
    send(UI_PREFS_SYNC, { key: CAPSULE_AUTOHIDE_KEY, value: 'off', at });
    await after(150);
    expect(shown()).toBe(true);
    send(UI_PREFS_SYNC, { key: CAPSULE_AUTOHIDE_KEY, value: 'on', at: at + 1 });
    await after(150);
    expect(shown()).toBe(false);
  });
});

describe('rule 8: macOS', () => {
  it('keeps the old behaviour, whatever is stored', async () => {
    platform = 'darwin';
    for (const stored of [undefined, 'on']) {
      if (stored) store.set(CAPSULE_AUTOHIDE_KEY, stored);
      send(UI_PREFS_SYNC, {});
      await after(300);
      expect(shown()).toBe(true); // the phone is there, so it is asked to show
      say('one');
      deliver('one');
      await after(10_000);
      expect(shown()).toBe(true);
    }
  });
});

describe('the phone and the watchdog', () => {
  it('a phone that vanishes in the middle of a sentence takes it away, and late words do not bring it back', async () => {
    press();
    hear('one');
    await after(300);
    send(CH.connection, GONE);
    await after(150);
    expect(shown()).toBe(false);
    recognise('one');
    await after(300);
    expect(shown()).toBe(false);
    send(CH.connection, PHONE);
    await after(3_000);
    expect(shown()).toBe(false);
  });

  it('coming back from the background while idle does not bring it up', async () => {
    send(CH.audioPause, {});
    send(CH.audioResume, {});
    await after(3_000);
    expect(asked).not.toContain('surface');
  });
});
