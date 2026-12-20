// R1 (Solo round) — "does A sound like B" for declared terms, across scripts
// (stt-polish-guard-phonetic.ts). The pairs marked "R5" are the speech
// engine's own mishearings from the R5 study's synthetic-speech runs
// (.local/research-2026-12-16/R5-terms.md §2–3, flowmic-solo repo).
import { describe, expect, it } from 'vitest';
import { findSoundAlikeSpans, phoneticDistance, soundsLike } from '../src/stt/stt-polish-guard-phonetic';

describe('soundsLike', () => {
  it.each([
    ['烧录', 'Solo'], // R5: the owner's own example
    ['flowmic 烧录', 'FlowMic Solo'], // a mixed Han and Latin span, one unit
    ['奥利玛', 'Ollama'], ['奥利门', 'Ollama'], ['昆', 'Qwen'], ['陶瑞', 'Tauri'], ['科瑟', 'Cursor'], // R5 / transliteration
    ['FlowMeet', 'FlowMic'], ['FunMic', 'FlowMic'], ['Cream', 'Creem'], ['Vulture', 'Vultr'], ['Sir Tim', 'Certum'],
    ['GripGrab', 'ripgrep'], ['Vitesse', 'Vitest'], ['next JS', 'Next.js'], ['middle word', 'middleware'], ['Cubectl', 'kubectl'],
    ['磁库', '词库'], ['清记录', '轻记录'], ['悬浮调', '悬浮条'],
    // A Latin cluster written in Han gets a vowel after every consonant
    // (production pair of 2026-08-24, polish-guard-declared-terms.test.ts).
    ['洛克斯托', 'Rockstore'],
    // Chinese has no v and writes it, and English w, with a w- syllable; 尔
    // closes a syllable as l or r (review of the merged branch, 2026-12-16).
    ['维塞尔', 'Vercel'], ['沃尔特尔', 'Vultr'], ['温斗斯', 'Windows'],
  ])('%s sounds like %s', (heard, term) => {
    expect(soundsLike(heard, term)).toBe(true);
  });

  it.each([
    ['光标', 'Cursor'], // a translation into a listed word
    ['麦克风', 'FlowMic'], ['评审', 'review'], ['Zuri', '周子涵'], ['陈思远', '刘一鸣'], ['我们', 'Ollama'],
    ['烧录', 'FlowMic Solo'], // only part of the term was said
    ['苹果', 'Postgres'], ['速度化', '产品化'],
    ['回车', 'Cursor'], ['workflow', 'worktree'], // the w- rule stays across scripts
  ])('%s does not sound like %s', (heard, term) => {
    expect(soundsLike(heard, term)).toBe(false);
  });

  it('folds the initials and finals speech engines confuse: zh/z, ch/c, sh/s, n/l, in/ing, an/ang, f/h', () => {
    expect(phoneticDistance('知道', '资道')).toBe(0); // zh / z
    expect(phoneticDistance('吃饭', '雌饭')).toBe(0); // ch / c
    expect(phoneticDistance('南宁', '兰宁')).toBe(0); // n / l
    expect(phoneticDistance('金银', '经营')).toBe(0); // in / ing
    expect(phoneticDistance('三班', '桑邦')).toBe(0); // an / ang
    expect(soundsLike('福建', '胡建')).toBe(true); // f / h (near, not equal)
    expect(phoneticDistance('福建', '胡建')).toBeGreaterThan(0);
  });

  it('ignores spaces, case and punctuation; digits must match', () => {
    expect(phoneticDistance('Flow Mic', 'flowmic')).toBe(0);
    expect(phoneticDistance('FLOWMIC', 'FlowMic')).toBe(0);
    expect(phoneticDistance('Next.js', 'next js')).toBe(0);
    expect(soundsLike('GPT 4', 'GPT-4')).toBe(true);
    expect(soundsLike('GPT 5', 'GPT-4')).toBe(false);
  });

  it('fails closed: unknown scripts, characters outside the table, and spans too short to judge', () => {
    expect(phoneticDistance('ソロ', 'Solo')).toBeNull();
    expect(phoneticDistance('𠀀', 'Solo')).toBeNull(); // Extension B is not in the table
    expect(phoneticDistance('狗', 'Go')).toBeNull(); // one consonant each
    expect(soundsLike('狗', 'Go')).toBe(false);
  });
});

describe('findSoundAlikeSpans', () => {
  it('finds each heard stretch with its term, in text order, UTF-16 offsets', () => {
    const text = '今天用 flowmic 烧录写了一天代码，奥利玛跑在本地。';
    const spans = findSoundAlikeSpans(text, ['FlowMic Solo', 'Ollama', 'FlowMic']);
    expect(spans).toEqual([
      { start: 4, end: 14, heard: 'flowmic 烧录', term: 'FlowMic Solo' },
      { start: 21, end: 24, heard: '奥利玛', term: 'Ollama' },
    ]);
    for (const s of spans) expect(text.slice(s.start, s.end)).toBe(s.heard);
  });

  it('never reports the term already written as the term, part of a word, or across punctuation', () => {
    expect(findSoundAlikeSpans('我用 FlowMic 写代码', ['FlowMic'])).toEqual([]);
    expect(findSoundAlikeSpans('the solos were long', ['Solo'])).toEqual([]);
    expect(findSoundAlikeSpans('烧，录', ['Solo'])).toEqual([]);
  });

  it('returns nothing for text with no sound-alike', () => {
    expect(findSoundAlikeSpans('光标停在第三行，然后按回车。', ['Cursor', 'FlowMic'])).toEqual([]);
  });
});
