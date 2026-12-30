// Where a Chinese name or place ends (04 §3.3-d, block of 2026-12-28): asked by
// stt-polish-guard-opposites.ts before it says that an English word ate the end
// of a name (张瑞sign -> 张resign). Pure, no I/O.

import { isRealHanWord } from './stt-polish-guard-realwords';

/** Surnames, the hundred commonest and some rarer ones; two-character ones too. */
const SURNAMES: ReadonlySet<string> = new Set([...(
  '王李张刘陈杨黄赵吴周徐孙马朱胡郭何林罗高郑梁谢宋唐许韩冯邓曹彭曾肖萧田董潘袁于余叶蒋杜苏魏程吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付傅方白邹孟熊秦邱江尹薛闫阎段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤安常康施牛章鲁尤齐易乔文庞殷倪温季裴芮欧成古柯樊兰卓辛管时连华纪祝左曲柳焦辜宁关单包游盛翁詹凌路游车简甘房景边申燕冉卫洪岳和梅耿祁冷谷骆聂鲍葛伍翟霍涂阮蓝麦盖'
  + '張劉陳楊黃趙吳孫馬羅鄭謝許韓馮鄧蕭葉蔣蘇呂盧鍾譚陸賈韋鄒鐘閆閻龍賀顧龔萬錢嚴湯齊喬龐溫歐蘭時連華紀寧關單車簡邊衛駱聶鮑塗藍麥蓋')]);
const LONG_SURNAMES: ReadonlySet<string> = new Set(['欧阳', '歐陽', '司马', '司馬', '上官', '诸葛', '諸葛', '东方', '東方', '皇甫', '慕容', '尉迟', '尉遲', '令狐', '司徒', '南宫', '南宮', '夏侯', '公孙', '公孫']);
/** Pronouns and particles: in no given name, whatever stands before them. */
const NEVER_IN_NAMES: ReadonlySet<string> = new Set([...'我你您他她它们們咱的了吗嗎呢吧啊把被让讓请請帮幫']);
/** Small words that stand before a verb; a given name may hold them, so not after a surname. */
const SMALL_WORDS: ReadonlySet<string> = new Set([...'要来來去到是再先就也都不没沒能会會可是给給做在还還又很个個次下后後前说說用想得需']);

/** What a familiar name begins with (小可瑞); not a surname, for 老师 and 大家 are words. */
const NICKNAMES: ReadonlySet<string> = new Set([...'小老阿大']);

/** Titles after which no given name follows: 张总, 陈工, 李哥. */
const TITLES: ReadonlySet<string> = new Set([...'总總工哥姐董叔姨嫂爷爺']);

/** Surnames that are everyday characters as well (和, 时, 关): before an English word they prove nothing. */
const ALSO_EVERYDAY: ReadonlySet<string> = new Set([...'和时時成关關边邊向常单單连連路车車水平左包']);

/** Places and brands the word lists do not hold, that end in one of those sounds. */
const PLACES: ReadonlySet<string> = new Set(['拉萨', '拉薩', '奥迪', '奧迪', '阿迪', '亚迪', '亞迪']);

/** Do the characters `end` finish a name or a word that begins in `before`? Asked before refusing, so it
 *  wants evidence: a surname, 小 / 老 / 阿, or a word of the lists (拉萨). A surname with its title is complete. */
export function endsName(before: string, end: string): boolean {
  const c = [...before];
  const [c2 = '', c1 = ''] = [c[c.length - 2], c[c.length - 1]];
  if (c1 === '' || NEVER_IN_NAMES.has(c1)) return false;
  if (LONG_SURNAMES.has(c2 + c1)) return true;
  if (TITLES.has(c1) && (SURNAMES.has(c2) || LONG_SURNAMES.has([...before].slice(-3, -1).join('')))) return false;
  if (c2 !== '' && isRealHanWord(c2 + c1)) return false;
  if (PLACES.has(c1 + end[0]!) || isRealHanWord(c1 + end[0]!)) return true;
  if (SURNAMES.has(c1) && !ALSO_EVERYDAY.has(c1)) return true;
  if (SURNAMES.has(c2) && !ALSO_EVERYDAY.has(c2) && !SMALL_WORDS.has(c1)) return true;
  return NICKNAMES.has(c1) && c1 !== '大';
}
