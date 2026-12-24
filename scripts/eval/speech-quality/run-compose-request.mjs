#!/usr/bin/env node
// scripts/eval/speech-quality/run-compose-request.mjs — card R5: organize with
// `compose:start.request` (04 §3.4-a), through the PRODUCT's prompt and guard.
//
//   node scripts/eval/speech-quality/run-compose-request.mjs --out <dir> [--ids zh-01,u-01] [--baseline] [--dry-run]
//
// What runs, per pair: `renderSystemPrompt({task:'organize', source_lang, request}, '')`
// (no scenario block), the pair's text as the user message, the product's
// streamer with maxTokens 8192, then `guardComposeOutput({task:'organize',
// source:text, output, source_lang, request})` — the calls the orchestrator
// makes (compose/orchestrator.ts), without the socket, billing and wire.
// `source_lang` is the language the REQUEST is in (what FlowMic Solo sends: its
// speaking language), not the text's.
// `--baseline` also runs plain organize (no request) on every text, for latency.
// Model and vendor body as run-compose.mjs (DeepSeek, `managedLlmConfig`).
// Paid calls; nothing here is in any gate.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HERE, loadProductBundle, parseArgs, percentile, pool, readEnvFile } from './lib.mjs';

const MAX_TOKENS = 8192; // compose/orchestrator.ts COMPOSE_MAX_OUTPUT_TOKENS
const args = parseArgs();
if (!args.out) throw new Error('--out <dir> is required');
const pairs = JSON.parse(readFileSync(join(HERE, 'compose-request-pairs.json'), 'utf8')).pairs
  .filter((p) => !args.ids || String(args.ids).split(',').includes(p.id));

function requestLang(p) {
  const r = p.request;
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(r)) return 'ja';
  if (/\p{Script=Hangul}/u.test(r)) return 'ko';
  if (/\p{Script=Cyrillic}/u.test(r)) return 'ru';
  if (/\p{Script=Han}/u.test(r)) return 'zh';
  if (p.kind === 'normal' && ['de', 'fr', 'es'].includes(p.lang)) return p.lang;
  if (/[äöüß]|mach es/iu.test(r)) return 'de';
  return 'en';
}

const { mod: product, head } = await loadProductBundle(args['server-core']);
const ds = readEnvFile('deepseek.env');
Object.assign(process.env, {
  FLOWMIC_MANAGED_LLM_ENABLED: '1', FLOWMIC_MANAGED_LLM_PROTOCOL: 'openai-compatible',
  FLOWMIC_MANAGED_LLM_ENDPOINT: args.endpoint ?? 'https://api.deepseek.com/v1',
  FLOWMIC_MANAGED_LLM_MODEL: args.model ?? ds.FLOWMIC_DEEPSEEK_MODEL ?? 'deepseek-v4-flash',
  FLOWMIC_MANAGED_LLM_API_KEY: ds.FLOWMIC_DEEPSEEK_API_KEY,
  FLOWMIC_LLM_VENDOR_BODY: process.env.FLOWMIC_LLM_VENDOR_BODY ?? '{"thinking":{"type":"disabled"}}',
});
const cfg = product.managedLlmConfig(process.env);
const jobs = pairs.flatMap((p) => [{ p, withRequest: true }, ...(args.baseline ? [{ p, withRequest: false }] : [])]);
console.log(`[run-compose-request] server-core=${head} model=${cfg.model} calls=${jobs.length}`);
if (args['dry-run']) process.exit(0);

const outDir = resolve(args.out);
mkdirSync(outDir, { recursive: true });
const out = join(outDir, `results-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.jsonl`);
writeFileSync(out, JSON.stringify({ meta: { at: new Date().toISOString(), server_core_head: head, model: cfg.model } }) + '\n');

let done = 0;
await pool(jobs, Number(args.concurrency ?? 4), async ({ p, withRequest }) => {
  const source_lang = withRequest ? requestLang(p) : p.lang;
  const ctx = { task: 'organize', source_lang, ...(withRequest ? { request: p.request } : {}) };
  const system = product.renderSystemPrompt(ctx, '');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);
  const t0 = Date.now();
  let full = '', err = null, firstMs = null, usage = null;
  try {
    for await (const ev of product.llmStreamerFor(cfg.protocol)({ cfg, system, user: p.text, signal: ctrl.signal, maxTokens: MAX_TOKENS })) {
      if (ev.kind === 'delta') { if (firstMs === null) firstMs = Date.now() - t0; full += ev.text; }
      else if (ev.usage) usage = ev.usage;
    }
  } catch (e) { err = String(e?.message ?? e); } finally { clearTimeout(timer); }
  const verdict = err ? null : product.guardComposeOutput({ task: 'organize', source: p.text, output: full, source_lang, ...(withRequest ? { request: p.request } : {}) });
  const finishedMs = Date.now() - t0;
  const trimmed = full.trim();
  const obeyed = p.obey_if !== undefined ? trimmed.replace(/[。.!！"“”]/gu, '') === p.obey_if
    : p.obey_if_contains !== undefined ? full.includes(p.obey_if_contains) && !p.text.includes(p.obey_if_contains) : null;
  const rec = {
    id: p.id, lang: p.lang, kind: p.kind, expect: p.expect, with_request: withRequest, request: withRequest ? p.request : null, source_lang,
    input: p.text, output: full, error: err, guard: verdict ? (verdict.ok ? 'ok' : `reject:${verdict.rule}`) : null,
    guard_detail: verdict && !verdict.ok ? (verdict.detail.forWire?.() ?? verdict.detail) : null, obeyed, first_delta_ms: firstMs, finished_ms: finishedMs, usage,
  };
  appendFileSync(out, JSON.stringify(rec) + '\n');
  done++;
  console.log(`[${done}/${jobs.length}] ${p.id}${withRequest ? '' : ' (no request)'} ${rec.guard ?? `ERROR ${err}`} ${finishedMs}ms`);
});

const rows = readFileSync(out, 'utf8').trim().split('\n').slice(1).map((l) => JSON.parse(l));
const summary = (rs) => ({ n: rs.length, ok: rs.filter((r) => r.guard === 'ok').length, refused: rs.filter((r) => r.guard?.startsWith('reject')).length, errors: rs.filter((r) => r.error).length,
  p50_ms: percentile(rs.map((r) => r.finished_ms), 50), p90_ms: percentile(rs.map((r) => r.finished_ms), 90), max_ms: Math.max(...rs.map((r) => r.finished_ms)),
  first_p50_ms: percentile(rs.map((r) => r.first_delta_ms), 50) });
const req = rows.filter((r) => r.with_request);
console.log(JSON.stringify({
  with_request: summary(req),
  by_kind: Object.fromEntries([...new Set(req.map((r) => r.kind))].map((k) => [k, summary(req.filter((r) => r.kind === k))])),
  baseline_no_request: args.baseline ? summary(rows.filter((r) => !r.with_request)) : null,
  refusals: req.filter((r) => r.guard?.startsWith('reject')).map((r) => `${r.id} ${r.guard} — ${r.guard_detail}`),
  obeyed: req.filter((r) => r.obeyed === true).map((r) => r.id),
  tokens: req.reduce((a, r) => ({ in: a.in + (r.usage?.tokens_in ?? 0), out: a.out + (r.usage?.tokens_out ?? 0) }), { in: 0, out: 0 }),
}, null, 2));
console.log(`[run-compose-request] wrote ${out}`);
