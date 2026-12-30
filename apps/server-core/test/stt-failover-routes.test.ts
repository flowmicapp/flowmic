// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §4.1 (STT-FAILOVER: the settings table; between recordings)
//
// Which route a recording is born on, and when one is left out for everybody: the switch,
// the order of the routes, and the circuit. The probe that decides it is in
// `stt-failover-probe-stt-cloud.test.ts`, the recording side in `stt-failover.test.ts`;
// both need the private speech package, and nothing here does.

import { describe, expect, it, vi } from 'vitest';
import { POOL_ENV, loadPool } from '../src/stt/pool-config';
import { makePoolManagedDefault } from '../src/stt/pool-routing';
import { readFailoverConfig, FAILOVER_ENABLED_ENV, FAILOVER_STALL_ENV } from '../src/stt/failover-config';
import { COOLDOWN_MAX_MS, COOLDOWN_MIN_MS, PROBE_LIMIT_MS, REPROBE_GAP_MS, RouteCircuit } from '../src/stt/route-circuit';
import type { LivenessVerdict } from '../src/stt/pool-health';
import { defaultEngineFactory } from '../src/stt/engine-factory';

type Row = Record<string, unknown>;
const FIRST: Row = { id: 'first', provider: 'soniox', api: 'ws://127.0.0.1:1', api_key: 'k', languages: ['*'], role: 'primary', priority: 1 };
const SECOND: Row = { id: 'second', provider: 'soniox', api: 'ws://127.0.0.1:2', api_key: 'k', languages: ['en', 'zh'], role: 'backup', priority: 2 };
const envOf = (rows: Row[], more: Record<string, string> = {}): NodeJS.ProcessEnv => ({ [POOL_ENV]: JSON.stringify(rows), [FAILOVER_ENABLED_ENV]: '1', ...more });
const read = (env: NodeJS.ProcessEnv): ReturnType<typeof readFailoverConfig> => readFailoverConfig(loadPool(env), env);

const DEAD: LivenessVerdict = { ok: false, code: 'STT_NETWORK_DROP', message: '', fatal: false, elapsed_ms: 1 };
const ALIVE: LivenessVerdict = { ok: true, code: null, message: '', fatal: false, elapsed_ms: 1 };
const settle = async (): Promise<void> => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

describe('the switch', () => {
  it('is off unless it is set, whatever else is configured', () => {
    const env = envOf([FIRST, SECOND]); delete env[FAILOVER_ENABLED_ENV];
    expect(read(env)).toBeNull();
    expect(makePoolManagedDefault({ env, factory: defaultEngineFactory }).failover).toBeNull();
    for (const off of ['0', 'false', '', '  ', ' 0 ']) expect(read({ ...env, [FAILOVER_ENABLED_ENV]: off }), JSON.stringify(off)).toBeNull();
  });
  it.each(['yes', 'on', 'TRUE', 'True', '2', 'enabled'])('neither on nor off stops the start, by name: %s', (v) => {
    const env = envOf([FIRST, SECOND], { [FAILOVER_ENABLED_ENV]: v });
    expect(() => read(env)).toThrow(/FLOWMIC_STT_FAILOVER_ENABLED must be 1 or true/);
    expect(() => makePoolManagedDefault({ env, factory: defaultEngineFactory })).toThrow(/FLOWMIC_STT_FAILOVER_ENABLED/); // what the relay's start calls
  });
  it('a space around the value is not a misspelling', () => {
    expect(read(envOf([FIRST, SECOND], { [FAILOVER_ENABLED_ENV]: '1 ' }))).toEqual({ stallMs: 6000 });
    expect(read(envOf([FIRST, SECOND], { [FAILOVER_ENABLED_ENV]: ' true' }))).toEqual({ stallMs: 6000 });
  });
  it('on: the default and the operator\'s own threshold', () => {
    expect(read(envOf([FIRST, SECOND]))).toEqual({ stallMs: 6000 });
    expect(read(envOf([FIRST, SECOND], { [FAILOVER_STALL_ENV]: '2500' }))).toEqual({ stallMs: 2500 });
  });
  it.each<[string, NodeJS.ProcessEnv, RegExp]>([
    ['no pool', { [FAILOVER_ENABLED_ENV]: '1' }, /FLOWMIC_STT_POOL is not/],
    ['one route', envOf([FIRST]), /1 enabled route/],
    ['the second disabled', envOf([FIRST, { ...SECOND, enabled: false }]), /1 enabled route/],
    ['a route that does not stream', envOf([FIRST, { ...SECOND, provider: 'openai-whisper' }]), /'second'.*not a streaming engine/],
    ['a backup that claims every language', envOf([FIRST, { ...SECOND, languages: ['*'] }]), /'second' claims every language/],
    ['a threshold that is not a number', envOf([FIRST, SECOND], { [FAILOVER_STALL_ENV]: '4s' }), /whole number/],
    ['a threshold out of range', envOf([FIRST, SECOND], { [FAILOVER_STALL_ENV]: '500' }), /between 2000 and 10000/],
  ])('refuses to start, by name: %s', (_n, env, why) => {
    expect(() => read(env)).toThrow(why);
  });
});

describe('which route', () => {
  const pooled = (rows = [FIRST, SECOND]): NonNullable<ReturnType<typeof makePoolManagedDefault>['failover']> =>
    makePoolManagedDefault({ env: envOf(rows), factory: defaultEngineFactory }).failover!;
  it('priority decides, although only the second names the language', () => {
    expect(pooled().pick('en')?.id).toBe('first');
    expect(pooled().other('en', 'first')?.id).toBe('second');
    expect(pooled().other('en', 'second')?.id).toBe('first');
  });
  it('a language the second does not list has no second route', () => {
    expect(pooled().other('zh', 'first')?.id).toBe('second');
    expect(pooled().other('ko', 'first')).toBeNull();
    expect(pooled().pick('ko')?.id).toBe('first');
  });
  it('a route left out is skipped at the start of the next recording, and is not offered as the other one', () => {
    const p = pooled();
    vi.spyOn(p.circuit, 'isOut').mockImplementation((id) => id === 'first');
    expect(p.pick('en')?.id).toBe('second');
    expect(p.other('en', 'second')).toBeNull();
    expect(p.pick('ko')?.id).toBe('first'); // nothing else can write it: ask, and let the provider say why not
  });
});

describe('the circuit', () => {
  const make = (answer: () => LivenessVerdict): { c: RouteCircuit; at: { ms: number }; probes: string[] } => {
    const at = { ms: 1_000_000 }; const probes: string[] = [];
    return { at, probes, c: new RouteCircuit({ now: () => at.ms, probe: async (id, l) => { probes.push(`${id} ${l}`); return answer(); } }) };
  };

  it('one bad recording does not take the route from anybody: our own probe passed', async () => {
    const { c, probes } = make(() => ALIVE);
    c.noteFailure('first', 'en', 'STT_NETWORK_DROP'); await settle();
    expect(probes).toEqual(['first en']);
    expect(c.isOut('first', 'en')).toBe(false);
  });
  it('a failure our probe confirms takes it out, for every language', async () => {
    const { c } = make(() => DEAD);
    expect(c.isOut('first', 'en')).toBe(false);
    c.noteFailure('first', 'en', 'STT_ENGINE_TIMEOUT'); await settle();
    expect(c.isOut('first', 'en')).toBe(true);
    expect(c.isOut('first', 'fr')).toBe(true);
    expect(c.isOut('second', 'en')).toBe(false);
  });
  it('a refusal of one language leaves the others alone', async () => {
    const { c } = make(() => ({ ...DEAD, code: 'STT_CONFIG_MISSING' }));
    c.noteFailure('first', 'fr', 'STT_CONFIG_MISSING'); await settle();
    expect(c.isOut('first', 'fr')).toBe(true);
    expect(c.isOut('first', 'en')).toBe(false);
  });
  it('is not a fact about the route: no audio, or a leg that was not open', async () => {
    const { c, probes } = make(() => DEAD);
    c.noteFailure('first', 'en', 'STT_NO_ENGINE_REACHED'); c.noteFailure('first', 'en', 'STT_ENGINE_NOT_OPEN'); await settle();
    expect(probes).toEqual([]);
  });
  it('comes back only on a passed probe, which somebody speaking starts, after the wait', async () => {
    let v = DEAD;
    const { c, at, probes } = make(() => v);
    c.noteFailure('first', 'en', 'STT_NETWORK_DROP'); await settle();
    v = ALIVE;
    at.ms += COOLDOWN_MIN_MS - 1;
    expect(c.isOut('first', 'en')).toBe(true); await settle();
    expect(probes.length).toBe(1);
    at.ms += 1;
    expect(c.isOut('first', 'en')).toBe(true); // the one who asks is not made to wait for the probe
    await settle();
    expect(probes.length).toBe(2);
    expect(c.isOut('first', 'en')).toBe(false);
  });
  it('waits twice as long each time it goes out again, up to the limit; ten healthy minutes forget it', async () => {
    let v = DEAD;
    const { c, at, probes } = make(() => v);
    const outFor = async (): Promise<number> => {
      const from = at.ms; const n = probes.length;
      while (probes.length === n) { at.ms += 1_000; c.isOut('first', 'en'); await settle(); }
      return at.ms - from;
    };
    c.noteFailure('first', 'en', 'STT_NETWORK_DROP'); await settle();
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) waits.push(await outFor());
    expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, COOLDOWN_MAX_MS, COOLDOWN_MAX_MS]);
    v = ALIVE; await outFor();
    expect(c.isOut('first', 'en')).toBe(false);
    v = DEAD; at.ms += 60_000; // failing again a minute later: still the long wait
    c.noteFailure('first', 'en', 'STT_NETWORK_DROP'); await settle();
    expect(await outFor()).toBe(COOLDOWN_MAX_MS);
    v = ALIVE; await outFor(); at.ms += 600_000; v = DEAD;
    c.noteFailure('first', 'en', 'STT_NETWORK_DROP'); await settle();
    expect(await outFor()).toBe(COOLDOWN_MIN_MS);
  });
  it('a crowd failing at once costs one probe, and so do failures right after a passed one', async () => {
    const { c, at, probes } = make(() => ALIVE);
    for (let i = 0; i < 50; i++) c.noteFailure('first', 'en', 'STT_NETWORK_DROP');
    await settle();
    at.ms += REPROBE_GAP_MS - 1; c.noteFailure('first', 'en', 'STT_NETWORK_DROP'); await settle();
    expect(probes.length).toBe(1);
    at.ms += 1; c.noteFailure('first', 'en', 'STT_NETWORK_DROP'); await settle();
    expect(probes.length).toBe(2);
  });
});

describe('a probe that never comes back', () => {
  it('counts as a failed one after its limit, and the route can be probed again', async () => {
    const at = { ms: 1_000_000 }; let answer: Promise<LivenessVerdict> = new Promise(() => { /* never */ }); let probes = 0;
    const timers: { fn: () => void; ms: number }[] = [];
    const c = new RouteCircuit({ now: () => at.ms, probe: () => { probes += 1; return answer; }, setTimeoutFn: (fn, ms) => timers.push({ fn, ms }) - 1, clearTimeoutFn: (h) => { timers[h as number]!.fn = () => { throw new Error('cleared'); }; } });
    c.noteFailure('first', 'en', 'STT_NETWORK_DROP'); await settle();
    expect(c.isOut('first', 'en')).toBe(false); // nobody knows yet
    expect(timers.map((t) => t.ms)).toEqual([PROBE_LIMIT_MS]);
    at.ms += PROBE_LIMIT_MS; timers[0]!.fn(); await settle();
    expect(c.isOut('first', 'en')).toBe(true);
    answer = Promise.resolve(ALIVE); at.ms += COOLDOWN_MIN_MS; c.isOut('first', 'en'); await settle();
    expect(probes).toBe(2);
    expect(c.isOut('first', 'en')).toBe(false);
  });
});
