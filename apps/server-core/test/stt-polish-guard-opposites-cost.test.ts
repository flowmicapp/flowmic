// The opposites, units and names check costs in proportion to the length of the
// text (04 §3.3-d, block of 2026-12-28). A relay has one thread for everybody.
//
// What is counted is how often each block of the check runs, taken from V8's
// block coverage, and not milliseconds: the count is the same on a loaded
// machine. Not in the count: work inside built-ins (a regular expression, a
// sort). So a slow regular expression would not show here.
//
// REVERSE CONTROL (npx vitest run test/stt-polish-guard-opposites-cost.test.ts):
// let corrections() walk to the end of the clause for every correction again
// ⇒ the rows with many corrections go red (four times the text, 13 to 16 times the work).
import { Session } from 'node:inspector';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { turnedMeaning } from '../src/stt/stt-polish-guard-opposites';

const session = new Session();
interface Script { url: string; functions: { ranges: { count: number }[] }[] }
const post = (method: string, params: object = {}): { result: Script[] } => {
  let out: unknown;
  session.post(method, params, (err, r) => { if (err) throw err; out = r; }); // answered at once for a session of one's own thread
  return out as { result: Script[] };
};
const FILES = /stt-polish-guard-(?:opposites|corrected|name-end)\.ts/u;
/** How many times a block of the check ran. */
function steps(run: () => void): number {
  post('Profiler.takePreciseCoverage'); // sets the counts back
  run();
  return post('Profiler.takePreciseCoverage').result.filter((s) => FILES.test(s.url))
    .flatMap((s) => s.functions.flatMap((f) => f.ranges)).reduce((sum, r) => sum + r.count, 0);
}
beforeAll(() => { session.connect(); post('Profiler.enable'); post('Profiler.startPreciseCoverage', { callCount: true, detailed: true }); });
afterAll(() => { post('Profiler.stopPreciseCoverage'); session.disconnect(); });

const many = (n: number, f: (i: number) => string): string => Array.from({ length: n }, (_v, i) => f(i)).join('');
const word = (i: number): string => [...i.toString(26)].map((c) => String.fromCharCode(97 + Number.parseInt(c, 26))).join('');

describe('four times the text is about four times the work', () => {
  it.each<[string, string, (n: number) => [string, string]]>([
    ['correction words in a row', 'en', (n) => [`turn it on ${many(n, () => 'sorry ')}off`, 'Turn it off.']],
    ['correction words in a row, between units', 'en', (n) => [`it costs five dollars ${many(n, () => 'sorry ')}euros`, 'It costs five euros.']],
    ['correction words in a row, in Chinese', 'zh', (n) => [`打开灯${many(n, () => '我是说')}关闭`, '关闭灯']],
    ['corrections one after another', 'zh', (n) => [many(n, () => '打开灯，不对，关闭，'), many(n, () => '关闭灯，')]],
    ['units and corrections one after another', 'en', (n) => [many(n, (i) => `${i} pounds, i mean hours, `), many(n, (i) => `${i} hours, `)]],
    ['names before English words, all different', 'zh', (n) => [many(n, (i) => `张瑞${word(i + 700)}了，`), many(n, (i) => `张瑞re${word(i + 700)}了，`)]],
  ])('%s', (_name, lang, make) => {
    const [small, large] = [make(400), make(1600)];
    turnedMeaning(...small, lang); // the lists are read once per process
    const [one, four] = [steps(() => turnedMeaning(...small, lang)), steps(() => turnedMeaning(...large, lang))];
    expect(one).toBeGreaterThan(400); // the counter sees the work at all
    expect(four / one).toBeLessThan(6);
  });
});
