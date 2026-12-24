// The site's daily ceiling for speech without an account, and how many recordings
// of one trial identity may run at once. docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3.
// A real relay with a speech engine stand-in (test/helpers/trial-room-rig.ts).

import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTrialSpeechPool } from '../src/billing/trial-speech-pool';
import { finishSpeech, logged, rpc, startSpeech, startTrialRig, type TrialRig } from './helpers/trial-room-rig';

const PHONE = 'wb-00000000000000a1';
const PHONE_2 = 'wb-00000000000000a2';
const PAGE_2 = 'wb-00000000000000f1';
const DAY = 86_400_000;

let rig: TrialRig | undefined;
afterEach(async () => { await rig?.close(); rig = undefined; vi.restoreAllMocks(); });

const usedToday = (r: TrialRig): number =>
  Number((r.handle.db.raw.prepare('SELECT ms FROM trial_speech_days WHERE day=?')
    .get(new Date().toISOString().slice(0, 10)) as { ms: number } | undefined)?.ms ?? 0);

async function eventually(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100; i++) { if (check()) return; await new Promise((r) => { setTimeout(r, 20); }); }
  throw new Error(`did not happen: ${what}`);
}

describe('the daily ceiling for all visitors without an account', () => {
  it('counts what is said today by an identity that was made yesterday, once', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    const id = rig.anonIdOf(PHONE);
    rig.handle.db.raw.prepare('UPDATE trial_ledger SET day=?').run(new Date(Date.now() - DAY).toISOString().slice(0, 10));
    expect((await startSpeech(socket)).ok).toBe(true);
    await finishSpeech(socket, 3_000);
    await eventually(() => usedToday(rig!) > 0, 'the sentence is counted');
    expect(usedToday(rig)).toBe(rig.handle.db.trials.msUsedByUser(id));
  });

  it('is asked at every audio:start, not only when the identity is made', async () => {
    rig = await startTrialRig({ env: { FLOWMIC_WEB_ANON_DAILY_MINUTES: '1' } });
    const a = await rig.pairPhone(await rig.openRoom(), PHONE);
    await rig.pairPhone(await rig.openRoom(PAGE_2), PHONE_2);
    rig.seedUsed(rig.anonIdOf(PHONE_2), 60_000);
    const lines = logged();
    const ack = await startSpeech(a.socket);
    expect(lines.filter((l) => l.includes('trial speech refused'))).toHaveLength(1);
    expect(lines.join('\n')).toContain('60000');
    expect(lines.join('\n')).not.toContain('127.0.0.1');
    expect({ error: ack.error, message: ack.message }).toEqual({ error: 'QUOTA_EXCEEDED', message: 'trial limit: global_daily' });
  });

  it('answers when the count cannot be read, and records again when it can', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    rig.handle.db.raw.exec('ALTER TABLE trial_speech_days RENAME TO away');
    const shown = new Promise<{ code: string }>((seen) => { socket.once('stt:error', seen); });
    expect((await startSpeech(socket)).error).toBe('SETTINGS_SYNC_FAIL');
    expect((await shown).code).toBe('SETTINGS_SYNC_FAIL');
    rig.handle.db.raw.exec('ALTER TABLE away RENAME TO trial_speech_days');
    expect((await startSpeech(socket)).ok).toBe(true);
  });

  it('is asked at pairing, before an identity is made', async () => {
    rig = await startTrialRig({ env: { FLOWMIC_WEB_ANON_DAILY_MINUTES: '1' } });
    const room = await rig.openRoom();
    rig.seedUsed(rig.anonIdOf('wb-00000000000000f0'), 60_000);
    await expect(rig.pairPhone(room, PHONE)).rejects.toThrow('QUOTA_EXCEEDED');
    expect(rig.handle.db.trials.findByDeviceUid(PHONE)).toBeNull();
  });

  it('does not touch a signed-in speaker in a trial room, nor an ordinary room', async () => {
    rig = await startTrialRig({ env: { FLOWMIC_WEB_ANON_DAILY_MINUTES: '1' } });
    const room = await rig.openRoom();
    rig.seedUsed(rig.anonIdOf('wb-00000000000000f0'), 60_000);
    rig.handle.db.users.insert({ id: 'u-own', plan: 'free' });
    const auth = { jwt: rig.jwtFor('u-own') };
    const guest = await rig.pairPhone(room, PHONE, auth);
    expect((await startSpeech(guest.socket)).ok).toBe(true);
    await finishSpeech(guest.socket, 500);

    const pc = await rig.connect(auth);
    const reg = await rpc(pc, 'pc:register', { device_name: 'Desk', client_instance_id: 'inst-ordinary0123' });
    const phone = await rig.connect({});
    await rpc(phone, 'mobile:pair', { short_code: reg.short_code, pcid: reg.pcid, mobile_name: 'Phone' });
    expect((await startSpeech(phone)).ok).toBe(true);
    await finishSpeech(phone, 500);
    await eventually(() => (rig!.handle.db.usage.listByUser('u-own')[0]?.stt_minutes ?? 0) > 0, 'the account is billed');
    expect(usedToday(rig)).toBe(60_000);
  });
});

describe('recordings of one identity at the same moment', () => {
  it('twelve run, the thirteenth is refused, and one that ended makes room', async () => {
    rig = await startTrialRig();
    const { ack } = await rig.pairPhone(await rig.openRoom(), PHONE);
    // A socket that shows only the pairing token counts on the page's identity, and
    // nothing limits how many such sockets there are.
    const sockets = await Promise.all(Array.from({ length: 14 }, () => rig!.connect({ token: ack.mobile_token })));
    const acks = await Promise.all(sockets.map((s) => startSpeech(s)));
    expect(acks.map((a) => a.message ?? 'ok')).toEqual([
      ...Array(12).fill('ok'), 'trial limit: live_recordings', 'trial limit: live_recordings',
    ]);
    await finishSpeech(sockets[0]!, 500);
    await eventually(() => usedToday(rig!) > 0, 'the first recording is settled');
    expect((await startSpeech(sockets[13]!)).ok).toBe(true);
  });

  /** The pool alone, with a clock of its own. Everybody has 120 seconds left. */
  function poolAt(clock: { now: number }, unchecked = false): (who: string) => string | { release(): void } {
    const pool = makeTrialSpeechPool<null>({
      isAnonymous: () => true, roomOwner: () => 'page',
      trials: {
        msUsedToday: () => 0, msUncheckedToday: () => 0, isUnchecked: () => unchecked, pressesOf: () => 0, addPress: () => {},
      },
      dailyMinutes: 600, uncheckedDailyMinutes: 6, uncheckedCycle: () => ({ usedMs: 0, limitMs: 600_000 }),
      remainingSttMs: () => 120_000, around: () => 0, maxAround: 1, pressesPerIdentity: 240, isReplica: false,
      now: () => clock.now,
    });
    return (who) => {
      const r = pool.start({ userId: 'payer', deviceId: 'room', payerReason: 'demo', capUserId: who } as never, null)!;
      return r.refusal === null ? r : r.refusal.rule;
    };
  }

  it('one whose end never arrives stops counting a minute after its seconds would have ended it', () => {
    const clock = { now: 1_000_000 };
    const start = poolAt(clock);
    for (let i = 0; i < 12; i++) expect(start('a')).toHaveProperty('release');
    clock.now += 179_999;
    expect(start('a')).toBe('live_recordings');
    clock.now += 1;
    expect(start('a')).toHaveProperty('release');
  });

  it('a visitor without a ticket who presses often counts as one person, for himself and for the others', () => {
    const start = poolAt({ now: 1_000_000 }, true);
    // Six minutes a day for all of them: two people at 120 s leave room for a third.
    for (let i = 0; i < 5; i++) expect(start('a')).toHaveProperty('release');
    for (let i = 0; i < 5; i++) expect(start('b')).toHaveProperty('release');
    expect(start('c')).toHaveProperty('release');
    expect(start('d')).toBe('unchecked_daily');
    expect(start('a')).toHaveProperty('release');
  });
});
