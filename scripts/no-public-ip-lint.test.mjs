#!/usr/bin/env node
// Drill for verify/lint/no-public-ip.mjs.
//
// The planted addresses are joined at runtime: this file is itself scanned.
//
// Exit codes follow scripts/run-script-tests.mjs: 0 PASS, 1 FAIL, 2 SKIP.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import noPublicIp, { ALLOWED, publicAddresses } from '../verify/lint/no-public-ip.mjs';

let failures = 0;
const check = (cond, name, detail = '') => {
  if (!cond) failures += 1;
  console.log(`  ${cond ? 'ok' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

const PUBLIC = [81, 2, 69, 142].join('.');
const roots = [];
function tree(files) {
  const root = mkdtempSync(join(tmpdir(), 'fmnpi-'));
  roots.push(root);
  for (const [rel, content] of Object.entries({ 'apps/a/ok.ts': "dial('1.2.3.4');\n", ...files })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content, 'utf8');
  }
  return root;
}

console.log('=== §1 a clean tree passes ===');
{
  const res = await noPublicIp(tree({ 'apps/a/x.ts': '// 203.0.113.7, 10.1.2.3, 192.168.1.9, 127.0.0.1, 198.18.0.5, version 1.2.3\n' }));
  check(res.status === 'PASS', 'documentation and private addresses pass', res.detail);
}

console.log('=== §2 a public address fails, wherever it stands ===');
for (const [rel, text] of [
  ['apps/server-core/src/http/x.ts', `/**\n * lockout (origin, ip ${PUBLIC}: two lines)\n */\n`],
  ['apps/server-core/test/x.test.ts', `\n// log (ip ${PUBLIC}):\n`],
  ['scripts/x.mjs', `\n// root@${PUBLIC} refused\n`],
  ['CHANGELOG.md', `# log\n(NY log, IP ${PUBLIC}).\n`],
  ['packages/p/src/x.ts', `\nfetch('http://${PUBLIC}:8080/');\n`],
  ['scripts/a.mjs', `\nconst k = 'ip_${PUBLIC}_seen';\n`],
  ['scripts/b.mjs', `\n// host ec2-${PUBLIC}\n`],
  ['scripts/c.mjs', `\n// {"text":"refused\\n${PUBLIC}\\nagain"}\n`],
  ['scripts/d.mjs', `\n// srv${PUBLIC} said no.\n`],
]) {
  const res = await noPublicIp(tree({ [rel]: text }));
  check(res.status === 'FAIL' && res.detail.includes(`${rel}:2`), `found in ${rel}`, res.detail.slice(0, 70));
  check(!res.detail.includes(PUBLIC), 'and the failure does not repeat the address');
}

console.log('=== §3 what is not an address, and what is not scanned ===');
for (const text of [
  `1.${PUBLIC}`, `${PUBLIC}.5`, `v${PUBLIC}`, '300.1.1.1',
  'Chrome/120.0.0.0 Safari/537.36', 'Version=4.0.0.0', 'RFC 5280 §4.1.2.5', '§ 3.2.1.4',
]) check(publicAddresses(text).length === 0, 'not an address', text === text.replace(PUBLIC, '') ? text : 'a longer number or a version');
{
  const res = await noPublicIp(tree({ 'docs/ops/x.md': `${PUBLIC}\n`, 'node_modules/p/x.js': `${PUBLIC}\n` }));
  check(res.status === 'PASS', 'docs/ and node_modules/ are left out, and the result says so', res.detail);
}

console.log('=== §3b in a git tree, what git ignores is not read, and what it would take is ===');
{
  const root = tree({ '.gitignore': 'logs/\n', 'logs/a.log': `${PUBLIC}\n` });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  execFileSync('git', ['init', '-q'], { cwd: root, env });
  const res = await noPublicIp(root);
  check(res.status === 'PASS' && !res.detail.includes('no git'), 'an ignored log with an address passes', res.detail);
  writeFileSync(join(root, 'new.ts'), `// ${PUBLIC}\n`);
  const res2 = await noPublicIp(root);
  check(res2.status === 'FAIL' && res2.detail.includes('new.ts:1') && !res2.detail.includes('a.log'), 'a new file that is not ignored fails', res2.detail.slice(0, 70));
}

console.log('=== §4 the allow list cannot rot, and a blind scan is not a pass ===');
{
  const manifest = ['scripts/opensource-manifest', 'mjs'].join('.');
  const res = await noPublicIp(tree({ [manifest]: 'export const EXCLUDE = [];\n' }));
  check(res.status === 'FAIL' && res.detail.includes('no longer in the tree') && !res.detail.includes('1.2.3.4'), 'an unused entry fails in the private tree', res.detail.slice(0, 90));
  const all = await noPublicIp(tree({ [manifest]: `${[...ALLOWED.keys()].join('\n')}\n` }));
  check(all.status === 'PASS', 'a fully used list passes', all.detail);
  const blind = await noPublicIp(tree({ 'apps/a/ok.ts': 'nothing here\n' }));
  check(blind.status === 'FAIL' && blind.detail.includes('blind'), 'no allowed value seen is reported as blind', blind.detail);
}

for (const root of roots) rmSync(root, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
