// The polish may not write the opposite, another unit of measure or another
// permission, nor eat the end of a name (04 §3.3-d, block of 2026-12-28).
//
// REVERSE CONTROL (npx vitest run test/stt-polish-guard-opposites.test.ts):
// let turnedMeaning return null ⇒ the rows "main accepted this" go red, and the
// sweep over the data file goes red in every language; the accepted rows stay green.
import { afterEach, describe, expect, it } from 'vitest';
import { checkMeaningPreserved } from '../src/stt/stt-polish-guard';
import { checkMeaningPreserved as mainCheck } from '../src/stt/main-guard/stt-polish-guard';
import { turnedMeaning } from '../src/stt/stt-polish-guard-opposites';
import { AFTER, OPPOSITES } from '../src/stt/stt-polish-guard-opposites-data';
import { UNITS } from '../src/stt/stt-polish-guard-units-data';
import { hanReadings } from '../src/stt/stt-polish-guard-phonetic';
import { breathe, yieldWorker } from './helpers/stt-polish-guard-licence';

afterEach(yieldWorker);
const opts = (language: string | undefined, strength: 'smooth' | 'strict' = 'smooth') => ({ strength, language, lineBreaks: false });

describe('main accepted this, with no vocabulary', () => {
  it.each([
    ['zh-CN', '访问量增加了', '访问量减少了', 'opposite'], ['zh-CN', '老板允许上线', '老板禁止上线', 'opposite'], ['zh-CN', '这个字段是可选的', '这个字段是必填的', 'opposite'],
    ['zh-TW', '老闆批准了這個方案', '老闆駁回了這個方案', 'opposite'], ['zh-TW', '先把連接斷開', '先把連接連上', 'opposite'], [undefined, '结果是阳性', '结果是阴性', 'opposite'],
    ['ja', '売上が増加しました', '売上が減少しました', 'opposite'], ['ja', '電気をつけてください', '電気を消してください', 'opposite'], ['ko', '불을 켜 주세요', '불을 꺼 주세요', 'opposite'],
    ['ru', 'это надо выключить', 'это надо включить', 'opposite'], ['en', 'Please turn it on before you go', 'Please turn it off before you go', 'opposite'],
    ['de', 'Bitte schalte das Licht ein', 'Bitte schalte das Licht aus', 'opposite'], ['zh-CN', '把那个 switch turn on 一下', '把那个 switch turn off 一下', 'opposite'],
    ['zh-CN', '每次吃两百毫克', '每次吃两百克', 'unit'], ['zh-CN', '每次吃两百毫克', '每次吃200毫升', 'unit'], ['zh-CN', '一共两百块', '一共 200 美元', 'unit'], ['zh-CN', '等三分钟', '等三小时', 'unit'], ['zh-CN', '一共¥200', '一共$200', 'unit'],
    ['zh-CN', '走了五公里', '走了五里', 'unit'], ['ja', '薬を三ミリグラム飲む', '薬を三グラム飲む', 'unit'],
    ['zh-CN', '一共五元', '一共五角', 'unit'], ['zh-CN', '一共五块', '一共五毛', 'unit'], ['zh-CN', '他给了我五毛钱', '他给了我五块钱', 'unit'], ['zh-CN', '电流是三安', '电流是三毫安', 'unit'], ['zh-CN', '房子有九十平方米', '房子有九十平方公里', 'unit'], ['zh-CN', '一共 90 m²', '一共 90 m³', 'unit'],
    ['zh-CN', '张瑞sign了合同', '张resign了合同', 'name'],
  ])('%s: %s => %s', (lang, raw, pol, kind) => {
    for (const s of ['smooth', 'strict'] as const) {
      expect(mainCheck(raw, pol, opts(lang, s)).ok).toBe(true);
      expect(checkMeaningPreserved(raw, pol, opts(lang, s))).toMatchObject({ ok: false, reason: `closed-class-drift:${kind}` });
    }
  });
});

describe('what stays accepted', () => {
  it.each([
    // The speaker corrected himself: the word he kept was said.
    ['zh-CN', '访问量增加了，不对，减少了', '访问量减少了'], ['zh-CN', '打开，哦不，关闭这个开关', '关闭这个开关。'], 
    ['zh-CN', '吃两百毫克，不对，两百克', '吃两百克。'],
    // The same unit with its power written as a sign, a digit or a word.
    ['zh-CN', '这套房子九十平方米', '这套房子 90 m²'], ['zh-CN', '这套房子九十平方米', '这套房子 90㎡'], ['zh-CN', '一共两立方米的水', '一共 2 m³ 的水'], ['zh-CN', '面积是三十平方公里', '面积是 30 km²'], ['zh-CN', '面积是三十平方厘米', '面积是 30 cm²'],
    // Two ways to say one thing.
    ['zh-CN', '这里不准抽烟', '这里不允许抽烟'], ['zh-CN', '这里不许抽烟', '这里不允许抽烟'], ['zh-CN', '把静音取消', '取消静音'], ['ja', '本を貸してもらった', '本を借りた'], ['ja', '資料を送ってもらった', '資料を受け取った'],
    ['de', 'ein Mittel für Husten', 'Ein Mittel gegen Husten.'], ['fr', 'échanger des euros pour des dollars', 'Échanger des euros contre des dollars.'],
    // Another word of the same side, marks, script, spacing.
    ['zh-CN', '访问量增长了', '访问量增加了'], ['zh-CN', '今天访问量增加了', '今天，访问量增加了。'], 
    // The same unit written another way; 千克 is both a kilogram and a thousand grams.
    ['zh-CN', '每次吃两百毫克', '每次吃 200 mg。'], ['zh-CN', '一共两百块钱', '一共 200 元。'], ['zh-CN', '跑了五千米', '跑了5000米'], ['zh-CN', '买了一千克', '买了1000克'], ['en', 'it takes two hours', 'It takes 2 hours.'],
    ['zh-CN', '你等一分钟', '你等1分钟'], ['ja', '三時間かかります', '3時間かかります。'], ['ru', 'это стоит двести рублей', 'Это стоит 200 рублей.'],
    // Words that hold a unit's character are not units.
    ['zh-CN', '克服三个困难', '克服 3 个困难'], ['en', 'the second time I called', 'The second time I called.'],
    // A character after a pronoun is no end of a name.
    ['zh-CN', '你帮我瑞view一下代码', '你帮我 review 一下代码。'],
  ])('%s: %s => %s', (lang, raw, pol) => { expect(checkMeaningPreserved(raw, pol, opts(lang))).toMatchObject({ ok: true }); });

  // Main refuses these for reasons of its own; this rule must not add one.
  it.each([['en', 'turn it on, no, turn it off', 'Turn it off.'], ['zh', '訪問量增加了', '访问量增加了'], ['en', 'we ship it with out a fee', 'We ship it without a fee.'], ['en', 'it costs two hundred dollars', 'It costs $200.']])(
    'no opinion: %s: %s => %s', (lang, raw, pol) => { expect(turnedMeaning(raw, pol, lang)).toBeNull(); });

  it('a character that is a unit only after a number is not one elsewhere', () => {
    expect(turnedMeaning('元素坏了', '分数坏了', 'zh')).toBeNull();
    expect(turnedMeaning('take a second look', 'take a day look', 'en')).toBeNull();
    expect(turnedMeaning('take two seconds', 'take two days', 'en')).toBe('unit');
  });

  it('a word only dropped, added or moved is not this rule\'s business', () => {
    expect(turnedMeaning('先打开再说', '先说', 'zh')).toBeNull();
    expect(turnedMeaning('先说', '先打开再说', 'zh')).toBeNull();
    expect(turnedMeaning('打开开关，关闭窗口', '关闭窗口，打开开关', 'zh')).toBeNull();
  });
  it('two opposites exchanged are two changes', () => { expect(turnedMeaning('收入增加支出减少', '收入减少支出增加', 'zh')).toBe('opposite'); });
});

describe('a speaker who corrects himself keeps the word he kept, where it moves too', () => {
  const RIGHT = [
    ['zh', '老板允许我们上线，不是，是禁止', '老板禁止我们上线'], ['zh', '我们增加预算，说错了，是减少', '我们减少预算。'], ['zh', '他同意了这个方案，不对，拒绝了', '他拒绝了这个方案。'], ['zh', '这个文件上传一下，不是，下载', '这个文件下载一下。'],
    ['zh', '登录这个账号，我的意思是退出', '退出这个账号'], ['zh-TW', '老闆允許我們上線，不是，是禁止', '老闆禁止我們上線'], ['en', 'turn on the lights, I mean off', 'Turn off the lights.'], ['en', 'it costs five dollars, I mean euros', 'It costs five euros.'],
    ['en', 'it weighs two pounds, actually kilos', 'It weighs two kilos.'], ['fr', 'ça coûte cinq euros, je veux dire dollars', 'Ça coûte cinq dollars.'], ['ru', 'это стоит пять евро, то есть долларов', 'Это стоит пять долларов.'],
  ] as const;
  it.each(RIGHT)('%s: %s => %s', (lang, raw, pol) => {
    expect(mainCheck(raw, pol, opts(lang)).ok).toBe(true);
    expect(checkMeaningPreserved(raw, pol, opts(lang))).toMatchObject({ ok: true });
  });
  // Main refuses these for reasons of its own; this rule must not add one.
  it.each([['en', 'increase the volume, sorry, decrease', 'Decrease the volume.'], ['de', 'geh links an der Ampel, ich meine rechts', 'Geh rechts an der Ampel.'], ['es', 'cuesta cinco euros, digo dólares', 'Cuesta cinco dólares.'],
    ['es', 'abre la ventana, no, cierra', 'Cierra la ventana.'], ['ja', '午前三時に来て、いや、午後', '午後三時に来て'], ['ja', '五円です、いや、ドル', '五ドルです'], ['ko', '오전 세 시에 만나요, 아니, 오후', '오후 세 시에 만나요'], ['zh', '买两公斤苹果，不对，两斤', '买两斤苹果。']])(
    'no opinion: %s: %s => %s', (lang, raw, pol) => { expect(turnedMeaning(raw, pol, lang)).toBeNull(); });

  it.each([
    // The correction is about something else, or there is none, or the word was never said.
    ['zh', '老板允许我们上线，我是说今天上线', '老板禁止我们今天上线', 'opposite'], ['zh', '打开空调，我是说客厅的空调', '关闭客厅的空调', 'opposite'], ['en', "I'm sorry, please turn on the lights", 'Please turn off the lights.', 'opposite'],
    ['zh', '一共五十美元，不对，六十美元', '一共六十欧元', 'unit'], ['en', 'it costs five dollars, I mean six dollars', 'It costs six euros.', 'unit'],
    // The other word belongs to another clause.
    ['zh', '销量上涨五个点，不对，六个点，成本下降', '销量下降六个点，成本下降', 'opposite'], ['zh', '销量上涨五个点，不对，六个点，成本下降', '销量下降六个点', 'opposite'],
    // The word he took back, put in the place of the one he kept; the two exchanged.
    ['zh', '增加预算，说错了，减少预算吧', '说错了，增加预算吧', 'opposite'], ['zh', '增加预算，不对，减少预算', '减少预算，不对，增加预算', 'opposite'],
    // Said once, written twice.
    ['zh', '打开灯，不对，关闭，然后打开窗户', '关闭灯，然后关闭窗户', 'opposite'],
    ['zh', '打开灯，打开窗户，不对，关闭', '关闭灯，关闭窗户', 'opposite'],
    // The words of the correction are still there: nothing was tidied.
    ['zh', '我们增加预算，说错了，是减少', '我们减少预算，说错了', 'opposite'],
    // The s of it's is not a second.
    ['en', "wait five minutes, I mean it's urgent", "Wait five seconds, it's urgent.", 'unit'],
    // Named once, after two correction words, written twice.
    ['en', 'it costs five dollars and six dollars, sorry I mean euros', 'It costs five euros and six euros.', 'unit'],
    // Said long before the correction.
    ['zh', `我们决定增加预算${'，大家回去都准备一下自己的材料'.repeat(5)}，说错了，减少`, `我们决定减少预算${'，大家回去都准备一下自己的材料'.repeat(5)}`, 'opposite'],
  ])('still refused: %s: %s => %s', (lang, raw, pol, kind) => { expect(turnedMeaning(raw, pol, lang)).toBe(kind); });
});

describe('units with a power', () => {
  it.each([['zh', '这套房子九十平米', '这套房子 90 m2'], ['en', 'ninety square metres', '90 m²'], ['en', 'it is 30 square kilometers', 'It is 30 km^2.'], ['en', 'two cubic meters', '2 m³'], ['de', 'neunzig Quadratmeter', '90 m²'], ['de', 'zwei Kubikmeter', '2 m³'], ['fr', 'quatre-vingt-dix mètres carrés', '90 m²'], ['es', 'noventa metros cuadrados', '90 m²'],
    ['ru', 'девяносто квадратных метров', '90 м²'], ['ru', '30 кв. м', '30 м²'], ['ja', '九十平方メートル', '90㎡'], ['ko', '구십 제곱미터', '90 m²'], ['zh', '三十立方厘米', '30毫升'], ['zh', '九十平方米的房子', '90㎡的房子'], ['zh', '九十平方米的房子', '90 m²的房子'], ['zh', '三十摄氏度的水', '30°C的水'], ['ja', '九十平方メートルです', '90㎡です'], ['ko', '삼십 제곱미터예요', '30㎡예요'], ['en', 'ninety sq. m', '90 m²'], ['zh', '气温三十摄氏度', '气温 30 °C']])(
    'one unit: %s: %s => %s', (lang, raw, pol) => { expect(turnedMeaning(raw, pol, lang)).toBeNull(); });
  it.each([['en', 'ninety square metres', '90 m³'], ['zh', '今天三十华氏度', '今天 30°C'], ['en', '30 square kilometers', '30 square meters'], ['de', 'neunzig Quadratmeter', '90 Kubikmeter'], ['fr', '90 mètres carrés', '90 mètres cubes'], ['es', '90 metros cuadrados', '90 metros'], ['ru', '90 квадратных метров', '90 кубических метров'], ['ja', '九十平方メートル', '90メートル'], ['ko', '구십 제곱미터', '90 미터'], ['zh', '三十㎡', '三十m³'], ['zh', '气温三十摄氏度', '气温 30 ℉']])(
    'two units: %s: %s => %s', (lang, raw, pol) => { expect(turnedMeaning(raw, pol, lang)).toBe('unit'); });
});

describe('a small word is an opposite only beside its verb or number', () => {
  it.each([['en', "it's based off the old design", "It's based on the old design."], ['en', "it turned out it's based off the old design", "It turned out it's based on the old design."], ['en', "call me at 3 pm I'm free", 'Call me at 3 p.m. I am free.'], ['en', 'I looked down the word', 'I looked up the word.'], ['de', 'ich komme ein Berlin', 'Ich komme aus Berlin.'], ['de', 'ich wohne an Berlin', 'Ich wohne aus Berlin.']])(
    'not here: %s: %s => %s', (lang, raw, pol) => { expect(turnedMeaning(raw, pol, lang)).toBeNull(); });
  it.each([['en', 'we meet at 3 am', 'We meet at 3 pm.'], ['en', 'turn the volume up', 'Turn the volume down.'], ['en', 'the price went up', 'The price went down.'], ['en', 'the server is down', 'The server is up.'], ['en', 'switched it all off', 'Switched it all on.'], ['de', 'schalte bitte das Licht im Flur an', 'Schalte bitte das Licht im Flur aus.']])(
    'here: %s: %s => %s', (lang, raw, pol) => { expect(turnedMeaning(raw, pol, lang)).toBe('opposite'); });
  // a.m. and p.m. are am and pm.
  it.each([['en', 'we meet at 5 pm', 'We meet at 5 a.m.'], ['en', 'we meet at 5 pm', 'We meet at 5 A.M.'], ['en', 'we meet at 5:30 a.m. in the hall', 'We meet at 5:30 p.m. in the hall.'], ['en', 'we meet at five am', 'We meet at five p.m.'], ['en', "we meet at 5 o'clock pm", "We meet at 5 o'clock a.m."],
    ['es', 'nos vemos a las 5 p. m.', 'Nos vemos a las 5 a. m.'], ['es', 'nos vemos a las 5 pm', 'Nos vemos a las 5\u00a0a.\u00a0m.'], ['zh', '我们 5pm 开会', '我们 5 a.m. 开会']] as const)(
    'with points: %s: %s => %s', (lang, raw, pol) => { expect(turnedMeaning(raw, pol, lang)).toBe('opposite'); });
  it.each([['en', 'we meet at 5 pm', 'We meet at 5 p.m.'], ['en', 'we meet at 5 pm', 'We meet at 5 P.M.'], ['en', 'we meet at 5 a.m.', 'We meet at 5 am.'], ['es', 'nos vemos a las 5 pm', 'Nos vemos a las 5 p. m.'],
    ['en', 'room 5 a. Maria is there', 'Room 5 p. Maria is there.'], ['en', 'it costs 5 pm sorry 5 am', 'It costs 5 a.m.']] as const)(
    'with points, not here: %s: %s => %s', (lang, raw, pol) => { expect(turnedMeaning(raw, pol, lang)).toBeNull(); });
  it('a time with points passes the whole check', () => {
    expect(checkMeaningPreserved('we meet at 5 pm', 'We meet at 5 p.m.', opts('en'))).toMatchObject({ ok: true });
    expect(mainCheck('we meet at 5 pm', 'We meet at 5 a.m.', opts('en')).ok).toBe(true);
    expect(checkMeaningPreserved('we meet at 5 pm', 'We meet at 5 a.m.', opts('en'))).toMatchObject({ ok: false, reason: 'closed-class-drift:opposite' });
  });
  // German machen is a switch only with an / aus, and not after nichts, viel, was; the form macht never.
  it.each([['das macht mir nichts ein', 'Das macht mir nichts aus.'], ['das macht nichts an', 'Das macht nichts aus.'], ['ich mache mir nichts an Fußball', 'Ich mache mir nichts aus Fußball.'], ['solche Fragen machen mir nichts an', 'Solche Fragen machen mir nichts aus.'],
    ['machst du dir was an Kaffee', 'Machst du dir was aus Kaffee?'], ['mach dir nichts an dem Gerede', 'Mach dir nichts aus dem Gerede.'], ['wir machen ein der Not eine Tugend', 'Wir machen aus der Not eine Tugend.'], ['das macht an der Not eine Tugend', 'Das macht aus der Not eine Tugend.']] as const)(
    'machen: %s => %s', (raw, pol) => { expect(turnedMeaning(raw, pol, 'de')).toBeNull(); });
  it.each([['mach das Licht an', 'Mach das Licht aus.'], ['kannst du es machen, das Licht an', 'Kannst du es machen, das Licht aus?'], ['schalte das Radio ein', 'Schalte das Radio aus.']] as const)(
    'machen, a switch: %s => %s', (raw, pol) => { expect(turnedMeaning(raw, pol, 'de')).toBe('opposite'); });
  it('a Korean word only where it begins', () => {
    expect(turnedMeaning('시켜 주세요', '꺼 주세요', 'ko')).toBeNull();
    expect(turnedMeaning('켜 주세요', '꺼내 주세요', 'ko')).toBeNull();
    expect(turnedMeaning('불을 켜고 나가요', '불을 끄고 나가요', 'ko')).toBe('opposite');
  });
});

describe('a name is not the start of an English word', () => {
  it.each([['张瑞sign了合同', '张resign了合同'], ['董瑞sign了合同', '董resign了合同'], ['李磊set了环境变量', '李reset了环境变量'], ['小迪bug修完了吗', '小debug修完了吗'], ['拉萨port口', '拉support口'], ['欧阳瑞view过了', '欧阳review过了'], ['李 瑞 view的', '李 review的'],
    ['拉萨port开了', '拉support开了'], ['他的port口坏了', '他support口坏了'], ['上官瑞view过了', '上官review过了'], ['陈佳瑞sign了', '陈佳resign了'], ['这个让高磊set一下', '这个让高reset一下']])(
    '%s => %s', (raw, pol) => { expect(turnedMeaning(raw, pol, 'zh')).toBe('name'); });
  it.each([['张总瑞view过了', '张总 review 过了'], ['欧阳董瑞view了', '欧阳董 review 了'], ['陈工瑞view了代码', '陈工 review 了代码'], ['李哥瑞sign了', '李哥 resign 了'], ['王姐瑞view了', '王姐 review 了'], ['欧阳总瑞view了', '欧阳总 review 了'], ['李老师瑞view了', '李老师 review 了'], ['张經理瑞view了', '张經理 review 了'], ['平时瑞view代码', '平时review代码'], ['关于瑞view的事', '关于review的事'], ['先提高瑞view速度', '先提高review速度'], ['代码和瑞view记录', '代码和review记录'], ['小张要瑞view代码', '小张要review代码'], ['小张的瑞sign', '小张的resign'], ['张瑞sign了合同', '张瑞 signed 了合同'], ['张瑞sign了合同', '张瑞resign了合同'], ['张瑞sign了合同', '张瑞 sign 了合同，然后 resign'], ['看port口的日志', '看 port 口的 report 日志'], ['然后resign了', '然后 resign 了']])(
    'not here: %s => %s', (raw, pol) => { expect(turnedMeaning(raw, pol, 'zh')).toBeNull(); });
});

describe('the data file', () => {
  /** A line with one side only keeps a shorter word from being read (꺼내, not 꺼). */
  const groups = (lang: string): string[][][] => OPPOSITES[lang]!.trim().split('\n').map((l) => l.split('/').map((s) => s.trim().split(/\s+/u))).filter((g) => g.length > 1);
  const CARRIER: Record<string, (w: string) => string> = {
    zh: (w) => `这个月的${w}情况怎么样`, ja: (w) => `今月は${w}ということです`, ko: (w) => `이번 달에는 ${w} 했습니다`, en: (w) => `We think it was ${w} for the whole team`,
    ru: (w) => `мы думаем что это ${w} для всей команды`, fr: (w) => `nous pensons que ce sera ${w} pour cette equipe`, de: (w) => `wir denken es war ${w} bei dem Team`, es: (w) => `pensamos que fue ${w} para este equipo`,
  };

  it.each(Object.keys(OPPOSITES))('%s: every word against every word of the other sides is refused', async (lang) => {
    const left: string[] = [];
    let n = 0;
    let main = 0;
    for (const sides of groups(lang)) {
      for (const [i, from] of sides.entries()) for (const [j, to] of sides.entries()) {
        if (i === j) continue;
        for (const a of from) for (const b of to) {
          await breathe(n++);
          const [raw, pol] = [a, b].map((w) => CARRIER[lang]!(w.replace(/^\^|\*$/gu, ''))) as [string, string];
          if (turnedMeaning(raw, pol, lang) !== 'opposite') left.push(`${a} / ${b}`);
          if (n % 25 === 0 && mainCheck(raw, pol, opts(lang)).ok) main += 1;
        }
      }
    }
    expect(left).toEqual([]);
    expect(n).toBeGreaterThan(500);
    if (['zh', 'ja', 'ko'].includes(lang)) expect(main).toBeGreaterThan(0); // the carrier itself is acceptable to main
  }, 60_000);

  it('no Chinese pair sounds the same: that change may be the repair', () => {
    const alike = (a: string, b: string): boolean => a.length === b.length && [...a].every((c, i) => (hanReadings(c) ?? []).some((r) => (hanReadings(b[i]!) ?? []).includes(r)));
    expect(alike('买方', '卖方')).toBe(true);
    const found = groups('zh').flatMap((sides) => sides.flatMap((from, i) => sides.slice(i + 1).flatMap((to) => from.flatMap((a) => to.filter((b) => alike(a, b)).map((b) => `${a} / ${b}`)))));
    expect(found).toEqual([]);
  });

  it('no more than four sides, no word on two sides of a group, no empty side', () => {
    for (const lang of Object.keys(OPPOSITES)) for (const sides of groups(lang)) {
      const all = sides.flat();
      expect(sides.length).toBeGreaterThanOrEqual(2);
      expect(sides.length).toBeLessThanOrEqual(4);
      expect(`${lang} ${all.filter((w, i) => w === '' || all.indexOf(w) !== i).join(' ')}`).toBe(`${lang} `);
    }
  });

  it('every unit after a number is itself, and not the unit of a line that shares no word with it', () => {
    const lines = UNITS.trim().split('\n').map((l) => l.split(/\s+/u).map((w) => w.replace(/^~|\*$/gu, '')));
    const say = (w: string): string => (/^[$€£¥₩₽]$/u.test(w) ? `${w}5` : `5 ${w}`);
    const bad: string[] = [];
    for (const [i, a] of lines.entries()) for (const b of lines.slice(i + 1)) {
      const [x, y] = [a[0]!, b[0]!];
      const share = lines.some((l) => l.includes(x) && l.includes(y));
      if ((turnedMeaning(say(x), say(y), 'zh') === 'unit') === share) bad.push(`${x} / ${y}`);
    }
    expect(bad).toEqual([]);
    for (const line of lines) for (const w of line) expect(`${w} ${String(turnedMeaning(say(w), say(line[0]!), undefined))}`).toBe(`${w} null`);
  });
});
