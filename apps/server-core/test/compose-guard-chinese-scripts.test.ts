// NR-392 — Chinese to Chinese is a change of script, not of language.
//
// A Mandarin speaker who translates to Traditional Chinese says a sentence whose
// characters are the same in both scripts; the right answer is that sentence,
// unchanged, and the echo rule used to refuse it. What still has to be refused is
// an echo that is NOT written in the target script.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { LlmConfig } from '@flowmic/protocol';
import { ComposeOutputRejectedError, createComposeRun } from '../src/compose';
import type { LlmEvent, LlmStreamer } from '../src/compose';
import { guardComposeOutput } from '../src/compose/output-guard';
import { chineseScriptOf, isWrittenInChineseScript } from '../src/compose/output-guard-han-script';

const echo = (text: string, source_lang: string, target_lang: string, output = text): string => {
  const v = guardComposeOutput({ task: 'translate', source: text, output, source_lang, target_lang });
  return v.ok ? 'ok' : v.rule;
};

/** The tags the phone really sends, read from its own lists. */
function phoneTags(file: string, name: string): string[] {
  const src = readFileSync(fileURLToPath(new URL(`../../mobile/lib/src/settings/${file}`, import.meta.url)), 'utf8');
  const body = new RegExp(`const List<String> ${name} = <String>\\[([^\\]]*)\\]`, 'u').exec(src)?.[1] ?? '';
  return [...body.matchAll(/'([^']+)'/gu)].map((m) => m[1]!);
}
const SPOKEN = phoneTags('app_settings.dart', 'kSpokenLangs');
const TARGETS = phoneTags('local_prefs.dart', 'kTranslateTargets');

const SAME_IN_BOTH = [
  '今天中午我在公司等你', // the sentence of the report
  '今天中午我在公司等你。',
  '明天早上我去公司找他',
  '我今天早上跑了三公里才回家', // 里 as a unit of length is the same in both
  '他昨天下午在台北吃牛肉和水果',
];
const SIMPLIFIED = [
  '我们在办公室开会',
  '我们明天早上去公司找他', // only 们 gives it away
  '他明天早上去工厂上班', // 厂 is also a (rare) character of the Traditional set
  '你先在公司里等我一下', // 里 where Traditional writes 裡
  '下班之后我去公司找你', // 后 likewise
  '你明天早上在家等着我', // 着, written 著 in Traditional
];
const TRADITIONAL = [
  '我們在辦公室開會',
  '他明天早上去工廠上班',
  '你先在公司裡等我一下',
  '下班之後我去公司找你',
  '他的生日是在明天，不在於今天', // only 於 gives it away
];

describe('NR-392 — an unchanged Chinese sentence and the script it is written in', () => {
  it('the phone sends zh as the only spoken Chinese tag, and zh / zh-TW as targets', () => {
    expect(SPOKEN.filter((t) => t.startsWith('zh'))).toEqual(['zh']);
    expect(TARGETS.filter((t) => t.startsWith('zh'))).toEqual(['zh', 'zh-TW']);
  });

  it.each(SAME_IN_BOTH)('delivers a sentence that is the same in both scripts: %s', (s) => {
    for (const source of ['zh', 'zh-CN']) expect(echo(s, source, 'zh-TW')).toBe('ok');
    expect(echo(s, 'zh', 'zh-CN')).toBe('ok');
    expect(echo(s, 'zh-TW', 'zh-CN')).toBe('ok');
    expect(echo(s, 'zh-TW', 'zh')).toBe('ok');
  });

  it.each(SIMPLIFIED)('refuses a Simplified echo as Traditional, delivers it as Simplified: %s', (s) => {
    for (const source of ['zh', 'zh-CN']) expect(echo(s, source, 'zh-TW')).toBe('untranslated_echo');
    expect(echo(s, 'zh', 'zh-CN')).toBe('ok');
  });

  it.each(TRADITIONAL)('refuses a Traditional echo as Simplified, delivers it as Traditional: %s', (s) => {
    for (const target of ['zh-CN', 'zh']) expect(echo(s, 'zh-TW', target)).toBe('untranslated_echo');
    expect(echo(s, 'zh', 'zh-CN')).toBe('untranslated_echo');
    expect(echo(s, 'zh', 'zh-TW')).toBe('ok');
  });

  it('Latin words and digits inside the sentence say nothing about the script', () => {
    expect(echo('明天下午 3:30 用 Zoom 和你在公司', 'zh', 'zh-TW')).toBe('ok');
    expect(echo('明天下午 3:30 用 Zoom 和我们', 'zh', 'zh-TW')).toBe('untranslated_echo');
  });

  // Spoken `zh` is only what the phone declares; the sentence may be in another
  // language with a Chinese name in it. Every Han character below is the same in
  // both scripts, so only the rest of the sentence can give it away.
  it.each([
    'Please send the report to 王小明 by Friday',
    'Please review 王小明 code', // as many Latin words as Han characters is already too many
    '山田さんは明日の午前中に京都へ行きます',
    '김 부장님이 王小明 대리와 같이 오셨어요',
    'Отправьте отчёт 王小明 до пятницы',
    'Στείλε την αναφορά στον 王小明',
    'أرسل التقرير إلى 王小明 يوم الجمعة',
    'ส่งรายงานให้ 王小明 ภายในวันศุกร์',
    'शुक्रवार तक 王小明 को रिपोर्ट भेजें',
  ])('refuses an echo that is not a Chinese sentence: %s', (s) => {
    for (const target of ['zh-TW', 'zh-CN']) expect(echo(s, 'zh', target)).toBe('untranslated_echo');
  });

  it.each([
    '我今天下午要 review 你的 code',
    '明天下午 3:30 用 Zoom 和你在公司',
    '你看 https://www.example.com/en/help/how-to-send-a-file?from=mail&lang=en 就明白',
    '你看 example.com/en/help/how-to-send-a-file 就明白',
    '明天早上寄到 wang.xiao-ming+work@mail.example.com 就行',
  ])('delivers a Chinese sentence with Latin words, a link or an address in it: %s', (s) => {
    for (const target of ['zh-TW', 'zh-CN']) expect(echo(s, 'zh', target)).toBe('ok');
  });

  it.each(['-', 'a', 'a.', 'a-_.', '!.', '我a '])('reads a very long text made of %j at once', (unit) => {
    const from = performance.now();
    isWrittenInChineseScript(`我${unit.repeat(100_000 / unit.length)}`, 'hant');
    expect(performance.now() - from).toBeLessThan(5_000); // milliseconds; the overlapping pattern took minutes
  });

  it('a Chinese tag whose script is not known keeps the old answer', () => {
    expect(echo('今天中午我在公司等你', 'zh', 'zh-XX')).toBe('untranslated_echo');
  });

  it('every other pair the phone can send is as before', () => {
    const s = '今天中午我在公司等你';
    const got = Object.fromEntries(TARGETS.filter((t) => !t.startsWith('zh')).map((t) => [t, echo(s, 'zh', t)]));
    expect(got).toEqual({
      en: 'target_script_absent', fr: 'target_script_absent', es: 'target_script_absent',
      de: 'target_script_absent', ja: 'untranslated_echo', ko: 'target_script_absent', ru: 'target_script_absent',
    });
    expect(echo('会議は来週水曜日の午前十時です', 'ja', 'zh-TW')).toBe('untranslated_echo');
    expect(echo('会議資料確認完了報告', 'ja', 'zh-TW')).toBe('untranslated_echo');
    expect(echo('今日中午公司等你回家', 'ja', 'zh-TW')).toBe('untranslated_echo');
    expect(echo('The meeting is on Friday afternoon', 'en', 'de')).toBe('untranslated_echo');
  });

  it('short sentences and names are as before', () => {
    expect(echo('我们开会', 'zh', 'zh-TW')).toBe('ok'); // under the eight-character floor
    expect(echo('FlowMic', 'zh', 'zh-TW')).toBe('ok');
    expect(echo('New York Times', 'en', 'zh-TW')).toBe('ok');
  });

  it('a real conversion is delivered, and the other rules still run on it', () => {
    expect(echo('我们在办公室开会', 'zh', 'zh-TW', '我們在辦公室開會')).toBe('ok');
    expect(echo('今天中午我在公司等你', 'zh', 'zh-TW', 'See you at noon')).toBe('target_script_absent');
  });
});

describe('NR-392 — through the orchestrator, where production calls the guard', () => {
  const CFG: LlmConfig = { protocol: 'openai-compatible', endpoint: 'http://127.0.0.1:1/v1', model: 'test-model', api_key: 'k' };
  const run = async (text: string): Promise<unknown> => {
    const streamer = (async function* (): AsyncGenerator<LlmEvent> {
      yield { kind: 'delta', text };
      yield { kind: 'done', full: text, usage: { tokens_in: 1, tokens_out: 1 } };
    }) as LlmStreamer;
    try {
      const it = createComposeRun(CFG, 'sys', false, { streamerFor: () => streamer })
        .run({ task: 'translate', source_text: text, source_lang: 'zh', target_lang: 'zh-TW' });
      for await (const _ of it) void _;
      return null;
    } catch (e) { return e; }
  };
  it('completes for the reported sentence and refuses a Simplified echo', async () => {
    expect(await run('今天中午我在公司等你')).toBeNull();
    const e = await run('我们在办公室开会');
    expect(e).toBeInstanceOf(ComposeOutputRejectedError);
    expect((e as ComposeOutputRejectedError).rule).toBe('untranslated_echo');
  });
});

describe('NR-392 — reading the script', () => {
  it('knows the Chinese tags, and answers null for anything else', () => {
    expect(['zh', 'zh-CN', 'zh_cn', 'zh-Hans', 'zh-Hans-CN', 'zh-SG'].map(chineseScriptOf)).toEqual(Array(6).fill('hans'));
    expect(['zh-TW', 'zh_tw', 'zh-HK', 'zh-MO', 'zh-Hant', 'zh-Hant-HK'].map(chineseScriptOf)).toEqual(Array(6).fill('hant'));
    expect(['ja', 'en', '', undefined, 'zh-XX', 'auto'].map(chineseScriptOf)).toEqual(Array(6).fill(null));
  });

  it('the character sets of this runtime are the real ones', () => {
    // Goes red on a Node built without them, where every echo is refused as before.
    expect(isWrittenInChineseScript('的一是在不了有和人大中', 'hans')).toBe(true);
    expect(isWrittenInChineseScript('的一是在不了有和人大中', 'hant')).toBe(true);
    for (const [s, t] of ['们們', '锅鍋', '伞傘', '龟龜', '忧憂']) {
      expect([isWrittenInChineseScript(s!, 'hans'), isWrittenInChineseScript(s!, 'hant')]).toEqual([true, false]);
      expect([isWrittenInChineseScript(t!, 'hans'), isWrittenInChineseScript(t!, 'hant')]).toEqual([false, true]);
    }
  });
});
