// Visitors whose request carries no ticket of the human check (a switch, off by
// default). docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3.
// A real relay (test/helpers/trial-room-rig.ts).

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEMO_PAYER, compose, finishSpeech, logged, startSpeech, startTrialRig, type DemoRoom, type TrialRig } from './helpers/trial-room-rig';

const ON = { FLOWMIC_WEB_ANON_UNCHECKED_ENABLED: '1' };
const page = (n: number): string => `wb-00000000000000f${n}`;
const phone = (n: number): string => `wb-00000000000000a${n}`;
const MINUTE = 60_000;

let rig: TrialRig;
afterEach(async () => { await rig.close(); vi.restoreAllMocks(); });

const anon = (uid: string, ticket?: string): ReturnType<TrialRig['post']> =>
  rig.post('/api/web/anon', { device_uid: uid, ...(ticket === undefined ? {} : { turnstile: ticket }) });
const room = (token: string): ReturnType<TrialRig['post']> =>
  rig.post('/api/web/rooms', { auth: { kind: 'anon_token' } }, { authorization: `Bearer ${token}` });
const both = (r: { status: number; body: Record<string, any> }): [number, string | undefined] => [r.status, r.body.error];

async function openWithout(uid: string): Promise<DemoRoom> {
  const a = await anon(uid);
  expect(both(a)).toEqual([200, undefined]);
  const r = await room(a.body.anon_token);
  expect(both(r)).toEqual([200, undefined]);
  return { anon_token: a.body.anon_token, room_token: r.body.room_token, code: r.body.code, pcid: r.body.pcid };
}

/** [n] more pages without a ticket, from another address. */
function otherPages(n: number): string[] {
  return Array.from({ length: n }, () => {
    const { db } = rig.handle;
    const userId = randomUUID();
    db.users.insert({ id: userId, anonymous: true });
    db.trials.insert({
      anon_user_id: userId, ip_bucket: 'another-address', day: new Date().toISOString().slice(0, 10), grants_used: 0,
      ms_granted: 120_000, anon_token: `fm_${userId}`, token_expires_at: Date.now() + MINUTE,
      created_at: new Date().toISOString(), device_uid: null,
    });
    db.trials.markUnchecked(userId, 1);
    return userId;
  });
}

describe('with the switch off, which is the default', () => {
  it('a request without a ticket is refused as before, and nothing is written', async () => {
    rig = await startTrialRig();
    expect(both(await anon(page(0)))).toEqual([400, 'WEB_ROOM_TURNSTILE_FAILED']);
    expect(rig.handle.db.trials.findByDeviceUid(page(0))).toBeNull();
  });

  it('an identity made while it was on can open no room and say nothing more', async () => {
    rig = await startTrialRig();
    const kept = await rig.pairPhone(await rig.openRoom(page(1)), phone(1));
    rig.handle.db.trials.markUnchecked(rig.anonIdOf(phone(1)), 2);
    expect((await startSpeech(kept.socket)).message).toBe('trial limit: unchecked_daily');
    expect((await compose(kept.socket, { source_text: 'hello' })).frame.code).toBe('QUOTA_EXCEEDED');
    const late = await anon(page(2), 'ok');
    rig.handle.db.trials.markUnchecked(rig.anonIdOf(page(2)), 1);
    expect(both(await room(late.body.anon_token))).toEqual([503, 'WEB_DEMO_UNAVAILABLE']);
  });
});

describe('with the switch on', () => {
  it('the visitor gets the same 120 seconds, and a ticket that does not hold is still refused', async () => {
    rig = await startTrialRig({ env: ON });
    expect((await anon(page(0))).body).toMatchObject({ granted_ms: 120_000, remaining_ms: 120_000 });
    expect(both(await anon(page(1), 'bad'))).toEqual([400, 'WEB_ROOM_TURNSTILE_FAILED']);
  });

  it('three new pages a day from one address; a browser that was here before may return', async () => {
    rig = await startTrialRig({ env: ON });
    for (const n of [1, 2, 3]) expect((await anon(page(n))).status).toBe(200);
    expect(both(await anon(page(4)))).toEqual([429, 'WEB_ROOM_RATE_LIMITED']);
    expect((await anon(page(2))).status).toBe(200);
  });

  it('a page with a ticket is not held to the three', async () => {
    rig = await startTrialRig({ env: ON });
    for (const n of [1, 2, 3]) expect((await anon(page(n))).status).toBe(200);
    expect((await anon(page(4), 'ok')).status).toBe(200);
  });

  it('a number of live rooms, asked for the identity and again for the room, not counting his own', async () => {
    rig = await startTrialRig({ env: { ...ON, FLOWMIC_WEB_ANON_UNCHECKED_MAX_ACTIVE_ROOMS: '1' } });
    const early = await anon(page(1));
    const [other] = otherPages(1);
    expect((await room(early.body.anon_token)).status).toBe(200);
    expect((await room(early.body.anon_token)).status).toBe(200);
    expect(both(await room(`fm_${other}`))).toEqual([503, 'WEB_DEMO_UNAVAILABLE']);
    expect(both(await anon(page(2)))).toEqual([503, 'WEB_DEMO_UNAVAILABLE']);
    expect((await anon(page(3), 'ok')).status).toBe(200);
  });

  it('six minutes a day for all of them together, asked at the page, at pairing and at the press', async () => {
    rig = await startTrialRig({ env: ON });
    const open = await openWithout(page(1));
    const inside = await rig.pairPhone(await openWithout(page(2)), phone(2));
    rig.seedUsed(otherPages(1)[0]!, 6 * MINUTE);
    const lines = logged();
    const press = await startSpeech(inside.socket);
    expect({ error: press.error, message: press.message }).toEqual({ error: 'QUOTA_EXCEEDED', message: 'trial limit: unchecked_daily' });
    await expect(rig.pairPhone(open, phone(1))).rejects.toThrow('QUOTA_EXCEEDED');
    expect(both(await anon(page(3)))).toEqual([503, 'WEB_DEMO_UNAVAILABLE']);
    expect(lines.filter((l) => l.includes('unchecked_daily'))).toHaveLength(3);
    // Everybody else goes on: the site's own ceiling is far away.
    const checked = await rig.pairPhone(await rig.openRoom(page(4)), phone(4));
    expect((await startSpeech(checked.socket)).ok).toBe(true);
  });

  it('half of the paying account\'s cycle for all of them together, asked at the page, at pairing and at the press', async () => {
    rig = await startTrialRig({ env: ON });
    const { db, billing } = rig.handle;
    const open = await openWithout(page(1));
    const inside = await rig.pairPhone(await openWithout(page(2)), phone(2));
    // The cycle is made to begin twenty days ago, so that the days before today exist in it.
    const dayBack = (n: number): string => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    db.raw.prepare('UPDATE users SET created_at=? WHERE id=?').run(`${dayBack(20)}T00:00:00.000Z`, DEMO_PAYER);
    expect(billing.usagePeriod(DEMO_PAYER).start).toBe(dayBack(20));
    const spoke = db.raw.prepare('INSERT INTO trial_speech_days (day, ms, unchecked_ms) VALUES (?,?,?)');
    const half = billing.effectiveLimits(DEMO_PAYER).stt_minutes / 2;
    spoke.run(dayBack(21), 0, 2 * half * MINUTE); // the cycle before
    spoke.run(dayBack(20), 0, 5 * MINUTE);
    spoke.run(dayBack(3), 9 * MINUTE, (half - 5) * MINUTE - 1);
    expect((await startSpeech(inside.socket)).ok).toBe(true);
    await finishSpeech(inside.socket, 100);
    db.raw.prepare('UPDATE trial_speech_days SET unchecked_ms = unchecked_ms + 1 WHERE day=?').run(dayBack(3));

    const press = await startSpeech(inside.socket);
    expect({ error: press.error, message: press.message }).toEqual({ error: 'QUOTA_EXCEEDED', message: 'trial limit: unchecked_cycle' });
    await expect(rig.pairPhone(open, phone(1))).rejects.toThrow('unchecked_cycle');
    expect(both(await anon(page(3)))).toEqual([503, 'WEB_DEMO_UNAVAILABLE']);
    // The other half is there for whoever passed the check.
    const checked = await rig.pairPhone(await rig.openRoom(page(4)), phone(4));
    expect((await startSpeech(checked.socket)).ok).toBe(true);
  });

  it('that share is a dial, and a recording that runs now counts towards it', async () => {
    rig = await startTrialRig({ env: {
      // 0.3 percent of 31 days of twice 10 minutes: 111.6 s, less than one person may use.
      ...ON, FLOWMIC_WEB_ANON_DAILY_MINUTES: '10', FLOWMIC_WEB_ANON_UNCHECKED_CYCLE_PERCENT: '0.3',
    } });
    const a = await rig.pairPhone(await openWithout(page(1)), phone(1));
    const b = await rig.pairPhone(await openWithout(page(2)), phone(2));
    expect((await startSpeech(a.socket)).ok).toBe(true);
    expect((await startSpeech(b.socket)).message).toBe('trial limit: unchecked_cycle');
  });

  it('speech of a visitor who passed the check does not use up the six minutes', async () => {
    rig = await startTrialRig({ env: ON });
    const { socket } = await rig.pairPhone(await openWithout(page(1)), phone(1));
    await rig.openRoom(page(2));
    rig.seedUsed(rig.anonIdOf(page(2)), 30 * MINUTE);
    expect((await startSpeech(socket)).ok).toBe(true);
    await finishSpeech(socket, 500);
    await vi.waitFor(() => { expect(rig.handle.db.trials.msUncheckedOn(new Date().toISOString().slice(0, 10))).toBeGreaterThan(0); });
    expect(rig.handle.db.trials.msUncheckedOn(new Date().toISOString().slice(0, 10))).toBeLessThan(2_000);
  });

  it('recordings that run now count with all they may still use', async () => {
    rig = await startTrialRig({ env: { ...ON, FLOWMIC_WEB_ANON_UNCHECKED_DAILY_MINUTES: '2' } });
    const a = await rig.pairPhone(await openWithout(page(1)), phone(1));
    const b = await rig.pairPhone(await openWithout(page(2)), phone(2));
    expect((await startSpeech(a.socket)).ok).toBe(true);
    expect((await startSpeech(b.socket)).message).toBe('trial limit: unchecked_daily');
    await finishSpeech(a.socket, 500);
    await vi.waitFor(async () => { expect((await startSpeech(b.socket)).ok).toBe(true); });
  });

  it('a number of calls to the model a day for all of them together', async () => {
    rig = await startTrialRig({ env: { ...ON, FLOWMIC_WEB_ANON_UNCHECKED_COMPOSE_PER_DAY: '2' } });
    const { socket } = await rig.pairPhone(await openWithout(page(1)), phone(1));
    const kinds: string[] = [];
    for (let i = 0; i < 3; i++) kinds.push((await compose(socket, { source_text: `sentence ${i}` })).kind);
    expect(kinds).toEqual(['done', 'done', 'error']);
    expect(rig.modelCalls).toHaveLength(2);
    const checked = await rig.pairPhone(await rig.openRoom(page(2)), phone(2));
    expect((await compose(checked.socket, { source_text: 'hello' })).kind).toBe('done');
  });

  it('a passed check lifts these limits, for the page and for a phone that enters it, and for good', async () => {
    rig = await startTrialRig({ env: ON });
    await rig.pairPhone(await openWithout(page(1)), phone(1));
    const { trials } = rig.handle.db;
    expect([trials.uncheckedKind(rig.anonIdOf(page(1))), trials.uncheckedKind(rig.anonIdOf(phone(1)))]).toEqual([1, 2]);
    await rig.pairPhone(await rig.openRoom(page(2)), phone(1));
    expect(trials.uncheckedKind(rig.anonIdOf(phone(1)))).toBeNull();
    await anon(page(1), 'ok');
    expect(trials.uncheckedKind(rig.anonIdOf(page(1)))).toBeNull();
    await anon(page(1));
    expect(trials.uncheckedKind(rig.anonIdOf(page(1)))).toBeNull();
  });

  it('a phone that came in before the page passed the check is freed when it pairs again', async () => {
    rig = await startTrialRig({ env: ON });
    await rig.pairPhone(await openWithout(page(1)), phone(1));
    const { trials } = rig.handle.db;
    const checked = await rig.openRoom(page(1));
    expect(trials.uncheckedKind(rig.anonIdOf(phone(1)))).toBe(2);
    await rig.pairPhone(checked, phone(1));
    expect(trials.uncheckedKind(rig.anonIdOf(phone(1)))).toBeNull();
  });

  it('a page without a ticket never counts its phones from zero', async () => {
    rig = await startTrialRig({ env: ON });
    await openWithout(page(1));
    for (const n of [1, 2, 3]) rig.handle.db.trials.addPhone(rig.anonIdOf(page(1)), phone(n));
    await expect(rig.pairPhone(await openWithout(page(1)), phone(4))).rejects.toThrow('PAIR_EXPIRED_CODE');
  });
});
