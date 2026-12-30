// Both questions of the polish at the same time (NR-468, off by default).
// docs/rebuild/06-STT-ENGINE-LAYER.md §5, LONG-WAIT, two: the table there, row by row.
//
// The model here is a list of open questions the test answers when it wants to, so that
// "which came first" is decided and not raced.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmConfig } from '@flowmic/protocol';
import { estimateTokens } from '../src/compose/llm/cut-off-usage';
import { LlmCircuitBreaker, type LlmRoute } from '../src/compose/llm-fallback';
import type { LlmEvent, LlmStreamOpts } from '../src/compose/llm/types';
import { bootPolishBoth, polishBothFor, readPolishBothFromEnv, POLISH_BOTH_ENV } from '../src/engine/polish-both-env';
import { log } from '../src/log';
import { observedPolishFinalText } from '../src/obs/terminal-polish-timing';
import { POLISH_ANSWER_MAX_CHARS } from '../src/stt/polish-limits';
import {
  POLISH_SMOOTH_SYSTEM_PROMPT, polishFinalText, polishWireSignal, type PolishDeps, type PolishResult,
} from '../src/stt/stt-polish';

const cfg: LlmConfig = { protocol: 'openai-compatible', endpoint: 'http://synthetic.invalid', model: 'main', api_key: 'k' };
const backup: LlmConfig = { ...cfg, endpoint: 'http://backup.invalid', model: 'backup' };
const RAW = 'lets meet at 2 no wait 3 pm tomorrow';
const REFUSED = "Let's meet at 2 pm tomorrow.";
const SMOOTH_OK = "Let's meet at 3 pm tomorrow.";
const STRICT_OK = "Let's meet at 2, no wait, 3 pm tomorrow.";
const USAGE = { smooth: { tokens_in: 600, tokens_out: 20 }, strict: { tokens_in: 450, tokens_out: 22 } };

type Which = 'smooth' | 'strict';
class Question {
  private readonly events: LlmEvent[] = [];
  private wake: () => void = () => {};
  constructor(readonly which: Which, readonly opts: LlmStreamOpts) {}
  get cancelled(): boolean { return this.opts.signal?.aborted === true; }
  say(...e: LlmEvent[]): void { this.events.push(...e); this.wake(); }
  answer(full: string): void { this.say({ kind: 'delta', text: full }, { kind: 'done', full, finish_reason: 'stop', usage: USAGE[this.which] }); }
  async* stream(): AsyncGenerator<LlmEvent> {
    const { signal } = this.opts;
    signal?.addEventListener('abort', () => this.wake(), { once: true });
    for (;;) {
      if (signal?.aborted) { yield { kind: 'error', code: 'LLM_TIMEOUT', message: 'aborted' }; return; }
      const e = this.events.shift();
      if (e === undefined) { await new Promise<void>((r) => { this.wake = r; }); continue; }
      yield e;
      if (e.kind !== 'delta') return;
    }
  }
}
let asked: Question[];
let onAsk: (q: Question) => void;
const streamerFor = () => (opts: LlmStreamOpts): AsyncGenerator<LlmEvent> => {
  const q = new Question(opts.system === POLISH_SMOOTH_SYSTEM_PROMPT ? 'smooth' : 'strict', opts);
  asked.push(q); onAsk(q);
  return q.stream();
};
const polish = (d: PolishDeps = {}): Promise<PolishResult> => polishFinalText(RAW, cfg, { strength: 'smooth', bothAtOnce: true, streamerFor, ...d });
const settle = (): Promise<void> => new Promise((r) => { setTimeout(r, 5); });
const names = (): string[] => asked.map((q) => q.which);

beforeEach(() => { asked = []; onAsk = () => {}; for (const l of ['info', 'warn', 'error'] as const) vi.spyOn(log, l).mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('the table of 06 §5', () => {
  it('both go out at once, the same two questions as one after the other', async () => {
    const p = polish(); await settle();
    expect(names()).toEqual(['smooth', 'strict']);
    const together = asked.map((q) => [q.opts.system, q.opts.user]);
    asked[0]!.answer(SMOOTH_OK); await p;
    asked = []; onAsk = (q) => q.answer(REFUSED);
    await polish({ bothAtOnce: false });
    expect(asked.map((q) => [q.opts.system, q.opts.user])).toEqual(together);
  });
  it('smooth accepted: used, and the strict one is cancelled at once', async () => {
    const p = polish(); await settle();
    asked[0]!.answer(SMOOTH_OK);
    const r = await p;
    expect(r).toMatchObject({ text: SMOOTH_OK, applied: true, appliedStrength: 'smooth', both: { won: 'smooth', strictMs: null, strictCancelled: true } });
    expect(r.reason).toBeUndefined();
    expect(asked[1]!.cancelled).toBe(true);
  });
  it('the strict answer is there first: it waits, unread, for the smooth one', async () => {
    const p = polish(); await settle();
    asked[1]!.answer(STRICT_OK); await settle();
    let over = false; void p.then(() => { over = true; }); await settle();
    expect(over).toBe(false);
    asked[0]!.answer(SMOOTH_OK);
    expect(await p).toMatchObject({ text: SMOOTH_OK, both: { won: 'smooth', strictMs: expect.any(Number), strictCancelled: false }, usage: { tokensIn: 1050, tokensOut: 42 } });
  });
  it.each(['smooth first', 'strict first'])('smooth refused, strict accepted (%s): strict, asked once', async (order) => {
    const p = polish(); await settle();
    if (order === 'strict first') { asked[1]!.answer(STRICT_OK); await settle(); asked[0]!.answer(REFUSED); } else { asked[0]!.answer(REFUSED); await settle(); asked[1]!.answer(STRICT_OK); }
    const r = await p;
    expect(r).toMatchObject({ text: STRICT_OK, appliedStrength: 'strict', firstReject: expect.stringMatching(/^closed-class/), firstCall: { charsOut: REFUSED.length }, both: { won: 'strict', strictCancelled: false }, usage: { tokensIn: 1050, tokensOut: 42 } });
    expect(names()).toEqual(['smooth', 'strict']);
  });
  it('an empty smooth answer is a refused one: strict', async () => {
    const p = polish(); await settle();
    asked[1]!.answer(STRICT_OK); asked[0]!.answer('');
    expect(await p).toMatchObject({ text: STRICT_OK, appliedStrength: 'strict', both: { won: 'strict' } });
  });
  it('smooth refused with too little time left to START a strict question: the one on its way is still used', async () => {
    const p = polish({ budgetMs: 1_100 }); await settle(); // under POLISH_FALLBACK_MIN_MS from the start
    asked[0]!.answer(REFUSED); await settle(); asked[1]!.answer(STRICT_OK);
    expect(await p).toMatchObject({ text: STRICT_OK, both: { won: 'strict' } });
  });
  it('smooth refused, and the limit comes before the strict answer: as spoken, for the smooth reason', async () => {
    const p = polish({ budgetMs: 80 }); await settle();
    asked[0]!.answer(REFUSED);
    const r = await p;
    expect(r).toMatchObject({ text: RAW, skipReason: 'guard_reject', both: { won: 'none' } });
    expect(asked[1]!.cancelled).toBe(true);
    expect(names()).toEqual(['smooth', 'strict']);
  });
  it('the strict one had failed before smooth was refused: asked again, as today', async () => {
    const p = polish(); await settle();
    asked[1]!.say({ kind: 'error', code: 'LLM_RATE_LIMITED', message: '429', status: 429 }); await settle();
    asked[0]!.answer(REFUSED); await settle();
    expect(names()).toEqual(['smooth', 'strict', 'strict']);
    asked[2]!.answer(STRICT_OK);
    expect(await p).toMatchObject({ text: STRICT_OK, appliedStrength: 'strict', both: { won: 'strict' }, usage: { tokensIn: 1050, tokensOut: 42 } });
  });
  it('the same with too little time left: not asked again', async () => {
    const p = polish({ budgetMs: 1_100 }); await settle();
    asked[1]!.say({ kind: 'error', code: 'LLM_RATE_LIMITED', message: '429', status: 429 }); await settle();
    asked[0]!.answer(REFUSED);
    expect(await p).toMatchObject({ text: RAW, skipReason: 'guard_reject', both: { won: 'none' } });
    expect(names()).toEqual(['smooth', 'strict']);
  });
  it.each([
    ['too many requests', { kind: 'error', code: 'LLM_RATE_LIMITED', message: '', status: 429 }, 'llm_error'],
    ['breaks off', { kind: 'error', code: 'LLM_TIMEOUT', message: 'socket' }, 'timeout'],
    ['cut by its own length ceiling', { kind: 'error', code: 'COMPOSE_OUTPUT_REJECTED', message: '', finish_reason: 'length' }, 'llm_error'],
  ] as Array<[string, LlmEvent, string]>)('smooth %s: no strict answer in its place, even when there is one', async (_, e, wire) => {
    const p = polish(); await settle();
    asked[1]!.answer(STRICT_OK); await settle();
    asked[0]!.say({ kind: 'delta', text: 'half' }, e);
    expect(await p).toMatchObject({ text: RAW, applied: false, skipReason: wire, both: { won: 'none' } });
    expect(names()).toEqual(['smooth', 'strict']);
  });
  it('the limit: both end, `timeout`', async () => {
    const r = await polish({ budgetMs: 60 });
    expect(r).toMatchObject({ text: RAW, skipReason: 'timeout', both: { won: 'none', strictCancelled: expect.any(Boolean) } });
    expect(asked.map((q) => q.cancelled)).toEqual([true, true]);
  });
  it('the session is gone: both are cancelled, and nothing listens on its signal any more', async () => {
    const ctrl = new AbortController();
    const add = vi.spyOn(ctrl.signal, 'addEventListener'); const remove = vi.spyOn(ctrl.signal, 'removeEventListener');
    const p = polish({ signal: ctrl.signal }); await settle();
    ctrl.abort();
    expect(await p).toMatchObject({ text: RAW, reason: 'cancelled' });
    expect(asked.map((q) => q.cancelled)).toEqual([true, true]);
    expect(remove.mock.calls.map(([, f]) => f)).toEqual(expect.arrayContaining(add.mock.calls.map(([, f]) => f)));
  });
  it('the session is gone while only the strict answer is still awaited: that one is cancelled too', async () => {
    const ctrl = new AbortController();
    const p = polish({ signal: ctrl.signal }); await settle();
    asked[0]!.answer(REFUSED); await settle();
    ctrl.abort();
    expect(asked[1]!.cancelled).toBe(true);
    expect(await p).toMatchObject({ text: RAW, skipReason: 'guard_reject', both: { won: 'none', strictCancelled: true } });
  });
});

describe('whatever the two answers are, the outcome is the one of today\'s order', () => {
  const long = 'x'.repeat(POLISH_ANSWER_MAX_CHARS + 1);
  const KINDS: Record<string, (q: Question) => void> = {
    good: (q) => q.answer(q.which === 'smooth' ? SMOOTH_OK : STRICT_OK),
    refused: (q) => q.answer(REFUSED),
    empty: (q) => q.answer(''),
    'too long': (q) => q.answer(long),
    'too many': (q) => q.say({ kind: 'error', code: 'LLM_RATE_LIMITED', message: '', status: 429 }),
    'breaks off': (q) => q.say({ kind: 'delta', text: 'half' }, { kind: 'error', code: 'LLM_TIMEOUT', message: '' }),
    'wrong key': (q) => q.say({ kind: 'error', code: 'LLM_AUTH_FAIL', message: '', status: 401 }),
    'cut short': (q) => q.say({ kind: 'error', code: 'COMPOSE_OUTPUT_REJECTED', message: '', finish_reason: 'length' }),
  };
  const kinds = Object.keys(KINDS);
  const cases = kinds.flatMap((a) => kinds.flatMap((b) => (['smooth', 'strict'] as const).map((first) => [a, b, first] as const)));
  it.each(cases)('smooth %s, strict %s, %s first', async (smooth, strict, firstToAnswer) => {
    const reply = (q: Question): void => KINDS[q.which === 'smooth' ? smooth : strict]!(q);
    onAsk = reply;
    const today = await polish({ bothAtOnce: false });
    onAsk = (q) => { if (q.which === firstToAnswer || asked.length > 2) reply(q); else setTimeout(() => reply(q), 5); };
    asked = [];
    const now = await polish();
    const seen = (r: PolishResult): unknown => ({ text: r.text, applied: r.applied, reason: r.reason, wire: polishWireSignal(r), strength: r.appliedStrength, firstReject: r.firstReject });
    expect(seen(now)).toEqual(seen(today));
  });
});

describe('who takes part', () => {
  const source = 'managed-default' as const;
  it('only smooth, only without context, only when it is switched on', async () => {
    onAsk = (q) => q.answer(q.which === 'smooth' ? SMOOTH_OK : STRICT_OK);
    for (const d of [{ strength: 'strict' }, { context: 'We spoke about the meeting.' }, { bothAtOnce: false }, { bothAtOnce: undefined }] as PolishDeps[]) {
      asked = [];
      expect((await polish(d)).both).toBeUndefined();
      expect(asked).toHaveLength(1);
    }
  });
  it('the row somebody waits for, not one sent while the person is still speaking', async () => {
    onAsk = (q) => q.answer(q.which === 'smooth' ? SMOOTH_OK : STRICT_OK);
    const ask = async (isSegment: boolean): Promise<number> => { asked = []; await observedPolishFinalText(RAW, { cfg, source }, { strength: 'smooth', bothAtOnce: true, streamerFor }, 'u', isSegment); return asked.length; };
    expect([await ask(false), await ask(true)]).toEqual([2, 1]);
  });
  it('our own model only', () => {
    expect(polishBothFor(true, { source })).toEqual({ bothAtOnce: true });
    for (const s of ['user', 'seed'] as const) expect(polishBothFor(true, { source: s })).toEqual({});
    expect(polishBothFor(false, { source })).toEqual({});
  });
  it('the switch: missing is off, anything else that is not on or off stops the relay', () => {
    const read = (v?: string): boolean => readPolishBothFromEnv(v === undefined ? {} : { [POLISH_BOTH_ENV]: v });
    expect([read(), read(''), read('off'), read('on')]).toEqual([false, false, false, true]);
    for (const v of ['1', 'true', 'ON', 'yes', 'on ']) expect(() => read(v)).toThrow(POLISH_BOTH_ENV);
  });
  it.each([
    ['the relay', { mode: 'saas', speculativeOn: false, stages: 'legacy' }, undefined],
    ['the desktop program', { mode: 'standalone', speculativeOn: false, stages: 'legacy' }, 'FLOWMIC_MODE'],
    ['with polish while speaking', { mode: 'saas', speculativeOn: true, stages: 'legacy' }, 'FLOWMIC_POLISH_SPECULATIVE'],
    ['with polish in stages', { mode: 'saas', speculativeOn: false, stages: 'context' }, 'FLOWMIC_POLISH_STAGES'],
  ] as const)('%s: in force or not, and the start log says why', (_, a, because) => {
    expect(bootPolishBoth(a, { [POLISH_BOTH_ENV]: 'on' })).toBe(because === undefined);
    expect(vi.mocked(log.info).mock.calls).toEqual([['stt.polish both-at-once switch', { [POLISH_BOTH_ENV]: 'on', in_force: because === undefined, ...(because ? { not_in_force_because_of: because } : {}) }]]);
    expect(bootPolishBoth(a, {})).toBe(false);
  });
});

describe('the backup model', () => {
  const route = (breaker = new LlmCircuitBreaker()): LlmRoute => ({ fallback: { cfg: backup, streamEnv: {} } as LlmRoute['fallback'], breaker, minMs: 1 });
  const models = (): string[] => asked.map((q) => `${q.which}@${q.opts.cfg.model}`);
  // With a route the prompt is looked up per model; these names have the ordinary one.
  it('the breaker is open: both go to the backup', async () => {
    const breaker = new LlmCircuitBreaker(); for (let i = 0; i < 3; i += 1) breaker.record('main', 'fail');
    const p = polish({ llmRoute: route(breaker) }); await settle();
    expect(models()).toEqual(['smooth@backup', 'strict@backup']);
    asked[0]!.answer(SMOOTH_OK); expect(await p).toMatchObject({ text: SMOOTH_OK, route: { model: 'backup', fallback: true } });
  });
  it('the switch-over in the middle: the strict one on the main model is dropped, and asked on the backup only when it is needed', async () => {
    const p = polish({ llmRoute: route() }); await settle();
    expect(models()).toEqual(['smooth@main', 'strict@main']);
    asked[0]!.say({ kind: 'error', code: 'LLM_RATE_LIMITED', message: '', status: 429 }); await settle();
    expect(models()).toEqual(['smooth@main', 'strict@main', 'smooth@backup']);
    expect(asked[1]!.cancelled).toBe(true);
    asked[2]!.answer(REFUSED); await settle();
    expect(models().at(-1)).toBe('strict@backup'); expect(asked).toHaveLength(4);
    asked[3]!.answer(STRICT_OK);
    expect(await p).toMatchObject({ text: STRICT_OK, route: { model: 'backup' }, both: { won: 'strict', strictCancelled: true } });
  });
  it('one press is one failure for the breaker, and a strict success does not hide a smooth failure', async () => {
    const breaker = new LlmCircuitBreaker();
    const fail = { kind: 'error', code: 'LLM_RATE_LIMITED', message: '', status: 429 } as const;
    const r = { ...route(breaker), minMs: 60_000 }; // no time for the backup: the failure stands
    for (let i = 1; i <= 2; i += 1) {
      asked = []; const p = polish({ llmRoute: r }); await settle();
      asked[1]!.answer(STRICT_OK); await settle(); asked[0]!.say(fail); await p;
      expect(breaker.snapshot()).toMatchObject({ state: 'closed', consecutiveFailures: i });
    }
    asked = []; const p = polish({ llmRoute: r }); await settle();
    asked[1]!.say(fail); await settle();
    expect(breaker.snapshot().consecutiveFailures).toBe(2);
    asked[0]!.answer(SMOOTH_OK); await p;
    expect(breaker.snapshot().consecutiveFailures).toBe(0);
  });
});

describe('what it counts (22 §4.6)', () => {
  it('a strict question that was taken back counts as much as the one that was used', async () => {
    const p = polish(); await settle(); asked[0]!.answer(SMOOTH_OK);
    expect((await p).usage).toEqual({ tokensIn: 1200, tokensOut: 40 });
  });
  it('one that failed by itself without figures counts nothing, as today', async () => {
    const p = polish(); await settle();
    asked[1]!.say({ kind: 'error', code: 'LLM_RATE_LIMITED', message: '', status: 429 }); await settle();
    asked[0]!.answer(SMOOTH_OK);
    expect((await p).usage).toEqual({ tokensIn: 600, tokensOut: 20 });
  });
  it('neither has figures: the strict one still counts more than its input', async () => {
    const r = await polish({ budgetMs: 40 });
    const { system, user } = asked[1]!.opts;
    expect(r.usage).toEqual({ tokensIn: Math.ceil(estimateTokens(system) * 1.25) + user.length / 2, tokensOut: 0 });
  });
});

describe('the log line', () => {
  const line = async (after: () => void, d: PolishDeps = {}): Promise<Record<string, unknown>> => {
    const p = observedPolishFinalText(RAW, { cfg, source: 'managed-default' }, { strength: 'smooth', bothAtOnce: true, streamerFor, ...d }, 'u', false);
    await settle(); after(); await p;
    return vi.mocked(log.info).mock.calls.find(([m]) => m === 'stt.polish.timing')![1] as Record<string, unknown>;
  };
  it('says what each question took, which one won, and whether the other was taken back', async () => {
    expect(await line(() => asked[0]!.answer(SMOOTH_OK))).toMatchObject({ both_at_once: true, smooth_ms: expect.any(Number), strict_ms: null, won: 'smooth', strict_cancelled: true });
  });
  it('and nothing of the text', async () => {
    const f = await line(() => { asked[1]!.answer(STRICT_OK); asked[0]!.answer(REFUSED); });
    expect(f).toMatchObject({ won: 'strict', strict_ms: expect.any(Number), strict_cancelled: false, applied_strength: 'strict', outcome: 'applied' });
    expect(JSON.stringify(vi.mocked(log.info).mock.calls) + JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toMatch(/meet|tomorrow/);
  });
  it('a line without the setting has none of the fields', async () => {
    const f = await line(() => asked[0]!.answer(SMOOTH_OK), { bothAtOnce: false });
    for (const k of ['both_at_once', 'smooth_ms', 'strict_ms', 'won', 'strict_cancelled']) expect(f).not.toHaveProperty(k);
  });
});
