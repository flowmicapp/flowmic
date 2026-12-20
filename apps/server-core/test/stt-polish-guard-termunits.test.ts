// R1 (Solo round) — a declared term written over what the engine heard is
// judged as one unit (stt-polish-guard-termunits.ts, wired in
// stt-polish-guard.ts checkReading).
//
// The accept rows are the polish check's own refusals of correct term repairs,
// measured in the R5 study (flowmic-solo .local/research-2026-12-16/R5-terms.md
// §3.2, pairs2.json) and EVAL-1; the refuse rows are its acceptances of a
// listed word written over something that does not sound like it. Each rule
// below was seen red once by breaking it (the card's report lists how).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmConfig } from '@flowmic/protocol';
import type { GuardOpts } from '../src/stt/stt-polish-guard';
import { checkMeaningPreserved, diffChars } from '../src/stt/stt-polish-guard';
import { declaredTermUnits, type UnitHunk } from '../src/stt/stt-polish-guard-termunits';
import { isOrdinaryWord } from '../src/stt/stt-polish-guard-ordinary';
import { __resetPolishCacheForTest, polishFinalText } from '../src/stt/stt-polish';
import { resolvePolishDep } from '../src/engine/stt-factory';
import { createDbConnection } from '../src/db/connection';
import { deriveKey } from '../src/auth/crypto';
import { seedDefaultSettings } from '../src/settings/defaults';
import { log } from '../src/log';

const LIST = ['FlowMic Solo', 'FlowMic', '词库', 'ripgrep', 'Stripe', 'webhook', 'Next.js', 'middleware', 'Cursor',
  'Tauri', '周子涵', 'Flutter', 'Ollama', 'Certum', '全栈', '不倒翁', '悬浮条', 'Creem'];
const strict = (extra: Partial<GuardOpts> = {}): GuardOpts => ({ strength: 'strict', language: 'zh-CN', lineBreaks: false, declaredTerms: LIST, ...extra });
const forms = (term: string, aliases: string[], heardAs: string[] = []): GuardOpts['declaredForms'] => [{ term, aliases, heardAs }];
const verdict = (raw: string, pol: string, opts: GuardOpts): string => {
  const g = checkMeaningPreserved(raw, pol, opts);
  return g.ok ? 'accept' : g.reason!;
};

describe('a declared term over a sound-alike stretch is one unit', () => {
  it('closed-class words inside the term are not counted (es "solo" in FlowMic Solo)', () => {
    // Third review of 44eac5bed: 烧录 is a Chinese word beside Latin, so the
    // stretch holds no licence and is judged as main (which refuses it);
    // declaring the heard form brings it back (04 §3.3-d).
    expect(verdict('今天用 flowmic 烧录写了一天代码。', '今天用 FlowMic Solo 写了一天代码。', strict())).not.toBe('accept');
    expect(verdict('今天用 flowmic 烧录写了一天代码。', '今天用 FlowMic Solo 写了一天代码。', strict({ declaredForms: forms('FlowMic Solo', [], ['flowmic 烧录']) }))).toBe('accept');
    // A Han quantifier inside a Han term: sound-only L3 removed (2026-12-17), so judged as main (refused) unless declared.
    expect(verdict('他是泉栈工程师，前后端都写。', '他是全栈工程师，前后端都写。', strict())).toBe('closed-class-drift:全');
    expect(verdict('他是泉栈工程师，前后端都写。', '他是全栈工程师，前后端都写。', strict({ declaredForms: forms('全栈', ['泉栈']) }))).toBe('accept');
    // A Spanish session reads "solo" by lemma class: same exemption.
    // Third review: an es session has no real-word list, so every Latin word
    // counts as real and "soulo" is not in the term's spelling: no licence,
    // judged as main (which refuses). The declared heard form brings it back.
    expect(verdict('Abro Flowmic Soulo cada día.', 'Abro FlowMic Solo cada día.', strict({ language: 'es' }))).not.toBe('accept');
    expect(verdict('Abro Flowmic Soulo cada día.', 'Abro FlowMic Solo cada día.',
      strict({ language: 'es', declaredForms: forms('FlowMic Solo', [], ['flowmic soulo']) }))).toBe('accept');
  });

  it('the length allowance is the growth, once per unit (overlapping FlowMic / FlowMic Solo)', () => {
    // Narrow licence (2026-12-17): FlowMic Solo has two words, so no licence by sound
    // (only its spelling or a declared form): main's verdict, which refuses.
    expect(verdict('FlowMeet 的手机端和 FlowMeet Solo 共用一个账号。', 'FlowMic 的手机端和 FlowMic Solo 共用一个账号。', strict())).toBe('length-ratio-exceeded');
    expect(verdict('FlowMeet 的手机端和 FlowMeet Solo 共用一个账号。', 'FlowMic 的手机端和 FlowMic Solo 共用一个账号。',
      strict({ declaredForms: [...forms('FlowMic', [], ['FlowMeet'])!, ...forms('FlowMic Solo', [], ['FlowMeet Solo'])!] }))).toBe('accept');
  });

  it('the spaces the model puts around the term belong to the term', () => {
    // Sound-only L3 removed (2026-12-17): sound match without spelling/declared form falls back to main (refused).
    expect(verdict('用GripGrab搜一下这个函数在哪里被调用。', '用 ripgrep 搜一下这个函数在哪里被调用。', strict())).toBe('open-class-delta-exceeded');
    expect(verdict('用GripGrab搜一下这个函数在哪里被调用。', '用 ripgrep 搜一下这个函数在哪里被调用。',
      strict({ declaredForms: forms('ripgrep', [], ['gripgrab']) }))).toBe('accept');
    // Third review: "striped" is a real word the term's spelling does not hold,
    // so no licence, judged as main (which refuses); declared, it is back.
    expect(verdict('the striped wedgehook failed again', 'the Stripe webhook failed again', strict({ language: 'en' }))).not.toBe('accept');
    expect(verdict('the striped wedgehook failed again', 'the Stripe webhook failed again',
      strict({ language: 'en', declaredForms: [...forms('Stripe', [], ['striped'])!, ...forms('webhook', [], ['wedgehook'])!] }))).toBe('accept');
  });

  it('curly quotes are punctuation', () => {
    // Sound-only L3 removed (2026-12-17): accepted only when declared (L2), refused otherwise.
    expect(verdict('托盘菜单里加一个"磁库"的入口。', '托盘菜单里加一个“词库”的入口。', strict())).toBe('open-class-delta-exceeded');
    expect(verdict('托盘菜单里加一个"磁库"的入口。', '托盘菜单里加一个“词库”的入口。',
      strict({ declaredForms: forms('词库', ['磁库']) }))).toBe('accept');
  });

  it('a declared wrong form is a unit even when it does not sound like the term', () => {
    const raw = '证书商的证书今天到期。';
    const pol = 'Certum 的证书今天到期。';
    expect(verdict(raw, pol, strict())).toBe('closed-class-drift:term-not-sound-alike');
    expect(verdict(raw, pol, strict({ declaredForms: forms('Certum', ['证书商']) }))).toBe('accept');
    // A heard-as hint (not an ordinary word) is a unit too.
    expect(verdict(raw, pol, strict({ declaredForms: forms('Certum', [], ['证书商']) }))).toBe('accept');
  });

  it('Latin over Latin, spelled alike where the ear misses it ("ctl" read as a word)', () => {
    expect(verdict('Use cube control to check the pod.', 'Use kubectl to check the pod.', strict({ language: 'en', declaredTerms: ['kubectl'] })))
      .toBe('accept');
  });

  it('a short sentence: the replaced stretch is added back, not only the term subtracted', () => {
    // Third review: "mike" is a real word the term's spelling does not hold, so
    // no licence and the sentence is judged as main (which refuses it).
    expect(verdict('今天试了 flow mike solo。', '今天试了 FlowMic Solo。', strict())).not.toBe('accept');
    expect(verdict('今天试了 flow mike solo。', '今天试了 FlowMic Solo。', strict({ declaredForms: forms('FlowMic Solo', [], ['flow mike solo']) }))).toBe('accept');
  });
});

// A listed term gives no licence beyond its one unit (the coordinator's defect
// (b), 2026-12-16): outside a unit the verdict is the one without the list.
describe('a declared term licenses nothing outside its unit', () => {
  const en = (terms: string[], extra: Partial<GuardOpts> = {}): GuardOpts => strict({ language: 'en', declaredTerms: terms, ...extra });
  it.each([
    ['the real engine build is slow today', 'the Unreal engine build is slow today', 'Unreal'],
    ['then we descend into the stack frames', 'then we Ascend into the stack frames', 'Ascend'],
    ['the outbound rule blocks the port', 'the Inbound rule blocks the port', 'Inbound'],
  ])('a negating or opposite prefix is no repair: %s => %s', (raw, pol, term) => {
    expect(verdict(raw, pol, en([term]))).toBe('closed-class-drift:content');
    expect(verdict(raw, pol, en([term]))).toBe(verdict(raw, pol, en([])));
    // Not even as a declared wrong form.
    expect(verdict(raw, pol, en([term], { declaredForms: forms(term, [raw.split(' ')[1]!]) }))).toBe('closed-class-drift:content');
  });

  it('a term the output inserted where nothing was replaced earns no allowance', () => {
    // Accepted before only because Kubernetes was declared (its whole length
    // came off the edit and length budgets).
    const raw = 'restart the pods first';
    const pol = 'restart the Kubernetes pods first';
    expect(verdict(raw, pol, en(['Kubernetes']))).toBe('edit-distance-exceeded');
    expect(verdict(raw, pol, en(['Kubernetes']))).toBe(verdict(raw, pol, en([])));
    // ...nor the open-class count of one token: three new Han characters are three words.
    const zh = '我们下午把整个界面都重新检查了一遍，然后修了几个问题。';
    const zhPol = '我们下午把整个悬浮条界面都重新检查了一遍，然后修了几个问题。';
    expect(verdict(zh, zhPol, strict())).toBe('open-class-delta-exceeded');
  });

  it('a line break next to the term is not part of the unit', () => {
    const raw = '用 tori 打包然后发版本。';
    const pol = '用 Tauri\n打包然后发版本。';
    const hunks: UnitHunk[] = [];
    diffChars(raw, pol, (h, rawStart, polStart) => {
      hunks.push({ rawStart, rawEnd: rawStart + h.rawText.length, polStart, polEnd: polStart + h.polText.length });
    });
    const tori = forms('Tauri', ['tori']);
    expect(declaredTermUnits(raw, pol, LIST, LIST, undefined, hunks, 'zh').units).toEqual([]);
    const { units } = declaredTermUnits(raw, pol, LIST, LIST, tori, hunks, 'zh');
    expect(units.map((u) => pol.slice(u.pol[0], u.pol[1]))).toEqual([' Tauri']);
    expect(verdict(raw, pol, strict({ declaredForms: tori }))).toBe('closed-class-drift:line-break');
  });

  it('numbers inside a declared wrong form are still compared with what was said', () => {
    expect(verdict('我买了 iPhone 15 手机。', '我买了 iPhone 16 手机。', strict({ declaredTerms: ['iPhone 16'], declaredForms: forms('iPhone 16', ['iPhone 15']) })))
      .toBe('closed-class-drift:number');
  });

  it('ordinary words (card R3 list): a declared heard-as hint makes a unit even when it is an everyday word (variant C)', () => {
    // Flipped twice: R3's list made it "no unit"; the integration round
    // measured variants A/B/C and chose C (the hint is the user's statement;
    // the prompt filter keeps everyday hints away from the model instead).
    expect(isOrdinaryWord('牛奶', 'zh')).toBe(true);
    const raw = '咖啡里加点牛奶。';
    const pol = '咖啡里加点 Creem。';
    expect(verdict(raw, pol, strict())).toBe('closed-class-drift:term-not-sound-alike');
    expect(verdict(raw, pol, strict({ declaredForms: forms('Creem', [], ['牛奶']) }))).toBe('accept');
    // The payment sentence R3 saw refused: Cream is an everyday word, and a
    // capital mid-sentence reads as a name, so without the unit the name check
    // refuses it. Declared as a hint, it is the term's own wrong form.
    const pay = '这个 webhook 是 Cream 发过来的，签名要先校验。';
    const payFixed = '这个 webhook 是 Creem 发过来的，签名要先校验。';
    expect(verdict(pay, payFixed, strict({ declaredForms: forms('Creem', [], ['cream']) }))).toBe('accept');
  });

  it('an everyday word that only sounds like the term is refused, whatever its case (integration round trace)', () => {
    // Before: the list only removed the unit, and the older checks decided by
    // spelling. Lowercase "cream" passed the content check as an in-place
    // correction; capital "Cream" mid-sentence tripped the name check.
    const o = strict({ language: 'en', declaredTerms: ['Creem'] });
    expect(verdict('Add a splash of cream to my coffee.', 'Add a splash of Creem to my coffee.', o))
      .toBe('closed-class-drift:term-over-everyday-word');
    expect(verdict('We bill all our customers through Cream now.', 'We bill all our customers through Creem now.', o))
      .toBe('closed-class-drift:term-over-everyday-word');
    // Positive controls: declared as a hint it is a unit; a stretch that is not
    // an everyday word still makes one by sound.
    expect(verdict('Add a splash of cream to my coffee.', 'Add a splash of Creem to my coffee.', { ...o, declaredForms: forms('Creem', [], ['cream']) }))
      .toBe('accept');
    expect(verdict('Use cube control to check the pod.', 'Use kubectl to check the pod.', strict({ language: 'en', declaredTerms: ['kubectl'] })))
      .toBe('accept');
  });

  it('a hint the list does not know still makes a unit (奶油 is missing from the 2013 jieba ranking): the gap, narrowed', () => {
    expect(isOrdinaryWord('奶油', 'zh')).toBe(false);
    const raw = '咖啡里加点奶油。';
    const pol = '咖啡里加点 Creem。';
    expect(verdict(raw, pol, strict({ declaredForms: forms('Creem', [], ['奶油']) }))).toBe('accept');
  });
});

describe('a listed term written over the other script without sounding like it is refused', () => {
  it.each([
    ['光标停在第三行，然后按回车。', 'Cursor 停在第三行，然后按回车。'], // a translation
    ['他拿着麦克风在台上唱歌。', '他拿着 FlowMic 在台上唱歌。'],
    ['桌面端是Zuri写的，手机端是Flutter。', '桌面端是周子涵写的，手机端是 Flutter。'], // Latin heard, a listed name written
  ])('%s => %s', (raw, pol) => {
    expect(verdict(raw, pol, strict())).toBe('closed-class-drift:term-not-sound-alike');
  });

  it('also in a code editor, for the coding default list', () => {
    expect(verdict('把这个容器重启一下。', '把这个 Docker 重启一下。', strict({ declaredTerms: [], appCategory: 'coding' })))
      .toBe('closed-class-drift:term-not-sound-alike');
  });
});

describe('everything outside the unit is judged as before', () => {
  it('a negation inside the term is still counted', () => {
    expect(verdict('他买了一个布倒翁。', '他买了一个不倒翁。', strict())).toBe('closed-class-drift:不');
  });

  it('a modal next to the term is still counted (悬浮调药能 -> 悬浮条要能)', () => {
    expect(verdict('悬浮调药能拖动，位置系在本地。', '悬浮条要能拖动，位置记在本地。', strict())).toBe('closed-class-drift:要');
  });

  it('a word that is not on the list gets no unit ("Solo" alone)', () => {
    expect(verdict('这批芯片要先烧录固件，再装进外壳。', '这批芯片要先 Solo 固件，再装进外壳。', strict())).toBe('closed-class-drift:solo');
  });

  it('without a list nothing changes', () => {
    expect(verdict('今天用 flowmic 烧录写了一天代码。', '今天用 FlowMic Solo 写了一天代码。', strict({ declaredTerms: [] })))
      .toBe('closed-class-drift:solo');
  });

  it('same-script swaps that do not sound alike get no unit and no new refusal', () => {
    expect(verdict('桌面版下周要做速度化。', '桌面版下周要做产品化。', strict({ declaredTerms: ['产品化'] }))).toBe('accept');
    expect(verdict('我们不用 Stripe 了。', '我们不用 Creem 了。', strict())).toBe('closed-class-drift:content');
  });

  it('numbers are compared as before', () => {
    expect(verdict('奥利玛跑了三个模型。', 'Ollama 跑了五个模型。', strict())).toBe('closed-class-drift:number');
  });
});

// The wrong forms reach the guard in production: scenario card aliases →
// resolvePolishDep (engine/stt-factory.ts, declaredFormsOf, card R2) →
// PolishDeps.declaredForms → polishFinalText → checkMeaningPreserved. Engine
// and model are stubbed. (R2's test/heard-as-guard-input.test.ts pins each
// spread; this pins that the rule reads what arrives.)
describe('declared wrong forms are wired from the session to the guard', () => {
  const cfg: LlmConfig = { protocol: 'openai-compatible', endpoint: 'http://synthetic.invalid', model: 'synthetic', api_key: 'unused' };
  const RAW = '证书商的证书今天到期。';
  const OUT = 'Certum 的证书今天到期。';
  const model = () => async function* () {
    yield { kind: 'done' as const, full: OUT, finish_reason: 'stop', usage: { tokens_in: 10, tokens_out: 5 } };
  };
  beforeEach(() => {
    __resetPolishCacheForTest();
    for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(log, level).mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('resolvePolishDep carries them, and the polish is accepted only with them', async () => {
    const db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('termunits-secret') });
    db.users.insert({ id: 'u1', display_name: 'U', plan: 'free' });
    seedDefaultSettings(db.settings, 'u1');
    db.settings.write('u1', 'stt.polish', { enabled: true });
    db.settings.write('u1', 'llm.config', cfg);
    const quota = { ensureQuota() {}, remainingSttMs: () => Infinity, continuousCapMs: () => Infinity };
    const armed = resolvePolishDep({ settings: db.settings, quota }, 'u1', ['Certum'], 'zh-CN', undefined, false, forms('Certum', ['证书商']));
    if (!armed.armed) throw new Error('polish should be armed');
    expect(armed.deps.declaredForms).toEqual(forms('Certum', ['证书商']));
    const withForms = await polishFinalText(RAW, cfg, { ...armed.deps, streamerFor: model as never });
    expect(withForms.applied).toBe(true);
    __resetPolishCacheForTest();
    const { declaredForms: _dropped, ...without } = armed.deps;
    const refused = await polishFinalText(RAW, cfg, { ...without, streamerFor: model as never });
    expect(refused.applied).toBe(false);
  });
});

// Review of the merged branch (2026-12-16), the three findings that reach
// today's phone and desktop apps (they send no declared forms).
describe('review findings 2, 3 and 4', () => {
  const coding = (extra: Partial<GuardOpts> = {}): GuardOpts => ({ strength: 'strict', language: 'zh-CN', lineBreaks: false, appCategory: 'coding', ...extra });

  it('F2: a coding default over a stretch that sounds like it is not refused, with no list at all', () => {
    for (const [raw, pol] of [['用派森写个脚本', '用Python写个脚本'], ['把结果存成杰森', '把结果存成JSON'], ['代码在吉特哈布上', '代码在GitHub上'],
      ['让克劳德帮我看看这个报错', '让Claude帮我看看这个报错'], ['新项目用斯威夫特写', '新项目用Swift写']]) {
      expect({ pol, v: verdict(raw!, pol!, coding()) }).toEqual({ pol, v: 'accept' });
    }
    // A translation onto a coding default stays refused.
    expect(verdict('光标停在第三行', 'Cursor停在第三行', coding())).toBe('closed-class-drift:term-not-sound-alike');
  });

  it('F3: a clause deleted beside a term is a deletion; the term covers only what sounds like it', () => {
    const k8s = strict({ declaredTerms: ['Kubernetes'] });
    expect(verdict('部署到库伯耐提斯然后重启网关服务', '部署到Kubernetes', k8s)).not.toBe('accept');
    expect(verdict('先部署到库伯耐提斯然后重启网关服务再通知大家', '先部署到Kubernetes再通知大家', k8s)).not.toBe('accept');
    expect(verdict('部署到库伯耐提斯然后重启网关服务', '部署到Kubernetes然后重启网关服务', k8s)).toBe('accept');
  });

  it('F4: small spoken numbers are read as digits; the value must still match', () => {
    expect(verdict('我刚换了爱疯十六', '我刚换了iPhone 16', strict({ declaredTerms: ['iPhone 16'] }))).toBe('accept');
    expect(verdict('系统升级到温斗斯十一', '系统升级到Windows 11', strict({ declaredTerms: ['Windows 11'] }))).toBe('accept');
    expect(verdict('We upgraded to note twenty two.', 'We upgraded to Node 22.', strict({ language: 'en', declaredTerms: ['Node 22'] }))).toBe('accept');
    expect(verdict('我刚换了爱疯十六', '我刚换了iPhone 15', strict({ declaredTerms: ['iPhone 15'] }))).not.toBe('accept');
    // Fourth review, full proof: a term holding a number gets no licence by ear
    // (爱疯 is not the spelling iphone), so no unit: these verdicts are main's.
    const raw = '我刚换了爱疯十六';
    const pol = '我刚换了iPhone 16';
    const hunks: UnitHunk[] = [];
    diffChars(raw, pol, (h, rawStart, polStart) => {
      hunks.push({ rawStart, rawEnd: rawStart + h.rawText.length, polStart, polEnd: polStart + h.polText.length });
    });
    const tu = declaredTermUnits(raw, pol, ['iPhone 16'], ['iPhone 16'], undefined, hunks, 'zh');
    expect({ units: tu.units.map((u) => raw.slice(u.raw[0], u.raw[1])), noOpinion: tu.noOpinion === true }).toEqual({ units: [], noOpinion: true });
  });

  it('F4: what the ear cannot read gets the decision main made (Hangul, a particle written onto the term)', () => {
    const cc = strict({ language: 'ko', declaredTerms: ['Claude Code'] });
    expect(verdict('클로드 코드로 고쳐 줘', 'Claude Code로 고쳐 줘', cc)).toBe('accept');
    // No term at all, the same edit is too large at strict: main's allowance is what passes it.
    expect(verdict('클로드 코드로 고쳐 줘', 'Claude Code로 고쳐 줘', strict({ language: 'ko', declaredTerms: [] }))).not.toBe('accept');
  });

  it('a sentence on the list makes no unit (vt-en-117)', () => {
    const t = 'Send the invoice to Hanna today.';
    expect(verdict('Send the invoice to Anna today.', t, strict({ language: 'en', declaredTerms: [t] }))).not.toBe('accept');
  });
});
