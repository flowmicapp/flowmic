// How often a visitor without an account may press, and how long the word list may
// be that goes to the model with every sentence he says.
// docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3.
// A real relay (test/helpers/trial-room-rig.ts).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket as ClientSocket } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compose, finishSpeech, logged, rpc, startSpeech, startTrialRig, type TrialRig } from './helpers/trial-room-rig';

const PHONE = 'wb-00000000000000a1';
let rig: TrialRig;
const cleanup: (() => void)[] = [];
afterEach(async () => { await rig.close(); vi.restoreAllMocks(); for (const fn of cleanup.splice(0)) fn(); });

const word = (i: number, k: string, len: number): string => `${k}${i}`.padEnd(len, 'x');
/** 100 terms, the most the phone lets anybody make. */
const card = (len: number, hints: number): { prefs: Record<string, unknown> } => ({
  prefs: { 'scenario.card': {
    professions: [], domains: [], packs: [],
    terms: Array.from({ length: 100 }, (_, i) => ({
      term: word(i, 'T', len), aliases: [], heard_as: Array.from({ length: hints }, (_, h) => word(i, `h${h}q`, len)),
    })),
  } },
});

/** Press and let go at once; gives the refusal, or 'ok'. */
async function tap(s: ClientSocket): Promise<string> {
  const ack = await startSpeech(s);
  if (ack.ok !== true) return `${ack.error} ${ack.message}`;
  await finishSpeech(s, 0);
  return 'ok';
}
const pressesOf = (uid: string): number | undefined =>
  (rig.handle.db.raw.prepare('SELECT presses FROM trial_presses WHERE anon_user_id=?').get(rig.anonIdOf(uid)) as { presses: number } | undefined)?.presses;

/** Somebody with an account, in his own room. */
async function ownRoom(): Promise<ClientSocket> {
  rig.handle.db.users.insert({ id: 'u-own', plan: 'free' });
  const pc = await rig.connect({ jwt: rig.jwtFor('u-own') });
  const reg = await rpc(pc, 'pc:register', { device_name: 'Desk', client_instance_id: 'inst-ordinary0123' });
  const phone = await rig.connect({});
  await rpc(phone, 'mobile:pair', { short_code: reg.short_code, pcid: reg.pcid, mobile_name: 'Phone' });
  return phone;
}

describe('presses of a visitor without an account', () => {
  it('are 240, twice what one-second presses without a pause can make of 120 seconds', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    rig.handle.db.raw.prepare('INSERT INTO trial_presses (anon_user_id, presses) VALUES (?, 239)').run(rig.anonIdOf(PHONE));
    expect([await tap(socket), await tap(socket)]).toEqual(['ok', 'QUOTA_EXCEEDED trial limit: presses']);
  });

  it('are counted for the identity, also when nothing was said, and over a new room and a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trial-presses-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const opts = { dbPath: join(dir, 'relay.sqlite'), env: { FLOWMIC_WEB_ANON_PRESSES_PER_IDENTITY: '3' } };
    rig = await startTrialRig(opts);
    const first = await rig.pairPhone(await rig.openRoom(), PHONE);
    expect([await tap(first.socket), await tap(first.socket)]).toEqual(['ok', 'ok']);
    await rig.close();
    rig = await startTrialRig(opts);
    const { socket } = await rig.pairPhone(await rig.openRoom('wb-00000000000000f1'), PHONE);
    const lines = logged();
    expect([await tap(socket), await tap(socket)]).toEqual(['ok', 'QUOTA_EXCEEDED trial limit: presses']);
    expect(lines.filter((l) => l.includes('trial speech refused'))).toHaveLength(1);
    expect(pressesOf(PHONE)).toBe(3);
  });

  it('are not counted when the press is refused for another reason', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    expect((await startSpeech(socket, card(40, 8))).error).toBe('QUOTA_EXCEEDED');
    expect(pressesOf(PHONE)).toBeUndefined();
  });

  it('of a signed-in speaker and of an ordinary room are not counted', async () => {
    rig = await startTrialRig({ env: { FLOWMIC_WEB_ANON_PRESSES_PER_IDENTITY: '0' } });
    const own = await ownRoom();
    expect(await tap(own)).toBe('ok');
    const guest = await rig.pairPhone(await rig.openRoom(), PHONE, { jwt: rig.jwtFor('u-own') });
    expect(await tap(guest.socket)).toBe('ok');
    expect(rig.handle.db.raw.prepare('SELECT COUNT(*) AS n FROM trial_presses').get()).toEqual({ n: 0 });
  });
});

describe('the word list that goes with every sentence', () => {
  it('may be as long as for translate: the same list passes both or neither', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    for (const [list, fits] of [[card(12, 2), true], [card(40, 0), true], [card(40, 8), false]] as const) {
      const spoken = await startSpeech(socket, list);
      if (spoken.ok) await finishSpeech(socket, 0);
      const translated = await compose(socket, { source_text: 'hello', ...list });
      expect([spoken.ok ?? spoken.message, translated.frame.code !== 'QUOTA_EXCEEDED'])
        .toEqual([fits ? true : 'trial limit: around', fits]);
    }
  });

  it('is not measured in an ordinary room', async () => {
    rig = await startTrialRig();
    expect((await startSpeech(await ownRoom(), card(40, 8))).ok).toBe(true);
  });
});
