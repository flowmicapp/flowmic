// verify/golden/harness.mjs — the ONE set of wire helpers every golden path uses.
//
// Split out of run-golden.mjs on 2026-07-31 (card G) for a boring reason with a
// sharp edge: run-golden.mjs stood at 797 of its 800-line cap (verify/lint/
// file-size.mjs, SRC_MAX), so the only two ways to add a path were (a) this
// split, or (b) a second copy of `connect` / `ack` / `once` inside the new file.
// (b) is this repo's #1 bug shape aimed at its own harness — two answers to
// "how to connect", and the copy nobody updates is always the one running when it
// matters. So: one definition, here, imported by both.
//
// Nothing below changed behaviour in the move. `recordAll` is the one addition
// and it is new code, not a moved helper (see its own comment for why a golden
// path needed something `neverWithin` cannot express).

import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cloudRelayNode } from './production-node.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');
export const SERVER_CORE = path.join(ROOT, 'apps', 'server-core');
export const SERVER_DIST = path.join(SERVER_CORE, 'dist', 'index.js');

// socket.io-client resolves inside server-core (it is a devDependency there).
const scRequire = createRequire(path.join(SERVER_CORE, 'package.json'));
const { io: ioClient } = scRequire('socket.io-client');

// ── LAN engine reference endpoints (06 §7 presets; owner-network only) ──
export const LAN = {
  funasr: { host: '100.64.7.68', port: 10095, label: 'funasr (preset lan-funasr-ws)' },
  vllm: { host: '100.64.7.179', port: 8000, label: 'vLLM (preset lan-vllm-qwen35)' },
};

export function reachable({ host, port }, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const s = netConnect({ host, port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(timeoutMs);
    s.once('connect', () => done(null));
    s.once('timeout', () => done('timeout'));
    s.once('error', (e) => done(e.code || e.message));
  });
}

// ── product deadlines, READ FROM THE PRODUCT'S OWN SOURCE ───────────────────
//
// Why this exists (2026-08-07). G2/G3/G10 each waited a hard-coded 2500ms for
// the terminal frame an unreachable engine produces, and CI (GitHub
// windows-latest, where NO LAN engine is reachable) reported all three as
// "silent failure" — G2 "drew NEITHER compose:done nor compose:error", G3
// "no terminal frame at all", G10 "the MOBILE was told nothing".
//
// Measured on dev-pc-a against an endpoint that ACCEPTS the TCP
// connection and then never answers (loopback, so this machine's TUN proxy is
// out of the picture), the server is not silent at all. It answers, on time, by
// its OWN clock:
//   compose:start → compose:error{LLM_TIMEOUT}      at 30_011ms  (cap 30_000)
//   audio:start   → stt:error{STT_NETWORK_DROP}     at  5_007ms  (cap  5_000)
// The window was simply shorter than the deadline the product promises — for
// G10, literally HALF of it (2500 vs 5000). Nothing was being swallowed; the
// test had stopped listening before the product had promised to speak.
//
// 🔴 So the number is no longer written here. It is READ from the constant the
// product actually obeys, and a re-tune or a rename moves the golden window with
// it. A literal copied into this file would be a second answer to "how long counts as a timeout",
// and the copy nobody updates is always the one running when it matters — this
// file's own header says exactly that about `connect`/`ack`/`once`.
//
// A miss THROWS. It must never fall back to a default: a golden window that
// quietly reverted to some safe-looking number is the same silent failure this
// helper exists to stop measuring wrong.
export function productDeadlineMs(relFile, name) {
  const abs = path.join(SERVER_CORE, relFile);
  const src = readFileSync(abs, 'utf8');
  // `30_000` and `5_000` both appear with numeric separators in the product.
  // The trailing `;` is load-bearing: without it, a constant later rewritten as
  // an expression (`= 30_000 * 2;`) would match its FIRST literal and hand back a
  // silently-too-short window — this defect, returning by the same door, in the
  // one helper that exists to close it. Anchored, that case throws instead.
  const m = new RegExp(`export const ${name}\\s*(?::\\s*number\\s*)?=\\s*([0-9_]+)\\s*;`).exec(src);
  if (!m) throw new Error(`harness: ${name} not found in ${relFile} — the golden window has lost its source of truth`);
  const ms = Number(m[1].replace(/_/g, ''));
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`harness: ${name} in ${relFile} parsed as '${m[1]}'`);
  return ms;
}

// Slack on top of the product's own deadline: socket delivery + timer
// scheduling, nothing more. Deliberately small — it is a margin on a measured
// bound, not a second budget. Measured overshoot above was 11ms and 7ms.
export const TERMINAL_FRAME_GRACE_MS = 2_000;

/** How long a golden path may wait for a terminal frame whose deadline the
 *  product declares in `relFile`'s `name`. Costs nothing on the happy path: the
 *  races below settle the moment the frame lands. */
export function terminalFrameWindowMs(relFile, name) {
  return productDeadlineMs(relFile, name) + TERMINAL_FRAME_GRACE_MS;
}

// ── real-server client helpers ──
// ⚠️ `opts.headers` STOOD HERE (card R-1 / G29) AND IS GONE (card MP-6). It sent
// `x-forwarded-for` so a golden could dial from two apparent networks, and its
// only caller was G29 — retired when owner §11 removed the behaviour it proved.
// The per-network daily sequence it existed for had already been replaced by
// owner §10's per-browser lifetime grant; what still reads the IP bucket is the
// site demo's ABUSE caps, and no golden drives those. Kept as this note rather
// than as a parameter nothing passes: an option with no caller is the shape this
// repo hunts for, and a future golden that needs it can read the argument here
// (the relay honours `x-forwarded-for` only when the peer is in
// `FLOWMIC_TRUSTED_PROXIES`, so the header exercises the production derivation
// rather than a stub of it).
// 🔴 THE THREE WINDOWS BELOW WERE 3 000 ms AND ARE NOW THE LIVENESS CEILING
// (2026-09-12). None of them is a race: a REFUSED connection rejects on
// `connect_error` immediately and a refused emit answers its ack, so the only
// thing a timeout here can ever mean is 「the relay never answered at all」.
// That was a 3 s bet on how loaded the box is, and under `verify:delivery:fast`
// it lost — G12 failed the whole GOLDEN lane with 「threw: connect timeout」
// while five other lanes were compiling. Raising a window that decides a
// LIVENESS question is not the same move as raising one that decides a RACE;
// the block above LIVENESS_CEILING_MS is the rule for telling them apart, and
// every genuinely racy wait in this suite was converted to a fact instead.
// W6c: G31 supplies the Origin a real host browser sends; old callers omit it.
export function connect(url, auth = {}, extraHeaders = {}) {
  const socket = ioClient(url, {
    transports: ['websocket'], auth, extraHeaders, forceNew: true, reconnection: false,
  });
  return new Promise((resolve, reject) => {
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
    setTimeout(() => reject(new Error(`connect timeout (${LIVENESS_CEILING_MS}ms liveness ceiling)`)), LIVENESS_CEILING_MS);
  });
}
export function ack(socket, event, payload) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${event} ack timeout (${LIVENESS_CEILING_MS}ms liveness ceiling)`)), LIVENESS_CEILING_MS);
    socket.emit(event, payload, (r) => { clearTimeout(t); resolve(r); });
  });
}
export function once(socket, event, ms = LIVENESS_CEILING_MS) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${event} timeout`)), ms);
    socket.once(event, (d) => { clearTimeout(t); resolve(d); });
  });
}
/** How long any golden may wait for the relay to do a thing AT ALL.
 *
 *  🔴 A CEILING IS NOT A RACE WINDOW, and keeping the two apart is the whole
 *  point of this block. Before 2026-09-12 the goldens said `await sleep(250)`
 *  (or 600, or 700, or `once(…, 3000)`) in front of an assertion, and that ONE
 *  constant was doing TWO jobs: giving the thing time to HAPPEN, and — for the
 *  `!== 1` assertions — giving a DUPLICATE of it time to show up. Under
 *  `verify:delivery:fast` six lanes share the box, the first job grew, and it
 *  ate the second: G26 and G13 went red on a correct relay. That is CLAUDE.md's
 *  CE-6b shape verbatim — two hardcoded time constants racing — and the fix is
 *  never a bigger constant.
 *
 *  So the two jobs get two budgets, and only one of them is a clock the machine
 *  can spend:
 *    · [waitUntil] settles THE INSTANT the fact is true and gives up only here.
 *      Reaching this means one thing and the callers print it as one thing:
 *      the relay never did it at all.
 *    · the settle window in [settleAfter] is counted FROM THE MOMENT THE FACT
 *      ARRIVED, so a loaded machine cannot spend it on waiting. It covers only
 *      a second frame emitted in a LATER turn than the one we saw. (A duplicate
 *      queued in the SAME turn is already delivered before the next poll, so it
 *      is caught either way.)
 *
 *  ⚠️ THE ASYMMETRY THAT DECIDES WHERE EACH ONE GOES. A NEGATIVE assertion
 *  ("PC-B got nothing") is never made false by waiting longer, so a fixed
 *  window is safe for it. A POSITIVE one — including every probe-is-not-blind
 *  control — IS made false by waiting too little. Only the positives were ever
 *  fragile, and only they were converted. */
export const LIVENESS_CEILING_MS = 30_000;

/** Resolve the moment `pred()` holds; throw naming `what` at `ceilingMs`. */
export async function waitUntil(pred, what, ceilingMs = LIVENESS_CEILING_MS) {
  const deadline = Date.now() + ceilingMs;
  for (;;) {
    if (pred()) return;
    if (Date.now() > deadline) {
      throw new Error(`${what} never happened within ${ceilingMs}ms (liveness ceiling, not a race window)`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Replaces the `sleep(n)` that used to stand in front of an assertion: wait
 *  for the fact, then give a duplicate (or a silence) its own untouched window.
 *
 *  🔴 IT SWALLOWS THE CEILING ON PURPOSE. The assertion underneath is the judge
 *  and its wording is the diagnosis the golden was written to print; throwing
 *  here would replace a sentence naming the product defect with one naming a
 *  timer. */
export async function settleAfter(pred, what, settleMs, ceilingMs = LIVENESS_CEILING_MS) {
  try {
    await waitUntil(pred, what, ceilingMs);
  } catch {
    // The assertion below reports this in the product's own words.
  }
  await new Promise((r) => setTimeout(r, settleMs));
}

/** Like [once], but waits for the frame that MATCHES — and its `ms` is a
 *  LIVENESS CEILING, not a race window.
 *
 *  🔴 WHY THIS EXISTS (2026-09-12). `once(socket, 'inject:result', 3000)` was
 *  standing in for two different questions at once: 「has the answer arrived
 *  yet」 and 「is this the answer to MY frame」. With two frames in flight the
 *  first answer satisfied the first waiter whatever it was about, and a 3 s
 *  window had to cover a cold machine as well — under the parallel lane gate it
 *  did not, and G13 reported a red line breach (「a mis-addressed frame was
 *  dropped WITHOUT a verdict」) on a correct relay. Same CE-6b shape CLAUDE.md
 *  records: a fixed timeout racing a fixed wait, fixed by asking the right
 *  question, never by a bigger number.
 *
 *  Matching on a correlation id makes the answer identifiable; the ceiling is
 *  then only reached when the relay answered NOTHING, which is a different
 *  sentence and the callers print it as one. */
export function onceMatching(socket, event, match, ms, what = event) {
  return new Promise((resolve, reject) => {
    const h = (d) => {
      if (!match(d)) return;
      clearTimeout(t);
      socket.off(event, h);
      resolve(d);
    };
    const t = setTimeout(() => {
      socket.off(event, h);
      reject(new Error(`no ${what} within ${ms}ms (liveness ceiling, not a race window)`));
    }, ms);
    socket.on(event, h);
  });
}

export function neverWithin(socket, event, ms) {
  return new Promise((resolve) => {
    let fired = false;
    const h = () => { fired = true; };
    socket.once(event, h);
    setTimeout(() => { socket.off(event, h); resolve(!fired); }, ms);
  });
}

/** Record EVERY frame this socket receives, under ANY event name, from now on.
 *
 *  WHY THIS EXISTS (card G, 2026-07-31). A no-crosstalk assertion written as
 *  `neverWithin(pcB, 'inject:request', ms)` proves that ONE event name did not
 *  arrive at PC-B. The red line owner stated is "not one character may reach that computer" — so an
 *  implementation that refuses `inject:request` and then mirrors the same
 *  sentence out under some OTHER name would satisfy the narrow check and break
 *  the rule. The assertion therefore has to be written against the FRAMES rather
 *  than against a name: "nothing carrying this text reached that socket, whatever
 *  it was called".
 *
 *  `carrying(needle)` is a substring probe over the serialized frame (event name
 *  + args), which is why every caller uses a UNIQUE per-send marker string: a
 *  generic needle would match an unrelated frame and the negative would be
 *  quietly weaker than it reads.
 *
 *  ⚠️ A negative assertion is only worth what its probe can see. Every caller
 *  pairs `carrying()` on the wrong destination with the SAME `carrying()` on the
 *  right one — if the probe cannot see the frame that DID arrive, the silence it
 *  reports about the other socket means nothing.
 */
export function recordAll(socket) {
  const frames = [];
  const listener = (event, ...args) => frames.push({ event, args });
  socket.onAny(listener);
  return {
    frames,
    /** Frames whose event name or payload mentions `needle`. */
    carrying: (needle) => frames.filter((f) => {
      try {
        return JSON.stringify(f).includes(needle);
      } catch {
        // A frame that will not serialize cannot be cleared as "does not carry
        // it" — count it, so an unreadable frame FAILS loud instead of passing.
        return true;
      }
    }),
    stop: () => socket.offAny(listener),
  };
}

export async function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd ?? ROOT, shell: process.platform === 'win32', env: { ...process.env, ...opts.env } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    // NR-395: `close`, not `exit` — callers read `out`, which may still be in the
    // pipe at `exit`. A process left holding it is given 10 s, then `out` is as is.
    let grace;
    const done = (code) => { clearTimeout(grace); resolve({ code, out }); };
    child.on('exit', (code) => {
      grace = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); done(code); }, 10_000);
    });
    child.on('close', done);
    child.on('error', (e) => resolve({ code: -1, out: String(e) }));
  });
}

/** How long a freshly spawned server gets to print its port before the golden
 *  harness calls it dead. 8000 ms is the ceiling everywhere; the hosted Windows
 *  runner in the public `verify` job hit it once as "saas server start timeout"
 *  on G32 (node cold start under Defender, passes on rerun; macOS/Linux never).
 *  `FLOWMIC_CI_SERVER_START_TIMEOUT_MS` is set only by .github/workflows/verify.yml
 *  and raises the ceiling for that job; unset, junk or non-positive falls back to
 *  8000, so a local run keeps its original deadline and the seam cannot disable it. */
const SERVER_START_TIMEOUT_MS = (() => {
  const n = Number(process.env.FLOWMIC_CI_SERVER_START_TIMEOUT_MS);
  return Number.isInteger(n) && n > 0 ? n : 8000;
})();

export function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/index.js'], {
      cwd: SERVER_CORE,
      env: { ...process.env, FLOWMIC_MODE: 'standalone', FLOWMIC_PORT: '0', FLOWMIC_SETTINGS_SECRET: 'golden-secret-32-bytes-minimum-xxx' },
    });
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      const m = /^(\d+)/.exec(out.trim());
      if (m) resolve({ child, port: Number(m[1]) });
    });
    child.on('exit', (code) => reject(new Error(`server exited early (${code})`)));
    setTimeout(() => reject(new Error(`server start timeout (${SERVER_START_TIMEOUT_MS}ms)`)), SERVER_START_TIMEOUT_MS);
  });
}

// 🔴 2026-09-02 — REPLACES `FLOWMIC_INTERNAL_RESET_TOKEN_ECHO` /
// `FLOWMIC_INTERNAL_VERIFICATION_CODE_ECHO`, which owner ordered DELETED
// (docs/decisions/2026-09-02-owner-plain-language-lan-ci-and-two-security-
// questions.md §3, problem 1): those two flags read per request with NO mode
// gate, so a single misconfigured `=1` in a production env file was a
// two-request account takeover of any known email. This spawns the server
// with `FLOWMIC_MAIL_PROVIDER=file` (mail/file.ts) instead — a token or code
// is read out of the mail it actually sent, the same way a real recipient
// reads their inbox, never off a wire echo.
//
// `mkdtempSync` rather than a fixed path: golden cases run concurrently
// (run-golden.mjs), and two servers writing into the same directory would let
// one case's mail satisfy another's `readLatestMail` predicate.
export function mailFileDir() {
  return mkdtempSync(path.join(tmpdir(), 'flowmic-golden-mail-'));
}

/** The env block that turns a spawned server's mail channel into the file
 *  fixture, writing to `dir`. Merge into `startSaasServer`'s `extraEnv`. */
export function mailFileEnv(dir) {
  return {
    FLOWMIC_MAIL_ENABLED: '1',
    FLOWMIC_MAIL_PROVIDER: 'file',
    // Required alongside FLOWMIC_MAIL_PROVIDER=file since 2026-09-02
    // (mail/config.ts `mailConfigFromEnv`): a copied golden `.env` that kept
    // just the mail lines would otherwise write a real deployment's reset
    // tokens to disk instead of sending them. This harness IS the declared
    // bench, so it sets the flag right here beside the provider it gates.
    FLOWMIC_TEST_BENCH: '1',
    FLOWMIC_MAIL_FILE_DIR: dir,
    FLOWMIC_MAIL_FROM: 'FlowMic Golden <noreply@golden.flowmic.test>',
    FLOWMIC_MAIL_RESET_BASE_URL: 'http://golden.flowmic.test/reset-password',
  };
}

/**
 * Poll `dir` for a mail written to `toEmail`, and return its parsed record
 * (mail/file.ts's `FileMailRecord`: `{to, subject, text, sent_at}`).
 *
 * POLLS rather than reading once: mail/file.ts's write happens inside the
 * mailer's `send()`, and the password-reset route dispatches it WITHOUT
 * awaiting (password-reset-routes.ts's own header explains why — an awaited
 * dispatch would turn the anti-enumeration property into a timing oracle), so
 * the file can land a few milliseconds after the HTTP response the golden
 * case already has in hand.
 */
export async function readLatestMail(dir, toEmail, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let names = [];
    try {
      names = readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch {
      names = []; // dir not created yet — mail/file.ts mkdir's it on first send
    }
    const matches = names
      .map((n) => {
        try {
          return JSON.parse(readFileSync(path.join(dir, n), 'utf8'));
        } catch {
          return null;
        }
      })
      .filter((r) => r && r.to === toEmail);
    if (matches.length > 0) {
      matches.sort((a, b) => a.sent_at.localeCompare(b.sent_at));
      return matches[matches.length - 1];
    }
    if (Date.now() > deadline) {
      throw new Error(`no mail to ${toEmail} appeared in ${dir} within ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

// G9 (WP-R4-1): a dedicated saas instance — cloud-instance admission needs the
// account layer (REST + JWT handshake) that standalone does not mount. Hermetic:
// mock billing on, loopback bind, no LAN. FLOWMIC_JWT_SECRET is a throwaway.
//
// `extraEnv` (card D1-E, 2026-08-01) is merged LAST, so a caller can add to — or
// override — any of the defaults below. G17 needs a paddle-enabled instance
// (three env vars this default set knows nothing about) on a FILE database
// rather than `:memory:`, because two of the things it has to do have no HTTP
// surface at all: marking an account `permanent_free` and letting a billing
// period fall into the past. The alternative was a second `startSaasServer`
// copy, which is precisely the duplication this file's header exists to refuse:
// one definition of "how a saas instance is started", or the copy nobody
// updates is the one running when it matters.
//
// It runs on the Node of the production relays (production-node.mjs says why).
// `--experimental-sqlite` is what production starts it with; newer versions accept it too.
export async function startSaasServer(extraEnv = {}) {
  const node = await cloudRelayNode();
  return new Promise((resolve, reject) => {
    const child = spawn(node, ['--experimental-sqlite', 'dist/index.js'], {
      cwd: SERVER_CORE,
      env: {
        ...process.env,
        FLOWMIC_MODE: 'saas',
        FLOWMIC_PORT: '0',
        // GA-15: saas refuses to start without an explicit database path (a
        // production server silently on :memory: is how W2 lost real users).
        // A hermetic golden run WANTS ephemeral, so it says so out loud.
        FLOWMIC_DB_PATH: ':memory:',
        FLOWMIC_JWT_SECRET: 'golden-saas-secret-32-bytes-minimum-xx',
        // 🔴 card M5 (0.3.0) —— **this deliberately no longer sets `FLOWMIC_MOCK_BILLING`.**
        //
        // It used to be unconditionally set to '1'. M5 made saas mode **hard-refuse mock billing at mount time**
        // (`http/router.ts` `assertMockBillingMountable`) — the reason is that mock gateway
        // can grant pro with no payment and can also push the global billing clock, and its only geographic gate
        // `isLocalRequest` is a no-op behind nginx; **this combination was actually exposed in production once**
        // (turned off 2026-07-31). ⇒ saas + mock went from "held back by an env boolean" to "structurally impossible".
        //
        // The consequence is this line: the moment the guard landed, **8 of 20 golden paths immediately became
        // `saas server exited early (1)`** — a security-shaped refusal colliding with the only
        // fixture that actually starts a saas server, and that fixture was never in the changing party's field of view.
        // This repo's written rule is blunt: **"a gate that is already red on day one will be ignored by everyone on day two, which is the same as not adding it"**
        // (the original wording from when clippy was wired in at 0.2.24) ⇒ fix the fixture, do not loosen the guard.
        //
        // ⚠️ Cases that need the mock billing surface should use standalone (that path M5 deliberately kept),
        // or an explicit `extraEnv` — but passing it explicitly on saas will now be **loudly refused at startup by the server**,
        // and that is exactly the failure direction we want.
        //
        // 🔴 card fix-010 (0.3.0, 2026-08-10) —— **the same thing, the same function, the second time.**
        //
        // saas now also requires an **explicit declaration of proxy posture** (`config.ts`, standing alongside those two: JWT secret / DB path).
        // Reason: without a declaration `clientIpFrom` falls back to the direct peer, and behind nginx
        // every request's direct peer is `127.0.0.1` ⇒ **every per-IP rate limiter for register/login/password-reset/pairing
        // shares the same bucket**, and about 6 requests can lock the whole site's register/login for 10 minutes.
        // What it refuses is **silence**, not an empty list: `[]` is an answer; "nobody said anything" is not.
        //
        // ⇒ this line is that gate's answer on the fixture side. **What it declares is "there is no proxy in front of this fixture"** —
        // for a server that golden dials directly, that is **the truth**, not a waiver: it is not behind nginx,
        // its direct peer IS the client.
        // ⚠️ A downstream fact follows: once 127.0.0.1 is trusted, a golden request that carries
        // `X-Forwarded-For` is attributed to that hop, and `isLocalRequest`
        // judges "loopback + XFF" as non-local. No golden sends that way today; anyone who will, read this sentence first.
        //
        // 🔴 **What this line really has to carry forward is that "second time" above**: M5 was mock billing's mount-time
        // hard refuse; this time it is proxy posture's start-time hard refuse — **both times a correctly security-shaped refusal
        // colliding with the only fixture that actually starts a saas server, and that fixture was never in the changing party's field of view.**
        // ⇒ rule: **whenever you add a "startup must satisfy X" guard to saas, the same round must
        // grep `startSaasServer` and fill in X here.** This is not a reminder — both times it was
        // discovered by an executor running the full suite on a different card, not by the card that added the guard.
        FLOWMIC_TRUSTED_PROXIES: '127.0.0.1,::1',
        // 🔴 owner batch-2 item 4 (2026-08-27) —— **the third time, the same function.**
        //
        // The per-IP DAILY account cap is **2** (`REGISTER_MAX_PER_DAY`, an owner number).
        // Every golden dials **loopback**, so every account a case creates shares **one**
        // address bucket, and several cases mint three or more **by design** — a billing
        // chain has nothing to compare unless it can stand up an exempt account, a mapped
        // one and an unmapped one. The moment that cap landed, **G17 and G18 went red**
        // with `429 REGISTER_RATE_LIMITED, retry_after_ms ≈ 86,400,000` — i.e. "come back
        // tomorrow", inside a suite that runs on every delivery.
        //
        // ⇒ **this line is the fixture's answer, and it is NOT a product carve-out.**
        // The two tempting alternatives were both rejected on the record:
        //   · exempting loopback **inside product code** would ship a bypass nobody
        //     exercises and everybody trusts — and behind nginx **every peer IS loopback**,
        //     which is exactly the shape fix-010 above already cost this repo once;
        //   · lowering the default would answer a **test** problem by changing what
        //     **users** get, which is the ruling itself, undone quietly.
        // What moves instead is one env var read by `resolveRegisterDailyCap`
        // (apps/server-core/src/auth/register-rate-limit.ts), whose default is — and
        // stays — the owner's 2. A junk value there falls back to 2 and says so, so this
        // seam cannot be used to turn the cap OFF, only to raise it for a box like this one.
        //
        // 50 rather than "big enough for today": the number has to survive the next case
        // that needs four accounts without anybody re-reading this comment, and there is
        // no cost to headroom on an ephemeral in-memory server that lives ~2 seconds.
        //
        // ⚠️ It is set BEFORE `...extraEnv` on purpose — a case that genuinely wants to
        // TEST the cap can still override it downward, which is the whole reason
        // `extraEnv` merges last.
        FLOWMIC_REGISTER_DAILY_CAP: '50',
        ...extraEnv,
      },
    });
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      const m = /^(\d+)/.exec(out.trim());
      if (m) resolve({ child, port: Number(m[1]) });
    });
    child.on('exit', (code) => reject(new Error(`saas server exited early (${code})`)));
    setTimeout(() => reject(new Error(`saas server start timeout (${SERVER_START_TIMEOUT_MS}ms)`)), SERVER_START_TIMEOUT_MS);
  });
}

export const PASS = (note) => ({ status: 'PASS', reason: note });
export const SKIP = (reason) => ({ status: 'SKIPPED', reason });
export const FAIL = (reason) => ({ status: 'FAIL', reason });

export async function registerAndPair(url) {
  const pc = await connect(url);
  const reg = await ack(pc, 'pc:register', { device_name: 'Golden PC', client_instance_id: 'inst-golden0123456789' });
  const mobile = await connect(url);
  const joinedP = once(pc, 'pc:mobile-joined');
  const pair = await ack(mobile, 'mobile:pair', { short_code: reg.short_code });
  await joinedP;
  return { pc, mobile, reg, pair };
}

/** register+login on a fresh saas instance → the handshake JWT the desktop's
 *  cloud channel carries (Cloud Key). Split out here (card B4-2) rather than left
 *  as a second copy inside g13-no-crosstalk.mjs — this file's own header
 *  explains why a second `connect`/`ack`/`once` would be this repo's #1 bug
 *  shape aimed at its own harness, and a second `saasJwt` is the same shape. */
/** VERIFY-1 (2026-08-11) — pass the console email-verification gate for a
 *  freshly registered account, through the REAL routes.
 *
 *  🔴 2026-09-02 — `mailDir` REPLACES the deleted
 *  `FLOWMIC_INTERNAL_VERIFICATION_CODE_ECHO` flag: the caller must have
 *  started the server with `mailFileEnv(mailDir)` merged into its env, and
 *  this reads the code out of the mail the send route actually dispatched
 *  (`readLatestMail`), the same way a real recipient would. ONE definition
 *  here rather than per golden — this file's own header says what a second
 *  copy of a wire helper becomes.
 *
 *  Throws (rather than returning a verdict) so a caller's FAIL carries the
 *  step that actually broke. */
export async function verifyRegisteredEmail(url, jwt, mailDir, email) {
  const post = (p, body) => fetch(`${url}${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt}` },
    body: JSON.stringify(body),
  });
  // 🔴 2026-09-02 — NO explicit `/send` call here any more. `POST /api/register`
  // already dispatches a verification code the moment `mail/index.ts` has a
  // real channel configured (auth-routes.ts `dispatchRegistrationVerification`)
  // — which every caller of this function's server now does, via
  // `mailFileEnv`. Calling `/send` again here used to be how the deleted echo
  // flag learned the code (nothing sent it during registration when mail was
  // unconfigured, in the old no-mail golden env); now that a real code IS
  // dispatched at registration, a second explicit send instead hits
  // `VERIFY_COOLDOWN` (60s) — measured, not guessed, while wiring this in.
  // `readLatestMail` POLLS specifically because registration's dispatch is
  // fire-and-forget (not awaited by the route, for the same anti-enumeration-
  // timing reason the password-reset route gives), so the file can land a
  // few milliseconds after `/api/register`'s 201 already returned.
  const mail = await readLatestMail(mailDir, email);
  const m = /\b(\d{6})\b/.exec(mail.text);
  if (!m) throw new Error(`no 6-digit code in the verification mail to ${email}: ${mail.text}`);
  const confirm = await post('/api/auth/email-verification/confirm', { code: m[1] });
  if (confirm.status !== 200) throw new Error(`email-verification confirm status ${confirm.status}`);
}

/** @param email 0.2.66 — WHICH account. Defaulted to the historical constant so
 *  every existing caller is byte-identical; G21 passes two DIFFERENT addresses
 *  because it needs two TENANTS on one relay at once, and a shared address would
 *  quietly make them one account — which is precisely the situation the PCID
 *  feature is about, so it must not be faked by a fixture. */
export async function saasJwt(url, email = 'g-saas-jwt@flowmic.test') {
  const post = (p, body) => fetch(`${url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const reg = await post('/api/register', { email, password: 'longenough1', display_name: 'G-saas' });
  if (reg.status !== 201) throw new Error(`/api/register status ${reg.status}`);
  const login = await post('/api/login', { email, password: 'longenough1' });
  if (login.status !== 200) throw new Error(`/api/login status ${login.status}`);
  const jwt = (await login.json()).token;
  if (typeof jwt !== 'string' || jwt.length === 0) throw new Error('login returned no token');
  return jwt;
}
