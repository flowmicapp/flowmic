// The real-word list behind part (b) of the declared-term licence
// (src/stt/stt-polish-guard-realwords.ts; 04 §3.3-d). Third review of
// 44eac5bed: "not on the everyday list" was read as "not a real word", so
// offline, refunded, yesterday's, unshipped could be folded into a term.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REAL_WORDS_SHA256, REAL_WORDS_TABLE } from '../src/stt/real-words-data';
import { isRealHanWord, isRealWord, realWordStem } from '../src/stt/stt-polish-guard-realwords';

describe('real-word list (licence part b)', () => {
  it('the TypeScript table is the committed text file, byte for byte, and its digest', () => {
    const txt = readFileSync(join(__dirname, '../src/stt/real-words.txt'), 'utf8');
    expect(REAL_WORDS_TABLE).toBe(txt);
    expect(createHash('sha256').update(REAL_WORDS_TABLE, 'utf8').digest('hex')).toBe(REAL_WORDS_SHA256);
  });

  it('knows the words the third review named, with their inflections and possessives', () => {
    for (const w of ['offline', 'refunded', 'upcoming', "yesterday's", 'yesterdays', 'tomorrows', 'prepaid',
      'postpaid', 'preorder', 'reopened', 'unshipped', 'today', "today's", 'build', 'mode', 'list', 'Offline', 'apps', 'airspace',
      "vallejo's" /* on the list only with its possessive */])
      expect({ w, real: isRealWord(w) }).toEqual({ w, real: true });
  });

  it('does not know brands, mishearings or a split that leaves a stub', () => {
    for (const w of ['gress', 'zuri', 'todoist', 'flowmic', 'kubectl', 'zork', 'red1', 'ist'])
      expect({ w, real: isRealWord(w) }).toEqual({ w, real: false });
    // re + d is not "red": the rest after one split must be three letters or more.
    expect(realWordStem("Yesterday’s")).toBe('yesterday');
  });

  it('knows everyday Han words and not transliterated names', () => {
    for (const w of ['下线', '订单', '今天', '一点']) expect({ w, real: isRealHanWord(w) }).toEqual({ w, real: true });
    for (const w of ['克劳德', '飞麦克', '麦克']) expect({ w, real: isRealHanWord(w) }).toEqual({ w, real: false });
  });
});
