// How many phones one trial page may bring in. docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3.
// A real relay (test/helpers/trial-room-rig.ts).

import type { Socket as ClientSocket } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logged, rpc, startTrialRig, type DemoRoom, type TrialRig } from './helpers/trial-room-rig';

const uid = (n: number): string => `wb-00000000000000a${n}`;

let rig: TrialRig | undefined;
afterEach(async () => { await rig?.close(); rig = undefined; vi.restoreAllMocks(); });

async function pair(room: DemoRoom, phone: string | null, auth = {}): Promise<{ ack: Record<string, any>; socket: ClientSocket }> {
  const socket = await rig!.connect(auth);
  const ack = await rpc(socket, 'mobile:pair', {
    short_code: room.code, pcid: room.pcid, client: 'web', mobile_name: 'Phone',
    ...(phone === null ? {} : { device_uid: phone }),
  });
  return { ack, socket };
}

/** One phone after another: a room holds one at a time. */
async function visit(room: DemoRoom, phone: string | null, auth = {}): Promise<string> {
  const { ack, socket } = await pair(room, phone, auth);
  const id = socket.id!;
  socket.disconnect();
  await vi.waitFor(() => { expect(rig!.handle.io.sockets.sockets.has(id)).toBe(false); });
  return (ack.error as string | undefined) ?? 'ok';
}

describe('phones without an account in one trial room', () => {
  it('three come in and may return; the fourth is told to refresh, also with a new code', async () => {
    rig = await startTrialRig();
    const room = await rig.openRoom();
    expect([await visit(room, uid(1)), await visit(room, uid(2)), await visit(room, uid(3))]).toEqual(['ok', 'ok', 'ok']);
    const lines = logged();
    const fourth = await pair(room, uid(4));
    expect(fourth.ack).toEqual({ error: 'PAIR_EXPIRED_CODE', message: 'trial limit: phones' });
    expect(rig.handle.db.trials.findByDeviceUid(uid(4))).toBeNull();
    expect(lines.filter((l) => l.includes('trial pairing refused'))).toHaveLength(1);
    expect(lines.join('\n')).not.toContain(uid(4));
    expect(await visit(room, uid(2))).toBe('ok');

    // The page renews its code by itself every few minutes, without a new check.
    const page = await rig.connect({ token: room.room_token });
    const renewed = await rpc(page, 'pc:refresh-code', {});
    expect(renewed.short_code).toMatch(/^\d{4}$/);
    expect((await pair({ ...room, code: renewed.short_code }, uid(4))).ack.error).toBe('PAIR_EXPIRED_CODE');
  });

  it('counts from zero once the page has passed the human check again', async () => {
    rig = await startTrialRig();
    const room = await rig.openRoom();
    for (const n of [1, 2, 3]) await visit(room, uid(n));
    expect(await visit(await rig.openRoom(), uid(4))).toBe('ok');
  });

  it('counts a phone that does not say which one it is, every time', async () => {
    rig = await startTrialRig();
    const room = await rig.openRoom();
    const got: string[] = [];
    for (let i = 0; i < 4; i++) got.push(await visit(room, null));
    expect(got).toEqual(['ok', 'ok', 'ok', 'PAIR_EXPIRED_CODE']);
  });

  it('counts a phone that was turned away because the room was busy', async () => {
    rig = await startTrialRig();
    const room = await rig.openRoom();
    await pair(room, uid(1));
    expect([(await pair(room, uid(2))).ack.error, (await pair(room, uid(3))).ack.error]).toEqual(['PC_BUSY', 'PC_BUSY']);
    expect((await pair(room, uid(4))).ack.error).toBe('PAIR_EXPIRED_CODE');
  });

  it('leaves a signed-in phone and an ordinary room alone', async () => {
    rig = await startTrialRig();
    const room = await rig.openRoom();
    for (const n of [1, 2, 3]) await visit(room, uid(n));
    rig.handle.db.users.insert({ id: 'u-own', plan: 'free' });
    expect(await visit(room, uid(5), { jwt: rig.jwtFor('u-own') })).toBe('ok');

    const pc = await rig.connect({ jwt: rig.jwtFor('u-own') });
    const reg = await rpc(pc, 'pc:register', { device_name: 'Desk', client_instance_id: 'inst-ordinary0123' });
    const own = { code: reg.short_code, pcid: reg.pcid } as DemoRoom;
    for (const n of [1, 2, 3, 4]) expect(await visit(own, uid(n))).toBe('ok');
  });
});
