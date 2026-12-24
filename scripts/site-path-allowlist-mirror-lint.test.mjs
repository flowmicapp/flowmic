// Drives the production lint against a throwaway website checkout: the page
// table is written from THIS repo's real list, then one thing is changed at a
// time. scripts/run-script-tests.mjs discovers this file.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../verify/lint/_util.mjs';
import run from '../verify/lint/site-path-allowlist-mirror.mjs';

const source = fs.readFileSync(path.join(ROOT, 'apps/server-core/src/site/sanitize.ts'), 'utf8');
const list = /SITE_PATH_ALLOWLIST = Object\.freeze\(\[([\s\S]*?)\] as const\)/.exec(source)[1];
const listed = [...list.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
const PRODUCTS = ['/solo', '/cord'];
const plain = listed.filter((p) => !PRODUCTS.includes(p) && !['/signin', '/reset-password', '/vs'].includes(p));

const local = path.join(ROOT, '.local');
fs.mkdirSync(local, { recursive: true });
const site = fs.mkdtempSync(path.join(local, 'site-paths-'));
const put = (file, text) => {
  const abs = path.join(site, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
};
const row = (p) => `  { key: 'k', path: '${p}' },`;
/** The website's page table; `switched` pages sit behind its own on/off switch. */
const routes = (pages, switched = null) => `import { VERSUS_DOC_IDS } from './ids';
export const VERSUS_ROOT_DOC = 'overview';
export function versusPathForDoc(doc: VersusDocId): string {
  return doc === VERSUS_ROOT_DOC ? '/vs' : \`/vs/\${doc}\`;
}
const familyProducts = (): readonly PublicPage[] => [
${(switched ?? []).map(row).join('\n')}
];
export const PUBLIC_PAGES: readonly PublicPage[] = [
${pages.map(row).join('\n')}
  ...VERSUS_PAGES,
${switched ? '  ...(FAMILY_SITE_ON ? familyProducts() : []),\n' : ''}];
`;
const originalEnv = process.env.FLOWMIC_WEB_REPO;
try {
  process.env.FLOWMIC_WEB_REPO = site;
  put('package.json', '{ "name": "@flowmic/web" }');
  put('src/lib/ids.ts', "export const VERSUS_DOC_IDS = ['overview'] as const;\n");
  put('src/lib/site-collect.ts', "const NON_REGISTRY_COUNTED_PATHS: ReadonlySet<string> = new Set(['/signin', '/reset-password']);\nconst counted = publicPageFor(path) !== null;\n");
  const verdict = async (text) => { put('src/lib/site-routes.ts', text); return run(); };

  const before = await verdict(routes(plain));
  assert.equal(before.status, 'PASS', before.detail);
  assert.match(before.detail, /\/solo, \/cord listed ahead of the website/, 'the exception is said out loud');

  const after = await verdict(routes(plain, PRODUCTS));
  assert.equal(after.status, 'PASS', after.detail);
  assert.match(after.detail, new RegExp(`^${listed.length} counted paths agree`));
  assert.match(after.detail, /can leave AHEAD_OF_WEBSITE/);

  const unlisted = await verdict(routes(plain, [...PRODUCTS, '/another-app']));
  assert.equal(unlisted.status, 'FAIL', 'a page behind the switch that this repo does not list');
  assert.match(unlisted.detail, /NOT on SITE_PATH_ALLOWLIST.*\/another-app/);

  const empty = await verdict(routes(plain, []));
  assert.equal(empty.status, 'FAIL', 'a switched family that cannot be read is not agreement');

  const gone = await verdict(routes(plain.filter((p) => p !== '/faq')));
  assert.equal(gone.status, 'FAIL', 'the exception covers only the two product pages');
  assert.match(gone.detail, /the website never reports: \/faq\./);
} finally {
  if (originalEnv === undefined) delete process.env.FLOWMIC_WEB_REPO;
  else process.env.FLOWMIC_WEB_REPO = originalEnv;
  fs.rmSync(site, { recursive: true, force: true });
}
console.log('site-path-allowlist-mirror lint drill: ok');
