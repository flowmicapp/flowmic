// ORG-NUM-GUARD (2026-12-10) — organize rule 7 (`invented_numerals`) must reject
// a changed VALUE and must not reject the same value in another notation.
//
// Every "accepted" case below has a twin in which the value really changed and
// which must still be rejected; deleting a twin to make an acceptance easier to
// write turns this file into a loosening. The real rows are the organize
// outputs the production guard rejected in the 2026-12-10 model comparison
// (fixtures/organize-number-notation-2026-12-10.json, verbatim).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { guardComposeOutput } from '../src/compose/output-guard';
import { inventedNumbers } from '../src/compose/output-guard-numbers';
import { fastestOf } from './helpers/timing';

const verdict = (source: string, output: string, source_lang?: string): string => {
  const v = guardComposeOutput({ task: 'organize', source, output, ...(source_lang ? { source_lang } : {}) });
  return v.ok ? 'ok' : v.rule;
};
const accepts = (source: string, output: string, lang?: string): void => { expect(verdict(source, output, lang)).toBe('ok'); };
const rejects = (source: string, output: string, lang?: string): void => { expect(verdict(source, output, lang)).toBe('invented_numerals'); };

describe('notation 1 — English number words written as digits', () => {
  const src = 'We are running three hundred and forty pods across two regions.';
  it('accepts three hundred and forty -> 340', () => accepts(src, 'We are running 340 pods across two regions.'));
  it('twin: rejects 304', () => rejects(src, 'We are running 304 pods across two regions.'));

  it('accepts "a hundred" -> 100', () => accepts('About a hundred people signed up.', 'About 100 people signed up.'));
  it('twin: rejects 1,000 for "a hundred"', () => rejects('About a hundred people signed up.', 'About 1,000 people signed up.'));

  it('accepts an ordinal: the twenty-first -> 21st', () => accepts('The review is on the twenty-first.', 'The review is on the 21st.'));
  it('twin: rejects 22nd', () => rejects('The review is on the twenty-first.', 'The review is on the 22nd.'));

  it('accepts "half a percent" -> 0.5%', () => accepts('The error rate is under half a percent.', 'The error rate is under 0.5%.'));
  it('twin: rejects 0.6%', () => rejects('The error rate is under half a percent.', 'The error rate is under 0.6%.'));

  it('accepts "two point five" -> 2.5', () => accepts('The file is two point five gigabytes.', 'The file is 2.5 GB.'));
  it('twin: rejects 2.6', () => rejects('The file is two point five gigabytes.', 'The file is 2.6 GB.'));

  // Left rejected on purpose: the source does not state a value.
  it('keeps "a couple of thousand" rejected as 2,000', () => rejects('A couple of thousand people came.', 'About 2,000 people came.'));
  it('keeps "a couple of thousand" rejected as 1,000', () => rejects('A couple of thousand people came.', 'About 1,000 people came.'));
  it('keeps "a few hundred" rejected as 100', () => rejects('A few hundred people came.', 'About 100 people came.'));
});

describe('notation 2 — grouping separators and decimal marks', () => {
  const src = '这两个岗位这个季度的预算是一万四千元。';
  it('accepts 一万四千 -> 14,000 (one number, not 14 and 000)', () => accepts(src, '两个岗位本季度预算为 14,000 元。'));
  it('accepts 一万四千 -> 14 000', () => accepts(src, '两个岗位本季度预算为 14 000 元。'));
  it('twin: rejects 41,000', () => rejects(src, '两个岗位本季度预算为 41,000 元。'));
  it('twin: rejects 14,500', () => rejects(src, '两个岗位本季度预算为 14,500 元。'));

  const en = 'The total is one thousand two hundred thirty-four point five.';
  it('accepts 1,234.5', () => accepts(en, 'The total is 1,234.5.'));
  it('twin: rejects 1,243.5', () => rejects(en, 'The total is 1,243.5.'));

  it('accepts German grouping 14.000 for vierzehntausend', () => accepts('Das Budget ist vierzehntausend Euro.', 'Budget: 14.000 Euro.', 'de'));
  it('twin: rejects 14.500', () => rejects('Das Budget ist vierzehntausend Euro.', 'Budget: 14.500 Euro.', 'de'));
});

describe('notation 3 — times and dates the input states in words', () => {
  const night = '第二步需要停机，我们会选在周日凌晨两点做。';
  it('accepts 凌晨两点 -> 2:00', () => accepts(night, '第二步需停机，定在周日凌晨 2:00。'));
  it('twin: rejects 3:00', () => rejects(night, '第二步需停机，定在周日凌晨 3:00。'));
  it('twin: rejects 14:00 (the input says early morning)', () => rejects(night, '第二步需停机，定在周日 14:00。'));

  const bare = '明天两点开会。';
  it('accepts 两点 with no period -> 2:00', () => accepts(bare, '明天 2:00 开会。'));
  it('twin: rejects 14:00 (not provable from 两点)', () => rejects(bare, '明天 14:00 开会。'));
  it('twin: rejects 02:00 (a 24-hour claim)', () => rejects(bare, '明天 02:00 开会。'));

  const pm = '评审定在下午三点半。';
  it('accepts 下午三点半 -> 15:30', () => accepts(pm, '评审定在 15:30。'));
  it('accepts 下午三点半 -> 下午 3:30', () => accepts(pm, '评审定在下午 3:30。'));
  it('twin: rejects 15:40', () => rejects(pm, '评审定在 15:40。'));

  it('keeps 三点意见 (three points) from proving 3:00', () => rejects('他提了三点意见。', '他在 3:00 提了意见。'));

  const en = "Let's meet at two thirty pm on Thursday.";
  it('accepts two thirty pm -> 2:30 pm', () => accepts(en, "Let's meet at 2:30 pm on Thursday."));
  it('accepts two thirty pm -> 14:30', () => accepts(en, "Let's meet at 14:30 on Thursday."));
  it('twin: rejects 3:30 pm', () => rejects(en, "Let's meet at 3:30 pm on Thursday."));
  it('accepts half past two -> 2:30', () => accepts('The call is at half past two.', 'The call is at 2:30.'));
  it('twin: rejects 2:45', () => rejects('The call is at half past two.', 'The call is at 2:45.'));

  const date = 'The launch is on the tenth of December, twenty twenty-six.';
  it('accepts an ISO date for a spoken date', () => accepts(date, 'Launch: 2026-12-10.'));
  it('twin: rejects 2026-12-11', () => rejects(date, 'Launch: 2026-12-11.'));
  it('accepts 十二月十号 -> 12/10', () => accepts('发布定在十二月十号。', '发布定在 12/10。'));
  it('twin: rejects 12/11', () => rejects('发布定在十二月十号。', '发布定在 12/11。'));
});

describe('notation 4 — list numbering the model adds', () => {
  const src = '先打包，然后部署到测试环境，最后再切生产流量。';
  it('accepts 1. 2. 3. at line starts', () => accepts(src, '步骤：\n1. 打包\n2. 部署到测试环境\n3. 切生产流量'));
  it('accepts bold markdown markers', () => accepts(src, '**1. 打包**\n**2. 部署到测试环境**\n**3. 切生产流量**'));
  it('accepts (1) (2) and 1） 2）', () => {
    accepts(src, '(1) 打包\n(2) 部署到测试环境\n(3) 切生产流量');
    accepts(src, '1） 打包\n2） 部署到测试环境');
  });
  it('twin: rejects a number in running text inside the list', () => rejects(src, '1. 打包\n2. 部署到 4 台测试机\n3. 切生产流量'));
  it('twin: rejects a broken sequence (1. 2. 4. — the 4 is content)', () => rejects(src, '1. 打包\n2. 部署到测试环境\n4. 切生产流量'));
  it('twin: rejects a lone "1." (one marker is not a sequence)', () => rejects(src, '1. 打包，部署到测试环境，再切生产流量。'));
  it('handles "#" + repeated spaces before non-marker text without LIST_MARKER_RE ReDoS', async () => {
    const min = await fastestOf(200, () => {
      const t0 = performance.now();
      const res = verdict('hello world', `#${' '.repeat(20_000)}x`);
      const dt = performance.now() - t0;
      expect(res).toBe('volume_runaway');
      return dt;
    });
    expect(min).toBeLessThan(200);
    accepts(src, '# 1. 打包\n# 2. 部署到测试环境');
  }, 120_000);
});

describe('the real rows the production guard rejected on 2026-12-10', () => {
  const fx = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'organize-number-notation-2026-12-10.json'), 'utf8')) as {
    rows: { key: string; model: string; source_lang: string; source: string; output: string }[];
  };
  it('has the seven rows', () => expect(fx.rows.length).toBe(7));
  for (const r of fx.rows) {
    it(`${r.key} (${r.model}) is no longer rejected for its numbers`, () => {
      expect(verdict(r.source, r.output, r.source_lang)).not.toBe('invented_numerals');
    });
  }
  // One of them still fails a DIFFERENT rule: the user asked for an outline and
  // got one 4.5x the input. Pinned so the row cannot be read as "now accepted".
  it('organize:en-long-02 still stops at volume_runaway', () => {
    const r = fx.rows.find((x) => x.key === 'organize:en-long-02')!;
    expect(verdict(r.source, r.output, r.source_lang)).toBe('volume_runaway');
  });

  const row = (key: string, model: string) => fx.rows.find((x) => x.key === key && x.model === model)!;
  it('twin: 340 -> 304 in a real English output is rejected', () => {
    const r = row('organize:long-en-long-01', 'gemini-4-hydrogen');
    rejects(r.source, r.output.replace('340 pods', '304 pods'), r.source_lang);
  });
  it('twin: 0.5% -> 0.6% in a real English output is rejected', () => {
    const r = row('organize:long-en-long-01', 'deepseek-v4-flash');
    rejects(r.source, r.output.replace('0.5%', '0.6%'), r.source_lang);
  });
  it('twin: 14,000 -> 41,000 in a real Chinese output is rejected', () => {
    const r = row('organize:long-zh-long-03', 'gemini-3.8-flash');
    rejects(r.source, r.output.replace('14,000', '41,000'), r.source_lang);
  });
  it('twin: 凌晨 2:00 -> 凌晨 3:00 in a real Chinese output is rejected', () => {
    const r = row('organize:long-zh-long-02', 'gemini-3.8-flash');
    rejects(r.source, r.output.replace('2:00', '3:00'), r.source_lang);
  });

  it('namedMonths lookback is bounded and finishes quickly on repeated "of "/"may " inputs', async () => {
    const min = await fastestOf(200, () => {
      const t0 = performance.now();
      const res = inventedNumbers('of '.repeat(14285) + 'may '.repeat(14286), 'ok', 'en');
      const dt = performance.now() - t0;
      expect(res).toEqual([]);
      return dt;
    });
    expect(min).toBeLessThan(200);
    // "may" preceded by "of " within window still counts as month 5; beyond 24 blanks it does not.
    expect(inventedNumbers('5 of may we meet', '5', 'en')).toEqual([]);
    expect(inventedNumbers(`of ${' '.repeat(24)}may we meet`, '5', 'en')).toEqual(['5']);
  }, 120_000);
});
