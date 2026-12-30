// What an account has SENT to the managed model has a ceiling of its own beside what the
// model has written (owner 2026-12-28). docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.6.
//
// A real relay, a phone and a computer of one signed-in account; the speech engine and the
// model are stand-ins (test/helpers/trial-room-rig.ts). The model stand-in reports 50 sent
// and 6 written for every request it gets.

import type { Socket } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenarioConsentRow } from '@flowmic/protocol';
import { STANDALONE_USER_ID } from '../src/bootstrap';
import { planLimits } from '../src/billing/plans';
import { compose, finishSpeech, logged, rpc, startSpeech, startTrialRig, type TrialRig } from './helpers/trial-room-rig';

const USER = 'u-own';
const HEARD = 'we meet this afternoon.';
const POLISHED = 'We meet this afternoon.';
const SECOND_PASS = { delivery: 'none', prefs: { 'stt.refine': { enabled: true, min_utterance_ms: 1_000 } } };
const LONG = 60_000;

let rig: TrialRig;
afterEach(async () => { await rig.close(); vi.restoreAllMocks(); });

async function pair(mode: 'saas' | 'standalone' = 'saas'): Promise<{ phone: Socket; pc: Socket }> {
  rig = await startTrialRig({ mode });
  if (mode === 'saas') rig.handle.db.users.insert({ id: USER, plan: 'free' });
  const pc = await rig.connect(mode === 'saas' ? { jwt: rig.jwtFor(USER) } : {});
  const reg = await rpc(pc, 'pc:register', { device_name: 'Desk', client_instance_id: 'inst-ordinary0123' });
  const phone = await rig.connect({});
  expect((await rpc(phone, 'mobile:pair', { short_code: reg.short_code, pcid: reg.pcid, mobile_name: 'Phone' })).error).toBeUndefined();
  return { phone, pc };
}

/** One sentence; every frame with words that the phone gets for it. */
async function say(s: Socket, more: Record<string, unknown> = {}): Promise<Record<string, unknown>[]> {
  const got: Record<string, unknown>[] = [];
  const seen = (f: Record<string, unknown>): void => { got.push(f); };
  s.on('stt:final', seen); s.on('stt:refined', seen);
  expect(await startSpeech(s, more)).toMatchObject({ ok: true });
  await finishSpeech(s, 1_500);
  await vi.waitFor(() => { expect(got.length).toBeGreaterThan(0); }, { timeout: 15_000 });
  await new Promise((r) => { setTimeout(r, 200); });
  s.off('stt:final', seen); s.off('stt:refined', seen);
  return got;
}

const row = (): { stt_minutes: number; llm_tokens_in: number; llm_tokens_out: number } =>
  rig.handle.db.usage.listByUser(USER)[0] ?? { stt_minutes: 0, llm_tokens_in: 0, llm_tokens_out: 0 };
const spend = (cells: { llm_tokens_in?: number; llm_tokens_out?: number }): void => {
  rig.handle.db.usage.increment(USER, rig.handle.billing.usagePeriodKey(USER), cells);
};

describe('when an account has reached a token ceiling', () => {
  it.each([
    ['sent', { llm_tokens_in: 30_000_000 }, 'llm input quota exceeded (used 30000000/30000000)'],
    ['written', { llm_tokens_out: 1_000_000 }, 'llm quota exceeded (used 1000000/1000000)'],
  ])('%s: the words still arrive, unpolished and marked so; translate and organize are refused; the model is not asked', async (_what, used, sentence) => {
    const { phone } = await pair();
    spend(used);
    const lines = logged();
    const frames = await say(phone, SECOND_PASS);
    expect(frames).toEqual([expect.objectContaining({ text: HEARD, polish: 'skipped', polish_reason: 'llm_error' })]);
    expect(row().stt_minutes).toBeGreaterThan(0); // the recording itself went on and was counted
    for (const task of ['translate', 'organize', 'draft_polish']) {
      expect(await compose(phone, { task, source_text: HEARD })).toMatchObject({ kind: 'error', frame: { code: 'QUOTA_EXCEEDED' } });
    }
    expect(rig.modelCalls).toEqual([]);
    // The log says which of the two it was: once for polish, once for the second pass.
    expect(lines.filter((l) => l.includes('valve exhausted') && l.includes(sentence))).toHaveLength(2);
  }, LONG);

  it('one token below what may be sent, everything still works', async () => {
    const { phone } = await pair();
    spend({ llm_tokens_in: planLimits('free').llm_tokens_in - 1 });
    expect((await say(phone))[0]).toMatchObject({ text: POLISHED, polish: 'applied' });
    expect(await compose(phone, { source_text: HEARD })).toMatchObject({ kind: 'error', frame: { code: 'QUOTA_EXCEEDED' } });
    expect(rig.modelCalls).toHaveLength(1);
  }, LONG);

  it('the two are not added up: just below both is still below', async () => {
    const { phone } = await pair();
    const { llm_tokens_in, llm_tokens } = planLimits('free');
    spend({ llm_tokens_in: llm_tokens_in - 1, llm_tokens_out: llm_tokens - 1 });
    expect((await compose(phone, { source_text: HEARD })).kind).toBe('done');
  }, LONG);

  it('the next cycle starts from nothing', async () => {
    await pair();
    const { billing, db } = rig.handle;
    const now = Date.now();
    const guardAsks = (at: number): number => db.usage.get(USER, billing.usagePeriodKey(USER, at))?.llm_tokens_in ?? 0;
    spend({ llm_tokens_in: 1_200_000 });
    expect([guardAsks(now), guardAsks(now + 32 * 86_400_000)]).toEqual([1_200_000, 0]);
  }, LONG);
});

describe('what counts towards it', () => {
  it('every request to the managed model: polish, its second attempt, the second pass, translate, organize, a draft, the guess about the program', async () => {
    const { phone, pc } = await pair();
    const { db } = rig.handle;
    const counted = async (what: string, requests: number, act: () => Promise<unknown>): Promise<void> => {
      const before = rig.modelCalls.length;
      await act();
      await vi.waitFor(() => { expect([what, rig.modelCalls.length - before]).toEqual([what, requests]); }, { timeout: 15_000 });
      await vi.waitFor(() => {
        expect([what, row().llm_tokens_in, row().llm_tokens_out]).toEqual([what, 50 * rig.modelCalls.length, 6 * rig.modelCalls.length]);
      }, { timeout: 5_000 });
    };
    await counted('polish and the second pass', 2, () => say(phone, SECOND_PASS));
    await counted('translate', 1, () => compose(phone, { source_text: HEARD }));
    await counted('organize', 1, () => compose(phone, { task: 'organize', source_text: HEARD }));
    await counted('a draft', 1, () => compose(phone, { task: 'draft_polish', source_text: HEARD }));

    // An answer that is refused, so that polish asks a second time.
    rig.modelAnswer.text = 'We meet 57 times in Berlin.';
    await counted('polish, refused twice', 2, () => say(phone, { prefs: { 'stt.polish': { enabled: true, strength: 'smooth' } } }));
    rig.modelAnswer.text = POLISHED;

    db.settings.write(USER, 'scenario.inference', scenarioConsentRow({ granted: true, grantedFor: 'local' }));
    pc.emit('focus:state', { window_title: 'notes', process_name: 'zorblatt' });
    await new Promise((r) => { setTimeout(r, 100); });
    await counted('translate and the guess about the program', 2, () => compose(phone, { source_text: HEARD }));
  }, LONG);
});

describe('a relay on a person\'s own computer', () => {
  it('has neither ceiling', async () => {
    const { phone } = await pair('standalone');
    const { db, billing } = rig.handle;
    db.usage.increment(STANDALONE_USER_ID, billing.usagePeriodKey(STANDALONE_USER_ID), { llm_tokens_in: 10 ** 12, llm_tokens_out: 10 ** 12 });
    expect((await say(phone))[0]).toMatchObject({ text: POLISHED, polish: 'applied' });
    expect((await compose(phone, { source_text: HEARD })).kind).toBe('done');
  }, LONG);
});
