// NR-435: a polish may not lose the 额 of 金额, 额度, 余额 (04 §3.3-d, 2026-12-28).
// The check used to read every 额 as a hesitation and let 发票金额 become 发票金.
//
// REVERSE CONTROL (npx vitest run test/stt-polish-guard-amount.test.ts): drop
// the dropsAmountCharacter call from checkMeaningPreserved ⇒ every refusal
// goes red and the accepted rows stay green.
import { describe, expect, it } from 'vitest';
import { checkMeaningPreserved } from '../src/stt/stt-polish-guard';

describe('NR-435: 额 inside a word', () => {
  const at = (raw: string, pol: string) => checkMeaningPreserved(raw, pol, { strength: 'smooth', language: 'zh-CN' });
  it.each([['发票金额是多少', '发票金是多少'], ['这个额度不够', '这个度不够'], ['餘額還有一百', '餘還有一百'], ['发票金额和退款金额', '发票金额和退款金'],
    // On no word list, so named one by one.
    ['免赔额是多少', '免赔是多少'], ['这个月的交易额是多少', '这个月的交易是多少'], ['保额是多少', '保是多少'], ['面额是一百', '面是一百']])(
    'refuses %s => %s', (raw, pol) => { expect(at(raw, pol)).toMatchObject({ ok: false, reason: 'closed-class-drift:amount' }); });
  it.each([['额，我觉得可以', '我觉得可以'], ['我额觉得可以', '我觉得可以'], ['金额金额是多少', '金额是多少'], ['名额啊名额没了', '名额没了'], ['这个额梨不错', '这个鄂梨不错'], ['发票金额是多少', '发票金额是多少？']])(
    'accepts %s => %s', (raw, pol) => { expect(at(raw, pol).ok).toBe(true); });
});
