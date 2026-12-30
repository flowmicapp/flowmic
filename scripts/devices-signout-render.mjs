// pnpm verify:linux-copy-render (second half). The Devices page, mounted for real, with a
// signed-in account: open the sign-out question, look where it is drawn, and answer it with
// the MOUSE (NR-386). No string or component test sees any of this: all of them were green
// while the question hung out of its card, over the list of phones below.
//
// The desktop shell is the only thing replaced (`window.__TAURI_INTERNALS__`); its answers
// are the ones a signed-in PC gives. Setup and the two environment variables are the same as
// in linux-copy-render.mjs.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readUiLocales } from './i18n/locale-registry.mjs';

const { chromium } = await import(process.env.FLOWMIC_PLAYWRIGHT_MODULE || 'playwright');
const config = JSON.parse(readFileSync(new URL('../apps/desktop/src-tauri/tauri.conf.json', import.meta.url)));
const main = config.app.windows.find(w => w.label === 'main');
const SIZES = { normal: [main.width, main.height], smallest: [main.minWidth, main.minHeight] };
const desktop = fileURLToPath(new URL('../apps/desktop/', import.meta.url));
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const { createServer } = await import(pathToFileURL(requireDesktop.resolve('vite')).href);
const output = '.local/devices-signout-render';
mkdirSync(output, { recursive: true });

/** Runs in the page before the app does. Every command it was sent is in `window.sent`. */
function fakeShell({ locale, theme }) {
  localStorage.setItem('flowmic.ui.locale', locale);
  localStorage.setItem('flowmic.ui.locale.prompt', 'settled');
  localStorage.setItem('flowmic.ui.theme', theme);
  const now = Math.floor(Date.now() / 1000);
  let signedIn = true;
  const cloud = () => ({ endpoint: 'https://relay.example', key_set: signedIn, key_head: signedIn ? 'eyJhbG' : null,
    plan: null, subject: null, expires_at: signedIn ? now + 80 * 86400 : null,
    readiness: signedIn ? 'ready' : 'no_key', auth_error: null });
  const phone = { pairing_id: 'pair-1', device_name: 'Test phone', online: true, channel: 'lan',
    paired_at: new Date().toISOString(), last_seen_at: new Date().toISOString() };
  const answers = {
    cloud_status: cloud,
    cloud_clear_key: () => { signedIn = false; return cloud(); },
    sidecar_state: () => ({ phase: 'healthy', endpoint: 'http://127.0.0.1:41879', detail: null }),
    pairing_code: a => ({ short_code: '1234', endpoint: 'http://192.0.2.10:41879', lan_endpoint: 'http://192.0.2.10:41879',
      lan_candidates: ['192.0.2.10', '192.0.2.11'], pc_name: 'Test PC', connected: true, mobiles: 1,
      channel: a?.channel ?? 'lan', pcid: '123456789' }),
    list_paired_mobiles: () => ({ rows: [phone], unreachable: [] }),
    connection_snapshot: () => ['lan', 'cloud'].map(channel => ({ channel, connected: true, registered: true, mobiles: 1 })),
    cloud_account_fetch: () => ({ phase: 'ok', status: 200, body: { user: { email: 'person@example.com' } } }),
  };
  window.sent = [];
  let id = 0;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
    transformCallback: () => ++id,
    unregisterCallback: () => {},
    convertFileSrc: p => p,
    invoke: async (cmd, args) => { window.sent.push(cmd); return answers[cmd]?.(args) ?? null; },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
}

const failures = [];
const check = (ok, what) => { if (!ok) failures.push(what); return ok; };
let server;
let browser;
try {
  server = await createServer({ root: desktop, logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, open: false } });
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.FLOWMIC_CHROMIUM || undefined });
  const openQuestion = async page => {
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.app-shell .sidenav');
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('flowmic:ui-navigate', { detail: { page: 'devices' } })));
    const card = page.locator('.card.chan.ch-cloud');
    await card.locator('.fold-toggle').click();
    await card.locator('.acct > .btn.ghost').click();
    const question = card.locator('.pm-confirm');
    const red = question.locator('.btn.danger');
    await red.scrollIntoViewIfNeeded();
    return { question, red };
  };
  const cases = [];
  for (const size of Object.keys(SIZES)) {
    for (const theme of ['light', 'dark']) cases.push({ size, theme, locale: 'en' });
    // The question is a different number of lines in every language.
    for (const { code } of readUiLocales()) if (code !== 'en') cases.push({ size, theme: 'light', locale: code });
  }
  for (const { size, theme, locale } of cases) {
    const name = `${size}-${theme}-${locale}`;
    const [width, height] = SIZES[size];
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(60_000);
    page.setDefaultNavigationTimeout(120_000);
    page.on('pageerror', error => failures.push(`${name}: ${error.message}`));
    await page.addInitScript(fakeShell, { locale, theme });
    const { question } = await openQuestion(page);
    await page.screenshot({ path: `${output}/${name}.png` });

    const seen = await question.evaluate(el => {
      const box = el.getBoundingClientRect();
      const outer = el.closest('.card').getBoundingClientRect();
      const button = el.querySelector('.btn.danger').getBoundingClientRect();
      const top = document.elementFromPoint(button.left + button.width / 2, button.top + button.height / 2);
      return { below: box.bottom - outer.bottom, right: box.right - outer.right,
        hit: el.querySelector('.btn.danger').contains(top), under: top?.closest('[class]')?.className ?? null,
        x: button.left + button.width / 2, y: button.top + button.height / 2 };
    });
    check(seen.below <= 0 && seen.right <= 0, `${name}: the question sticks out of its card (${JSON.stringify(seen)})`);
    check(seen.hit, `${name}: the red button is covered by "${seen.under}"`);
    // A real press at that point: whatever lies on top there gets it.
    await page.mouse.move(seen.x, seen.y);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(150);
    const cleared = await page.evaluate(() => window.sent.filter(c => c === 'cloud_clear_key').length);
    check(cleared === 1, `${name}: a click on "Sign out" signed out ${cleared} times`);
    console.log(`${name}: ${JSON.stringify(seen)} signed out=${cleared}`);
    await page.close();
  }
  // The question goes away by itself after 30 s (lib/cloud-signout-gate.ts), which from
  // outside looks exactly like a red button that only closes it. Not under a moving mouse.
  for (const moved of [true, false]) {
    const page = await browser.newPage({ viewport: { width: main.width, height: main.height } });
    await page.clock.install();
    await page.addInitScript(fakeShell, { locale: 'en', theme: 'light' });
    const { question, red } = await openQuestion(page);
    await page.clock.runFor(25_000);
    if (moved) await red.hover();
    await page.clock.runFor(10_000);
    const there = await question.count();
    check(there === (moved ? 1 : 0), `after 35 s, mouse ${moved ? 'moved over it at 25 s' : 'elsewhere'}: the question is ${there ? 'there' : 'gone'}`);
    if (moved && there) {
      await page.mouse.down();
      await page.mouse.up();
      await page.waitForFunction(() => window.sent.includes('cloud_clear_key'), null, { timeout: 5000 })
        .catch(() => failures.push('after 35 s: the click did not sign out'));
    }
    console.log(`35 s, mouse ${moved ? 'over it' : 'elsewhere'}: question ${there ? 'there' : 'gone'}`);
    await page.close();
  }
} finally {
  await browser?.close();
  await server?.close();
}
assert.deepEqual(failures, [], 'The sign-out question must stay in its card and its red button must work with the mouse');
