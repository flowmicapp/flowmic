// 04 §3.3-e — the polish_when sound check (src/stt/polish-need-ear.ts), with the
// real phonetic module and the real everyday-word list. Each must-trigger case
// sits beside an ordinary sentence that must not, so an ear that went deaf and
// an ear that fires on everything both go red.
//
// REVERSE CONTROLS (2026-12-16, `npx vitest run test/polish-need-ear.test.ts`):
//   ① the everyday-piece rule removed (`rare` forced true) ⇒ 「ordinary speech」 red;
//   ② the kept-character rule removed ⇒ 「ordinary speech」 red;
// restored ⇒ green.

import { describe, expect, it } from 'vitest';
import { buildNeedEar, maxDistance } from '../src/stt/polish-need-ear';
import { fastestOf } from './helpers/timing';

const VOCAB = ['Ollama', 'Qwen', 'Solo', 'Tauri', 'Cursor', 'cargo', 'signtool', 'Gemini', 'Soniox', 'Opus', 'sidecar', 'rebase',
  '轻记录', '词库', '产品化', '黄条', '中继', '胶囊', '落字', '托盘', '长录音'].map((canonical) => ({ canonical }));
const ear = buildNeedEar(VOCAB);

describe('polish-need ear', () => {
  it.each([
    ['奥利门在本地跑模型。', 'Ollama heard as 奥利门 (R5 p32)'],
    ['我在用烧录写代码。', 'Solo heard as 烧录'],
    ['陶瑞的窗口有问题。', 'Tauri heard as 陶瑞'],
    ['科瑟停在第三行。', 'Cursor heard as 科瑟'],
    ['打开清记录看看。', '轻记录 heard as 清记录'],
    ['把磁库导出来。', '词库 heard as 磁库'],
  ])('hears %s (%s)', (line) => {
    expect(ear(line)).toBe(true);
  });

  it.each([
    '你帮我看一下这个文件，然后发给我。', // 看 ~ Qwen: one syllable
    '我明天下午三点去开会。', // 开会 ~ cargo, 三点 ~ signtool: everyday words
    '这个问题一直没有解决，我们一定要尽快处理一下。', // 我们一 ~ Gemini cuts 一定
    '你把这些资料一个一个检查一遍。', // 你把这 ~ rebase
    '他给我发了一个红包，说是新年快乐。', // 新年 ~ 胶囊: no character kept
    '用 kubectl 看一下这个 pod 为什么一直重启。', // 重启 ~ 中继
    '超市里的黄桃罐头打折了。', // 黄桃 ~ 黄条: an everyday word
  ])('ordinary speech: %s', (line) => {
    expect(ear(line)).toBe(false);
  });

  it('known miss, stated: 落子 is an everyday word the list lacks, so it is heard as 落字', () => {
    expect(ear('下棋的时候要落子无悔。')).toBe(true);
  });

  it('the shorter the term in sound, the closer the match must be', () => {
    expect(maxDistance(2.5)).toBe(0);
    expect(maxDistance(3)).toBeLessThan(maxDistance(3.5));
    expect(maxDistance(3.5)).toBeGreaterThanOrEqual(0.22); // 奥利门 / Ollama
    expect(maxDistance(10)).toBe(0.25);
  });

  it('no terms, or only terms it cannot read: never hears anything', () => {
    expect(buildNeedEar([])('奥利门在本地跑模型。')).toBe(false);
    expect(buildNeedEar([{ canonical: '  ' }])('奥利门在本地跑模型。')).toBe(false);
  });

  it('bounds 2,000-char Han checks with 100 Latin and 100 Han terms under 50 ms', async () => {
    const alpha = 'abcdefghijklmnopqrstuvwxyz';
    const latin100 = Array.from({ length: 100 }, (_, i) => ({
      canonical: `Qxzw${alpha[i % 26]}${alpha[(i * 7) % 26]}vjk`,
    }));
    const han100 = Array.from({ length: 100 }, (_, i) => ({
      canonical: String.fromCharCode(0x5200 + i * 3, 0x5200 + i * 3 + 1, 0x5200 + i * 3 + 2),
    }));
    const han2000 = '珀砾梵璀璨琥，'.repeat(285).slice(0, 2000);
    const earLatin = buildNeedEar(latin100);
    const earHan = buildNeedEar(han100);

    const minLatin = await fastestOf(50, () => {
      const t0 = performance.now();
      const hit = earLatin(han2000);
      const dt = performance.now() - t0;
      expect(hit).toBe(false);
      return dt;
    });
    expect(minLatin).toBeLessThan(50);

    const minHan = await fastestOf(50, () => {
      const t1 = performance.now();
      const hit = earHan(han2000);
      const dt = performance.now() - t1;
      expect(hit).toBe(false);
      return dt;
    });
    expect(minHan).toBeLessThan(50);

    // Cross-script W~F still matches Vercel heard as 维塞尔 cleanly.
    expect(buildNeedEar([{ canonical: 'Vercel' }])('我在用维塞尔部署。')).toBe(true);
  }, 120_000);

  it('matches polyphonic Han term 儿巴 when input contains 兒巴', () => {
    expect(buildNeedEar([{ canonical: '儿巴' }])('兒巴')).toBe(true);
  });
});
