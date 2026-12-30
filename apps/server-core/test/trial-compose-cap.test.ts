// What a visitor without an account may ask the language model for, in the room
// the website makes for him. docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3.
//
// Every case runs a real relay (test/helpers/trial-room-rig.ts) and counts the
// requests that reached the model stand-in, not the answer alone: an error frame
// sent beside a call that still went out would look the same to the phone.
//
// Before these limits existed, all of the calls refused below reached the model,
// among them one of 1,200,000 characters and fifteen from an identity whose 120
// seconds had been gone for an hour.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DICTIONARY_PACKS, safeParseEvent, type TrialLimit } from '@flowmic/protocol';
import type { Socket as ClientSocket } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTrialComposeGate, TRIAL_LIMIT_OF, type TrialComposeGate, type TrialComposeRequest } from '../src/billing/trial-compose-gate';
import type { TrialComposeCallsRepo } from '../src/db/repos/trial-compose-calls.repo';
import { DEMO_PAYER, compose, logged, rpc, startTrialRig, type DemoRoom, type TrialRig } from './helpers/trial-room-rig';

const PHONE = 'wb-00000000000000a1';
const PHONE_2 = 'wb-00000000000000a2';
/** A second page: one room holds one phone at a time. */
const PAGE_2 = 'wb-00000000000000f1';
const LINE = '今天下午开会';
const HOUR = 3_600_000;

let rig: TrialRig | undefined;
const cleanup: (() => void)[] = [];
afterEach(async () => {
  await rig?.close();
  rig = undefined;
  last = undefined;
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0)) fn();
});

/** [limit]: what the visitor is told it was (docs/rebuild/04 §3.4-b); null = the frame has no such key. */
async function refused(call: ReturnType<typeof compose>, limit: TrialLimit | null): Promise<void> {
  const r = await call;
  expect({ kind: r.kind, code: r.frame.code }).toEqual({ kind: 'error', code: 'QUOTA_EXCEEDED' });
  expect('trial_limit' in r.frame ? r.frame.trial_limit : null).toBe(limit);
  expect(r.frame.message.length).toBeGreaterThan(0);
}

let last: ClientSocket | undefined;
/** The room holds one phone at a time, so the one before has to be gone first. */
async function phoneAfterPhone(room: DemoRoom, uid: string): Promise<ClientSocket> {
  const before = last?.id;
  last?.disconnect();
  await vi.waitFor(() => { expect(before !== undefined && rig!.handle.io.sockets.sockets.has(before)).toBe(false); });
  last = (await rig!.pairPhone(room, uid)).socket;
  return last;
}

describe('translate and organize for a visitor without an account', () => {
  it('takes 3,000 characters and refuses 3,001, counting a rare character as one', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    // U+20BB7 is two UTF-16 units; the limit is about characters.
    expect((await compose(socket, { source_text: '𠮷'.repeat(3_000) })).kind).toBe('done');
    expect(rig.modelCalls).toHaveLength(1);
    await refused(compose(socket, { source_text: '字'.repeat(3_001) }), 'text_too_long');
    await refused(compose(socket, { source_text: '字'.repeat(1_200_000) }), 'text_too_long');
    expect(rig.modelCalls).toHaveLength(1);
  });

  it('measures the words after the visitor\'s own word list has replaced them', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    const list = (terms: unknown[]): Record<string, unknown> =>
      ({ prefs: { 'scenario.card': { professions: [], domains: [], packs: [], terms } } });
    const long = list([{ term: '字'.repeat(40), aliases: ['吧'] }]);
    await refused(compose(socket, { source_text: '吧'.repeat(3_000), ...long }), 'text_too_long');
    await refused(compose(socket, { task: 'organize', source_text: LINE, request: '吧'.repeat(500), ...long }), null);
    expect(rig.modelCalls).toHaveLength(0);
    // The words themselves still replace.
    expect((await compose(socket, { source_text: '飞麦克', ...list([{ term: 'FlowMic', aliases: ['飞麦克'] }]) })).kind).toBe('done');
    expect(rig.modelCalls).toEqual(['FlowMic']);
  });

  it('takes a word list as long as the phone lets anybody make it, and refuses one blown up with hints', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    const word = (i: number, k: string, len: number): string => `${k}${i}`.padEnd(len, 'x');
    const card = (len: number, hints: number): Record<string, unknown> => ({
      prefs: { 'scenario.card': {
        professions: ['Doctor'], domains: ['Medicine'], packs: DICTIONARY_PACKS.map((p) => p.id),
        terms: Array.from({ length: 100 }, (_, i) => ({
          term: word(i, 'T', len), aliases: [word(i, 'a', len), word(i, 'b', len)],
          heard_as: Array.from({ length: hints }, (_, h) => word(i, `h${h}q`, len)),
        })),
      } },
    });
    const request = { task: 'organize', source_text: LINE, request: 'Write a short, polite mail to my manager.' };
    // The stand-in always answers the same English sentence, so the output check may
    // refuse it; that is after the model was asked, which is what counts here.
    expect((await compose(socket, { ...request, ...card(12, 2) })).frame.code).not.toBe('QUOTA_EXCEEDED');
    expect((await compose(socket, { ...request, ...card(40, 0) })).frame.code).not.toBe('QUOTA_EXCEEDED');
    await refused(compose(socket, { ...request, ...card(40, 8) }), null);
    expect(rig.modelCalls).toHaveLength(2);
  });

  it('does not read the name the page gives as its program', async () => {
    rig = await startTrialRig();
    const room = await rig.openRoom();
    const { socket } = await rig.pairPhone(room, PHONE);
    // The page's return asks every phone whether it is still there; one that stays
    // silent is put out of the room and would never see the forwarded name.
    socket.on('sys:ping', (ping: { nonce: string }) => { socket.emit('sys:pong', { nonce: ping.nonce, ok: true }); });
    const page = await rig.connect({ token: room.room_token });
    expect((await rpc(page, 'pc:reconnect', { token: room.room_token })).error).toBeUndefined();
    const forwarded = new Promise((seen) => { socket.once('focus:state', seen); });
    page.emit('focus:state', { window_title: 'x', process_name: 'NAMEFROMPAGE' });
    await forwarded;
    const r = await compose(socket, { source_text: LINE, prefs: { 'scenario.inference': { granted: true, granted_for: 'external' } } });
    expect(r.kind).toBe('done');
    await new Promise((done) => { setTimeout(done, 100); });
    expect(rig.modelCalls).toEqual([LINE]);
  });

  it('refuses a language name that is not a name, since it goes into the prompt', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    await refused(compose(socket, { source_text: LINE, target_lang: 'x'.repeat(65) }), null);
    await refused(compose(socket, { source_text: LINE, source_lang: 'x'.repeat(65) }), null);
    expect(rig.modelCalls).toHaveLength(0);
  });

  it('answers thirty calls and refuses the next, also after a new room and a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trial-cap-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'relay.sqlite');
    rig = await startTrialRig({ dbPath });
    const first = await rig.pairPhone(await rig.openRoom(), PHONE);
    // At the same time, so that a count taken after the answer would let all through.
    await Promise.all(Array.from({ length: 29 }, () => compose(first.socket, { source_text: LINE })));
    expect(rig.modelCalls).toHaveLength(29);
    await rig.close();

    rig = await startTrialRig({ dbPath });
    const again = await rig.pairPhone(await rig.openRoom(), PHONE);
    expect((await compose(again.socket, { source_text: LINE })).kind).toBe('done');
    await refused(compose(again.socket, { source_text: LINE }), 'visitor_spent');
    expect(rig.modelCalls).toHaveLength(1);
    // Another visitor, on another page, has his own thirty.
    const other = await rig.pairPhone(await rig.openRoom(PAGE_2), PHONE_2);
    expect((await compose(other.socket, { source_text: LINE })).kind).toBe('done');
  });

  it('a new browser id on the same code gets no new calls', async () => {
    rig = await startTrialRig();
    const room = await rig.openRoom();
    let done = 0;
    // Three is as many phones as one page takes (test/trial-room-phones.test.ts).
    for (let n = 1; n <= 3; n++) {
      const s = await phoneAfterPhone(room, `wb-00000000000000b${n}`);
      for (let i = 0; i < 15; i++) if ((await compose(s, { source_text: LINE })).kind === 'done') done += 1;
    }
    expect(done).toBe(30);
    expect(rig.modelCalls).toHaveLength(30);
    const honest = await rig.pairPhone(await rig.openRoom(PAGE_2), PHONE_2);
    expect((await compose(honest.socket, { source_text: LINE })).kind).toBe('done');
  });

  it('counts a call the model failed to answer', async () => {
    rig = await startTrialRig({ env: { FLOWMIC_WEB_ANON_COMPOSE_PER_IDENTITY: '1', FLOWMIC_MANAGED_LLM_ENDPOINT: 'http://127.0.0.1:9/v1' } });
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    expect((await compose(socket, { source_text: LINE })).frame.code).not.toBe('QUOTA_EXCEEDED');
    await refused(compose(socket, { source_text: LINE }), 'visitor_spent');
  });

  it('stops the whole site at its daily number, and starts again the next UTC day', async () => {
    let now = Date.UTC(2026, 11, 24, 23, 0);
    rig = await startTrialRig({ env: { FLOWMIC_WEB_ANON_COMPOSE_PER_DAY: '2' }, overrides: { now: () => now } });
    const a = await rig.pairPhone(await rig.openRoom(), PHONE);
    const b = await rig.pairPhone(await rig.openRoom(PAGE_2), PHONE_2);
    expect((await compose(a.socket, { source_text: LINE })).kind).toBe('done');
    expect((await compose(b.socket, { source_text: LINE })).kind).toBe('done');
    // The identity is swept after 48 hours; what it cost today must stay counted.
    const sweep = rig.handle.db.raw.prepare('DELETE FROM users WHERE id=?');
    for (const uid of [PHONE, 'wb-00000000000000f0']) sweep.run(rig.anonIdOf(uid));
    await refused(compose(b.socket, { source_text: LINE }), 'day_spent');
    now = Date.UTC(2026, 11, 25, 0, 1);
    expect((await compose(b.socket, { source_text: LINE })).kind).toBe('done');
    expect(rig.modelCalls).toHaveLength(3);
    // The row of the identity that is gone has no reader left once its day is over.
    expect(rig.handle.db.raw.prepare('SELECT COUNT(*) AS n FROM trial_compose_calls').get()).toEqual({ n: 2 });
  });

  it('the last sentence of the 120 seconds is still translated; an hour later nothing is', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    const id = rig.anonIdOf(PHONE);
    rig.seedUsed(id, 120_000, Date.now() - 5_000);
    expect((await compose(socket, { source_text: LINE })).kind).toBe('done');
    rig.setLastUsed(id, Date.now() - HOUR);
    await refused(compose(socket, { source_text: LINE }), 'visitor_spent');
    expect(rig.modelCalls).toHaveLength(1);
  });

  it('holds on the page itself and on a socket that shows only the pairing token', async () => {
    rig = await startTrialRig({ env: { FLOWMIC_WEB_ANON_COMPOSE_PER_IDENTITY: '1' } });
    const room = await rig.openRoom();
    const { ack } = await rig.pairPhone(room, PHONE);
    for (const token of [room.room_token, ack.mobile_token]) {
      const s = await rig.connect({ token });
      await refused(compose(s, { source_text: '字'.repeat(3_001) }), 'text_too_long');
    }
    // Both sockets are the page's identity: one call between them.
    const page = await rig.connect({ token: room.room_token });
    expect((await compose(page, { source_text: LINE })).kind).toBe('done');
    const bare = await rig.connect({ token: ack.mobile_token });
    await refused(compose(bare, { source_text: LINE }), 'visitor_spent');
    expect(rig.modelCalls).toHaveLength(1);
  });

  it('refuses a phone whose identity was swept while it stayed connected', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    rig.handle.db.raw.prepare('DELETE FROM users WHERE id=?').run(rig.anonIdOf(PHONE));
    await refused(compose(socket, { source_text: LINE }), null);
  });

  it('writes one line with the rule and the numbers, and no text', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    const lines = logged();
    await refused(compose(socket, { source_text: 'SECRETWORD '.repeat(400) }), 'text_too_long');
    const own = lines.filter((l) => l.includes('trial compose refused'));
    expect(own).toHaveLength(1);
    expect(own[0]).toContain('length');
    expect(own[0]).toContain('4400');
    expect(own[0]).toContain('3000');
    expect(lines.join('\n')).not.toContain('SECRETWORD');
    expect(own[0]).not.toContain('127.0.0.1');
  });
});

// REVERSE CONTROL (2026-12-29): no field sent from compose.handler.ts, 11 red in this
// file; the field put on an account's own refusal as well, the last case here red.
describe('which limit it was', () => {
  it('the page used up by other phones is this trial\'s own, and an unchecked visitor\'s daily number is the day\'s', async () => {
    rig = await startTrialRig({ env: { FLOWMIC_WEB_ANON_COMPOSE_PER_PAGE: '1', FLOWMIC_WEB_ANON_UNCHECKED_ENABLED: '1', FLOWMIC_WEB_ANON_UNCHECKED_COMPOSE_PER_DAY: '0' } });
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    rig.handle.db.trials.markUnchecked(rig.anonIdOf(PHONE), 2);
    await refused(compose(socket, { source_text: LINE }), 'day_spent');
    rig.handle.db.raw.exec('DELETE FROM trial_unchecked');
    expect((await compose(socket, { source_text: LINE })).kind).toBe('done');
    await refused(compose(socket, { source_text: LINE }), 'visitor_spent');
  });

  it('the answer to the call itself says the same as the event', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    const ask = (more: Record<string, unknown>): Promise<Record<string, unknown>> =>
      rpc(socket, 'compose:start', { task: 'translate', target_lang: 'en', request_id: 'k', ...more });
    expect(await ask({ source_text: '字'.repeat(3_001) })).toEqual({ error: 'QUOTA_EXCEEDED', message: 'trial limit: length', trial_limit: 'text_too_long' });
    expect(await ask({ source_text: LINE, source_lang: 'x'.repeat(65) })).toEqual({ error: 'QUOTA_EXCEEDED', message: 'trial limit: language' });
  });

  it('nothing else in the frame changed, and the client\'s own reading of it keeps the value', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    const { frame } = await compose(socket, { source_text: '字'.repeat(3_001) });
    const { trial_limit, ...rest } = frame;
    expect(rest).toEqual({ code: 'QUOTA_EXCEEDED', message: 'trial limit: length', request_id: frame.request_id });
    const read = safeParseEvent('compose:error', frame);
    expect(read.success && read.data).toMatchObject({ trial_limit });
  });

  it('has an answer for each rule, and none for the four that no sentence fits', () => {
    expect(TRIAL_LIMIT_OF).toEqual({
      length: 'text_too_long', replaced_length: 'text_too_long',
      per_identity: 'visitor_spent', per_page: 'visitor_spent', time_used: 'visitor_spent',
      per_day: 'day_spent', unchecked_per_day: 'day_spent',
      around: null, language: null, replica: null, identity: null,
    });
  });

  /** Everything the model wrote for [account] this cycle, at its limit. */
  function spend(account: string): void {
    const { db, billing } = rig!.handle;
    db.usage.increment(account, billing.usagePeriodKey(account), { llm_tokens_out: billing.effectiveLimits(account).llm_tokens });
  }

  it('an account\'s own limit never says so: signed in in the trial room, and the paying account behind a visitor', async () => {
    rig = await startTrialRig();
    rig.handle.db.users.insert({ id: 'u-own', plan: 'free' });
    const own = await rig.pairPhone(await rig.openRoom(), PHONE, { jwt: rig.jwtFor('u-own') });
    const visitor = await rig.pairPhone(await rig.openRoom(PAGE_2), PHONE_2);
    for (const s of [own.socket, visitor.socket]) expect((await compose(s, { source_text: LINE })).kind).toBe('done');
    spend('u-own');
    await refused(compose(own.socket, { source_text: LINE }), null);
    expect((await compose(visitor.socket, { source_text: LINE })).kind).toBe('done');
    spend(DEMO_PAYER);
    await refused(compose(visitor.socket, { source_text: LINE }), null);
    expect(rig.modelCalls).toHaveLength(3);
  });
});

describe('when a call cannot be counted', () => {
  /** An answer, the reason of the database rather than of a limit, and no model. */
  async function answered(r: TrialRig, s: ClientSocket): Promise<void> {
    const before = r.modelCalls.length;
    const out = await compose(s, { source_text: LINE });
    expect({ kind: out.kind, code: out.frame.code }).toEqual({ kind: 'error', code: 'SETTINGS_SYNC_FAIL' });
    expect(r.modelCalls).toHaveLength(before);
    const ack = await rpc(s, 'compose:start', { task: 'translate', target_lang: 'en', source_text: LINE, request_id: 'k' });
    expect(ack.error).toBe('SETTINGS_SYNC_FAIL');
  }

  it('the visitor is told so when the table cannot be read, and is served when it is back', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    rig.handle.db.raw.exec('ALTER TABLE trial_compose_calls RENAME TO away');
    await answered(rig, socket);
    rig.handle.db.raw.exec('ALTER TABLE away RENAME TO trial_compose_calls');
    expect((await compose(socket, { source_text: LINE })).kind).toBe('done');
  });

  it('the visitor is told so when the count cannot be written', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    rig.handle.db.raw.exec(
      "CREATE TRIGGER full_disk BEFORE INSERT ON trial_compose_calls BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
    );
    await answered(rig, socket);
  });

  it('the visitor is told so when another process holds the database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trial-cap-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'relay.sqlite');
    rig = await startTrialRig({ dbPath });
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    rig.handle.db.raw.exec('PRAGMA busy_timeout = 20');
    const other = new DatabaseSync(dbPath);
    other.exec('BEGIN IMMEDIATE');
    try { await answered(rig, socket); } finally { other.exec('ROLLBACK'); other.close(); }
    expect((await compose(socket, { source_text: LINE })).kind).toBe('done');
  });

  function gate(over: { isReplica?: boolean; owner?: string | null }): { admit: TrialComposeGate<TrialComposeRequest>['admit']; added: string[] } {
    const added: string[] = [];
    const calls: TrialComposeCallsRepo = {
      callsBy: () => 0, callsFrom: () => 0, callsOn: () => 0, uncheckedCallsOn: () => 0, add: (id, page) => { added.push(id, page); }, lastCountedAt: () => null,
    };
    const g = makeTrialComposeGate<TrialComposeRequest>({
      calls, dials: { composeMaxChars: 10, composeMaxAround: 10, composePerIdentity: 10, composePerPage: 10, composePerDay: 10, composeUncheckedPerDay: 0 },
      isUnchecked: () => false,
      inputSize: () => ({ text: 1, around: 1 }),
      isAnonymous: (id) => id.startsWith('anon'), remainingSttMs: () => 1_000,
      roomOwner: () => over.owner ?? null, isReplica: over.isReplica ?? false,
    });
    return { admit: g.admit, added };
  }
  // The demo account as payer and no identity of the phone's own: what a failed mint leaves.
  const NO_CAP = { userId: 'u-demo', deviceId: 'pc-1', kind: 'mobile', payerReason: 'demo' } as const;

  it('a replica refuses, because its table is overwritten by the next copy', () => {
    const g = gate({ isReplica: true, owner: 'anon-page' });
    expect(g.admit(NO_CAP, { source_text: 'a' })?.refusal?.rule).toBe('replica');
    expect(g.added).toEqual([]);
  });

  it('without an identity of its own a phone counts on the page, and with none at all it is refused', () => {
    const page = gate({ owner: 'anon-page' });
    expect(page.admit(NO_CAP, { source_text: 'a' })).toEqual({ refusal: null });
    expect(page.added).toEqual(['anon-page', 'anon-page']);
    for (const owner of [null, 'u-real']) expect(gate({ owner }).admit(NO_CAP, { source_text: 'a' })?.refusal?.rule).toBe('identity');
  });
});

describe('who these limits leave alone', () => {
  const TIGHT = {
    FLOWMIC_WEB_ANON_COMPOSE_MAX_CHARS: '1',
    FLOWMIC_WEB_ANON_COMPOSE_MAX_AROUND: '1',
    FLOWMIC_WEB_ANON_COMPOSE_PER_PAGE: '0',
    FLOWMIC_WEB_ANON_COMPOSE_PER_IDENTITY: '0',
    FLOWMIC_WEB_ANON_COMPOSE_PER_DAY: '0',
  };

  it('a signed-in speaker in a trial room, who pays for himself', async () => {
    rig = await startTrialRig({ env: TIGHT });
    rig.handle.db.users.insert({ id: 'u-own', plan: 'free' });
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE, { jwt: rig.jwtFor('u-own') });
    for (let i = 0; i < 11; i++) expect((await compose(socket, { source_text: LINE })).kind).toBe('done');
    expect((await compose(socket, { source_text: '字'.repeat(3_001) })).kind).toBe('done');
    expect(rig.modelCalls).toHaveLength(12);
  });

  it('an ordinary room, with and without a signed-in phone', async () => {
    rig = await startTrialRig({ env: TIGHT });
    rig.handle.db.users.insert({ id: 'u-pc', plan: 'free' });
    for (const [i, auth] of [{}, { jwt: rig.jwtFor('u-pc') }].entries()) {
      const pc = await rig.connect({ jwt: rig.jwtFor('u-pc') });
      const reg = await rpc(pc, 'pc:register', { device_name: 'Desk', client_instance_id: `inst-ordinary012${i}` });
      const s = await rig.connect(auth);
      const ack = await rpc(s, 'mobile:pair', { short_code: reg.short_code, pcid: reg.pcid, mobile_name: 'Phone' });
      expect(ack.error, JSON.stringify(ack)).toBeUndefined();
      expect((await compose(s, { source_text: '字'.repeat(3_001) })).kind).toBe('done');
      for (let n = 0; n < 11; n++) expect((await compose(s, { source_text: LINE })).kind).toBe('done');
    }
    expect(rig.modelCalls).toHaveLength(24);
    expect(rig.handle.db.raw.prepare('SELECT COUNT(*) AS n FROM trial_compose_calls').get()).toEqual({ n: 0 });
  });
});
