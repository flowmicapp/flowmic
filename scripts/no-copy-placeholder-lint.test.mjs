// Drill for verify/lint/no-copy-placeholder.mjs: the real scanTree over temp trees.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { scanTree, scanRoots } from '../verify/lint/no-copy-placeholder.mjs';

let failures = 0;
function assertTrue(cond, label) {
  if (cond) console.log(`  PASS  ${label}`);
  else {
    console.log(`  FAIL  ${label}`);
    failures++;
  }
}

const MARK = ['TODO', 'COPY'].join('-');
/** `<path>:<line>` built at run time, so coordinate-anchors does not read it as a citation. */
const cite = (p, n) => p + ':' + String(n);
const T = mkdtempSync(join(tmpdir(), 'fmcp-fixture-'));
const put = (rel, content) => {
  const abs = join(T, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content, 'utf8');
};

try {
  put('apps/server-core/src/ok.ts', "export const a = 'done';\n");
  put('apps/mobile/lib/ok.dart', "const a = 'done';\n");
  put('i18n/mobile/en.json', '{"a": "done"}\n');
  assertTrue((await scanTree(T)).length === 0, 'a clean tree passes');

  const roots = await scanRoots(T);
  for (const r of ['apps/server-core/src', 'apps/mobile/lib', 'i18n']) assertTrue(roots.includes(r), `scans ${r}`);

  put('apps/server-core/src/mail.ts', `const x = 1;\nconst line = '${MARK}: restate the act';\n`);
  put('i18n/desktop/en.json', `{"k": "${MARK}: say it"}\n`);
  put('packages/protocol/src/codes.ts', `// ${MARK} in a comment still ships in the source map\n`);
  const hits = await scanTree(T);
  assertTrue(hits.includes(cite('apps/server-core/src/mail.ts', 2)), 'apps/*/src hit reported with its line');
  assertTrue(hits.includes(cite('i18n/desktop/en.json', 1)), 'i18n hit reported');
  assertTrue(hits.includes(cite('packages/protocol/src/codes.ts', 1)), 'packages/*/src hit reported');
  assertTrue(hits.length === 3, `exactly the three hits (got ${hits.length})`);

  put('apps/server-core/src/mail.test.ts', `expect(x).toContain('${MARK}');\n`);
  put('apps/mobile/test/a_test.dart', `// ${MARK}\n`);
  put('scripts/tool.mjs', `// ${MARK}\n`);
  assertTrue((await scanTree(T)).length === 3, 'tests and non-shipped roots are not scanned');
} finally {
  rmSync(T, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`\n${failures} FAILED`);
  process.exit(1);
}
console.log('\nall PASS');
