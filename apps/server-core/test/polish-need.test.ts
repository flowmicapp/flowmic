// 04 §3.3-e (2026-12-16) — the pure "does this line need the polish" rule
// (src/stt/polish-need.ts `polishNeed`). Each rule is pinned by a line that
// fires it, beside a clean control line that does not, so a rule that stopped
// firing and a rule that fired on everything both go red.
//
// REVERSE CONTROL (2026-12-16, `npx vitest run test/polish-need.test.ts`): the
// vocabulary rule (`vocabularyRule` call in polishNeed) removed ⇒ five
// 「vocabulary」 cases red; restored ⇒ green.

import { describe, expect, it } from 'vitest';
import { buildNeedEar } from '../src/stt/polish-need-ear';
import { needTermsOf, polishNeed, polishNeedArg, readPolishWhen, type NeedTerm, type PolishNeedInput } from '../src/stt/polish-need';
import { fastestOf } from './helpers/timing';

const zh = (terms: readonly NeedTerm[] = [], strength: 'strict' | 'smooth' = 'strict'): PolishNeedInput => ({ sessionLang: 'zh', language: 'zh', terms, strength });
const en = (terms: readonly NeedTerm[] = [], strength: 'strict' | 'smooth' = 'strict'): PolishNeedInput => ({ sessionLang: 'en', language: 'en', terms, strength });
const rule = (text: string, input: PolishNeedInput): string => { const d = polishNeed(text, input); return d.needed ? d.rule : 'NOT_NEEDED'; };

describe('clean lines are not needed (the controls)', () => {
  it.each([
    '我明天下午3点去开会。',
    '你帮我看一下这个文件，然后发给我。',
    '这个问题一直没有解决，我们一定要尽快处理一下。',
    '你把这些资料一个一个检查一遍。',
    '千万不要把密码发给别人。',
    '下周一上午10点半，我们在3号会议室见面。',
  ])('zh: %s', (t) => expect(rule(t, zh())).toBe('NOT_NEEDED'));

  it.each([
    'Please send me the report before Friday.',
    'The build passed, so we can merge it this afternoon.',
    'I will call you back in ten minutes.',
  ])('en: %s', (t) => expect(rule(t, en())).toBe('NOT_NEEDED'));
});

describe('each rule fires', () => {
  it('language: only Simplified Chinese and English were measured', () => {
    expect(rule('Je vous appelle demain.', { ...en(), language: 'fr', sessionLang: 'fr' })).toBe('language');
    expect(rule('我明天下午去開會。', { ...zh(), sessionLang: 'zh-TW' })).toBe('language');
    expect(rule('Please send it.', { ...en(), sessionLang: 'ja' })).toBe('language');
    expect(rule('Please send it.', { ...en(), sessionLang: 'en-US', language: 'en' })).toBe('NOT_NEEDED');
    expect(rule('请发给我。', { ...zh(), sessionLang: 'zh-CN' })).toBe('NOT_NEEDED');
  });

  it('empty: falls through to the polish path as today', () => {
    expect(rule('   ', zh())).toBe('empty');
  });

  it('script and entity', () => {
    expect(rule('Please send the 資料 today.', en())).toBe('script');
    expect(rule('これを送ってください。', zh())).toBe('script');
    expect(rule('我买了一张RTS4090显卡。', zh())).toBe('entity');
  });

  it('no punctuation in a long line, or a long run without any', () => {
    expect(rule('我们今天下午需要把这个版本的所有问题都整理出来然后发给测试同事', zh())).toBe('no_punct');
    expect(rule('好的，我们今天下午需要把这个版本的所有问题都整理出来然后统一发给测试同事。', zh())).toBe('long_run');
    expect(rule('we need to collect every open issue from this release and send the whole list to the test team today', en())).toBe('no_punct');
  });

  it('fillers, repeats, restarts, corrections', () => {
    expect(rule('嗯我们明天再说。', zh())).toBe('filler');
    expect(rule('那个，就是说我们一起去吃饭吧。', zh())).toBe('filler');
    expect(rule('So um we should ship it.', en())).toBe('filler');
    expect(rule('我我明天去。', zh())).toBe('repeat');
    expect(rule('我们我们明天去。', zh())).toBe('repeat');
    expect(rule('We should ship the the build today.', en())).toBe('repeat');
    // Unicode lookarounds: non-ASCII word repeats fire, and leading uppercase Ä prevents boundary split.
    expect(rule('über über.', en())).toBe('repeat');
    expect(rule('Äaä aä.', en())).toBe('NOT_NEEDED');
    expect(rule('We should- we should ship it.', en())).toBe('restart');
    expect(rule('会议改到2点，不对，是3点。', zh())).toBe('correction');
    expect(rule('这不是问题，是机会。', zh())).toBe('correction');
    expect(rule('Send it to Anna, no wait, to Rob.', en())).toBe('correction');
    // R3 local-relay run: en-cor-05 went out unpolished with no rule hit before this pattern.
    expect(rule('We need four, no, five more engineers on the team.', en())).toBe('correction');
  });

  it('smooth reads softer fillers that strict keeps', () => {
    expect(rule('Basically the build passed.', en())).toBe('NOT_NEEDED');
    expect(rule('Basically the build passed.', en([], 'smooth'))).toBe('filler');
  });

  it('spoken punctuation and layout', () => {
    expect(rule('我们明天见逗号不见不散。', zh())).toBe('spoken_punct');
    expect(rule('Send it today question mark', en())).toBe('spoken_punct');
    expect(rule('第一行写完了换行第二行。', zh())).toBe('spoken_punct');
  });

  it('a lower-case English sentence start', () => {
    expect(rule('the build passed.', en())).toBe('case');
  });

  it('a one-character fragment', () => {
    expect(rule('好。', zh())).toBe('fragment');
  });
});

describe('vocabulary', () => {
  const FLOWMIC: NeedTerm = { canonical: 'FlowMic', wrongForms: ['flow mike'] };
  const TERMS: NeedTerm[] = [FLOWMIC, { canonical: '悬浮条', wrongForms: [] }, { canonical: 'Creem', wrongForms: [] }];

  it('a declared wrong form', () => {
    expect(rule('Open flow mike on the desktop.', en(TERMS))).toBe('term_wrong_form');
  });
  it('the canonical written another way', () => {
    expect(rule('Open Flowmic on the desktop.', en(TERMS))).toBe('term_spelling');
    expect(rule('Open Flow Mic on the desktop.', en(TERMS))).toBe('term_spelling');
  });
  it('a span that looks like the term but is not written as it', () => {
    expect(rule('Open FlowMix on the desktop.', en(TERMS))).toBe('term_sound');
    expect(rule('悬浮调能拖动，位置记在本地。', zh(TERMS))).toBe('term_sound');
    expect(rule('Payments go through Cream now.', en(TERMS))).toBe('term_sound');
  });
  it('the canonical written as declared is clean (control)', () => {
    expect(rule('Open FlowMic on the desktop.', en(TERMS))).toBe('NOT_NEEDED');
    expect(rule('悬浮条能拖动，位置记在本地。', zh(TERMS))).toBe('NOT_NEEDED');
  });
  it('a supplied ear is consulted', () => {
    const input = { ...zh([{ canonical: 'Ollama', wrongForms: [] }]), ear: (text: string): boolean => text.includes('奥利门') };
    expect(rule('奥利门在本地跑模型。', input)).toBe('term_sound');
    expect(rule('它在本地跑模型。', input)).toBe('NOT_NEEDED');
  });
  it('the production ear through polishNeedArg: a cross-script mishearing', () => {
    // R5 p32: the engine wrote 奥利门 / 昆 for the declared Ollama / Qwen; nothing but the ear sees it.
    const gate = polishNeedArg('needed', 'zh', [{ canonical: 'Ollama' }, { canonical: 'Qwen' }]).need!;
    const input = { ...zh(gate.terms), ear: gate.ear! };
    expect(rule('奥利门在本地跑昆的模型。', input)).toBe('term_sound');
    expect(rule('奥利门在本地跑昆的模型。', zh(gate.terms)), 'CONTROL: without the ear the line passes').toBe('NOT_NEEDED');
    expect(rule('我在本地跑这个模型。', input), 'CONTROL: a line with no such span').toBe('NOT_NEEDED');
  });
  it('a declared wrong form triggers even when it is an everyday word (黄桃 heard_as for 黄条)', () => {
    const terms = needTermsOf([{ canonical: '黄条', heardAs: ['黄桃'] } as never]);
    expect(rule('超市里的黄桃罐头打折了。', zh(terms))).toBe('term_wrong_form');
    const undeclared = { ...zh([{ canonical: '黄条', wrongForms: [] }]), ear: buildNeedEar([{ canonical: '黄条' }]) };
    expect(rule('超市里的黄桃罐头打折了。', undeclared), 'CONTROL: undeclared, the ear lets an everyday word through').toBe('NOT_NEEDED');
  });
  it('a Latin word in a Chinese line that is not a declared term', () => {
    expect(rule('这个 webhook 是 Creem 发过来的。', zh(TERMS))).toBe('mixed');
    expect(rule('这个回调是 Creem 发过来的。', zh(TERMS))).toBe('NOT_NEEDED');
  });
  it('needTermsOf reads aliases and, when a rule carries it, heardAs (card R2)', () => {
    const rules = [{ canonical: 'FlowMic', aliases: ['flow mike'] }, { canonical: 'Solo', heardAs: ['烧录'] } as never];
    expect(needTermsOf(rules)).toEqual([{ canonical: 'FlowMic', wrongForms: ['flow mike'] }, { canonical: 'Solo', wrongForms: ['烧录'] }]);
    expect(rule('我在用 FlowMic 烧录。', zh(needTermsOf(rules)))).toBe('term_wrong_form');
  });
  it('a declared wrong form that contains canonical still triggers (Chinese and Latin)', () => {
    const zhTerms = needTermsOf([{ canonical: '轻记录', heardAs: ['轻记录仪'] } as never]);
    expect(rule('今天用轻记录仪。', zh(zhTerms))).toBe('term_wrong_form');
    expect(rule('今天用轻记录。', zh(zhTerms)), 'CONTROL: exact canonical passes').toBe('NOT_NEEDED');

    const flowTerms = needTermsOf([{ canonical: 'Flow', heardAs: ['Flow Mic'] } as never]);
    expect(rule('Open Flow Mic.', en(flowTerms))).toBe('term_wrong_form');
    expect(rule('Open Flow mic.', en(flowTerms))).toBe('term_wrong_form');
    expect(rule('Open Flow.', en(flowTerms)), 'CONTROL: exact canonical passes').toBe('NOT_NEEDED');

    const docTerms = needTermsOf([{ canonical: 'Doc', heardAs: ['Docker'] } as never]);
    expect(rule('Open Docker.', en(docTerms))).toBe('term_wrong_form');
    expect(rule('Open Doc.', en(docTerms)), 'CONTROL: exact canonical passes').toBe('NOT_NEEDED');

    // Case-only wrong form must not fire on exact canonical, and piece-of-canonical must not fire inside canonical.
    expect(rule('Open Flow.', en([{ canonical: 'Flow', wrongForms: ['flow'] }]))).toBe('NOT_NEEDED');
    expect(rule('Open flow.', en([{ canonical: 'Flow', wrongForms: ['flow'] }]))).toBe('term_wrong_form');
    expect(rule('我在用 FlowMic。', zh([{ canonical: 'FlowMic', wrongForms: ['Flow'] }]))).toBe('NOT_NEEDED');
  });

  it('declared Latin wrong forms and canonicals match when glued to Han characters', () => {
    const overlap: NeedTerm[] = [
      { canonical: 'FlowMic', wrongForms: [] },
      { canonical: 'FlowMic Solo', wrongForms: ['FlowMic'] },
    ];
    expect(rule('今天用FlowMic写代码。', zh(overlap))).toBe('term_wrong_form');

    const splitTerms: NeedTerm[] = [
      { canonical: 'Flow', wrongForms: [] },
      { canonical: 'Mic', wrongForms: [] },
      { canonical: 'FlowMic', wrongForms: ['Flow Mic'] },
    ];
    expect(rule('今天用Flow Mic写代码。', zh(splitTerms))).toBe('term_wrong_form');
    expect(rule('今天用flowmic写代码。', zh([{ canonical: 'FlowMic', wrongForms: [] }]))).toBe('term_spelling');

    // Clean canonical glued to Han is stripped before checking wrong-form substrings; Latin substrings stay blocked.
    expect(rule('今天用Flow Mic。', zh([{ canonical: 'Flow Mic', wrongForms: ['Mic'] }]))).toBe('NOT_NEEDED');
    expect(rule('今天用Docker写代码。', zh([{ canonical: 'Docker', wrongForms: ['Doc'] }]))).toBe('NOT_NEEDED');
  });
});

describe('linear-time polishNeed on 100,000-character inputs', () => {
  it.each([
    ['long Chinese text', '今天开会。'.repeat(20_000), zh],
    ['repeated Chinese character', '的'.repeat(100_000), zh],
    ['repeated Chinese terminal marks before Han', `${'。'.repeat(99_999)}的`, zh],
    ['one repeated letter', 'A'.repeat(100_000), en],
    ['a. repeated', 'a.'.repeat(50_000), en],
    ['a- repeated', 'a-'.repeat(50_000), en],
    ['digits repeated', '1'.repeat(100_000), en],
    ['repeated dots before letter', `${'.'.repeat(99_999)}A`, en],
  ])('%s: 100,000 chars completes under 1 s', async (_label, text, mk) => {
    const terms: NeedTerm[] = [{ canonical: 'FlowMic', wrongForms: ['flow mike'] }, { canonical: '轻记录', wrongForms: ['轻记录仪'] }];
    const input = { ...mk(terms), ear: buildNeedEar(terms) };
    const min = await fastestOf(1_000, () => {
      const t0 = performance.now();
      polishNeed(text, input);
      return performance.now() - t0;
    });
    expect(min).toBeLessThan(1_000);
  }, 120_000);
  it('longer than 2,000 chars answers long_run immediately', async () => {
    const min = await fastestOf(20, () => {
      const t0 = performance.now();
      const a = polishNeed('A' + "'a".repeat(49_999) + '.', en());
      const b = polishNeed('今天开会。'.repeat(401), zh());
      const dt = performance.now() - t0;
      expect(a).toEqual({ needed: true, rule: 'long_run' });
      expect(b).toEqual({ needed: true, rule: 'long_run' });
      return dt;
    });
    expect(min).toBeLessThan(20);
  }, 120_000);

  it('<= 2,000 chars with 100 terms of every script completes under 50 ms', async () => {
    const alpha = 'abcdefghijklmnopqrstuvwxyz';
    const latinTerms: NeedTerm[] = Array.from({ length: 100 }, (_, i) => ({
      canonical: `Qx${alpha[i % 26]}${alpha[(i * 7) % 26]}zk`,
      wrongForms: [`wf_${i}`, `w f ${i}`],
    }));
    const hanTerms: NeedTerm[] = Array.from({ length: 100 }, (_, i) => ({
      canonical: String.fromCharCode(0x5200 + i * 3, 0x5200 + i * 3 + 1, 0x5200 + i * 3 + 2),
      wrongForms: [`错词${i}`],
    }));
    const multiWordTerms: NeedTerm[] = Array.from({ length: 100 }, (_, i) => ({
      canonical: `a b c d e f g h i j k l m n o p q ${alpha[i % 26]} ${alpha[(i * 7) % 26]}`,
      wrongForms: [],
    }));
    const mixedTerms: NeedTerm[] = Array.from({ length: 100 }, (_, i) => ({
      canonical: i % 2 === 0 ? `Mix${i}项` : `Term${i}Ab`,
      wrongForms: Array.from({ length: 8 }, (__, j) => `alias_${i}_${j}`),
    }));

    const han2000 = '珀砾梵璀璨琥，'.repeat(285).slice(0, 2000);
    const en2000 = 'Hello, '.repeat(285).slice(0, 1999) + '.';
    const repeatShape = 'A' + "'a".repeat(998) + '.';
    const nonAsciiRepeatShape = 'Ä' + 'aä'.repeat(998) + '.';

    const cases: Array<[string, NeedTerm[], PolishNeedInput]> = [
      [han2000, latinTerms, { ...zh(latinTerms), ear: buildNeedEar(latinTerms) }],
      [han2000, hanTerms, { ...zh(hanTerms), ear: buildNeedEar(hanTerms) }],
      [en2000, multiWordTerms, en(multiWordTerms)],
      [han2000, mixedTerms, { ...zh(mixedTerms), ear: buildNeedEar(mixedTerms) }],
      [repeatShape, [], en()],
      [nonAsciiRepeatShape, [], en()],
    ];

    // Warm one short call first, then time every worst-case input under 50 ms.
    polishNeed('Hello.', en(multiWordTerms));
    for (const [text, _t, input] of cases) {
      const min = await fastestOf(50, () => {
        const t0 = performance.now();
        const res = polishNeed(text, input);
        const dt = performance.now() - t0;
        expect(res).toEqual({ needed: false });
        return dt;
      });
      expect(min).toBeLessThan(50);
    }

    // Preserve exact multi-word look-alike matching beyond 4 words (capping size to 4 would miss this).
    expect(rule('We saw a b c d e x today.', en([{ canonical: 'a b c d e f', wrongForms: [] }]))).toBe('term_sound');
    expect(rule('We saw a b c, d e f, g h i, j k l, m n o, p q a z.', en([multiWordTerms[0]!]))).toBe('term_sound');
  }, 120_000);
});

describe('opt-in reading', () => {
  it('readPolishWhen: exactly "needed" as an own key', () => {
    expect(readPolishWhen({ polish_when: 'needed' })).toBe(true);
    for (const v of ['Needed', 'always', '', 1, true, null, { when: 'needed' }, undefined]) expect(readPolishWhen({ polish_when: v }), JSON.stringify(v)).toBe(false);
    expect(readPolishWhen({})).toBe(false);
  });
  it('polishNeedArg: absent ⇒ no key at all', () => {
    expect(polishNeedArg(undefined, 'zh', [])).toEqual({});
    expect(Object.keys(polishNeedArg('needed', 'zh', [{ canonical: 'FlowMic' }]))).toEqual(['need']);
  });
});
