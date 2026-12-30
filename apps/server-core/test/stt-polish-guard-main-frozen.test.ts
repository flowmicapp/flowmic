// Fourth review, full proof (coordinator): with no licensed term unit in a line the
// polish check accepts only what main 547fb222c accepts as well. Main's check is kept
// as a frozen copy in src/stt/main-guard/ (every file main's check reads that this
// branch changed, or that reads one that changed). This test undoes the only edits (the
// import paths, a four-line header, and the stretches between "// CHEAP" lines, which
// give the same answer without reading the text once per character:
// fixtures/main-guard-stretches.ts holds main's) and compares each file with main's
// bytes by hash (`git show 547fb222c:apps/server-core/src/stt/<file>.ts | sha256sum`).
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkMeaningPreserved } from '../src/stt/stt-polish-guard';
import { MAIN_STRETCHES } from './fixtures/main-guard-stretches';
import { checkMeaningPreserved as mainCheck } from '../src/stt/main-guard/stt-polish-guard';

const MAIN_SHA256: Record<string, string> = {
  'stt-polish-guard': '5b0061dc194981d98ca6d2783c5fe6faf1403b5491b88a097f56af8301f2a691',
  'stt-polish-guard-cjk': '553b788fc512e0c9d75326f9b96c82c750e6a403f8fae17edb3a9eb27253215f',
  'stt-polish-guard-closed-words': 'd58564c6dc4dfbd549f69fe16d05f21ad3ea8c7dda2bffb160f6e156d87f46a0',
  'stt-polish-guard-content': 'bed1181c5675507424a84e95c289da45fb4100bdb73168a2dd91dd115767ab60',
  'stt-polish-guard-dictation': 'cfc5b87b864b625f0c6cfd15dc8e0ed3bfba6954d4f019c08791c0abc637620b',
  'stt-polish-guard-names': '1d563b76691abcfb2f151dd06be6ac330bb358115ad8ed5cbf9b4293ab39ba0c',
  'stt-polish-guard-numbers': '9a3e9ca52277c905b3581e0023cc65844b6a6121b94f4d3559e62c8e5d7107ba',
  'stt-polish-guard-numctx': '8d61bb4e6b3993bfecc21bb9e5db2d8f10093682a071b3e18100672e6686c70c',
  'stt-polish-guard-numwords': '530905c5d05dc843ea051b474e4b7c2fb3077ac5267e6788682bd97916f7ace9',
  'stt-polish-guard-repair': '87d4b03ca3230043245a5d701a7d95d1a219bb99ec6f5f834db632b98d6497ea',
  'stt-polish-guard-structure': '04d26457a7fe0f2c1b7555a5231612acc6d0fce43a1000ea0183ea2d008bad18',
};
const DIR = join(__dirname, '../src/stt/main-guard');

describe('main-guard is main 547fb222c byte for byte, import paths aside', () => {
  it('holds exactly the listed files', () => {
    expect(readdirSync(DIR).filter((f) => f.endsWith('.ts')).map((f) => f.slice(0, -3)).sort()).toEqual(Object.keys(MAIN_SHA256).sort());
  });
  for (const [name, sha] of Object.entries(MAIN_SHA256)) {
    it(name, () => {
      const lines = readFileSync(join(DIR, `${name}.ts`), 'utf8').split('\n');
      expect(lines[0]).toBe(`// VERBATIM main 547fb222c apps/server-core/src/stt/${name}.ts (fourth review, full proof).`);
      const stretches = [...(MAIN_STRETCHES[name] ?? [])];
      const mains = lines.slice(4).filter((l) => !l.endsWith('// CHEAP import')).join('\n')
        .replace(/^\/\/ CHEAP\n[\s\S]*?^\/\/ CHEAP end\n/gmu, () => stretches.shift() ?? 'a stretch this test does not know');
      expect(stretches).toEqual([]);
      const restored = mains.replace(/from '(\.\.?\/[^']*)'/gu, (_m, p: string) =>
        `from '${p.startsWith('../../') ? p.slice(3) : p.startsWith('../') ? `./${p.slice(3)}` : p}'`);
      expect(createHash('sha256').update(restored).digest('hex')).toBe(sha);
    });
  }
});

describe('no licensed unit: main AND this check', () => {
  const o = { strength: 'strict' as const, language: 'zh-CN', lineBreaks: false };
  it('lines main refuses are refused, whatever this check\'s own readers say', () => {
    // The full proof's rows: this check's number reader alone read the "One" beside Han.
    for (const [raw, pol] of [['我们今天用FlowMic 一隅之见录一段', '我们今天用FlowMic One录一段'], ['这是我的一隅之见', '这是我的One'],
      ['他为了 FlowMic 一己之私改了配置', '他为了FlowMic One改了配置']] as const) {
      for (const strength of ['strict', 'smooth'] as const) {
        const m = mainCheck(raw, pol, { ...o, strength });
        expect({ raw, main: m.ok }).toEqual({ raw, main: false });
        expect(checkMeaningPreserved(raw, pol, { ...o, strength })).toEqual(m);
      }
    }
  });
  it('a licensed unit may leave main\'s verdict for that unit (compat run of f8a54b301: 磁库 -> 词库, L2 declared alias)', () => {
    const raw = '托盘菜单里加一个"磁库"的入口。';
    const pol = '托盘菜单里加一个“词库”的入口。';
    expect(mainCheck(raw, pol, { ...o, declaredTerms: ['词库'] }).ok).toBe(false);
    // Sound-only L3 removed (2026-12-17): without a declared alias/heard-as, falls back to main (refused).
    expect(checkMeaningPreserved(raw, pol, { ...o, declaredTerms: ['词库'] }).ok).toBe(false);
    // With a declared alias (L2), the licensed unit leaves main's verdict.
    expect(checkMeaningPreserved(raw, pol, { ...o, declaredTerms: ['词库'], declaredForms: [{ term: '词库', aliases: ['磁库'], heardAs: [] }] }).ok).toBe(true);
    // Positive control: a line both accept keeps this check's verdict.
    expect(checkMeaningPreserved('我们今天开会', '我们今天开会。', o).ok).toBe(true);
  });
});
