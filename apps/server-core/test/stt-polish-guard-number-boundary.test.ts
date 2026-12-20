// The number reader ends an English (or other Latin-script) number word at any
// character that is not a Latin letter or a digit (lane/solo-numbers, second
// review of 56a73531f, 04 §3.3-d). Before, "twenty two了" read as 20 because the
// word boundary after "two" did not exist before Han, so the run stopped at
// "twenty" and "twenty two了" -> "20了" passed the number check.
// Fourth review, full proof: numberDrift also runs main's reader and refuses
// when either reader sees a change, so a right number glued to another script
// ("twenty two了" -> "22了") gets main's verdict (refused); only a wrong one is
// newly refused. readNumbers alone still reads 22.
// Generated over the scripts a neighbour can be written in, both sides.
import { describe, expect, it } from 'vitest';
import { inventedNumbers } from '../src/compose/output-guard-numbers';
import { numberDrift, readNumbers } from '../src/stt/stt-polish-guard-numbers';

const RUNS: Array<[string, string]> = [
  ['twenty two', '22'], ['twenty-two', '22'], ['one hundred and five', '105'],
  ['two point five', '2.5'], ['forty nine', '49'], ['ninety nine', '99'], ['twenty one', '21'],
];
// A neighbour in each script the guard reads (Han, kana, Hangul, Cyrillic) and a space.
const AFTER: Array<[string, string]> = [['zh', '了'], ['zh', '元'], ['ja', 'です'], ['ko', '개'], ['ru', ' руб'], ['ru', 'руб'], ['zh', ' ']];
const BEFORE: Array<[string, string]> = [['zh', '改成'], ['ja', 'これは'], ['ko', '가격'], ['ru', 'цена'], ['zh', 'x ']];

describe('an English number run beside another script: a wrong number is refused, a right one gets main\'s verdict', () => {
  for (const [spoken, digits] of RUNS) {
    const wrong = String(Number.parseInt(digits, 10) - 1);
    for (const [lang, next] of AFTER) {
      const glued = !/^\s/u.test(next); // main's reader does not end the run there
      it(`${spoken}${next} -> ${wrong} refused, -> ${digits} ${glued ? 'refused (main)' : 'accepted'} (${lang})`, () => {
        expect(readNumbers(`${spoken}${next}`, lang).values).toEqual([digits === '2.5' ? '2' : digits, ...(digits === '2.5' ? ['5'] : [])]);
        expect(numberDrift(`${spoken}${next}`, `${digits}${next}`, lang)).toBe(glued);
        expect(numberDrift(`${spoken}${next}`, `${wrong}${next}`, lang)).toBe(true);
      });
    }
    for (const [lang, prev] of BEFORE) {
      // Main drops the glued first word; "hundred and five" still reads 105 there.
      const glued = !/\s$/u.test(prev) && !spoken.startsWith('one hundred');
      it(`${prev}${spoken} -> ${wrong} refused, -> ${digits} ${glued ? 'refused (main)' : 'accepted'} (${lang})`, () => {
        expect(numberDrift(`${prev}${spoken}`, `${prev}${digits}`, lang)).toBe(glued);
        expect(numberDrift(`${prev}${spoken}`, `${prev}${wrong}`, lang)).toBe(true);
      });
    }
  }

  it('the card cases: twenty two了 reads 22; -> 20了 refused, -> 22了 is main\'s verdict', () => {
    expect(numberDrift('twenty two了', '20了', 'zh')).toBe(true);
    expect(numberDrift('twenty two了', '22了', 'zh')).toBe(true);
    expect(numberDrift('twenty two 了', '22 了', 'zh')).toBe(false);
    expect(readNumbers('twenty two了', 'zh').values).toEqual(['22']);
  });

  it('the other languages read their number words beside Han too', () => {
    expect(numberDrift('vingt-deux了', '20了', 'fr')).toBe(true);
    expect(numberDrift('vingt-deux了', '22了', 'fr')).toBe(true); // main reads 20
    expect(readNumbers('vingt-deux了', 'fr').values).toEqual(['22']);
    expect(numberDrift('zweiundzwanzig了', '20了', 'de')).toBe(true);
    expect(numberDrift('veintidós了', '20了', 'es')).toBe(true);
  });

  it('a number word glued to its neighbour is a name only when that name is a declared term', () => {
    const names = ['OneDrive'];
    expect(numberDrift('上传到one drive', '上传到OneDrive', 'zh', names)).toBe(false);
    expect(numberDrift('Upload the deck to one drive', 'Upload the deck to OneDrive.', 'en', names)).toBe(false);
    expect(numberDrift('上传到one drive', '上传到TwoDrive', 'zh', names)).toBe(true);
    // No vocabulary: main's reader (second review of 44eac5bed).
    expect(numberDrift('Upload the deck to one drive', 'Upload the deck to OneDrive.', 'en')).toBe(true);
    expect(numberDrift('I have one drive and one laptop', 'I have OneDrive and one laptop', 'en')).toBe(true);
    expect(numberDrift('buy one get one free', 'Buy OneGet one free', 'en')).toBe(true);
    expect(numberDrift('one plus two', 'OnePlus 2', 'en')).toBe(true);
    // A declared term other than the glued word does not license it.
    expect(numberDrift('send it to one person', 'send it to OnePerson', 'en', names)).toBe(true);
  });

  it('a Latin letter or digit still continues the word (5k, someone)', () => {
    expect(readNumbers('5k了', 'zh').values).toEqual(['5000']);
    expect(numberDrift('5k了', '5000了', 'zh')).toBe(true); // main reads 5
    expect(numberDrift('5k 了', '5000 了', 'zh')).toBe(false);
    expect(readNumbers('someone了', 'zh').values).toEqual([]);
  });
});

describe('organize and translate use both readers too (fourth review, full proof)', () => {
  it('a value glued to another script is stated only if main\'s reader reads it as well (measured: main flags each 22 below)', () => {
    expect(inventedNumbers('twenty two个人来了', '22个人来了', 'zh-CN')).toEqual(['22']);
    expect(inventedNumbers('twenty twoです', '22です', 'ja')).toEqual(['22']);
    expect(inventedNumbers('vingt-deux了', '22了', 'fr')).toEqual(['22']);
    expect(inventedNumbers('我们订了twenty two个', '我们订了20个', 'zh-CN')).toEqual(['20']);
    // Positive control: a number both readers read stays stated.
    expect(inventedNumbers('we ordered twenty two items', 'we ordered 22 items', 'en')).toEqual([]);
  });
});
