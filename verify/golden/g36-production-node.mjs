// G36 — the BUILT relay, on the Node that production runs, settles what people do:
// a recording that ends with the key, one that the relay ends because the minutes are
// used up, one with a recording id, one on the replica, one website trial and one
// translation. Every figure is read back from the database file.
//
// WHY. Relay 0.5.11 went live on 2026-12-24 and was taken back after 100 seconds. One new
// statement could not run on the Node 22.11.0 of the production relays: the ordinary
// recording lost its usage row, the recording that ran out of minutes ended the whole relay.
// Unit tests, golden cases and the review had all run on Node 22.22.3, where it works.
//
// REVERSE CONTROL (2026-12-24, the built relay of 0.5.11, 66c89efac): red at section 1
// ("finish error", ERR_SQLITE_ERROR). With the check of section 1 taken out it is red at
// section 2: "the writer relay ended itself", fatal: unhandledRejection. The repaired tree
// is green. The ending of section 2 has a unit test of its own, with a meter that throws:
// apps/server-core/test/hold-released-when-charge-fails.test.ts.
//
// No vendor and no LAN: the speech engine, the model and Turnstile are local stand-ins.

import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { openServerDb } from './server-db.mjs';
import { answeringPool, ANSWERED_TEXT } from './stt-answering-engine.mjs';
import { startSiteverifyStub } from './g26-site-demo-fixtures.mjs';
import { startLlmStub, LLM_TOKENS_IN, LLM_TOKENS_OUT } from './g30-payer-matrix-fixtures.mjs';
import { productionNode, productionNodeApplies, PRODUCTION_NODE_VERSION } from './production-node.mjs';
import {
  startSaasServer, connect, ack, recordAll, saasJwt, waitUntil,
  mailFileDir, mailFileEnv, verifyRegisteredEmail, PASS, FAIL, SKIP,
} from './harness.mjs';

const START = {
  sample_rate: 16_000, channels: 1, encoding: 'pcm_s16le',
  mode: 'realtime', delivery: 'inject', source_lang: 'en',
};
const PLAN_MINUTES = 20;
const SITE = 'http://localhost:5173';
/** Lines that mean a statement or a charge failed, whatever the person saw. */
const BAD = /fatal:|ERR_SQLITE|errcode|usage NOT recorded|finish error|no such (table|column)|pull FAILED/;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Say [ms] of sound; let go, or go on until the relay ends the recording itself. */
async function say(phone, ms, { more = {}, untilEnded = false } = {}) {
  const rec = recordAll(phone);
  const started = await ack(phone, 'audio:start', { ...START, ...more });
  if (started?.error) throw new Error(`audio:start refused: ${JSON.stringify(started)}`);
  const has = (event) => rec.frames.some((f) => f.event === event);
  const pcm = Buffer.alloc(3_200).toString('base64');
  for (let seq = 0; untilEnded ? !has('audio:auto-stopped') && seq < 100 : seq * 100 < ms; seq += 1) {
    phone.emit('audio:chunk', { seq, data_b64: pcm, ts_ms: seq * 100 });
    await sleep(100);
  }
  if (untilEnded && !has('audio:auto-stopped')) throw new Error('the relay never ended a recording that had no minutes left');
  if (!untilEnded) phone.emit('audio:stop', {});
  const text = () => rec.frames.find((f) => f.event === 'stt:final' && f.args[0]?.is_segment !== true);
  await waitUntil(() => text() !== undefined, 'the text of a recording never came');
  if (!text().args[0].text.toLowerCase().includes(ANSWERED_TEXT.split(' ')[0])) throw new Error(`the text was ${JSON.stringify(text().args[0].text)}`);
  await sleep(200); // the charge is written after the text
}

export const G36 = {
  id: 'G36',
  name: `the built relay settles recordings, a trial, a translation and a replica on production's Node ${PRODUCTION_NODE_VERSION}`,
  requires: ['apps/server-core/src/db/repos/usage.repo.ts', 'apps/server-core/src/node/replica-puller.ts'],
  async fn() {
    if (!productionNodeApplies()) return SKIP('the production Node is a linux-x64 build');
    try { await productionNode(); } catch (e) {
      return FAIL(`no production Node (${e.message}). Set FLOWMIC_PRODUCTION_NODE to a ${PRODUCTION_NODE_VERSION} binary`);
    }
    const dir = mkdtempSync(path.join(tmpdir(), 'flowmic-g36-'));
    const mailDir = mailFileDir();
    const turnstile = await startSiteverifyStub();
    const llm = await startLlmStub();
    const relays = [];
    const sockets = [];
    let db;
    const start = async (name, env) => {
      const r = await startSaasServer(env);
      const it = { ...r, name, url: `http://127.0.0.1:${r.port}`, log: '', stopping: false, died: false };
      r.child.stderr.on('data', (d) => { it.log += d; });
      r.child.stdout.on('data', (d) => { it.log += d; });
      r.child.on('exit', () => { it.died = !it.stopping; });
      relays.push(it);
      return it;
    };
    const stop = (it) => new Promise((r) => { it.stopping = true; it.child.once('exit', r); it.child.kill(); });
    const plug = async (url, auth) => { const s = await connect(url, auth); sockets.push(s); return s; };
    const healthy = (what) => {
      for (const r of relays) {
        if (r.died) return `${what}: the ${r.name} relay ended itself: ${r.log.split('\n').filter((l) => BAD.test(l)).slice(-2).join(' | ').slice(0, 500)}`;
        const bad = r.log.split('\n').find((l) => BAD.test(l));
        if (bad) return `${what}: the ${r.name} relay logged: ${bad.slice(0, 400)}`;
      }
      return null;
    };
    const node = {
      FLOWMIC_NODE_SHARED_SECRET: 'g36-node-secret-32-bytes-minimum-xxx',
      FLOWMIC_WEB_ANON_ENABLED: '1',
      FLOWMIC_TURNSTILE_SECRET: 'g36-secret',
      FLOWMIC_TURNSTILE_VERIFY_URL: `http://127.0.0.1:${turnstile.port}/siteverify`,
      FLOWMIC_TRIAL_IP_SALT: 'g36-salt',
      FLOWMIC_STT_POOL: answeringPool('g36'),
      FLOWMIC_USAGE_EVENTS_ENABLED: '1',
      FLOWMIC_PLAN_LIMITS: JSON.stringify({ free: { stt_minutes: PLAN_MINUTES } }),
      FLOWMIC_MANAGED_LLM_ENABLED: '1',
      FLOWMIC_MANAGED_LLM_PROTOCOL: 'openai-compatible',
      FLOWMIC_MANAGED_LLM_ENDPOINT: `http://127.0.0.1:${llm.port}/v1`,
      FLOWMIC_MANAGED_LLM_MODEL: 'g36',
      FLOWMIC_MANAGED_LLM_API_KEY: 'g36',
      ...mailFileEnv(mailDir),
    };
    const writerEnv = { ...node, FLOWMIC_DB_PATH: path.join(dir, 'writer.sqlite'), FLOWMIC_NODE_ROLE: 'writer', FLOWMIC_NODE_ID: 'g36-writer' };
    try {
      // The relay reads the id of the account that pays for the trial when it starts.
      const first = await start('first', writerEnv);
      db = openServerDb(writerEnv.FLOWMIC_DB_PATH);
      const account = async (email) => {
        const jwt = await saasJwt(first.url, email);
        await verifyRegisteredEmail(first.url, jwt, mailDir, email);
        return { jwt, id: db.prepare('SELECT id FROM users WHERE email=?').get(email).id };
      };
      const [demo, user] = [await account('g36-demo@flowmic.test'), await account('g36-user@flowmic.test')];
      await stop(first);
      const writer = await start('writer', { ...writerEnv, FLOWMIC_DEMO_PAYER_USER_ID: demo.id });

      const used = (id) => {
        const r = db.prepare('SELECT SUM(stt_minutes)*60000 ms, SUM(llm_tokens_in) tin, SUM(llm_tokens_out) tout FROM usage_records WHERE user_id=?').get(id);
        return { ms: Math.round(r.ms ?? 0), tin: r.tin ?? 0, tout: r.tout ?? 0 };
      };
      const rows = (id) => db.prepare("SELECT COUNT(*) n FROM usage_events WHERE user_id=? AND kind='stt' AND outcome='ok'").get(id).n;
      const pairUp = async (who, name) => {
        const pc = await plug(writer.url, { jwt: who.jwt });
        const reg = await ack(pc, 'pc:register', { device_name: name, client_instance_id: `inst-g36-${name}-0123456789` });
        const phone = await plug(writer.url);
        const pair = await ack(phone, 'mobile:pair', { short_code: reg.short_code, pcid: reg.pcid, device_uid: `mu-g36-${name}` });
        if (pair.error) throw new Error(`mobile:pair refused: ${JSON.stringify(pair)}`);
        return { pc, phone, reg, pair };
      };
      let bad;

      // ── 1 · a recording that ends with the key
      const desk = await pairUp(user, 'desk');
      await say(desk.phone, 1_000);
      if ((bad = healthy('an ordinary recording'))) return FAIL(bad);
      if (used(user.id).ms !== 1_000 || rows(user.id) !== 1) return FAIL(`1 s of speech left ${JSON.stringify(used(user.id))} and ${rows(user.id)} usage row(s)`);
      // With a recording id the charge is one transaction: a failure takes all of it back.
      await say(desk.phone, 1_000, { more: { recording_id: 'g36-rec', attempt_id: 'g36-att', attempt_kind: 'live', range_start_sample: 0 } });
      if ((bad = healthy('a recording with an id'))) return FAIL(bad);
      if (used(user.id).ms !== 2_000 || rows(user.id) !== 2) return FAIL(`the recording with an id left ${JSON.stringify(used(user.id))} and ${rows(user.id)} usage row(s)`);

      // ── 2 · a recording that the relay ends: the minutes are used up
      const setUsed = (ms) => db.prepare('UPDATE usage_records SET stt_minutes=? WHERE user_id=?').run(ms / 60_000, user.id);
      const full = PLAN_MINUTES * 60_000;
      setUsed(full - 1_500);
      await say(desk.phone, 0, { untilEnded: true });
      if ((bad = healthy('a recording that ran out of minutes'))) return FAIL(bad);
      if (used(user.id).ms !== full) return FAIL(`the recording that ran out left ${used(user.id).ms} ms, not ${full}`);
      desk.phone.emit('audio:stop', {}); // the person lets go
      await sleep(300);
      setUsed(2_000);

      // ── 3 · a translation
      const before = used(user.id);
      const heard = recordAll(desk.phone);
      desk.phone.emit('compose:start', { task: 'translate', target_lang: 'zh', source_lang: 'en', source_text: 'the quarterly report is due on Friday morning', request_id: 'g36-c' });
      await waitUntil(() => heard.frames.some((f) => f.event === 'compose:done' || f.event === 'compose:error'), 'the translation never came');
      if (!heard.frames.some((f) => f.event === 'compose:done')) return FAIL(`the translation failed: ${JSON.stringify(heard.frames.at(-1))}`);
      if ((bad = healthy('a translation'))) return FAIL(bad);
      if (used(user.id).tin - before.tin !== LLM_TOKENS_IN || used(user.id).tout - before.tout !== LLM_TOKENS_OUT) return FAIL(`the translation moved ${JSON.stringify(before)} to ${JSON.stringify(used(user.id))}`);

      // ── 4 · a website trial: the visitor's own seconds, the paying account, the day of the site
      const post = async (p, body, headers = {}) => {
        const res = await fetch(`${writer.url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: SITE, ...headers }, body: JSON.stringify(body) });
        if (res.status !== 200) throw new Error(`${p} answered ${res.status}`);
        return res.json();
      };
      const anon = await post('/api/web/anon', { turnstile: 'ok', device_uid: 'wb-36aaaaaaaaaaaaaa' });
      const room = await post('/api/web/rooms', { auth: { kind: 'anon_token' } }, { authorization: `Bearer ${anon.anon_token}` });
      const page = await plug(writer.url, { token: room.room_token });
      const joined = await ack(page, 'pc:reconnect', { token: room.room_token });
      if (joined.error) return FAIL(`the trial page was refused: ${JSON.stringify(joined)}`);
      const visitor = await plug(writer.url);
      const vp = await ack(visitor, 'mobile:pair', { short_code: room.code, pcid: room.pcid, client: 'web', device_uid: 'wb-36bbbbbbbbbbbbbb', mobile_name: 'g36' });
      if (vp.error) return FAIL(`the trial phone was refused: ${JSON.stringify(vp)}`);
      const visitorId = db.prepare('SELECT trial_user_id id FROM mobile_pairings WHERE id=?').get(vp.pairing_id).id;
      await say(visitor, 1_000);
      if ((bad = healthy('a website trial'))) return FAIL(bad);
      const day = db.prepare('SELECT COALESCE(SUM(ms),0) ms FROM trial_speech_days').get().ms;
      if (used(visitorId).ms !== 1_000 || used(demo.id).ms !== 1_000 || day !== 1_000) return FAIL(`1 s of trial speech left ${used(visitorId).ms} ms on the visitor, ${used(demo.id).ms} on the paying account, ${day} on the day`);

      // ── 5 · a replica pulls the database, serves the same phone and hands the charge back
      const copy = path.join(dir, 'replica.sqlite');
      const replica = await start('replica', {
        ...node, FLOWMIC_DB_PATH: copy, FLOWMIC_DEMO_PAYER_USER_ID: demo.id,
        FLOWMIC_NODE_ROLE: 'replica', FLOWMIC_NODE_ID: 'g36-replica', FLOWMIC_NODE_WRITER_URL: writer.url, FLOWMIC_NODE_OUTBOX_PATH: path.join(dir, 'outbox'),
      });
      const rdb = openServerDb(copy);
      try {
        await waitUntil(() => rdb.prepare('SELECT COUNT(*) n FROM users WHERE id=?').get(user.id).n === 1, 'the replica never got the accounts');
        const pulled = rdb.prepare('SELECT COALESCE(SUM(ms),0) ms FROM trial_speech_days').get().ms;
        if (pulled !== day) return FAIL(`the replica has ${pulled} ms of trial speech, the writer ${day}`);
      } finally { rdb.close(); }
      desk.pc.disconnect(); desk.phone.disconnect();
      const pc2 = await plug(replica.url);
      const back = await ack(pc2, 'pc:reconnect', { token: desk.reg.token });
      const phone2 = await plug(replica.url);
      const again = await ack(phone2, 'mobile:reconnect', { token: desk.pair.mobile_token, device_uid: 'mu-g36-desk' });
      if (back.error || again.error) return FAIL(`the replica refused the pair: ${JSON.stringify(back.error ?? again.error)}`);
      await say(phone2, 1_000);
      await waitUntil(() => used(user.id).ms === 3_000, 'the recording made on the replica never reached the writer');
      if ((bad = healthy('a recording on the replica'))) return FAIL(bad);

      const live = relays.filter((r) => !r.stopping);
      await Promise.all(live.map(stop));
      return PASS(`${PRODUCTION_NODE_VERSION}: 2 recordings by key, 1 that ran out of minutes, 1 on the replica, 1 trial, 1 translation, every figure right, nothing failed in the log`);
    } finally {
      for (const s of sockets) s.disconnect();
      for (const r of relays) { r.stopping = true; try { r.child.kill('SIGKILL'); } catch { /* gone */ } }
      try { db?.close(); } catch { /* closed */ }
      turnstile.srv?.close?.(); llm.srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
};
