// R1 (Solo round) — the ordinary-word question is asked in one place
// (stt-polish-guard-ordinary.ts) and the declared-term unit obeys it: when the
// heard stretch is an everyday word, its sound does not let a declared term
// replace it. A declared heard-as hint or alias still does (integration round,
// variant C, measured). The list itself is card R3's; here the function is
// replaced to prove the wiring.
import { describe, expect, it, vi } from 'vitest';
import { checkMeaningPreserved, type GuardOpts } from '../src/stt/stt-polish-guard';

vi.mock('../src/stt/stt-polish-guard-ordinary', () => ({
  isOrdinaryWord: (heard: string): boolean => ['奶油', 'clean', 'cream'].includes(heard.trim().toLowerCase()),
}));

const opts = (term: string, heardAs: string[], language: string): GuardOpts => ({
  strength: 'strict', language, lineBreaks: false, declaredTerms: [term], declaredForms: [{ term, aliases: [], heardAs }],
});
const verdict = (raw: string, pol: string, o: GuardOpts): string => {
  const g = checkMeaningPreserved(raw, pol, o);
  return g.ok ? 'accept' : g.reason!;
};

describe('an ordinary word is not licensed away by a declared term', () => {
  it('a heard-as hint that is an everyday word still makes a unit (variant C)', () => {
    expect(verdict('咖啡里加点奶油。', '咖啡里加点 Creem。', opts('Creem', ['奶油'], 'zh-CN'))).toBe('accept');
  });

  it('nor does an everyday word that only sounds like the term', () => {
    expect(verdict('Please clean the cache.', 'Please Cline the cache.', opts('Cline', [], 'en'))).not.toBe('accept');
  });

  it('a declared alias is the user\'s own rule and still makes a unit', () => {
    const o: GuardOpts = { ...opts('Creem', [], 'zh-CN'), declaredForms: [{ term: 'Creem', aliases: ['奶油'], heardAs: [] }] };
    expect(verdict('咖啡里加点奶油。', '咖啡里加点 Creem。', o)).toBe('accept');
  });

  it('a stretch that is not an everyday word still makes a unit', () => {
    expect(verdict('证书商的证书今天到期。', 'Certum 的证书今天到期。', opts('Certum', ['证书商'], 'zh-CN'))).toBe('accept');
  });
});
