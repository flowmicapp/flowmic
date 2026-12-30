// Website visitors who speak at the same moment, and one visitor who presses again
// before his last text is there. All of them are paid for by one account, so what
// each may still use is held for him and for that account apart.
// docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3.
// A real relay with a speech engine stand-in (test/helpers/trial-room-rig.ts).

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Socket } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEMO_PAYER, finishSpeech, rpc, startSpeech, startTrialRig, type TrialRig } from './helpers/trial-room-rig';

const PAGE = (n: number): string => `wb-00000000000000f${n}`;
const PHONE = (n: number): string => `wb-00000000000000a${n}`;
const TEXT = 'We meet this afternoon.';
// How long a result may take to arrive. It only has to be longer than a busy
// machine needs: a result that never comes still fails, and nothing here is about
// how fast the relay answers.
const PATIENCE = { timeout: 30_000 };
vi.setConfig({ testTimeout: 90_000 });
const wait = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

let rig: TrialRig;
let engine: Server | undefined;
afterEach(async () => { await rig.close(); engine?.closeAllConnections(); engine?.close(); engine = undefined; });

/** An engine that answers [ms] after it has all of the sound. */
async function engineThatNeeds(ms: number): Promise<Record<string, string>> {
  engine = createServer((req, res) => {
    req.resume();
    req.on('end', () => { setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"text":"we meet this afternoon"}');
    }, ms); });
  });
  await new Promise<void>((r) => { engine!.listen(0, '127.0.0.1', r); });
  return { FLOWMIC_STT_POOL: JSON.stringify([{
    id: 'rig', provider: 'custom-openai-compatible', model: 'rig', api_key: 'rig', enabled: true, priority: 1,
    api: `http://127.0.0.1:${(engine.address() as AddressInfo).port}/v1`,
  }]) };
}

/** What a phone is told about its recordings: each text, and each end it did not ask for. */
function told(s: Socket): string[] {
  const seen: string[] = [];
  s.on('stt:final', (f: { text: string }) => seen.push(f.text));
  s.on('audio:auto-stopped', (f: { reason: string }) => seen.push(`ended: ${f.reason}`));
  s.on('stt:error', (f: { code: string }) => seen.push(`error: ${f.code}`));
  return seen;
}

const msOf = (user: string): number => Math.round((rig.handle.db.usage.listByUser(user)[0]?.stt_minutes ?? 0) * 60_000);
const visitor = async (n: number): Promise<Socket> => (await rig.pairPhone(await rig.openRoom(PAGE(n)), PHONE(n))).socket;

describe('visitors who speak at the same moment', () => {
  it('each gets his text and is counted for himself; the paying account for both', async () => {
    rig = await startTrialRig();
    const [a, b] = [await visitor(1), await visitor(2)];
    const [toldA, toldB] = [told(a), told(b)];
    expect([(await startSpeech(a)).ok, (await startSpeech(b)).ok]).toEqual([true, true]);
    await wait(150);
    await Promise.all([finishSpeech(a, 2_000), finishSpeech(b, 2_000)]);
    await vi.waitFor(() => { expect([toldA, toldB]).toEqual([[TEXT], [TEXT]]); }, PATIENCE);
    expect([msOf(rig.anonIdOf(PHONE(1))), msOf(rig.anonIdOf(PHONE(2))), msOf(DEMO_PAYER)]).toEqual([2_000, 2_000, 4_000]);
  });

  it('together they get no more than the paying account has left', async () => {
    rig = await startTrialRig();
    const [a, b] = [await visitor(1), await visitor(2)];
    const limit = rig.handle.billing.effectiveLimits(DEMO_PAYER).stt_minutes;
    rig.handle.db.usage.increment(DEMO_PAYER, rig.handle.billing.usagePeriodKey(DEMO_PAYER), { stt_minutes: limit - 3 / 60 });
    await startSpeech(a);
    await startSpeech(b);
    await Promise.all([finishSpeech(a, 2_500), finishSpeech(b, 2_500)]);
    await vi.waitFor(() => { expect(msOf(DEMO_PAYER)).toBe(limit * 60_000 - 500); }, PATIENCE);
    await wait(300); // and nothing is added after that
    expect(msOf(DEMO_PAYER)).toBe(limit * 60_000 - 500);
    expect(msOf(rig.anonIdOf(PHONE(1)))).toBe(2_500);
    expect(msOf(rig.anonIdOf(PHONE(2)))).toBe(0);
  });
});

describe('one visitor', () => {
  it('who presses again before his last text is there loses nothing', async () => {
    rig = await startTrialRig({ env: await engineThatNeeds(1_000) });
    const s = await visitor(1);
    const seen = told(s);
    const acks: unknown[] = [];
    for (let i = 0; i < 8; i++) {
      const ack = await startSpeech(s);
      acks.push(ack.message ?? ack.ok);
      await finishSpeech(s, 600);
      await wait(100);
    }
    expect(acks).toEqual(Array(8).fill(true));
    await vi.waitFor(() => { expect(seen).toEqual(Array(8).fill(TEXT)); }, PATIENCE);
    expect([msOf(rig.anonIdOf(PHONE(1))), msOf(DEMO_PAYER)]).toEqual([4_800, 4_800]);
  });

  it('is never counted above what he had, however many recordings he runs at once', async () => {
    rig = await startTrialRig({ env: await engineThatNeeds(300) });
    // The same browser in four rooms at once: one identity, four connections.
    const phones = [];
    for (let i = 1; i <= 4; i++) phones.push((await rig.pairPhone(await rig.openRoom(PAGE(i)), PHONE(1))).socket);
    rig.seedUsed(rig.anonIdOf(PHONE(1)), 117_000);
    // Presses follow each other without waiting for a text, so holds overlap in every way.
    for (let round = 0; round < 3; round++) {
      await Promise.all(phones.map(async (s) => { if ((await startSpeech(s)).ok) await finishSpeech(s, 900); }));
    }
    await vi.waitFor(() => { expect(msOf(DEMO_PAYER)).toBeGreaterThanOrEqual(2_700); }, PATIENCE);
    await wait(900); // whatever is still on its way is counted too
    expect(msOf(rig.anonIdOf(PHONE(1)))).toBeLessThanOrEqual(120_000);
    expect(msOf(DEMO_PAYER)).toBe(msOf(rig.anonIdOf(PHONE(1))) - 117_000);
    expect(msOf(DEMO_PAYER)).toBeGreaterThanOrEqual(2_700);
  });

  it('whose seconds end in the middle of a sentence is told so as before', async () => {
    rig = await startTrialRig();
    const s = await visitor(1);
    rig.seedUsed(rig.anonIdOf(PHONE(1)), 119_600);
    const seen = told(s);
    const budgets: Record<string, unknown>[] = [];
    s.on('billing:budget', (f: Record<string, unknown>) => budgets.push(f));
    await startSpeech(s);
    for (let seq = 0; seq < 8; seq++) {
      s.emit('audio:chunk', { seq, data_b64: Buffer.alloc(3_200).toString('base64'), ts_ms: seq * 100 });
      await wait(100);
    }
    await rpc(s, 'audio:stop', {});
    await vi.waitFor(() => { expect(seen).toContain('ended: quota_exhausted'); }, PATIENCE);
    expect(budgets.at(-1)).toMatchObject({ remaining_ms: 0, exhausted: true, mode: 'trial' });
    expect(msOf(rig.anonIdOf(PHONE(1)))).toBeLessThanOrEqual(120_000);
  });
});
