// The relay's own check of the update list, for the script that writes the list.
//
// The relay answers 503 to every app when one row of the list is wrong
// (`validateUpdateManifest` in apps/server-core/src/http/update-routes.ts). The
// builder used to have only its own checks, so a list the relay refuses was
// noticed after it was on the server. This runs the relay's function itself,
// bundled from its source with the esbuild that server-core is built with; it is
// not a second copy of the rules.
//
// Importing this file does nothing. A check that cannot run throws: the caller
// must then write no list.

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveEsbuild } from '../verify/eval/eval-prod-bundle.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RELAY_ROUTE = join(ROOT, 'apps', 'server-core', 'src', 'http', 'update-routes.ts');

/** What the relay would say to a list file with this text:
 *  `{ ok: true }` (it serves the list) or `{ ok: false, reason }` (503 to every app). */
export async function relayVerdict(listText) {
  const found = resolveEsbuild();
  if (!found.ok) throw new Error(found.reason);
  const esbuild = await import(pathToFileURL(found.entry).href);
  const built = await esbuild.build({
    entryPoints: [RELAY_ROUTE],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    logLevel: 'silent',
  });
  const code = Buffer.from(built.outputFiles[0].contents).toString('base64');
  const { validateUpdateManifest } = await import(`data:text/javascript;base64,${code}`);
  const verdict = validateUpdateManifest(JSON.parse(listText));
  return verdict.ok ? { ok: true } : { ok: false, reason: verdict.reason };
}
