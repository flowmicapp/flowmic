import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SttSessionBridge } from '../src/engine/stt-session';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import type { SttEngine } from '../src/stt/engines/base';
import * as shadow from '../src/stt/stt-polish-guard-v2';
import * as liveGuard from '../src/stt/stt-polish-guard';
import { logPolishGuard } from '../src/obs/polish-telemetry';
import * as telemetry from '../src/obs/polish-telemetry';
import * as deltas from '../src/stt/stt-polish-guard-deltas';
import * as bounds from '../src/stt/stt-polish-guard-bounds';
import { log } from '../src/log';

const drain = () => new Promise<void>(resolve => setImmediate(resolve));
const cfg = { protocol: 'openai-compatible' as const, endpoint: 'http://synthetic.invalid', model: 'synthetic', api_key: 'unused' };
beforeEach(() => {
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(log, level).mockImplementation(() => {});
});
afterEach(async () => { await drain(); vi.restoreAllMocks(); });

// QP-1 (2026-10-13): the refused pair used to be 他跑的很快 -> 他跑得很快, which the
// word-level guard now accepts (跑得 is a particle, not the modal 得). These
// cases need a refusal, so they use a real number change instead.
async function deliver(raw = '我们三点开会', polished = '我们两点开会') {
  class Engine extends EventEmitter {
    id = 'custom-openai-compatible'; state = 'closed';
    async open() { this.state = 'open'; }
    push() {}
    async close() { this.state = 'closed'; }
    async flush() { this.emit('final', { kind: 'final', text: raw, confidence: 1, language: 'zh', duration_ms: 200 }); }
  }
  const engine = new Engine();
  const frames: { event: string; payload: Record<string, unknown>; at: number }[] = [];
  const bridge = new SttSessionBridge({
    userId: 'synthetic', mode: 'realtime', sourceLang: 'zh', onComplete: () => {},
    emitter: { emit: (event, payload) => { frames.push({ event, payload: payload as Record<string, unknown>, at: Date.now() }); } },
    build: session => ({ orchestrator: new SttEngineOrchestrator(session, () => engine as unknown as SttEngine, { engineFlushTimeoutMs: 100 }), isByok: false, gated: false }),
    polishDelivery: 'sync', polish: { llm: { source: 'user', cfg }, deps: { language: 'zh', streamerFor: () => async function* () { yield { kind: 'done', full: polished }; } } },
  });
  await new Promise(resolve => setTimeout(resolve, 5));
  bridge.pushChunk(0, Buffer.alloc(6400, 12).toString('base64'), 0);
  await bridge.finish();
  bridge.dispose();
  return frames;
}

it('sends the real final before a slow shadow guard, excludes its cost, and never reorders frames', async () => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const slow = vi.spyOn(shadow, 'checkMeaningPreservedV2').mockImplementation(() => {
    const start = performance.now();
    while (performance.now() - start < 40) { /* Deliberately slow synchronous guard. */ }
    now += 500;
    return { ok: true, explained: { r1: 0, r2: 0, r3: 1 } };
  });
  const frames = await deliver();
  expect(slow).not.toHaveBeenCalled();
  const final = frames.find(f => f.event === 'stt:final')!;
  expect(final.payload.text).toBe('我们三点开会');
  expect(final.at).toBe(1000);
  const timing = vi.mocked(log.info).mock.calls.find(([name]) => name === 'stt.polish.timing')![1]!;
  expect(timing.elapsed_ms).toBe(0);
  const sent = structuredClone(frames);
  await drain();
  expect(slow).toHaveBeenCalledTimes(1);
  expect(now).toBe(1500);
  expect(frames).toEqual(sent);
  expect(timing.elapsed_ms).toBe(0);
});

it.each([[1500, 1500, 1], [1501, 1, 0], [1, 1501, 0]])('caps either input at 1500: %i / %i', async (a, b, calls) => {
  const guard = vi.spyOn(shadow, 'checkMeaningPreservedV2').mockReturnValue({ ok: true, explained: { r1: 0, r2: 0, r3: 0 } });
  logPolishGuard('甲'.repeat(a), '甲'.repeat(b), { ok: true }, {});
  await drain();
  expect(guard).toHaveBeenCalledTimes(calls);
  const fields = vi.mocked(log.info).mock.calls.find(([name]) => name === 'stt.polish.guard')![1]!;
  expect(fields.v2_family).toBe(calls ? 'none' : 'skipped_len');
  expect(fields.v2_verdict).toBe(calls ? 'ok' : null);
});

it.each([['我去。', '我去。'], ['我们三点开会', '我们两点开会']])('a throwing guard-logging stub cannot change live delivery: %s', async (raw, polished) => {
  vi.spyOn(Date, 'now').mockReturnValue(1000);
  const baseline = (await deliver(raw, polished)).find(f => f.event === 'stt:final')!.payload;
  await drain();
  vi.spyOn(telemetry, 'logPolishGuard').mockImplementation(() => { throw new Error('synthetic observation failure'); });
  const actual = (await deliver(raw, polished)).find(f => f.event === 'stt:final')!.payload;
  const { utterance_id: _baseId, ...base } = baseline;
  const { utterance_id: _actualId, ...result } = actual;
  expect(result).toEqual(base);
  expect(vi.mocked(log.error).mock.calls).toEqual([]);
});

it('a throwing timing logger cannot change an accepted final into skipped', async () => {
  vi.mocked(log.info).mockImplementation(name => { if (name === 'stt.polish.timing') throw new Error('synthetic logger failure'); });
  const final = (await deliver('我去。', '我去。')).find(f => f.event === 'stt:final')!.payload;
  expect(final.text).toBe('我去。');
  expect(final.polish).toBe('applied');
  expect(final.polish_reason).toBeUndefined();
  expect(vi.mocked(log.error).mock.calls).toEqual([]);
});

it('a throwing category formatter cannot turn a guard refusal into a polish exception', async () => {
  vi.spyOn(telemetry, 'guardFamily').mockImplementation(() => { throw new Error('synthetic category failure'); });
  const final = (await deliver()).find(f => f.event === 'stt:final')!.payload;
  expect(final.text).toBe('我们三点开会');
  expect(final.polish_reason).toBe('guard_reject');
  expect(vi.mocked(log.error).mock.calls).toEqual([]);
});

it.each(['deltas', 'bounds', 'logger'] as const)('contains deferred %s exceptions', async failure => {
  if (failure === 'deltas') vi.spyOn(deltas, 'closedClassDeltas').mockImplementation(() => { throw new Error('synthetic'); });
  if (failure === 'bounds') vi.spyOn(bounds, 'checkOriginalBounds').mockImplementation(() => { throw new Error('synthetic'); });
  if (failure === 'logger') vi.mocked(log.info).mockImplementation(() => { throw new Error('synthetic'); });
  expect(() => logPolishGuard('他跑的很快', '他跑得很快', { ok: false }, {})).not.toThrow();
  await drain(); // Escaping callback exceptions are a test failure, not swallowed by the harness.
  expect(vi.mocked(log.error).mock.calls).toEqual([]);
});

it('contains failure to schedule an observation', () => {
  const schedule = vi.spyOn(globalThis, 'setImmediate').mockImplementation(() => { throw new Error('synthetic'); });
  try { expect(() => logPolishGuard('甲', '甲', { ok: true }, {})).not.toThrow(); }
  finally { schedule.mockRestore(); }
});

// NR-468 (2026-12-29). On a long text the checks take tens of milliseconds, and the
// log line used to run all of them a second time on the very same two texts.
describe('the checks run once per answer', () => {
  const line = () => vi.mocked(log.info).mock.calls.filter(([name]) => name === 'stt.polish.guard').map(([, f]) => f as Record<string, unknown>);

  it.each([['accepted', '我去。', '我去。', 'ok'], ['refused', '我们三点开会', '我们两点开会', 'reject']])('%s answer', async (_name, raw, polished, verdict) => {
    const checks = vi.spyOn(liveGuard, 'checkMeaningPreserved');
    await deliver(raw, polished);
    const live = checks.mock.calls.length;
    await drain(); await drain(); await drain();
    expect(line().length).toBeGreaterThan(0);
    expect(line().map(f => f.verdict)).toEqual(line().map(() => verdict));
    expect(live).toBe(line().length);
    expect(checks).toHaveBeenCalledTimes(live); // the log lines added none
  });

  it.each([
    ['我们三点开会', '我们两点开会', 'zh'], ['我们三点开会', '我们3点开会', 'zh'], ['他唱的很好', '他唱得很好', 'zh'],
    ['我我我去公司', '我去公司', 'zh'], ['I can not go there', 'I can go there', 'en'], ['我去。', '我去。', 'zh'],
  ])('the line says what a second pass would have said: %s', async (raw, polished, language) => {
    const live = liveGuard.checkMeaningPreserved(raw, polished, {});
    const again = shadow.checkMeaningPreservedV2(raw, polished, { language });
    logPolishGuard(raw, polished, live, { language });
    await drain();
    expect(line()[0]).toMatchObject({ v2_verdict: again.ok ? 'ok' : 'reject', v2_family: telemetry.guardFamily(again.reason), v2_explained: again.explained });
  });

  it('a dictionary refusal was made before the checks ran, so there they run for the line', async () => {
    const checks = vi.spyOn(liveGuard, 'checkMeaningPreserved');
    logPolishGuard('我去。', '我去。', { ok: false, reason: 'dict-term-drift:' }, { language: 'zh' });
    await drain();
    expect(checks).toHaveBeenCalledTimes(1);
    expect(line()[0]).toMatchObject({ v2_verdict: 'reject' });
  });
});

// NR-371 (2026-12-23). `setImmediate` callbacks that are already queued all run
// in ONE turn of the event loop, so ten recordings ending together used to run
// ten second passes back to back while every other client waited.
describe('observations of recordings that end together', () => {
  const guardLines = () => vi.mocked(log.info).mock.calls.filter(([name]) => name === 'stt.polish.guard').map(([, f]) => f as Record<string, unknown>);
  /** Counts turns of the event loop until `lines` observations were written. */
  async function turnsUntil(lines: number, turn: { n: number }): Promise<void> {
    while (guardLines().length < lines && turn.n < 500) { await drain(); turn.n += 1; }
  }

  it('runs one second pass per turn of the event loop, in order, and loses none', async () => {
    const turn = { n: 0 }, ran: { turn: number; raw: string }[] = [];
    vi.spyOn(shadow, 'checkMeaningPreservedV2').mockImplementation(raw => { ran.push({ turn: turn.n, raw }); return { ok: true, explained: { r1: 0, r2: 0, r3: 0 } }; });
    const said = Array.from({ length: 10 }, (_, i) => `sentence ${i}`);
    for (const text of said) logPolishGuard(text, text, { ok: true }, {});
    expect(ran).toEqual([]); // never inside the call that delivers the text
    await turnsUntil(10, turn);
    expect(ran.map(r => r.raw)).toEqual(said);
    expect(new Set(ran.map(r => r.turn)).size, 'turns used').toBe(10);
    expect(guardLines().every(f => f.v2_verdict === 'ok')).toBe(true);
  });

  it('one observation that throws does not stop the ones behind it', async () => {
    let calls = 0;
    vi.mocked(log.info).mockImplementation(() => { calls += 1; if (calls === 1) throw new Error('synthetic logger failure'); });
    for (let i = 0; i < 3; i += 1) logPolishGuard('a b', 'a b', { ok: true }, {});
    for (let i = 0; i < 6; i += 1) await drain();
    expect(calls).toBe(3);
    logPolishGuard('a b', 'a b', { ok: true }, {}); // and the line is free again
    await drain();
    expect(calls).toBe(4);
  });

  it('beyond 50 waiting, a line is still written but its text is not kept for a second pass', async () => {
    const second = vi.spyOn(shadow, 'checkMeaningPreservedV2').mockReturnValue({ ok: true, explained: { r1: 0, r2: 0, r3: 0 } });
    for (let i = 0; i < 53; i += 1) logPolishGuard(`sentence ${i}`, `sentence ${i}`, { ok: false, reason: 'edit-distance-exceeded' }, { strength: 'smooth', language: 'en' });
    await turnsUntil(53, { n: 0 });
    expect(second).toHaveBeenCalledTimes(50);
    const busy = guardLines().filter(f => f.v2_family === 'skipped_busy');
    expect(busy).toHaveLength(3);
    for (const f of busy) expect(f).toMatchObject({ verdict: 'reject', family: 'edit', strength: 'smooth', lang: 'en', v2_verdict: null, distance: null, d_digit: null });
  });
});
