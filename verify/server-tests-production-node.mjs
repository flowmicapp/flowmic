// `pnpm verify:server-tests:production-node` — the whole server-core suite a second
// time, on the Node that the production relays run (verify/golden/production-node.mjs).
//
// WHY A STAGE OF ITS OWN. Relay 0.5.11 went live on 2026-12-24 and was taken back after
// 100 seconds: one new statement could not run on production's Node 22.11.0, and every
// test here had run on 22.22.3. Measured on that commit (66c89efac): this run is red in
// 40 files and 195 tests; it takes about one minute. Golden case G36 is the same question
// asked of the built relay.
//
// It is not part of `verify:server-tests`, because the parallel gate runs a red vitest
// file again alone, on the Node of the gate (verify/rerun-alone.mjs): a red that only
// production's Node shows would come back green there. This stage is run again whole.
//
// Exit 0 also off linux-x64, with the reason printed: the production servers are linux-x64.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { productionNode, productionNodeApplies, PRODUCTION_NODE_VERSION } from './golden/production-node.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (!productionNodeApplies()) {
  console.log(`SKIP  the production relays run Node ${PRODUCTION_NODE_VERSION} on linux-x64, this is ${process.platform}-${process.arch}`);
  process.exit(0);
}

const bin = path.dirname(await productionNode());
const env = {
  ...process.env,
  // First on PATH: pnpm, vitest and every worker are then started by this Node.
  PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --experimental-sqlite`.trim(),
};
const seen = spawnSync('node', ['--version'], { env, encoding: 'utf8' }).stdout?.trim();
if (seen !== PRODUCTION_NODE_VERSION) {
  console.error(`FAIL  the tests would run on Node ${seen}, not ${PRODUCTION_NODE_VERSION}`);
  process.exit(1);
}
console.log(`server-core tests on Node ${seen} (${bin})`);
const run = spawnSync('pnpm', ['--filter', '@flowmic/server-core', '--fail-if-no-match', 'test', ...process.argv.slice(2)], { cwd: ROOT, env, stdio: 'inherit' });
process.exit(run.status ?? 1);
