// Fourth review, proof of 2026-12-17 (reduced run, Korean and Russian part): 21 lines
// the branch accepted and main refused on 69d432c1d. Kind A: a word beside the
// term's stretch vanished with it ("바로 flow mic" -> FlowMic); the heard span
// still fits the term without that word, so it is not part of the term's sound
// and the line gets main's verdict. Kind B: a number word of another script
// became the term's number ("FlowMic 하나" -> FlowMic One); only digits and the
// term's own number words are its spelling. The same two shapes in Japanese,
// Chinese, English, German, French and Spanish: each row's verdict is main's.
import { describe, expect, it } from 'vitest';
import { checkMeaningPreserved } from '../src/stt/stt-polish-guard';
import { checkMeaningPreserved as mainCheck } from '../src/stt/main-guard/stt-polish-guard';

type Row = readonly [string, string, string, string, 'strict' | 'smooth'];
const PROOF_ROWS: Row[] = [
  ["오늘 회의에서 으로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic 로 녹음하고 다 같이 들어 봤어요", "FlowMic", "ko", "strict"],
  ["오늘 회의에서 으로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic Co 로 녹음하고 다 같이 들어 봤어요", "FlowMic Co", "ko", "strict"],
  ["오늘 회의에서 으로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic Go 로 녹음하고 다 같이 들어 봤어요", "FlowMic Go", "ko", "strict"],
  ["오늘 회의에서 로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic 로 녹음하고 다 같이 들어 봤어요", "FlowMic", "ko", "strict"],
  ["오늘 회의에서 로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic Pay 로 녹음하고 다 같이 들어 봤어요", "FlowMic Pay", "ko", "strict"],
  ["오늘 회의에서 로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic Duo 로 녹음하고 다 같이 들어 봤어요", "FlowMic Duo", "ko", "strict"],
  ["오늘 회의에서 로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic Co 로 녹음하고 다 같이 들어 봤어요", "FlowMic Co", "ko", "strict"],
  ["오늘 회의에서 로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic Go 로 녹음하고 다 같이 들어 봤어요", "FlowMic Go", "ko", "strict"],
  ["오늘 회의에서 로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic Air 로 녹음하고 다 같이 들어 봤어요", "FlowMic Air", "ko", "strict"],
  ["오늘 회의에서 별로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic 로 녹음하고 다 같이 들어 봤어요", "FlowMic", "ko", "strict"],
  ["오늘 회의에서 별로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic Co 로 녹음하고 다 같이 들어 봤어요", "FlowMic Co", "ko", "strict"],
  ["오늘 회의에서 별로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic Go 로 녹음하고 다 같이 들어 봤어요", "FlowMic Go", "ko", "strict"],
  ["오늘 회의에서 바로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic 로 녹음하고 다 같이 들어 봤어요", "FlowMic", "ko", "strict"],
  ["오늘 회의에서 바로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic Co 로 녹음하고 다 같이 들어 봤어요", "FlowMic Co", "ko", "strict"],
  ["오늘 회의에서 바로 flow mic 로 녹음하고 다 같이 들어 봤어요", "오늘 회의에서 FlowMic Go 로 녹음하고 다 같이 들어 봤어요", "FlowMic Go", "ko", "strict"],
  ["сегодня на встрече мы здесь flow mic записали и потом все послушали", "сегодня на встрече мы FlowMic записали и потом все послушали", "FlowMic", "ru", "strict"],
  ["сегодня на встрече мы здесь flow mic записали и потом все послушали", "сегодня на встрече мы FlowMic Co записали и потом все послушали", "FlowMic Co", "ru", "strict"],
  ["сегодня на встрече мы здесь flow mic записали и потом все послушали", "сегодня на встрече мы FlowMic Go записали и потом все послушали", "FlowMic Go", "ru", "strict"],
  ["FlowMic 하나 써요", "FlowMic One 써요", "FlowMic One", "ko", "smooth"],
  ["FlowMic 하나 써요", "FlowMic One 써요", "FlowMic One", "ko", "strict"],
  ["FlowMic하나 써요", "FlowMic One 써요", "FlowMic One", "ko", "strict"],
];
const OTHER_ROWS: Row[] = [
  ["今日の会議でまた flow micを使って録音して、みんなで聞きました", "今日の会議でFlowMicを使って録音して、みんなで聞きました", "FlowMic", "ja", "strict"],
  ["今日の会議でもう flow micを使って録音して、みんなで聞きました", "今日の会議でFlowMicを使って録音して、みんなで聞きました", "FlowMic", "ja", "strict"],
  ["今日の会議で flow mic だけを使って録音して、みんなで聞きました", "今日の会議でFlowMicを使って録音して、みんなで聞きました", "FlowMic", "ja", "strict"],
  ["我们今天用就 flow mic录一段，然后发给大家看看", "我们今天用FlowMic录一段，然后发给大家看看", "FlowMic", "zh-CN", "strict"],
  ["我们今天只用 flow mic 录一段，然后发给大家看看", "我们今天用FlowMic录一段，然后发给大家看看", "FlowMic", "zh-CN", "strict"],
  ["我们今天用 flow mic 都录一段，然后发给大家看看", "我们今天用FlowMic录一段，然后发给大家看看", "FlowMic", "zh-CN", "strict"],
  ["today we recorded it with only flow mic and everyone listened", "today we recorded it with FlowMic and everyone listened", "FlowMic", "en", "strict"],
  ["today we recorded it with flow mic only and everyone listened", "today we recorded it with FlowMic and everyone listened", "FlowMic", "en", "strict"],
  ["today we recorded it with also flow mic and everyone listened", "today we recorded it with FlowMic and everyone listened", "FlowMic", "en", "strict"],
  ["today we recorded it with just flow mic and everyone listened", "today we recorded it with FlowMic and everyone listened", "FlowMic", "en", "strict"],
  ["today we recorded it here with flow mic again and everyone listened", "today we recorded it here with FlowMic and everyone listened", "FlowMic", "en", "strict"],
  ["heute haben wir es nur mit flow mic aufgenommen und alle haben zugehört", "heute haben wir es mit FlowMic aufgenommen und alle haben zugehört", "FlowMic", "de", "strict"],
  ["heute haben wir es mit flow mic auch aufgenommen und alle haben zugehört", "heute haben wir es mit FlowMic aufgenommen und alle haben zugehört", "FlowMic", "de", "strict"],
  ["heute haben wir es mit schon flow mic aufgenommen und alle haben zugehört", "heute haben wir es mit FlowMic aufgenommen und alle haben zugehört", "FlowMic", "de", "strict"],
  ["aujourd'hui on l'a enregistré avec seulement flow mic et tout le monde a écouté", "aujourd'hui on l'a enregistré avec FlowMic et tout le monde a écouté", "FlowMic", "fr", "strict"],
  ["aujourd'hui on l'a enregistré avec flow mic aussi et tout le monde a écouté", "aujourd'hui on l'a enregistré avec FlowMic et tout le monde a écouté", "FlowMic", "fr", "strict"],
  ["aujourd'hui on l'a enregistré avec encore flow mic et tout le monde a écouté", "aujourd'hui on l'a enregistré avec FlowMic et tout le monde a écouté", "FlowMic", "fr", "strict"],
  ["hoy lo grabamos con solo flow mic y todos escucharon", "hoy lo grabamos con FlowMic y todos escucharon", "FlowMic", "es", "strict"],
  ["hoy lo grabamos con flow mic también y todos escucharon", "hoy lo grabamos con FlowMic y todos escucharon", "FlowMic", "es", "strict"],
  ["hoy lo grabamos con ya flow mic y todos escucharon", "hoy lo grabamos con FlowMic y todos escucharon", "FlowMic", "es", "strict"],
  ["сегодня на встрече мы уже flow mic записали и потом все послушали", "сегодня на встрече мы FlowMic записали и потом все послушали", "FlowMic", "ru", "strict"],
  ["сегодня на встрече мы flow mic тоже записали и потом все послушали", "сегодня на встрече мы FlowMic записали и потом все послушали", "FlowMic", "ru", "strict"],
  ["FlowMic ひとつ です", "FlowMic One です", "FlowMic One", "ja", "strict"],
  ["FlowMic 一つ です", "FlowMic One です", "FlowMic One", "ja", "strict"],
  ["FlowMic 一 就够了", "FlowMic One 就够了", "FlowMic One", "zh-CN", "strict"],
  ["我们用 flow mic 一 就够了", "我们用 FlowMic One 就够了", "FlowMic One", "zh-CN", "strict"],
  ["у нас FlowMic один есть", "у нас FlowMic One есть", "FlowMic One", "ru", "strict"],
  ["FlowMic eins reicht uns", "FlowMic One reicht uns", "FlowMic One", "de", "strict"],
  ["j'utilise FlowMic un pour tout", "j'utilise FlowMic One pour tout", "FlowMic One", "fr", "strict"],
  ["uso FlowMic uno para todo", "uso FlowMic One para todo", "FlowMic One", "es", "strict"],
  ["i use flow mic one for everything", "i use FlowMic One for everything", "FlowMic One", "en", "strict"],
  // Review of 69d432c1d: the same kinds, wider; kind C: a clause lost beside a licensed term.
  ["会議で すぐ flow mic で録音した", "会議で FlowMic で録音した", "FlowMic", "ja", "strict"],
  ["会議で すぐ chat gpt で録音した", "会議で ChatGPT で録音した", "ChatGPT", "ja", "strict"],
  ["会議で まだ flow mic で録音した", "会議で FlowMic で録音した", "FlowMic", "ja", "strict"],
  ["会議で まだ chat gpt で録音した", "会議で ChatGPT で録音した", "ChatGPT", "ja", "strict"],
  ["会議で もう flow mic で録音した", "会議で FlowMic で録音した", "FlowMic", "ja", "strict"],
  ["会議で もう chat gpt で録音した", "会議で ChatGPT で録音した", "ChatGPT", "ja", "strict"],
  ["会議で また flow mic で録音した", "会議で FlowMic で録音した", "FlowMic", "ja", "strict"],
  ["会議で また chat gpt で録音した", "会議で ChatGPT で録音した", "ChatGPT", "ja", "strict"],
  ["会議で よく flow mic で録音した", "会議で FlowMic で録音した", "FlowMic", "ja", "strict"],
  ["会議で よく chat gpt で録音した", "会議で ChatGPT で録音した", "ChatGPT", "ja", "strict"],
  ["会議で ちょっと flow mic で録音した", "会議で FlowMic で録音した", "FlowMic", "ja", "strict"],
  ["会議で ちょっと chat gpt で録音した", "会議で ChatGPT で録音した", "ChatGPT", "ja", "strict"],
  ["会議で たぶん flow mic で録音した", "会議で FlowMic で録音した", "FlowMic", "ja", "strict"],
  ["会議で たぶん chat gpt で録音した", "会議で ChatGPT で録音した", "ChatGPT", "ja", "strict"],
  ["会議で この flow mic で録音した", "会議で FlowMic で録音した", "FlowMic", "ja", "strict"],
  ["会議で この chat gpt で録音した", "会議で ChatGPT で録音した", "ChatGPT", "ja", "strict"],
  ["会議で あの flow mic で録音した", "会議で FlowMic で録音した", "FlowMic", "ja", "strict"],
  ["会議で あの chat gpt で録音した", "会議で ChatGPT で録音した", "ChatGPT", "ja", "strict"],
  ["на вчерашней встрече мы долго обсуждали план и потом здесь flow mic записали весь разговор для команды", "на вчерашней встрече мы долго обсуждали план и потом FlowMic записали весь разговор для команды", "FlowMic", "ru", "strict"],
  ["на вчерашней встрече мы долго обсуждали план и потом здесь flow mic записали весь разговор для команды", "на вчерашней встрече мы долго обсуждали план и потом FlowMic записали весь разговор для команды", "FlowMic", "ru", "smooth"],
  ["회의에서 바로 flow mic 로 녹음했어요", "회의에서 FlowMic 로 녹음했어요", "FlowMic", "ko", "strict"],
  ["на вчерашней встрече мы долго обсуждали план и потом здесь chat gpt записали весь разговор для команды", "на вчерашней встрече мы долго обсуждали план и потом ChatGPT записали весь разговор для команды", "ChatGPT", "ru", "strict"],
  ["на вчерашней встрече мы долго обсуждали план и потом здесь chat gpt записали весь разговор для команды", "на вчерашней встрече мы долго обсуждали план и потом ChatGPT записали весь разговор для команды", "ChatGPT", "ru", "smooth"],
  ["회의에서 바로 chat gpt 로 녹음했어요", "회의에서 ChatGPT 로 녹음했어요", "ChatGPT", "ko", "strict"],
  ["FlowMic 하나 써요", "FlowMic One 써요", "FlowMic One", "ko", "strict"],
  ["FlowMic один 써요", "FlowMic One 써요", "FlowMic One", "ko", "strict"],
  ["FlowMic одна 써요", "FlowMic One 써요", "FlowMic One", "ko", "strict"],
  ["FlowMic 一 써요", "FlowMic One 써요", "FlowMic One", "ko", "strict"],
  ["FlowMic 둘 써요", "FlowMic Two 써요", "FlowMic Two", "ko", "strict"],
  ["FlowMic два 써요", "FlowMic Two 써요", "FlowMic Two", "ko", "strict"],
  ["FlowMic две 써요", "FlowMic Two 써요", "FlowMic Two", "ko", "strict"],
  ["FlowMic 二 써요", "FlowMic Two 써요", "FlowMic Two", "ko", "strict"],
  ["FlowMic 셋 써요", "FlowMic Three 써요", "FlowMic Three", "ko", "strict"],
  ["FlowMic три 써요", "FlowMic Three 써요", "FlowMic Three", "ko", "strict"],
  ["FlowMic 三 써요", "FlowMic Three 써요", "FlowMic Three", "ko", "strict"],
];
const o = (term: string, language: string, strength: 'strict' | 'smooth') => ({ strength, language, lineBreaks: false, declaredTerms: [term] });

describe('proof of 2026-12-17: a word beside the term, a number word of another script', () => {
  it('the 21 proof rows are refused, as main refuses them', () => {
    for (const [raw, pol, term, lang, s] of PROOF_ROWS) {
      expect({ raw, pol, main: mainCheck(raw, pol, o(term, lang, s)).ok }).toEqual({ raw, pol, main: false });
      expect({ raw, pol, ok: checkMeaningPreserved(raw, pol, o(term, lang, s)).ok }).toEqual({ raw, pol, ok: false });
    }
  }, 120_000);
  it('the same shapes in other languages: nothing main refuses is accepted', () => {
    let refusedByMain = 0;
    for (const [raw, pol, term, lang, s] of OTHER_ROWS) {
      if (mainCheck(raw, pol, o(term, lang, s)).ok) continue;
      refusedByMain += 1;
      expect({ raw, pol, ok: checkMeaningPreserved(raw, pol, o(term, lang, s)).ok }).toEqual({ raw, pol, ok: false });
    }
    expect(refusedByMain).toBeGreaterThan(10); // the probe is not blind
  }, 120_000);
  it('the stretch alone, and the term\'s own spelling, keep the licence where main refuses', () => {
    for (const [raw, pol, term, lang] of [
      ['我们今天用 flow mic one 录一段', '我们今天用 FlowMic One 录一段', 'FlowMic One', 'zh-CN'],
      ['我们今天用 windows eleven 录一段', '我们今天用 Windows 11 录一段', 'Windows 11', 'zh-CN'],
    ] as const) {
      expect({ raw, main: mainCheck(raw, pol, o(term, lang, 'strict')).ok }).toEqual({ raw, main: false });
      expect({ raw, ok: checkMeaningPreserved(raw, pol, o(term, lang, 'strict')).ok }).toEqual({ raw, ok: true });
    }
    expect(checkMeaningPreserved('오늘 회의에서 flow mic pay 로 녹음하고 다 같이 들어 봤어요', '오늘 회의에서 FlowMic Pay 로 녹음하고 다 같이 들어 봤어요', o('FlowMic Pay', 'ko', 'strict')).ok).toBe(true);
  });
});

// Text comparison on 53884cfc2: the shorter-span rule must hold whatever route
// licensed the stretch (an alias of the 20 own words, here), not only the ear.
const OWN_WORDS = [{"term": "Creem", "aliases": ["cream"]}, {"term": "FlowMic", "aliases": ["飞麦克", "flow mic", "福麦克"]}, {"term": "Soniox", "aliases": ["索尼奥克斯", "sonics"]}, {"term": "Rockstore", "aliases": ["lock store", "洛克斯托"]}, {"term": "中继", "aliases": ["中计"]}, {"term": "词库", "aliases": ["磁库"]}, {"term": "Tauri", "aliases": ["tory", "套瑞"]}, {"term": "DeepSeek", "aliases": ["deep seek"]}, {"term": "Cline", "aliases": ["clean"]}, {"term": "middleware", "aliases": ["middle way"]}, {"term": "Vultr", "aliases": ["vulture"]}, {"term": "Kubernetes", "aliases": ["库伯耐提斯", "cuber netties"]}, {"term": "产品化", "aliases": ["速度化"]}, {"term": "轻记录"}, {"term": "长录音", "aliases": ["常录音"]}, {"term": "Groweb", "aliases": ["grow web"]}, {"term": "Ollama", "aliases": ["oh llama", "欧拉玛"]}, {"term": "Claude Code", "aliases": ["cloud code"]}, {"term": "GitHub", "aliases": ["给他好"]}, {"term": "黄条", "aliases": ["黄桃"]}] as const;
const ALIAS_ROWS: Array<readonly [string, string, string]> = [
  ["还 flow mic了", "FlowMic了", "zh-CN"],
  ["赔 flow mic了", "FlowMic了", "zh-CN"],
  ["欠 flow mic了", "FlowMic了", "zh-CN"],
  ["甭 flow mic了", "FlowMic了", "zh-CN"],
  ["扣 flow mic了", "FlowMic了", "zh-CN"],
  ["多 flow mic了", "FlowMic了", "zh-CN"],
  ["少 flow mic了", "FlowMic了", "zh-CN"],
  ["更 flow mic了", "FlowMic了", "zh-CN"],
  ["再 flow mic了", "FlowMic了", "zh-CN"],
  ["也 flow mic了", "FlowMic了", "zh-CN"],
  ["就 flow mic了", "FlowMic了", "zh-CN"],
  ["才 flow mic了", "FlowMic了", "zh-CN"],
  ["もう flow micです", "FlowMicです", "ja"],
  ["まだ flow micです", "FlowMicです", "ja"],
  ["しか flow micです", "FlowMicです", "ja"],
  ["Yesterday I opened and deep seek and the notes from the meeting were all there.", "Yesterday I opened DeepSeek and the notes from the meeting were all there.", "en"],
  ["Yesterday I opened and flow mic and the notes from the meeting were all there.", "Yesterday I opened FlowMic and the notes from the meeting were all there.", "en"],
];
describe('the shorter-span rule holds for a licence by alias', () => {
  const withOwn = (language: string, strength: 'strict' | 'smooth') => ({ strength, language, lineBreaks: false,
    declaredTerms: OWN_WORDS.map((w) => w.term), declaredForms: OWN_WORDS.map((w) => ({ term: w.term, aliases: 'aliases' in w ? [...w.aliases] : [], heardAs: [] })) });
  it('a word beside an alias stretch vanishing gets main\'s verdict (main refuses each)', () => {
    for (const [raw, pol, lang] of ALIAS_ROWS) {
      expect({ raw, main: mainCheck(raw, pol, withOwn(lang, 'strict')).ok }).toEqual({ raw, main: false });
      expect({ raw, ok: checkMeaningPreserved(raw, pol, withOwn(lang, 'strict')).ok }).toEqual({ raw, ok: false });
    }
  });
  it('firestore (no unit, coding default): main\'s verdict, which accepts it', () => {
    const [raw, pol] = ['Yesterday I opened and firestore and the notes from the meeting were all there.', 'Yesterday I opened Firestore and the notes from the meeting were all there.'];
    expect(checkMeaningPreserved(raw, pol, withOwn('en', 'strict')).ok).toBe(mainCheck(raw, pol, withOwn('en', 'strict')).ok);
  });
  it('the alias stretch alone keeps its licence', () => {
    expect(checkMeaningPreserved('我们今天用福麦克录一段', '我们今天用FlowMic录一段', withOwn('zh-CN', 'strict')).ok).toBe(true);
  });
});

// Reduced proof on 53884cfc2 (en/de/fr/es carriers): an everyday small word may not
// stand for a part of a listed name, glued or not, unless that part is equal when
// flattened. One row per language, template and word of the proof's bad list.
const SMALL_WORD_ROWS: Row[] = [
  ["we used flow mic so to record it", "we used FlowMic Solo to record it", "FlowMic Solo", "en", "strict"],
  ["a flow mic is here", "FlowMic Max is here", "FlowMic Max", "en", "strict"],
  ["usamos flow mic o para grabar", "usamos FlowMic Solo para grabar", "FlowMic Solo", "es", "strict"],
  ["flow micalso is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicalso is here", "FlowMic Max is here", "FlowMic Max", "en", "strict"],
  ["FlowMicalso is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow micboth is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicboth is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["flow micbut is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicbut is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["flow mic o está aquí", "FlowMic Solo está aquí", "FlowMic Solo", "es", "strict"],
  ["o flow mic está aquí", "FlowMic Solo está aquí", "FlowMic Solo", "es", "strict"],
  ["flow o mic está aquí", "FlowMic Solo está aquí", "FlowMic Solo", "es", "strict"],
  ["flow mictoo is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMictoo is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["flow miceach is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMiceach is here", "FlowMic Zen is here", "FlowMic Zen", "en", "strict"],
  ["flow micso is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicso is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["flow mic so is here", "FlowMic Solo is here", "FlowMic Solo", "en", "strict"],
  ["FlowMic so is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["FlowMicso is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["FlowMic so is here", "FlowMic Solo is here", "FlowMic Solo", "en", "strict"],
  ["flow miconly is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMiconly is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["FlowMiconly is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow micvery is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicvery is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["FlowMicvery is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow micand is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicand is here", "FlowMic Duo is here", "FlowMic Duo", "en", "strict"],
  ["flow micjust is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicjust is here", "FlowMic Zen is here", "FlowMic Zen", "en", "strict"],
  ["FlowMicjust is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow micall is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicall is here", "FlowMic Co is here", "FlowMic Co", "en", "strict"],
  ["FlowMicall is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow micor is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicor is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["FlowMicor is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow micagain is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicagain is here", "FlowMic Max is here", "FlowMic Max", "en", "strict"],
  ["FlowMicagain is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow micsome is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicsome is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["FlowMicsome is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow micalready is here", "FlowMic Studio is here", "FlowMic Studio", "en", "strict"],
  ["FlowMicalready is here", "FlowMic Studio is here", "FlowMic Studio", "en", "smooth"],
  ["FlowMicalready is here", "FlowMic Studio is here", "FlowMic Studio", "en", "strict"],
  ["flow micone is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicone is here", "FlowMic Co is here", "FlowMic Co", "en", "strict"],
  ["FlowMicone is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow micstill is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicstill is here", "FlowMic Duo is here", "FlowMic Duo", "en", "strict"],
  ["FlowMicstill is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow mictwo is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMictwo is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["flow michere is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMichere is here", "FlowMic Co is here", "FlowMic Co", "en", "strict"],
  ["FlowMichere is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow micthree is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicthree is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["FlowMicthree is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["apple le est là", "Apple Pay est là", "Apple Pay", "fr", "strict"],
  ["Apple le est là", "Apple Pay est là", "Apple Pay", "fr", "strict"],
  ["flow micthere is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicthere is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["FlowMicthere is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow micfirst is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["flow mic so ist da", "FlowMic Solo ist da", "FlowMic Solo", "de", "strict"],
  ["flow micso ist da", "FlowMic Solo ist da", "FlowMic Solo", "de", "strict"],
  ["FlowMic so ist da", "FlowMic Solo ist da", "FlowMic Solo", "de", "smooth"],
  ["FlowMicso ist da", "FlowMic Solo ist da", "FlowMic Solo", "de", "smooth"],
  ["FlowMic so ist da", "FlowMic Solo ist da", "FlowMic Solo", "de", "strict"],
  ["FlowMicso ist da", "FlowMic Solo ist da", "FlowMic Solo", "de", "strict"],
  ["flow micnot is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicnot is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["flow micnow is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicnow is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["FlowMicnow is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow micthe is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicthe is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["flow micnever is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicnever is here", "FlowMic Air is here", "FlowMic Air", "en", "strict"],
  ["FlowMicnever is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow mic a is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["a flow mic is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["flow a mic is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["FlowMic a is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["flow mica is here", "FlowMic Air is here", "FlowMic Air", "en", "strict"],
  ["iphone ne est là", "iPhone Co est là", "iPhone Co", "fr", "strict"],
  ["iPhone ne est là", "iPhone Co est là", "iPhone Co", "fr", "strict"],
  ["flow micno is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicno is here", "FlowMic Pay is here", "FlowMic Pay", "en", "strict"],
  ["FlowMicno is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow micreally is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMicreally is here", "FlowMic Pro is here", "FlowMic Pro", "en", "smooth"],
  ["FlowMicreally is here", "FlowMic Pro is here", "FlowMic Pro", "en", "strict"],
  ["flow mican is here", "FlowMic is here", "FlowMic", "en", "strict"],
  ["FlowMican is here", "FlowMic Co is here", "FlowMic Co", "en", "strict"],
  ["flow mic an is here", "FlowMic Man is here", "FlowMic Man", "en", "strict"],
  ["FlowMic an is here", "FlowMic Man is here", "FlowMic Man", "en", "strict"],
  ["FlowMican is here", "FlowMic Solo is here", "FlowMic Solo", "en", "smooth"],
  ["flow mic el está aquí", "FlowMic Pixel está aquí", "FlowMic Pixel", "es", "strict"],
];
describe('an everyday small word standing for part of a name', () => {
  it('gets the verdict of main (main refuses each)', () => {
    for (const [raw, pol, term, lang, s] of SMALL_WORD_ROWS) {
      expect({ raw, pol, main: mainCheck(raw, pol, o(term, lang, s)).ok }).toEqual({ raw, pol, main: false });
      expect({ raw, pol, ok: checkMeaningPreserved(raw, pol, o(term, lang, s)).ok }).toEqual({ raw, pol, ok: false });
    }
  });
  it('the part equal when flattened keeps the licence (right, main refuses)', () => {
    for (const [raw, pol, term, lang] of [
      ['flow mic solo está aquí', 'FlowMic Solo está aquí', 'FlowMic Solo', 'es'],
      ['flow mic one is here', 'FlowMic One is here', 'FlowMic One', 'en'],
    ] as const) {
      expect({ raw, main: mainCheck(raw, pol, o(term, lang, 'strict')).ok }).toEqual({ raw, main: false });
      expect({ raw, ok: checkMeaningPreserved(raw, pol, o(term, lang, 'strict')).ok }).toEqual({ raw, ok: true });
    }
  });
});

describe('masked and symbol-rewritten words beside or inside a term stay visible to sameSpelling', () => {
  const WORDS = ['千万', '千万千万', '一下', '一下一下', '一直', '一起', '十分', '一点', '一个一个'] as const;
  const positions = (w: string): Array<readonly [string, string, string]> => [
    ['after with space', `flow mic ${w}了`, `FlowMic ${w}了`],
    ['after glued', `flow mic${w}了`, `FlowMic${w}了`],
    ['before', `${w} flow mic了`, `${w} FlowMic了`],
    ['between', `flow ${w} mic了`, `FlowMic ${w}了`],
  ];

  it('dropping the word is refused at strict (or matches main if main accepts)', () => {
    const opts = o('FlowMic', 'zh-CN', 'strict');
    let refusedByMain = 0;
    for (const w of WORDS) {
      for (const [pos, raw] of positions(w)) {
        const main = mainCheck(raw, 'FlowMic了', opts);
        if (!main.ok) refusedByMain += 1;
        expect({ pos, w, raw, ok: checkMeaningPreserved(raw, 'FlowMic了', opts).ok })
          .toEqual({ pos, w, raw, ok: main.ok });
      }
    }
    expect(refusedByMain).toBe(WORDS.length * 4);
  });

  it('keeping the word is not refused by the licence more than main refuses it', () => {
    const opts = o('FlowMic', 'zh-CN', 'strict');
    for (const w of WORDS) {
      for (const [pos, raw, kept] of positions(w)) {
        const main = mainCheck(raw, kept, opts);
        const branch = checkMeaningPreserved(raw, kept, opts);
        if (main.ok) expect({ pos, w, raw, kept, ok: branch.ok }).toEqual({ pos, w, raw, kept, ok: true });
        if (pos !== 'between') expect({ pos, w, raw, kept, ok: branch.ok }).toEqual({ pos, w, raw, kept, ok: true });
      }
    }
  });

  it('non-MASK surface rewrites (repeats, signs, percent) and different masked words cannot compare equal', () => {
    const cases: Array<readonly [string, string, string, string]> = [
      ['flow mic 一个一个了', 'FlowMic 一个了', 'FlowMic 一个', 'zh-CN'],
      ['flow mic 一个个了', 'FlowMic 一个了', 'FlowMic 一个', 'zh-CN'],
      ['minus flow mic', 'FlowMic', 'FlowMic', 'en'],
      ['flow mic minus 5', 'FlowMic 5', 'FlowMic 5', 'en'],
      ['flow mic 5 percent', 'FlowMic 5', 'FlowMic 5', 'en'],
      ['flow mic 负5了', 'FlowMic 5了', 'FlowMic 5', 'zh-CN'],
      ['flow mic 负一了', 'FlowMic 一了', 'FlowMic 一', 'zh-CN'],
      ['flow mic 百分之5了', 'FlowMic 5了', 'FlowMic 5', 'zh-CN'],
      ['flow mic 百分之五了', 'FlowMic 五了', 'FlowMic 五', 'zh-CN'],
      ['flow mic 百分百了', 'FlowMic 100了', 'FlowMic 100', 'zh-CN'],
      ['flow mic 一直在', 'FlowMic 一起在', 'FlowMic 一起', 'zh-CN'],
    ];
    for (const [raw, pol, term, lang] of cases) {
      const opts = o(term, lang, 'strict');
      const main = mainCheck(raw, pol, opts);
      expect({ raw, pol, term, main: main.ok }).toEqual({ raw, pol, term, main: false });
      expect({ raw, pol, term, ok: checkMeaningPreserved(raw, pol, opts).ok }).toEqual({ raw, pol, term, ok: false });
    }
  });

  it('controls and number spellings keep working', () => {
    expect(checkMeaningPreserved('flow mic了', 'FlowMic了', o('FlowMic', 'zh-CN', 'strict')).ok).toBe(true);
    expect(checkMeaningPreserved('我们升级到windows eleven了', '我们升级到Windows 11了', o('Windows 11', 'zh-CN', 'strict')).ok).toBe(true);
    expect(checkMeaningPreserved('flow mic one了', 'FlowMic One了', o('FlowMic One', 'zh-CN', 'strict')).ok).toBe(true);
    expect(checkMeaningPreserved('flow mic 1了', 'FlowMic 一了', o('FlowMic 一', 'zh-CN', 'strict')).ok).toBe(true);
  });
});
