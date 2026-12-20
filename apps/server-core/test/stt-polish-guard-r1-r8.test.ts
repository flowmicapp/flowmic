// Regression and property tests for polish-guard repairs R1–R8 (2026-12-17).
import { describe, expect, it } from 'vitest';
import { checkMeaningPreserved, CLOSED_CLASS_TERMS, diffChars, diffWork, type GuardOpts } from '../src/stt/stt-polish-guard';
import { contentDrift } from '../src/stt/stt-polish-guard-content';
import { l1LicenceOk, l2LicenceOk } from '../src/stt/stt-polish-guard-licence';
import { numberDrift } from '../src/stt/stt-polish-guard-numbers';
import { declaredTermUnits, validUnitCopies, type TermUnit } from '../src/stt/stt-polish-guard-termunits';
import { fastestOf } from './helpers/timing';

const opt = (terms: string[], language = 'en', extra: Partial<GuardOpts> = {}): GuardOpts => ({
  strength: 'strict',
  language,
  lineBreaks: false,
  declaredTerms: terms,
  ...extra,
});

describe('R1: only L1/L2 units may leave main, and view/copy counts must match', () => {
  it('refuses when a licensed unit hid a dropped spoken number elsewhere in the sentence', () => {
    expect(checkMeaningPreserved(
      'Open flow mic with zero trust in ZeroTrust',
      'Open FlowMic with trust in ZeroTrust',
      opt(['FlowMic', 'ZeroTrust'], 'en'),
    ).ok).toBe(false);

    for (const [raw, pol, term] of [
      ['We need one drive and one drive now', 'We need drive and OneDrive now', 'OneDrive'],
      ['We need ten fold and ten fold now', 'We need fold and TenFold now', 'TenFold'],
      ['We need two factor and two factor now', 'We need factor and TwoFactor now', 'TwoFactor'],
      ['We need five star and five star now', 'We need star and FiveStar now', 'FiveStar'],
      ['We need hundred fold and hundred fold now', 'We need fold and HundredFold now', 'HundredFold'],
    ] as const) {
      expect({ raw, ok: checkMeaningPreserved(raw, pol, opt([term], 'en')).ok }).toEqual({ raw, ok: false });
    }
  });

  it('refuses duplicated term copies, two terms from one alias, and adjacent unprompted insertions', () => {
    expect(checkMeaningPreserved(
      'We open abc right now today',
      'We open FlowMic FlowMic right now today',
      opt(['FlowMic'], 'en', { declaredForms: [{ term: 'FlowMic', aliases: ['abc'], heardAs: [] }] }),
    ).ok).toBe(false);

    expect(checkMeaningPreserved(
      'We open all right now today',
      'We open Alpha Beta right now today',
      opt(['Alpha', 'Beta'], 'en', {
        declaredForms: [
          { term: 'Alpha', aliases: ['all'], heardAs: [] },
          { term: 'Beta', aliases: ['all'], heardAs: [] },
        ],
      }),
    ).ok).toBe(false);

    expect(checkMeaningPreserved(
      'We saw all birds today',
      'We saw Bob Allbirds today',
      opt(['Allbirds'], 'en'),
    ).ok).toBe(false);

    expect(checkMeaningPreserved(
      '오늘 all birds 봤어요',
      '오늘 삭제 Allbirds 봤어요',
      opt(['Allbirds'], 'ko'),
    ).ok).toBe(false);

    expect(checkMeaningPreserved(
      'Мы видели all birds сегодня',
      'Мы видели удалить Allbirds сегодня',
      opt(['Allbirds'], 'ru'),
    ).ok).toBe(false);
  });

  it('validUnitCopies rejects mismatched copy counts and accepts exact multi-unit counts', () => {
    const unit: TermUnit = {
      term: 'FlowMic',
      pol: [7, 15],
      polCore: [8, 15],
      raw: [7, 16],
      growth: 0,
      licence: 'L1',
    };
    expect(validUnitCopies('We use flow mic today', 'We use FlowMic and FlowMic today', [unit])).toBe(false);
    expect(validUnitCopies('We use flow mic today', 'We use FlowMic today', [unit])).toBe(true);
  });
});

describe('R2: unglued blanks at most the net newly glued count and honors unit spans', () => {
  it('only blanks the licensed unit span and never unglues unrelated occurrences', () => {
    expect(numberDrift(
      'We need one drive and one drive now',
      'We need drive and OneDrive now',
      'en',
      ['OneDrive'],
      [[22, 31]],
    )).toBe(true);
    expect(numberDrift(
      'We need one drive and one drive now',
      'We need drive and OneDrive now',
      'en',
      ['OneDrive'],
    )).toBe(true);
    expect(numberDrift(
      'We need one drive and OneDrive now',
      'We need OneDrive and OneDrive now',
      'en',
      ['OneDrive'],
      [[8, 17]],
    )).toBe(false);
  });
});

describe('R3: L1 strictly enforces boundaries, line breaks, punctuation, and symbols', () => {
  it('refuses sentence marks, line breaks, apostrophes, and trimmed trailing punctuation', () => {
    const bad: readonly [string, string, string[], string][] = [
      ['Is that all? Birds are here.', 'Is that Allbirds are here.', ['Allbirds'], 'en'],
      ['Check all\nbirds today.', 'Check Allbirds today.', ['Allbirds'], 'en'],
      ['请看flow。\nMic坏了', '请看FlowMic坏了', ['FlowMic'], 'zh-CN'],
      ['Use all birds! Yes', 'Use Allbirds Yes', ['Allbirds'], 'en'],
      ["She'll test flow mic today.", 'Shell test FlowMic today.', ['Shell', 'FlowMic'], 'en'],
    ];
    for (const [raw, pol, terms, lang] of bad) {
      expect({ raw, ok: checkMeaningPreserved(raw, pol, opt(terms, lang)).ok }).toEqual({ raw, ok: false });
    }
  });

  it('refuses symbol/unit/sign-bearing terms over plain spoken spans', () => {
    const bad: readonly [string, string, string][] = [
      ['今天测试five c吧', '今天测试5°C吧', '5°C'],
      ['我们测试c twenty了', '我们测试C++20了', 'C++20'],
      ['电流是five a左右', '电流是+5A左右', '+5A'],
    ];
    for (const [raw, pol, term] of bad) {
      expect({ raw, ok: checkMeaningPreserved(raw, pol, opt([term], 'zh-CN')).ok }).toEqual({ raw, ok: false });
    }
  });

  it('keeps valid L1 repairs, letter-internal separators, multi-term sentences, and cross-script main accepts', () => {
    const good: readonly [string, string, string[], string][] = [
      ['open windows eleven now', 'open Windows 11 now', ['Windows 11'], 'en'],
      ['open claude forty five now', 'open Claude 45 now', ['Claude 45'], 'en'],
      ['we saw all birds today', 'We saw Allbirds today.', ['Allbirds'], 'en'],
      ['please open flow mic.', 'Please open FlowMic.', ['FlowMic'], 'en'],
      ['用 flow mic 写', '用 FlowMic 写', ['FlowMic'], 'zh-CN'],
      ['use node js today', 'use Node.js today', ['Node.js'], 'en'],
      ['use o brien today', "use O'Brien today", ["O'Brien"], 'en'],
      ['open flow mic and node js today', 'open FlowMic and Node.js today', ['FlowMic', 'Node.js'], 'en'],
      ['我用飞麦克写代码', '我用FlowMic写代码', ['FlowMic'], 'zh-CN'],
    ];
    for (const [raw, pol, terms, lang] of good) {
      expect({ raw, ok: checkMeaningPreserved(raw, pol, opt(terms, lang)).ok }).toEqual({ raw, ok: true });
    }
  });
});

describe('R4: decimal terms require one matching decimal with the same fraction digits', () => {
  it('refuses separate numbers collapsed into decimals or mismatched fraction lengths', () => {
    const bad: readonly [string, string, string, string][] = [
      ['Compare GPT three and five today', 'Compare GPT-3.05 today', 'GPT-3.05', 'en'],
      ['Compare GPT three and five today', 'Compare GPT-3.5 today', 'GPT-3.5', 'en'],
      ['We checked v three and fifty right now.', 'We checked v3.50 right now.', 'v3.50', 'en'],
      ['我们今天用了v one five来做测试。', '我们今天用了v1.05来做测试。', 'v1.05', 'zh-CN'],
      ['Check GPT three five now', 'Check GPT-3.5 now', 'GPT-3.5', 'en'],
      ['We checked v three point five right now.', 'We checked v3.50 right now.', 'v3.50', 'en'],
    ];
    for (const [raw, pol, term, lang] of bad) {
      expect({ raw, pol, ok: checkMeaningPreserved(raw, pol, opt([term], lang)).ok }).toEqual({ raw, pol, ok: false });
    }
    for (const [r, p, term] of [
      ['Compare GPT three five today', 'Compare GPT-3.5 today', 'GPT-3.5'],
      ['We checked v3.5 right now.', 'We checked v3.05 right now.', 'v3.05'],
    ] as const) {
      const hunks: { rawStart: number; rawEnd: number; polStart: number; polEnd: number }[] = [];
      diffChars(r, p, (h, r0, p0) => hunks.push({ rawStart: r0, rawEnd: r0 + h.rawText.length, polStart: p0, polEnd: p0 + h.polText.length }));
      expect({ r, units: declaredTermUnits(r, p, [term], [term], undefined, hunks, 'en').units }).toEqual({ r, units: [] });
    }
  });

  it('accepts spoken and written decimals matching value and fraction digit count', () => {
    const good: readonly [string, string, string, string][] = [
      ['use claude four point five today', 'use Claude 4.5 today', 'Claude 4.5', 'en'],
      ['use gpt three point zero five today', 'use GPT-3.05 today', 'GPT-3.05', 'en'],
      ['今天用版本三点零五测试', '今天用版本3.05测试', '版本3.05', 'zh-CN'],
      ['nutze claude vier komma fünf heute', 'nutze Claude 4.5 heute', 'Claude 4.5', 'de'],
    ];
    for (const [raw, pol, term, lang] of good) {
      expect({ raw, ok: checkMeaningPreserved(raw, pol, opt([term], lang)).ok }).toEqual({ raw, ok: true });
    }
  });
});

describe('R5: L2 matches declared forms strictly and yields at most one term per stretch', () => {
  it('accepts exact alias forms with free case and inline spaces, refuses punctuation/newline drift', () => {
    expect(checkMeaningPreserved(
      '用磁库查一下',
      '用词库查一下',
      opt(['词库'], 'zh-CN', { declaredForms: [{ term: '词库', aliases: ['磁库'], heardAs: [] }] }),
    ).ok).toBe(true);

    expect(checkMeaningPreserved(
      'use -flow mic',
      'use FlowMic',
      opt(['FlowMic'], 'en', { declaredForms: [{ term: 'FlowMic', aliases: ['-flow mic'], heardAs: [] }] }),
    ).ok).toBe(true);

    expect(checkMeaningPreserved(
      'use -flow mic',
      'use FlowMic',
      opt(['FlowMic'], 'en', { declaredForms: [{ term: 'FlowMic', aliases: ['flow mic'], heardAs: [] }] }),
    ).ok).toBe(false);

    expect(checkMeaningPreserved(
      'use -abc mic today',
      'use FlowMic today',
      opt(['FlowMic'], 'en', { declaredForms: [{ term: 'FlowMic', aliases: ['abc mic'], heardAs: [] }] }),
    ).ok).toBe(false);

    expect(checkMeaningPreserved(
      'use -abc mic today',
      'use FlowMic today',
      opt(['FlowMic'], 'en', { declaredForms: [{ term: 'FlowMic', aliases: ['-abc mic'], heardAs: [] }] }),
    ).ok).toBe(true);

    expect(checkMeaningPreserved(
      'use abc\nmic today',
      'use FlowMic today',
      opt(['FlowMic'], 'en', { declaredForms: [{ term: 'FlowMic', aliases: ['abc mic'], heardAs: [] }] }),
    ).ok).toBe(false);

    expect(checkMeaningPreserved(
      'use abc mic today',
      'use FlowMic today',
      opt(['FlowMic'], 'en', { declaredForms: [{ term: 'FlowMic', aliases: ['abc mic'], heardAs: [] }] }),
    ).ok).toBe(true);

    const nlHunks: { rawStart: number; rawEnd: number; polStart: number; polEnd: number }[] = [];
    const nlRaw = 'use flow\nmic today';
    const nlPol = 'use FlowMic today';
    diffChars(nlRaw, nlPol, (h, r0, p0) => nlHunks.push({ rawStart: r0, rawEnd: r0 + h.rawText.length, polStart: p0, polEnd: p0 + h.polText.length }));
    expect(declaredTermUnits(nlRaw, nlPol, ['FlowMic'], ['FlowMic'], [
      { term: 'FlowMic', aliases: ['flow mic'], heardAs: [] },
    ], nlHunks, 'en').units).toEqual([]);

    const hunks: { rawStart: number; rawEnd: number; polStart: number; polEnd: number }[] = [];
    const raw = 'We open all right now today';
    const pol = 'We open Alpha Beta right now today';
    diffChars(raw, pol, (h, r0, p0) => hunks.push({ rawStart: r0, rawEnd: r0 + h.rawText.length, polStart: p0, polEnd: p0 + h.polText.length }));
    expect(declaredTermUnits(raw, pol, ['Alpha', 'Beta'], ['Alpha', 'Beta'], [
      { term: 'Alpha', aliases: ['all'], heardAs: [] },
      { term: 'Beta', aliases: ['all'], heardAs: [] },
    ], hunks, 'en').units).toEqual([]);
  });
});

describe('R6: worst-case 2,000-char 100-term inputs stay bounded and under 150 ms', () => {
  it('handles polyphonic Han and early closed-class reject well within budget', async () => {
    const closedChars = new Set(CLOSED_CLASS_TERMS.join(''));
    const safeHan: string[] = [];
    for (let cp = 0x6800; safeHan.length < 100; cp++) {
      const ch = String.fromCharCode(cp);
      if (!closedChars.has(ch)) safeHan.push(ch);
    }
    const terms = safeHan.map((ch) => `重${ch}`);
    const rawPoly = '重长行调还'.repeat(396); // 1980 chars
    const polPoly = terms.slice(0, 90).join(''); // 180 chars
    // Warm up lazy tables so JIT/table-init does not skew the measurement.
    checkMeaningPreserved(rawPoly, polPoly, { strength: 'smooth', language: 'zh-CN', declaredTerms: terms });
    const d1 = await fastestOf(150, () => {
      const t0 = performance.now();
      const r1 = checkMeaningPreserved(rawPoly, polPoly, { strength: 'smooth', language: 'zh-CN', declaredTerms: terms });
      const dt = performance.now() - t0;
      expect(r1.ok).toBe(false);
      return dt;
    });
    expect(d1).toBeLessThan(150);

    const rawEarly = '重长行和'.repeat(396); // 1584 chars
    const polEarly = terms.slice(0, 72).join(''); // 144 chars
    const d2 = await fastestOf(50, () => {
      const cellsBefore = diffWork.cells;
      const t1 = performance.now();
      const r2 = checkMeaningPreserved(rawEarly, polEarly, { strength: 'smooth', language: 'zh-CN', declaredTerms: terms });
      const dt = performance.now() - t1;
      expect(r2).toEqual({ ok: false, reason: 'closed-class-drift:和' });
      expect(diffWork.cells - cellsBefore).toBe(0);
      return dt;
    });
    expect(d2).toBeLessThan(50);
  }, 120_000);
});

describe('R7: Object.prototype keys are ordinary words and mainMeaning throws become guard-error', () => {
  it('does not throw on constructor, toString, valueOf, hasOwnProperty, or __proto__', () => {
    expect(() => contentDrift('Fix the constructor before release', 'Fix the class before release', [], 'en')).not.toThrow();
    const ctorRes = checkMeaningPreserved(
      'Fix the constructor before release',
      'Fix the class before release',
      { language: 'en', strength: 'strict' },
    );
    expect(ctorRes.ok).toBe(false);
    expect(ctorRes.reason).toBe('guard-error');

    for (const word of ['toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
      expect(() => contentDrift(`Fix the ${word} before release`, 'Fix the class before release', [], 'en')).not.toThrow();
      const res = checkMeaningPreserved(
        `Fix the ${word} before release`,
        'Fix the class before release',
        { language: 'en', strength: 'strict' },
      );
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('closed-class-drift:content');
    }
    expect(checkMeaningPreserved('Fix the constructor before release', 'Fix the constructor before release', { language: 'en', strength: 'strict' }).ok).toBe(true);
  });
});

describe('R8: Turkish capital İ does not shift UTF-16 offsets in termSpans or introducedTermSpans', () => {
  it('accepts L1 repairs following Turkish İ', () => {
    expect(checkMeaningPreserved(
      'İstanbul uses all birds today.',
      'İstanbul uses Allbirds today.',
      opt(['Allbirds'], 'en'),
    ).ok).toBe(true);
    expect(checkMeaningPreserved(
      'İstanbul uses node js and all birds today.',
      'İstanbul uses Node.js and Allbirds today.',
      opt(['Node.js', 'Allbirds'], 'en'),
    ).ok).toBe(true);
  });
});

describe('R9: meaning-only declared forms give no licence, while everyday non-meaning forms stay allowed', () => {
  it('refuses quantifiers, modals, conjunctions, and pure numbers as heardAs or aliases across 8 languages', () => {
    const cases: readonly [string, string, string, string, string, 'strict' | 'smooth'][] = [
      ['read only files today', 'read FlowMic files today', 'FlowMic', 'only', 'en', 'strict'],
      ['we must read files today', 'we FlowMic read files today', 'FlowMic', 'must', 'en', 'strict'],
      ['read all files today', 'read FlowMic files today', 'FlowMic', 'all', 'en', 'smooth'],
      ['read only all files today', 'read FlowMic files today', 'FlowMic', 'only all', 'en', 'strict'],
      ['read files and logs', 'read files FlowMicConfiguration logs', 'FlowMicConfiguration', 'and', 'en', 'strict'],
      ['我们必须今天检查文件', '我们FlowMic今天检查文件', 'FlowMic', '必须', 'zh-CN', 'strict'],
      ['我们只今天检查文件', '我们FlowMic今天检查文件', 'FlowMic', '只', 'zh-CN', 'strict'],
      ['把合同发给张伟和李明', '把合同发给张伟FlowMic李明', 'FlowMic', '和', 'zh-CN', 'strict'],
      ['wir prüfen alle dateien heute', 'wir prüfen FlowMic dateien heute', 'FlowMic', 'alle', 'de', 'strict'],
      ['er muss dateien heute prüfen', 'er FlowMic dateien heute prüfen', 'FlowMic', 'muss', 'de', 'strict'],
      ['nous lisons tous les fichiers', 'nous lisons FlowMic les fichiers', 'FlowMic', 'tous', 'fr', 'strict'],
      ['il doit lire les fichiers', 'il FlowMic lire les fichiers', 'FlowMic', 'doit', 'fr', 'strict'],
      ['leemos todos los archivos hoy', 'leemos FlowMic los archivos hoy', 'FlowMic', 'todos', 'es', 'strict'],
      ['今日すべてのファイルを確認します', '今日FlowMicのファイルを確認します', 'FlowMic', 'すべて', 'ja', 'strict'],
      ['오늘 모든 파일을 확인합니다', '오늘 FlowMic 파일을 확인합니다', 'FlowMic', '모든', 'ko', 'strict'],
      ['Мы проверяем все файлы сегодня', 'Мы проверяем FlowMic файлы сегодня', 'FlowMic', 'все', 'ru', 'strict'],
      ['Nous devons utiliser seventy seven pour le test.', 'Nous devons utiliser 77° pour le test.', '77°', 'seventy seven', 'fr', 'strict'],
      ['오늘 테스트에 seventy seven 사용합니다.', '오늘 테스트에 77° 사용합니다.', '77°', 'seventy seven', 'ko', 'strict'],
    ];
    for (const [raw, pol, term, form, lang, strength] of cases) {
      expect({
        raw, form, kind: 'heardAs',
        ok: checkMeaningPreserved(raw, pol, {
          strength, language: lang, lineBreaks: false, declaredTerms: [term],
          declaredForms: [{ term, aliases: [], heardAs: [form] }],
        }).ok,
      }).toEqual({ raw, form, kind: 'heardAs', ok: false });
      expect({
        raw, form, kind: 'aliases',
        ok: checkMeaningPreserved(raw, pol, {
          strength, language: lang, lineBreaks: false, declaredTerms: [term],
          declaredForms: [{ term, aliases: [form], heardAs: [] }],
        }).ok,
      }).toEqual({ raw, form, kind: 'aliases', ok: false });
    }
  });

  it('keeps non-meaning everyday words and mixed phrases allowed as declared forms', () => {
    expect(checkMeaningPreserved(
      'Put cream in the coffee today.',
      'Put Creem in the coffee today.',
      opt(['Creem'], 'en', { declaredForms: [{ term: 'Creem', aliases: [], heardAs: ['cream'] }] }),
    ).ok).toBe(true);
    expect(checkMeaningPreserved(
      'Put it on the can ban board.',
      'Put it on the Kanban board.',
      opt(['Kanban'], 'en', { declaredForms: [{ term: 'Kanban', aliases: [], heardAs: ['can ban'] }] }),
    ).ok).toBe(true);
    expect(checkMeaningPreserved(
      'We write c sharp daily.',
      'We write C# daily.',
      opt(['C#'], 'en', { declaredForms: [{ term: 'C#', aliases: [], heardAs: ['c sharp'] }] }),
    ).ok).toBe(true);
  });

  it('refuses negation words of all supported languages as L2 declared forms', () => {
    const negations = ['non', 'não', 'nao', 'niet', 'nie', 'nein', 'kein', 'no', 'not', 'нет', 'не', '不', '没', 'ない', '아니'] as const;
    for (const w of negations) {
      expect({ w, l2: l2LicenceOk(w, [w], 'FlowMic', 'en') }).toEqual({ w, l2: false });
      const raw = `test ${w} today`;
      const pol = 'test FlowMic today';
      expect({ w, ok: checkMeaningPreserved(raw, pol, {
        strength: 'strict', language: 'en', lineBreaks: false, declaredTerms: ['FlowMic'],
        declaredForms: [{ term: 'FlowMic', aliases: [w], heardAs: [] }],
      }).ok }).toEqual({ w, ok: false });
    }
  });
});

describe('R10: written digits keep leading zeros and non-hyphen dashes hold no licence', () => {
  it('refuses mismatched leading zeros in L1 and L2 while keeping spoken-word and exact matches', () => {
    const refused: readonly [string, string, string, GuardOpts['declaredForms']?][] = [
      ['Enter PIN 0000000001 now', 'Enter PIN 1 now.', 'PIN 1'],
      ['Agent 000000007 arrived', 'Agent 7 arrived', 'Agent 7'],
      ['agent 007 arrived', 'Agent 7 arrived', 'Agent 7'],
      ['agent 007 arrived', 'Agent 7 arrived', 'Agent 7', [{ term: 'Agent 7', aliases: ['agent 007'], heardAs: [] }]],
      ['Use v 0000000001.5 today', 'Use v 1.5 today', 'v 1.5'],
    ];
    for (const [raw, pol, term, declaredForms] of refused) {
      expect({ raw, ok: checkMeaningPreserved(raw, pol, opt([term], 'en', declaredForms ? { declaredForms } : {})).ok })
        .toEqual({ raw, ok: false });
    }
    expect(l1LicenceOk('v 01.5', 'v 1.5', 'en')).toBe(false);
    expect(checkMeaningPreserved('agent seven arrived', 'Agent 7 arrived', opt(['Agent 7'], 'en')).ok).toBe(true);
    expect(checkMeaningPreserved('enter pin 0001 now', 'Enter PIN 0001 now', opt(['PIN 0001'], 'en')).ok).toBe(true);
    expect(checkMeaningPreserved('open port 1,000 now', 'open Port 1000 now', opt(['Port 1000'], 'en')).ok).toBe(true);
  });

  it('refuses en-dash, em-dash, and other dash signs where only hyphens are allowed', () => {
    for (const ch of ['–', '—', '‒', '−']) {
      expect(l1LicenceOk(`flow${ch}mic`, 'FlowMic', 'en')).toBe(false);
      expect(l1LicenceOk('flow mic', `Flow${ch}Mic`, 'en')).toBe(false);
    }
    expect(l1LicenceOk('flow-mic', 'FlowMic', 'en')).toBe(true);
    expect(l1LicenceOk('flow‐mic', 'FlowMic', 'en')).toBe(true);
    expect(checkMeaningPreserved('Use A–B–C–D–E–F today', 'Use ABCDEF today', opt(['ABCDEF'], 'en')).ok).toBe(false);
  });
});

describe('R11: malformed declaredForms/declaredTerms never throw and self-repair bounds both lengths', () => {
  it('ignores missing arrays, nulls, and non-strings in declaredForms and declaredTerms', () => {
    expect(() => checkMeaningPreserved(
      'open foo today',
      'open Bar today',
      { strength: 'strict', language: 'en', declaredTerms: ['Bar'], declaredForms: [{ term: 'Bar' } as never] },
    )).not.toThrow();
    expect(() => checkMeaningPreserved(
      'open foo today',
      'open Bar today',
      {
        strength: 'strict',
        language: 'en',
        declaredTerms: [null as never, 123 as never, 'Bar'],
        declaredForms: [null as never, { term: 42, aliases: ['foo'] } as never, { term: 'Bar', aliases: [null as never, 'foo'], heardAs: 'bad' as never }],
      },
    )).not.toThrow();
    expect(checkMeaningPreserved(
      'open foo today',
      'open Bar today',
      {
        strength: 'strict',
        language: 'en',
        declaredTerms: [null as never, 'Bar'],
        declaredForms: [{ term: 'Bar', aliases: [null as never, 'foo'], heardAs: undefined as never }],
      },
    ).ok).toBe(true);
  });

  it('bounds smooth self-repair by both raw and polished lengths and keeps 1,000-occurrence terms bounded', async () => {
    const terms = Array.from({ length: 100 }, (_, i) => `Term${i}x`);
    const pairs = [
      'cat, sorry, dog', 'sun, sorry, moon', 'red, sorry, blue', 'big, sorry, tiny',
      'hat, sorry, cap', 'cup, sorry, mug', 'pen, sorry, ink', 'box, sorry, bag',
      'run, sorry, jog', 'sit, sorry, nap', 'top, sorry, end', 'map, sorry, pin',
      'car, sorry, bus', 'sky, sorry, sea', 'oak, sorry, elm', 'bee, sorry, ant',
      'fox, sorry, owl', 'ice, sorry, fog', 'jam, sorry, pie', 'tea, sorry, rum',
    ];
    const raw = `open foo, alpha, no wait, beta; ${pairs.join('; ')}.`;
    const kept = pairs.map((p) => p.split(', ')[2]!).join(' ');
    const pol = `open Term0x beta ${kept} ${'so it is really just okay '.repeat(68)}`;
    checkMeaningPreserved(raw, pol, { strength: 'smooth', language: 'en', declaredTerms: terms });
    const elapsed = await fastestOf(150, () => {
      const cellsBefore = diffWork.cells;
      const t0 = performance.now();
      const res = checkMeaningPreserved(raw, pol, { strength: 'smooth', language: 'en', declaredTerms: terms });
      const dt = performance.now() - t0;
      expect(res.ok).toBe(false);
      // Bounded to the initial checkReading diff only (no 24-reading quadratic repair loop).
      expect(diffWork.cells - cellsBefore).toBeLessThanOrEqual((raw.length + 1) * (pol.length + 1));
      return dt;
    });
    expect(elapsed).toBeLessThan(150);

    const rawOcc = `${'a '.repeat(998)}a`;
    const polOcc = `${'Z '.repeat(998)}Z`;
    const occOpts: GuardOpts = {
      strength: 'strict',
      language: 'en',
      declaredTerms: ['Z'],
      declaredForms: [{ term: 'Z', aliases: ['a'], heardAs: [] }],
    };
    const hunks: { rawStart: number; rawEnd: number; polStart: number; polEnd: number }[] = [];
    diffChars(rawOcc, polOcc, (h, r0, p0) => hunks.push({ rawStart: r0, rawEnd: r0 + h.rawText.length, polStart: p0, polEnd: p0 + h.polText.length }));
    // Warm up and bound against parallel test worker CPU contention.
    checkMeaningPreserved(rawOcc, polOcc, occOpts);
    const occMs = await fastestOf(350, () => {
      const t1 = performance.now();
      const occRes = checkMeaningPreserved(rawOcc, polOcc, occOpts);
      const dt = performance.now() - t1;
      expect(occRes.ok).toBe(false);
      return dt;
    });
    expect(occMs).toBeLessThan(350);
    expect(declaredTermUnits(rawOcc, polOcc, ['Z'], ['Z'], occOpts.declaredForms, hunks, 'en').units.length).toBe(999);
  }, 120_000);
});
