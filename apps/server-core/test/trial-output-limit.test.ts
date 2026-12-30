// How much the model may write for a visitor without an account in a trial room, and that
// nobody else's request to the model has changed.
// docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Socket } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { trialOutputLimit } from '../src/compose/trial-output-limit';
import { compose, finishSpeech, rpc, startSpeech, startTrialRig, type TrialRig } from './helpers/trial-room-rig';

const HEARD = 'we meet this afternoon.'; // the speech engine stand-in's answer, with the full stop the relay adds
const POLISHED = 'We meet this afternoon.';
const SECOND_PASS = { delivery: 'none', prefs: { 'stt.refine': { enabled: true, min_utterance_ms: 1_000 } } };
const WAIT = { timeout: 15_000 };
const LONG = 60_000;

let rig: TrialRig | undefined;
afterEach(async () => { await rig?.close(); rig = undefined; });

interface Final { text: string; polish?: string; polish_reason?: string }

/** One sentence of [ms]; the words the phone gets for it. */
async function say(s: Socket, more: Record<string, unknown> = {}, ms = 1_500): Promise<Final> {
  const finals: Final[] = [];
  const seen = (f: Final): void => { finals.push(f); };
  s.on('stt:final', seen);
  expect(await startSpeech(s, more)).toMatchObject({ ok: true });
  await finishSpeech(s, ms);
  await vi.waitFor(() => { expect(finals).toHaveLength(1); }, WAIT);
  s.off('stt:final', seen);
  return finals[0]!;
}

const requests = async (n: number): Promise<Record<string, unknown>[]> => {
  await vi.waitFor(() => { expect(rig!.modelBodies).toHaveLength(n); }, WAIT);
  return rig!.modelBodies.map((b) => JSON.parse(b) as Record<string, unknown>);
};
const lengthOf = (r: Record<string, unknown>): unknown => ('max_tokens' in r ? r.max_tokens : 'none');

const visitor = async (): Promise<Socket> => (await rig!.pairPhone(await rig!.openRoom(), 'wb-00000000000000a1')).socket;

/** A phone and a computer of one account (in the cloud) or of nobody (a relay on a person's own computer). */
async function ownPhone(account?: string): Promise<Socket> {
  const auth = account === undefined ? {} : { jwt: rig!.jwtFor(account) };
  if (account !== undefined) rig!.handle.db.users.insert({ id: account, plan: 'free' });
  const pc = await rig!.connect(auth);
  const reg = await rpc(pc, 'pc:register', { device_name: 'Desk', client_instance_id: 'inst-ordinary0123' });
  const phone = await rig!.connect({});
  const ack = await rpc(phone, 'mobile:pair', { short_code: reg.short_code, pcid: reg.pcid, mobile_name: 'Phone' });
  expect(ack.error).toBeUndefined();
  return phone;
}

describe('a visitor without an account', () => {
  it('polish and the second pass get 32 more than the bytes of the text', async () => {
    rig = await startTrialRig();
    await say(await visitor(), SECOND_PASS);
    expect((await requests(2)).map(lengthOf)).toEqual([32 + HEARD.length, 32 + POLISHED.length]);
  }, LONG);

  it('so does a draft, up to 8,192; translate and organize keep the 8,192 they had', async () => {
    rig = await startTrialRig();
    const phone = await visitor();
    await compose(phone, { task: 'draft_polish', source_text: '今天下午开会' });
    await compose(phone, { task: 'draft_polish', source_text: '会'.repeat(3_000) });
    await compose(phone, { task: 'organize', source_text: HEARD });
    await compose(phone, { source_text: HEARD });
    expect((await requests(4)).map(lengthOf)).toEqual([32 + 18, 8_192, 8_192, 8_192]);
  }, LONG);

  it('a sentence the model did not finish is not given out as if it were whole', async () => {
    rig = await startTrialRig();
    Object.assign(rig.modelAnswer, { text: 'We meet this', finish: 'length' });
    const phone = await visitor();
    const second: unknown[] = [];
    phone.on('stt:refined', (f: unknown) => { second.push(f); });

    expect(await say(phone, SECOND_PASS)).toMatchObject({ text: HEARD, polish: 'skipped', polish_reason: 'llm_error' });
    expect(await requests(2)).toHaveLength(2); // the second pass was asked, and cut as well
    const draft = await compose(phone, { task: 'draft_polish', source_text: HEARD });
    expect(draft).toMatchObject({ kind: 'error', frame: { code: 'COMPOSE_OUTPUT_REJECTED' } });
    expect(second).toEqual([]);

    // The other way round, so that "nothing came" is known to mean something.
    Object.assign(rig.modelAnswer, { text: POLISHED, finish: 'stop' });
    expect(await say(phone, SECOND_PASS)).toMatchObject({ text: POLISHED, polish: 'applied' });
  }, LONG);
});

describe('everybody else is asked for exactly as before, without a maximum', () => {
  const speechAndDraft = async (phone: Socket): Promise<void> => {
    await say(phone, SECOND_PASS);
    await requests(2);
    await compose(phone, { task: 'draft_polish', source_text: HEARD });
    await compose(phone, { task: 'organize', source_text: HEARD });
    expect((await requests(4)).map(lengthOf)).toEqual(['none', 'none', 'none', 8_192]);
  };

  it('somebody who is signed in', async () => {
    rig = await startTrialRig();
    await speechAndDraft(await ownPhone('u-own'));
  }, LONG);

  it('a relay on a person\'s own computer', async () => {
    rig = await startTrialRig({ mode: 'standalone' });
    await speechAndDraft(await ownPhone());
  }, LONG);

  it('and a visitor\'s request differs in that one field only', async () => {
    rig = await startTrialRig();
    const own = await ownPhone('u-own');
    const theirs = await visitor();
    await say(own);
    await say(theirs);
    const [a, b] = await requests(2);
    const { max_tokens, ...rest } = b!;
    expect(max_tokens).toBe(32 + HEARD.length);
    expect(JSON.stringify(rest)).toBe(JSON.stringify(a));
  }, LONG);
});

describe('no honest answer is cut', () => {
  interface Pair { input: string; output: string }
  const dir = join(import.meta.dirname, 'fixtures');
  const pairs = readdirSync(dir).filter((f) => /^polish-guard.*\.jsonl$/.test(f))
    .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Pair))
    .filter((p) => typeof p.input === 'string' && typeof p.output === 'string');

  // One token is at least one byte, so bytes that fit are tokens that fit.
  it('every polished sentence of the repository fits even if each of its bytes were a token', () => {
    expect(pairs.length).toBeGreaterThan(900);
    expect(pairs.filter((p) => Buffer.byteLength(p.output) > trialOutputLimit(p.input))).toEqual([]);
  });

  it.each([
    ['Chinese', '嗯今天下午三点开会'], ['Japanese', 'えっと、今日の午後会議です'], ['Korean', '오늘 오후에 회의가 있습니다'],
    ['Russian', 'сегодня днём у нас встреча'], ['German', 'heute nachmittag treffen wir uns'], ['one letter', 'a'],
  ])('%s: the text itself and 32 bytes more', (_name, text) => {
    expect(trialOutputLimit(text)).toBe(Buffer.byteLength(text) + 32);
  });

  it('two minutes of the fastest speech stay under the 8,192', () => {
    expect(trialOutputLimit('a'.repeat(120 * 50))).toBe(6_032);
    expect(trialOutputLimit('a'.repeat(9_000))).toBe(8_192);
  });
});
