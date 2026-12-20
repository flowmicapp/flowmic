// verify/lint/no-copy-placeholder.mjs
// No copy placeholder may ship.
//
// A key whose sentence is not written yet carries an English placeholder
// prefixed `TODO-COPY: ` until the copy batch replaces it. This gate makes a
// forgotten placeholder red instead of a sentence a user reads.
//
// Scanned: what ships — apps/*/src, apps/mobile/lib, packages/*/src, i18n/.
// Test files are excluded by name (a test may assert on the placeholder).
// Generated files are scanned on purpose: they are what ships.
//
// Drill: scripts/no-copy-placeholder-lint.test.mjs.

import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { ROOT, walk, readText, DEFAULT_SKIP_DIRS } from './_util.mjs';
import { refuseDirectRun } from '../../scripts/module-entrypoint-guard.mjs';

refuseDirectRun(import.meta.url, 'pnpm verify:lint');

export const name = 'no-copy-placeholder';

export const PLACEHOLDER = 'TODO-COPY';

function isTestFile(relPath) {
  const base = path.posix.basename(relPath);
  return (
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(base) ||
    /_test\.dart$/.test(base) ||
    /_tests\.rs$/.test(base) ||
    /(^|\/)tests?\//.test(relPath)
  );
}

async function subdirs(abs) {
  try {
    return (await fsp.readdir(abs, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/** The shipped roots under `rootAbs`, relative and posix-spelled. */
export async function scanRoots(rootAbs) {
  const roots = [];
  for (const app of await subdirs(path.join(rootAbs, 'apps'))) roots.push(`apps/${app}/src`);
  roots.push('apps/mobile/lib');
  for (const pkg of await subdirs(path.join(rootAbs, 'packages'))) roots.push(`packages/${pkg}/src`);
  roots.push('i18n');
  return roots;
}

/** Every `file:line` under the shipped roots of `rootAbs` that holds the placeholder. */
export async function scanTree(rootAbs) {
  const hits = [];
  for (const root of await scanRoots(rootAbs)) {
    const files = await walk(path.join(rootAbs, root), { skipDir: (n) => DEFAULT_SKIP_DIRS.has(n) });
    for (const abs of files) {
      const relPath = path.relative(rootAbs, abs).split(path.sep).join('/');
      if (isTestFile(relPath)) continue;
      const text = await readText(abs);
      if (text === null || !text.includes(PLACEHOLDER)) continue;
      text.split('\n').forEach((line, i) => {
        if (line.includes(PLACEHOLDER)) hits.push(`${relPath}:${i + 1}`);
      });
    }
  }
  return hits;
}

export default async function run() {
  const hits = await scanTree(ROOT);
  if (hits.length === 0) return { status: 'PASS', detail: `no ${PLACEHOLDER} in shipped sources` };
  const shown = hits.slice(0, 5).join(', ');
  return {
    status: 'FAIL',
    detail: `${hits.length} ${PLACEHOLDER} placeholder line(s) in shipped sources: ${shown}${hits.length > 5 ? ', …' : ''}`,
  };
}
