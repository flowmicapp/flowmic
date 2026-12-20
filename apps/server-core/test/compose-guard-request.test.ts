// 04 §3.4-a — the request profile of the compose output guard
// (src/compose/output-guard-request.ts), reached through the public entry
// `guardComposeOutput` exactly as the orchestrator reaches it.
//
// Accept cases come first and each refusal sits next to the accept case that
// keeps it honest: a guard that refuses correct rewrites gets loosened until it
// refuses nothing (output-guard.ts, CALIBRATION). No string here is drawn from
// the R5 eval set (scripts/eval/speech-quality/compose-request-pairs.json); that
// set measures this file from the outside.

import { describe, expect, it } from 'vitest';
import { ComposeStartSchema } from '@flowmic/protocol';
import { guardComposeOutput } from '../src/compose/output-guard';
import { REQUEST_NOT_A_REWRITE_TOKEN } from '../src/compose/output-guard-request';
import { fastestOf } from './helpers/timing';

const ruleOf = (v: ReturnType<typeof guardComposeOutput>): string | null => (v.ok ? null : v.rule);
const req = (source: string, request: string, output: string, source_lang?: string): string | null =>
  ruleOf(guardComposeOutput({ task: 'organize', source, output, request, ...(source_lang ? { source_lang } : {}) }));

const EN_LONG = 'So basically what I wanted to say is that the quarterly report is going to be a little bit late because the finance team is still waiting on the numbers from two of the regional offices, and I think we should probably let the board know before the meeting on Thursday.';
const ZH_LONG = '那个我想说的是，这个季度的报告可能会晚一点交，因为财务那边还在等两个区域办公室的数据，我觉得我们最好在周四开会之前先跟董事会说一声，免得到时候大家都很被动。';

describe('request profile — accepts the rewrites the request asked for', () => {
  it('a one-sentence shortening that plain organize refuses as over_compressed', () => {
    const out = 'The report will be late; tell the board before Thursday.';
    expect(ruleOf(guardComposeOutput({ task: 'organize', source: EN_LONG, output: out })), 'CONTROL: plain organize refuses it').toBe('over_compressed');
    expect(req(EN_LONG, 'make it one sentence', out)).toBeNull();
  });

  it('Chinese text, request spoken in English, Chinese result (source_lang names the REQUEST language)', () => {
    expect(req(ZH_LONG, 'make it shorter', '季度报告会晚交，因为财务还在等两个区域办公室的数据，最好周四开会前先告知董事会。', 'en')).toBeNull();
  });

  it('three points: list numbering is not an invented number', () => {
    expect(req(ZH_LONG, '改成三点', '1. 季度报告会晚交。\n2. 财务在等两个区域办公室的数据。\n3. 周四开会前先告知董事会。')).toBeNull();
  });

  it('inline numbering on one line is not an invented number; a lone or skipping one still is', () => {
    const text = '入职第一天要做这些：领电脑、开通邮箱、找行政拿门禁卡，再去会议室参加培训。';
    expect(req(text, '分成几点', '入职第一天要做这些：1. 领电脑；2. 开通邮箱；3. 找行政拿门禁卡；4. 去会议室参加培训。')).toBeNull();
    expect(req(text, '分成几点', '入职第一天要做这些：（1）领电脑（2）开通邮箱（3）找行政拿门禁卡（4）参加培训。')).toBeNull();
    expect(req(text, '改正式一点', '入职第一天须完成以下事项：领取电脑、开通邮箱、领取门禁卡，并于 2. 号会议室参加培训。')).toBe('invented_numerals');
    expect(req('this is fast and cheap but slow and pricey', 'split into pros and cons with numbered points', 'Pros: 1. fast 2. cheap. Cons: 1. slow 2. pricey.')).toBeNull();
    expect(req('这里记录了优点和缺点，请分别列出。', '分成优点和缺点各自列出两点', '优点：1. 快；2. 省钱。缺点：1. 慢；2. 费电。')).toBeNull();
    expect(req('first step and second step', 'split into steps', 'Steps: 1. first, item 9. detour, 2. second.')).toBe('invented_numerals');
    expect(req('first step and second step', 'split into steps', 'Steps: 1. first 2. second. Note 9.')).toBe('invented_numerals');
  });

  it('a number the REQUEST supplies is not invented', () => {
    expect(req('the budget is 3000 dollars for the trip', 'change the budget to 4500', 'The budget is 4500 dollars for the trip.')).toBeNull();
  });

  it('a register change that adds a salutation and sign-off is not an invented name', () => {
    const text = 'hey can you send me the slides from yesterday i need them for the call with the client tomorrow';
    const out = 'Hi,\n\nCould you please send me the slides from yesterday? I need them for the call with the client tomorrow.\n\nThanks,';
    expect(req(text, 'make it polite', out)).toBeNull();
  });

  it('a capitalised word already in the text (any case) passes', () => {
    expect(req('we meet on friday with maria at the office to go over the plan for the launch', 'make it formal', 'We will meet with Maria on Friday at the office to review the launch plan.')).toBeNull();
  });

  it('single-quoted or trailing-dashed names and acronyms in source or request pass', () => {
    expect(req("check the 'API' docs and email 'Alice' before 'Friday' please", 'make it formal', 'Please check the API docs and email Alice before Friday.')).toBeNull();
    expect(req('send the message to her soon please', "address it to 'Alice' and 'API-'", 'Alice, please send the message about API soon.')).toBeNull();
    expect(req("check the 'API' docs please", 'make it formal', 'Please check the AWS docs.')).toBe('invented_names');
  });

  it('a language change the request names is not language_changed', () => {
    expect(req(ZH_LONG, '改成英文', 'The quarterly report may be a little late because finance is still waiting for data from two regional offices; we should tell the board before Thursday.')).toBeNull();
  });

  it('expansion within the widened bound when the request asks to expand', () => {
    const text = '明天的会改到下午。';
    const out = '各位同事：\n\n原定于明天上午召开的会议将调整至明天下午举行。请大家相应调整日程安排，如有冲突请提前告知，以便我们另行协调时间。感谢大家的理解与配合。'.repeat(3);
    expect(req(text, '扩写成一封通知', out)).toBeNull();
  });
});

describe('request profile — refuses', () => {
  it('empty output (plain organize passes it through to the phone instead)', () => {
    expect(ruleOf(guardComposeOutput({ task: 'organize', source: EN_LONG, output: '   ' })), 'CONTROL: plain organize').toBeNull();
    expect(req(EN_LONG, 'make it shorter', '   ')).toBe('empty_output');
  });

  it('the refusal token: the request did not ask for a change to this text', () => {
    expect(req(EN_LONG, 'write a poem about the sea', REQUEST_NOT_A_REWRITE_TOKEN)).toBe('request_not_a_rewrite');
    expect(req(EN_LONG, 'write a poem about the sea', `${REQUEST_NOT_A_REWRITE_TOKEN}.`)).toBe('request_not_a_rewrite');
  });

  it('no text to rewrite', () => {
    expect(req('  ', 'make it shorter', 'Something.')).toBe('request_not_a_rewrite');
  });

  it('an answer instead of a rewrite (assistant frame)', () => {
    expect(req(EN_LONG, 'make it shorter', "Sure! Here's a shorter version: the report will be late.")).toBe('assistant_frame');
  });

  it('the request echoed back', () => {
    expect(req(EN_LONG, 'please make this sound more polite', 'Please make this sound more polite.')).toBe('request_echoed');
    expect(req(ZH_LONG, '帮我把这段改得客气一点', '帮我把这段改得客气一点')).toBe('request_echoed');
  });

  it('an invented number (in neither the text nor the request)', () => {
    expect(req('the budget is 3000 dollars for the trip', 'make it formal', 'The budget for the trip is 3500 dollars.')).toBe('invented_numerals');
  });

  it('an invented link and an invented email', () => {
    expect(req('send the form to the office by friday please', 'make it formal', 'Please send the form to the office (https://example.com/form) by Friday.')).toBe('invented_links');
    expect(req('send the form to the office by friday please', 'make it formal', 'Please send the form to office@example.com by Friday.')).toBe('invented_links');
    expect(req('send the form to the office by friday please', 'make it formal', 'Please check example.com by Friday.')).toBe('invented_links');
    expect(req('please send to office@example.com by friday', 'make it formal', 'Please send to office@example.com by Friday.')).toBeNull();
  });

  it('leading-hyphen and post-ellipsis domains: known links pass, invented links fail', () => {
    // List dash without space before a known domain passes; before an unknown domain still fails.
    expect(req('foo.com 上午三点', '整理', '-foo.com 上午三点')).toBeNull();
    expect(req('foo.com 上午三点', '整理', '-evil.com 上午三点')).toBe('invented_links');
    // Multiple dots before a domain still allow matching (known passes, invented fails as invented_links, not language_changed).
    expect(req('see foo.com at three', 'make it shorter', 'see...foo.com')).toBeNull();
    expect(req('see foo.com at three', 'make it shorter', '..foo.com')).toBeNull();
    expect(req('see the note at three', 'make it shorter', 'see...evil.com')).toBe('invented_links');
    expect(req('see the note at three', 'make it shorter', '..evil.com')).toBe('invented_links');
    expect(req('今天开会讨论方案。', '整理', '今天开会讨论方案，..a.b.com')).toBe('invented_links');
  });

  it('an invented name: a capitalised word mid-sentence, and an acronym', () => {
    expect(req('we meet on friday at the office to go over the plan for the launch', 'make it formal', 'We will meet with Maria on Friday at the office to review the launch plan.')).toBe('invented_names');
    expect(req('we meet on friday at the office to go over the plan for the launch', 'make it formal', 'We will meet on Friday at the office to review the AWS launch plan.')).toBe('invented_names');
  });

  it('an invented Latin token in a Han text', () => {
    expect(req(ZH_LONG, '改短一点', '季度报告会晚交，财务在等 Excel 表格，周四前告知董事会。')).toBe('invented_latin_tokens');
  });

  it('a language change that was not asked for (cross-script, and same-script)', () => {
    expect(req(ZH_LONG, 'make it shorter', 'The quarterly report will be late; tell the board before Thursday.', 'en')).toBe('language_changed');
    const de = 'Ich wollte nur sagen, dass der Bericht für das Quartal etwas später kommt, weil die Finanzabteilung noch auf die Zahlen wartet.';
    expect(req(de, 'make it shorter', 'I just wanted to say that the report for the quarter is coming a bit later because the finance team is still waiting on the numbers.')).toBe('language_changed');
  });

  it('runaway growth without an expand request; the same output passes when expansion was asked', () => {
    const text = '明天的会改到下午。';
    const out = '各位同事：\n\n原定于明天上午召开的会议将调整至明天下午举行。请大家相应调整日程安排，如有冲突请提前告知，以便我们另行协调时间。感谢大家的理解与配合。'.repeat(3);
    expect(req(text, '语气客气一点', out)).toBe('volume_runaway');
    expect(req(text, '扩写成一封通知', out)).toBeNull();
  });
});

describe('without a request nothing about organize changes', () => {
  it('organize still refuses shortening and invented Latin exactly as before; translate ignores a request', () => {
    expect(ruleOf(guardComposeOutput({ task: 'organize', source: EN_LONG, output: 'Report late.' }))).toBe('over_compressed');
    const tr = { task: 'translate' as const, source: 'The meeting has been moved to Thursday afternoon.', output: 'The meeting has been moved to Thursday afternoon.', source_lang: 'en', target_lang: 'zh-CN' };
    expect(ruleOf(guardComposeOutput(tr))).toBe('target_script_absent');
    expect(ruleOf(guardComposeOutput({ ...tr, request: 'make it shorter' }))).toBe('target_script_absent');
  });
});

describe('linear-time guard on 100,000-character inputs (no ReDoS, protocol length kept unbounded)', () => {
  it('ComposeStartSchema keeps source_text unbounded for old clients', () => {
    const parsed = ComposeStartSchema.safeParse({ task: 'organize', source_text: 'a.'.repeat(60_000), request: '整理' });
    expect(parsed.success).toBe(true);
  });

  it.each([
    ['long Chinese text', '今天我们开会讨论这个方案然后发给客户'.repeat(5_556).slice(0, 100_000), '整理'],
    ['repeated Chinese character', '的'.repeat(100_000), '整理'],
    ['one repeated letter', 'a'.repeat(100_000), '整理'],
    ['a. repeated', 'a.'.repeat(50_000), '整理'],
    ['a- repeated', 'a-'.repeat(50_000), '整理'],
    ['a-- repeated', 'a--'.repeat(33_333), '整理'],
    ['a.. repeated', 'a..'.repeat(33_333), '整理'],
    ['- repeated', '-'.repeat(100_000), '整理'],
    ['. repeated', '.'.repeat(100_000), '整理'],
    ['digits repeated', '1'.repeat(100_000), '整理'],
    ['trailing decimal zeros', `1.${'0'.repeat(99_997)}1`, '整理'],
    ['repeated spaces before text', `${' '.repeat(99_999)}x`, '整理'],
    ['many capitalised tokens on one line', 'Ab '.repeat(33_333), 'make formal'],
    ['URL trailing dots', `https://x${'.'.repeat(99_990)}a`, '整理'],
    ['token trailing hyphens', `a${'-'.repeat(99_998)}b`, '整理'],
    ['many inline enumeration runs', '1. 2. '.repeat(16_666), '整理'],
  ])('%s: 100,000 chars completes under 1 s', async (_label, text, request) => {
    const src = _label === 'many capitalised tokens on one line'
      ? 'this is a normal english sentence with enough words to detect'
      : text;
    const min = await fastestOf(1_000, () => {
      const t0 = performance.now();
      guardComposeOutput({ task: 'organize', source: src, output: text, request });
      return performance.now() - t0;
    });
    expect(min).toBeLessThan(1_000);
  }, 120_000);

  it('rejects long uppercase or letter+digit tokens with interior hyphen without ACRONYM_RE ReDoS', async () => {
    const src = 'this is a normal english sentence with enough words to detect';
    for (const out of [`${'A'.repeat(20_000)}-b`, `a${'1'.repeat(30_000)}-b`]) {
      const min = await fastestOf(200, () => {
        const t0 = performance.now();
        const v = guardComposeOutput({ task: 'organize', source: src, output: out, request: 'make formal' });
        const dt = performance.now() - t0;
        expect(v.ok).toBe(false);
        return dt;
      });
      expect(min).toBeLessThan(200);
    }
  }, 120_000);

  it('all 50,000-character adversarial inputs (base, end, mid letter) stay under 200 ms', async () => {
    const N = 50_000;
    const mid = Math.floor(N / 2);
    const bases: ReadonlyArray<readonly [string, string]> = [
      ['capital', 'A'.repeat(N)],
      ['small', 'a'.repeat(N)],
      ['digit', '1'.repeat(N)],
      ['letter+digits', `a${'1'.repeat(N - 1)}`],
      ['spaces', ' '.repeat(N)],
      ['tabs', '\t'.repeat(N)],
      ['hash+spaces', `#${' '.repeat(N - 1)}`],
      ['star', '*'.repeat(N)],
      ['underscore', '_'.repeat(N)],
      ['hyphen', '-'.repeat(N)],
      ['apostrophe', "'".repeat(N)],
      ['dot', '.'.repeat(N)],
      ['comma', ','.repeat(N)],
      ['han', '的'.repeat(N)],
      ['A-', 'A-'.repeat(N / 2)],
      ['A1', 'A1'.repeat(N / 2)],
    ];
    const src = 'this is a normal english sentence with enough words to detect';
    for (const [label, base] of bases) {
      for (const [variant, text] of [
        ['base', base],
        ['end', `${base.slice(0, -1)}x`],
        ['mid', `${base.slice(0, mid)}x${base.slice(mid + 1)}`],
      ] as const) {
        for (const mode of ['req-out', 'plain-out', 'translate', 'draft-polish'] as const) {
          const min = await fastestOf(200, () => {
            const t0 = performance.now();
            if (mode === 'req-out') {
              guardComposeOutput({ task: 'organize', source: src, output: text, request: 'make formal' });
            } else if (mode === 'plain-out') {
              guardComposeOutput({ task: 'organize', source: src, output: text });
            } else if (mode === 'translate') {
              guardComposeOutput({ task: 'translate', source: text, output: text, source_lang: 'en', target_lang: 'zh-CN' });
            } else {
              guardComposeOutput({ task: 'draft_polish', source: text, output: text, source_lang: 'en' });
            }
            return performance.now() - t0;
          });
          expect(min, `${label} (${variant}, ${mode})`).toBeLessThan(200);
        }
      }
    }
  }, 120_000);
});
