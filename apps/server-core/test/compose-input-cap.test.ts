// How much one call may send to the model FlowMic pays for.
// docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.6.
//
// A real relay (test/helpers/trial-room-rig.ts) with a signed-in phone in an
// ordinary room. What counts is whether the model stand-in was asked, not the
// answer alone. Before the limit existed, every call refused below reached it.

import { DICTIONARY_PACKS } from '@flowmic/protocol';
import type { Socket as ClientSocket } from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { io as ioClient } from 'socket.io-client';
import { startServer, type BootstrapHandle } from '../src/bootstrap';
import { composeInputCapFor } from '../src/compose';
import { loadConfig } from '../src/config';
import { setProcessDialRole } from '../src/net/endpoint-dial';
import { compose, rpc, startTrialRig, type TrialRig } from './helpers/trial-room-rig';

const USER = 'u-pc';
let rig: TrialRig | undefined;
let desk: ClientSocket;
let own: BootstrapHandle | undefined;
const sockets: ClientSocket[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of sockets.splice(0)) s.disconnect();
  await own?.close();
  own = undefined;
  await rig?.close();
  rig = undefined;
});

async function signedInPhone(env: Record<string, string> = {}): Promise<ClientSocket> {
  rig = await startTrialRig({ env });
  rig.handle.db.users.insert({ id: USER, plan: 'free' });
  const auth = { jwt: rig.jwtFor(USER) };
  const pc = desk = await rig.connect(auth);
  const reg = await rpc(pc, 'pc:register', { device_name: 'Desk', client_instance_id: 'inst-inputcap0123' });
  const phone = await rig.connect(auth);
  const ack = await rpc(phone, 'mobile:pair', { short_code: reg.short_code, pcid: reg.pcid, mobile_name: 'Phone' });
  expect(ack.error, JSON.stringify(ack)).toBeUndefined();
  return phone;
}

async function refused(call: ReturnType<typeof compose>, code: string, rule: string): Promise<void> {
  const { kind, frame } = await call;
  expect({ kind, code: frame.code, message: frame.message }).toEqual({ kind: 'error', code, message: `input limit: ${rule}` });
}

const card = (terms: unknown[], packs: string[] = []): Record<string, unknown> =>
  ({ prefs: { 'scenario.card': { professions: [], domains: [], packs, terms } } });

/** Twelve thousand characters and more beside the text; far below the standard limit. */
const list = (): Record<string, unknown> => card(Array.from({ length: 40 }, (_, i) => ({
  term: `T${i}`.padEnd(40, 'x'), heard_as: Array.from({ length: 8 }, (_, h) => `h${h}q${i}`.padEnd(40, 'x')),
})));

function warnings(): string[] {
  const lines: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk: unknown) => { lines.push(String(chunk)); return true; });
  }
  for (const m of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  }
  return lines;
}

describe('one call of a signed-in person', () => {
  it('takes 100,000 characters and refuses one more, whatever the task', async () => {
    const phone = await signedInPhone();
    // U+20BB7 is two UTF-16 units; the limit is about characters.
    expect((await compose(phone, { source_text: '𠮷'.repeat(100_000) })).kind).toBe('done');
    expect(rig!.modelCalls).toHaveLength(1);
    for (const task of ['translate', 'organize', 'draft_polish']) {
      await refused(compose(phone, { task, source_text: '字'.repeat(100_001) }), 'LLM_TIMEOUT', 'length');
    }
    await refused(compose(phone, { source_text: '字'.repeat(1_200_000) }), 'LLM_TIMEOUT', 'length');
    expect(rig!.modelCalls).toHaveLength(1);
    // Nothing is charged for a refusal: this is the call that was answered.
    expect(rig!.handle.db.raw.prepare('SELECT llm_tokens_in, llm_tokens_out FROM usage_records WHERE user_id=?').all(USER))
      .toEqual([{ llm_tokens_in: 50, llm_tokens_out: 6 }]);
    // And the connection is still good for the next sentence.
    expect((await compose(phone, { source_text: '今天下午开会' })).kind).toBe('done');
  });

  it('measures the words after the word list has replaced them', async () => {
    const phone = await signedInPhone();
    await refused(compose(phone, { source_text: '吧'.repeat(3_000), ...card([{ term: '字'.repeat(40), aliases: ['吧'] }]) }), 'LLM_TIMEOUT', 'replaced_length');
    expect(rig!.modelCalls).toHaveLength(0);
  });

  it('takes the longest word list the protocol allows, with a request, and refuses what a request can be blown up to', async () => {
    const phone = await signedInPhone();
    const word = (i: number, k: string): string => `${k}${i}`.padEnd(40, 'x');
    const terms = Array.from({ length: 100 }, (_, i) => ({
      term: word(i, 'T'), aliases: i === 0 ? ['吧'] : [word(i, 'a'), word(i, 'b')],
      heard_as: Array.from({ length: 8 }, (_, h) => word(i, `h${h}q`)),
    }));
    const full = card(terms, DICTIONARY_PACKS.map((p) => p.id));
    // The stand-in's one sentence may be refused by the output check, which comes
    // after the model was asked; that it was asked is what counts here.
    await compose(phone, { task: 'organize', source_text: '今天下午开会', request: 'q'.repeat(500), ...full });
    expect(rig!.modelCalls).toHaveLength(1);
    await refused(compose(phone, { task: 'organize', source_text: '今天下午开会', request: '吧'.repeat(500), ...full }), 'SETTINGS_SCHEMA_INVALID', 'around');
    expect(rig!.modelCalls).toHaveLength(1);
  });

  it('writes the rule and the numbers to the log, never the words', async () => {
    const phone = await signedInPhone();
    const lines = warnings();
    await refused(compose(phone, { source_text: `秘密${'字'.repeat(100_000)}` }), 'LLM_TIMEOUT', 'length');
    const hit = lines.filter((l) => l.includes('compose input refused'));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toContain('"rule":"length"');
    expect(hit[0]).toContain('100002');
    expect(lines.join('\n')).not.toMatch(/秘密|字字/);
  });

  it('a refused call does not ask the model what the program in front is either', async () => {
    const phone = await signedInPhone();
    const forwarded = new Promise((seen) => { phone.once('focus:state', seen); });
    desk.emit('focus:state', { window_title: 'x', process_name: 'unknownprogram' });
    await forwarded;
    const consent = { prefs: { 'scenario.inference': { granted: true, granted_for: 'external' } } };
    await refused(compose(phone, { source_text: '字'.repeat(100_001), ...consent }), 'LLM_TIMEOUT', 'length');
    await new Promise((done) => { setTimeout(done, 100); });
    expect(rig!.modelCalls).toHaveLength(0);
    // Control: the same frame with a sentence asks both questions.
    expect((await compose(phone, { source_text: '今天下午开会', ...consent })).kind).toBe('done');
    await vi.waitFor(() => { expect(rig!.modelCalls).toHaveLength(2); });
  });

  it('reads both numbers from the environment', async () => {
    const phone = await signedInPhone({ FLOWMIC_COMPOSE_MAX_CHARS: '10000', FLOWMIC_COMPOSE_MAX_AROUND: '10000' });
    await refused(compose(phone, { source_text: 'a'.repeat(10_001) }), 'LLM_TIMEOUT', 'length');
    await refused(compose(phone, { source_text: 'a', ...list() }), 'SETTINGS_SCHEMA_INVALID', 'around');
    expect(rig!.modelCalls).toHaveLength(0);
    expect((await compose(phone, { source_text: 'a'.repeat(10_000) })).kind).toBe('done');
  });
});

describe('who is left out', () => {
  it('a person with his own key; without a key of his own the same address is refused', async () => {
    const phone = await signedInPhone({ FLOWMIC_COMPOSE_MAX_CHARS: '10000', FLOWMIC_COMPOSE_MAX_AROUND: '10000' });
    setProcessDialRole('local'); // the stand-in is on this machine; the next start sets it again
    const his = (api_key: string): unknown => rig!.handle.db.settings.write(USER, 'llm.config', {
      protocol: 'openai-compatible', endpoint: process.env.FLOWMIC_MANAGED_LLM_ENDPOINT, api_key, model: 'his',
    });
    his('sk-his-own');
    expect((await compose(phone, { source_text: 'a'.repeat(100_001), ...list() })).kind).toBe('done');
    expect(rig!.modelCalls).toHaveLength(1);
    his('EMPTY');
    await refused(compose(phone, { source_text: 'a'.repeat(100_001) }), 'LLM_TIMEOUT', 'length');
    expect(rig!.modelCalls).toHaveLength(1);
  });

  it('a person\'s own relay', async () => {
    rig = await startTrialRig();
    own = await startServer(loadConfig({ mode: 'standalone', secret: 'input-cap-own-relay-32-bytes-min-xx', port: 0, dbPath: ':memory:' }));
    const connect = (): Promise<ClientSocket> => {
      const s = ioClient(`http://127.0.0.1:${own!.port}`, { transports: ['websocket'], forceNew: true, reconnection: false });
      sockets.push(s);
      return new Promise((resolve, reject) => { s.on('connect', () => resolve(s)); s.on('connect_error', reject); });
    };
    const reg = await rpc(await connect(), 'pc:register', { device_name: 'Desk', client_instance_id: 'inst-inputcapown1' });
    const phone = await connect();
    expect((await rpc(phone, 'mobile:pair', { short_code: reg.short_code, mobile_name: 'Phone' })).error).toBeUndefined();
    expect((await compose(phone, { source_text: '字'.repeat(100_001) })).kind).toBe('done');
    expect(rig.modelCalls).toHaveLength(1);
  });
});

describe('the two numbers', () => {
  it('a slip in the settings file neither lifts the limit nor refuses everybody', () => {
    const standard = { maxChars: 100_000, maxAround: 50_000 };
    for (const v of [undefined, '', '0', '-5', 'many', 'Infinity', '100', '9999']) {
      expect(composeInputCapFor('saas', { FLOWMIC_COMPOSE_MAX_CHARS: v, FLOWMIC_COMPOSE_MAX_AROUND: v })).toEqual(standard);
    }
    expect(composeInputCapFor('saas', { FLOWMIC_COMPOSE_MAX_CHARS: '10000', FLOWMIC_COMPOSE_MAX_AROUND: '200000' }))
      .toEqual({ maxChars: 10_000, maxAround: 200_000 });
    expect(composeInputCapFor('standalone', {})).toBeNull();
  });
});
