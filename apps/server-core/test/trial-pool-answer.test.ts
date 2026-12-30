// Whether anything is left is told before a room is made: `pool` in the answer of
// POST /api/web/anon. docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3.
// A real relay (test/helpers/trial-room-rig.ts).

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEMO_PAYER, logged, startSpeech, startTrialRig, type TrialRig } from './helpers/trial-room-rig';

const PAGE = 'wb-00000000000000f1';
const PAGE_2 = 'wb-00000000000000f2';
const PHONE = 'wb-00000000000000a1';

let rig: TrialRig;
afterEach(async () => { await rig.close(); vi.restoreAllMocks(); });

const ask = (uid = PAGE): ReturnType<TrialRig['post']> => rig.post('/api/web/anon', { turnstile: 'ok', device_uid: uid });

describe('pool', () => {
  it('is ok while the paying account has minutes, and the first press agrees', async () => {
    rig = await startTrialRig();
    expect((await ask()).body.pool).toBe('ok');
    const { socket } = await rig.pairPhone(await rig.openRoom(PAGE), PHONE);
    expect((await startSpeech(socket)).ok).toBe(true);
  });

  it('is spent when its cycle is used up, and the first press agrees', async () => {
    rig = await startTrialRig();
    const { socket } = await rig.pairPhone(await rig.openRoom(PAGE_2), PHONE);
    rig.seedUsed(DEMO_PAYER, rig.handle.billing.effectiveLimits(DEMO_PAYER).stt_minutes * 60_000);
    const lines = logged();
    const answer = await ask();
    expect(answer.status).toBe(200);
    expect(answer.body.pool).toBe('spent');
    expect(lines.filter((l) => l.includes('web anon minted') && l.includes('spent'))).toHaveLength(1);
    expect((await startSpeech(socket)).error).toBe('QUOTA_EXCEEDED');
  });

  it('is spent when no paying account is configured', async () => {
    rig = await startTrialRig({ payer: ' ' });
    expect((await ask()).body.pool).toBe('spent');
  });

  it('says nothing about the visitor himself, whose own time stands beside it', async () => {
    rig = await startTrialRig();
    await ask();
    rig.seedUsed(rig.anonIdOf(PAGE), 120_000);
    expect((await ask()).body).toMatchObject({ pool: 'ok', remaining_ms: 0 });
  });

  it('comes with no figure', async () => {
    rig = await startTrialRig();
    rig.seedUsed(DEMO_PAYER, 7 * 60_000);
    expect(Object.keys((await ask()).body).sort()).toEqual(['anon_token', 'expires_in', 'granted_ms', 'pool', 'remaining_ms']);
  });
});
