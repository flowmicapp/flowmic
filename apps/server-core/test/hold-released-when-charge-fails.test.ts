// A charge that cannot be written must not keep the seconds it wanted: they would stay
// held until the relay restarts, for everybody who is paid for by the same account.
// docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §12.
// A real relay with a speech engine stand-in (test/helpers/trial-room-rig.ts).

import type { Socket } from 'socket.io-client';
import { afterEach, expect, it, vi } from 'vitest';
import { DEMO_PAYER, finishSpeech, logged, rpc, startSpeech, startTrialRig, type TrialRig } from './helpers/trial-room-rig';

const TEXT = 'We meet this afternoon.';
/** What a busy machine may need. Only a test that is going to fail waits this long. */
const PATIENCE = 15_000;
const LONG = 60_000;
let rig: TrialRig;
afterEach(async () => { await rig.close(); vi.restoreAllMocks(); });

const msOf = (user: string): number => Math.round((rig.handle.db.usage.listByUser(user)[0]?.stt_minutes ?? 0) * 60_000);

async function say(s: Socket, ms: number): Promise<string[]> {
  const seen: string[] = [];
  const text = (f: { text: string }): void => { seen.push(f.text); };
  const end = (f: { reason: string }): void => { seen.push(`ended: ${f.reason}`); };
  s.on('stt:final', text); s.on('audio:auto-stopped', end);
  const ack = await startSpeech(s);
  if (ack.ok !== true) return [String(ack.message)];
  await new Promise((r) => { setTimeout(r, 60); });
  await finishSpeech(s, ms);
  await vi.waitFor(() => { expect(seen.some((x) => !x.startsWith('ended'))).toBe(true); }, { timeout: PATIENCE });
  await new Promise((r) => { setTimeout(r, 60); });
  s.off('stt:final', text); s.off('audio:auto-stopped', end);
  return seen;
}

it('an ordinary account goes on speaking after a charge that failed, with all its seconds and no more', async () => {
  rig = await startTrialRig();
  const { db } = rig.handle;
  db.users.insert({ id: 'u-own', plan: 'free' });
  const auth = { jwt: rig.jwtFor('u-own') };
  const pc = await rig.connect(auth);
  const reg = await rpc(pc, 'pc:register', { device_name: 'Desk', client_instance_id: 'inst-ordinary0123' });
  const phone = await rig.connect({});
  await rpc(phone, 'mobile:pair', { short_code: reg.short_code, pcid: reg.pcid, mobile_name: 'Phone' });
  // Three seconds are left of free's 120 minutes.
  db.usage.increment('u-own', rig.handle.billing.usagePeriodKey('u-own'), { stt_minutes: 120 - 3 / 60 });

  const lines = logged();
  db.raw.exec("CREATE TRIGGER refuse BEFORE UPDATE ON usage_records BEGIN SELECT RAISE(ABORT, 'refused'); END");
  expect(await say(phone, 1_000)).toEqual([TEXT]);
  db.raw.exec('DROP TRIGGER refuse');
  expect(lines.filter((l) => l.includes('stt usage NOT recorded'))).toHaveLength(1);
  expect(msOf('u-own')).toBe(120 * 60_000 - 3_000);

  expect(await say(phone, 1_000)).toEqual([TEXT]);
  expect(msOf('u-own')).toBe(120 * 60_000 - 2_000);
  await say(phone, 5_000);
  expect(msOf('u-own')).toBe(120 * 60_000);
}, LONG);

// The relay ends a recording by itself when the minutes or the length are used up. Nobody
// waits for that ending, so an error in it used to be an unhandled rejection, and an
// unhandled rejection shuts the relay down for everybody (production, 2026-12-24).
it('a charge that fails after the relay ended the recording is an error in the log, and the next recording is free to start', async () => {
  rig = await startTrialRig();
  const { db } = rig.handle;
  db.users.insert({ id: 'u-out', plan: 'free' });
  const pc = await rig.connect({ jwt: rig.jwtFor('u-out') });
  const reg = await rpc(pc, 'pc:register', { device_name: 'Desk', client_instance_id: 'inst-runsout01234' });
  const phone = await rig.connect({});
  await rpc(phone, 'mobile:pair', { short_code: reg.short_code, pcid: reg.pcid, mobile_name: 'Phone' });
  const full = 120 * 60_000;
  const LEFT = 1_500;
  db.usage.increment('u-out', rig.handle.billing.usagePeriodKey('u-out'), { stt_minutes: (full - LEFT) / 60_000 });
  // He holds the button until the relay says that it is over, 1.5 s after it began by the clock. [ms] of sound
  // are sent at once: all of it is there long before that, however late this process gets to run, so the charge
  // can be told exactly. `goOn`: he goes on speaking until the end.
  const speakUntilEnded = async (ms: number, goOn: boolean): Promise<string> => {
    let end = '';
    phone.once('audio:auto-stopped', (f: { reason: string }) => { end = f.reason; });
    expect((await startSpeech(phone)).ok).toBe(true);
    const chunk = (seq: number): void => { phone.emit('audio:chunk', { seq, data_b64: Buffer.alloc(3_200).toString('base64'), ts_ms: seq * 100 }); };
    let seq = 0;
    while (seq * 100 < ms) chunk(seq++);
    for (let i = 0; end === '' && i < 100; i += 1) {
      await new Promise((r) => { setTimeout(r, 100); });
      if (goOn) chunk(seq++);
    }
    await new Promise((r) => { setTimeout(r, 300); });
    return end;
  };

  const escaped: unknown[] = [];
  const note = (e: unknown): void => { escaped.push(e); };
  process.on('unhandledRejection', note);
  try {
    const lines = logged();
    db.raw.exec("CREATE TRIGGER refuse BEFORE UPDATE ON usage_records BEGIN SELECT RAISE(ABORT, 'refused'); END");
    expect(await speakUntilEnded(2_000, true)).toBe('quota_exhausted');
    db.raw.exec('DROP TRIGGER refuse');
    expect(escaped).toEqual([]);
    expect(lines.filter((l) => l.includes('stt usage NOT recorded'))).toHaveLength(1);
  } finally {
    process.off('unhandledRejection', note);
  }
  expect(msOf('u-out')).toBe(full - LEFT);
  await rpc(phone, 'audio:stop', {});
  // Less said than was left: what arrived is charged, not the 1.5 s of the clock.
  expect(await speakUntilEnded(1_000, false)).toBe('quota_exhausted');
  expect(msOf('u-out')).toBe(full - LEFT + 1_000);
  await rpc(phone, 'audio:stop', {});
  // More said than was left: what was left is charged, not what arrived.
  db.raw.prepare('UPDATE usage_records SET stt_minutes=? WHERE user_id=?').run((full - LEFT) / 60_000, 'u-out');
  expect(await speakUntilEnded(2_000, true)).toBe('quota_exhausted');
  expect(msOf('u-out')).toBe(full);
}, LONG);

it('a visitor whose identity was removed while his phone stayed connected is refused, and holds up nobody', async () => {
  rig = await startTrialRig();
  const { socket } = await rig.pairPhone(await rig.openRoom('wb-00000000000000f1'), 'wb-00000000000000a1');
  // It is removed in the middle of a sentence: that one cannot be charged to him.
  expect((await startSpeech(socket)).ok).toBe(true);
  rig.handle.db.raw.prepare('DELETE FROM users WHERE id=?').run(rig.anonIdOf('wb-00000000000000a1'));
  await finishSpeech(socket, 20_000);
  await vi.waitFor(() => { expect(msOf(DEMO_PAYER)).toBe(20_000); }, { timeout: PATIENCE });
  const lines = logged();
  for (let i = 0; i < 3; i++) expect(await say(socket, 20_000)).toEqual(['trial limit: identity']);
  expect(lines.filter((l) => l.includes('trial speech refused'))).toHaveLength(3);
  expect(msOf(DEMO_PAYER)).toBe(20_000);

  for (const n of [5, 6]) {
    const next = await rig.pairPhone(await rig.openRoom(`wb-00000000000000f${n}`), `wb-00000000000000a${n}`);
    expect(await say(next.socket, 2_000)).toEqual([TEXT]);
    expect(msOf(rig.anonIdOf(`wb-00000000000000a${n}`))).toBe(2_000);
  }
}, LONG);
