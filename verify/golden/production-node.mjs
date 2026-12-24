// verify/golden/production-node.mjs — the Node that the production relays run.
//
// WHY. Relay 0.5.11 (2026-12-24) was green on every check here and failed on its
// first recordings in New York. Everything here ran Node 22.22.3; production runs
// 22.11.0, whose node:sqlite refuses a statement the newer one accepts. So the
// golden cases start their CLOUD relay (`startSaasServer`) on the production
// version, and G36 is the case about it. The local relay (`startServer`) stays on
// the Node that runs this suite: a computer runs the one that ships with the app
// (scripts/vendor/bundled-node.mjs).
//
// When production gets a new Node, change VERSION and SHA256 here in the same
// round. The deploy rehearsal compares the version on the servers with VERSION.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PRODUCTION_NODE_VERSION = 'v22.11.0';
/** node-v22.11.0-linux-x64.tar.gz as listed in https://nodejs.org/dist/v22.11.0/SHASUMS256.txt */
export const PRODUCTION_NODE_SHA256 = '4f862bab52039835efbe613b532238b6e4dde98d139a34e6923193e073438b13';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NAME = `node-${PRODUCTION_NODE_VERSION}-linux-x64`;
const CACHE = path.join(ROOT, '.local', 'production-node');

/** The production servers are linux-x64, and only there is this version the one that counts. */
export const productionNodeApplies = () => process.platform === 'linux' && process.arch === 'x64';

const versionOf = (bin) => spawnSync(bin, ['--version'], { encoding: 'utf8' }).stdout?.trim();

async function find() {
  const named = process.env.FLOWMIC_PRODUCTION_NODE;
  const bin = named || path.join(CACHE, NAME, 'bin', 'node');
  if (!named && !existsSync(bin)) {
    const url = `https://nodejs.org/dist/${PRODUCTION_NODE_VERSION}/${NAME}.tar.gz`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (sha !== PRODUCTION_NODE_SHA256) throw new Error(`${url} has sha256 ${sha}, not ${PRODUCTION_NODE_SHA256}`);
    // Unpack aside, then rename: two runs at once each find a whole one.
    mkdirSync(CACHE, { recursive: true });
    const tmp = mkdtempSync(path.join(CACHE, 'unpack-'));
    try {
      writeFileSync(path.join(tmp, 'node.tar.gz'), bytes);
      const tar = spawnSync('tar', ['-xzf', path.join(tmp, 'node.tar.gz'), '-C', tmp], { encoding: 'utf8' });
      if (tar.status !== 0) throw new Error(`tar: ${tar.stderr}`);
      try { renameSync(path.join(tmp, NAME), path.join(CACHE, NAME)); } catch (e) { if (!existsSync(bin)) throw e; }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  const got = versionOf(bin);
  if (got !== PRODUCTION_NODE_VERSION) throw new Error(`${bin} is ${got ?? 'not a Node'}, not ${PRODUCTION_NODE_VERSION}`);
  return bin;
}

let found;
/** Path of the production Node: FLOWMIC_PRODUCTION_NODE, or the official build, fetched once into `.local/`. */
export const productionNode = () => (found ??= find());

/** What a cloud relay is started with. Without the production Node the cases still run, on this one, and G36 fails. */
export async function cloudRelayNode() {
  if (!productionNodeApplies()) return process.execPath;
  try { return await productionNode(); } catch { return process.execPath; }
}

// `node verify/golden/production-node.mjs` prints the path (for a test run on it).
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.stdout.write(`${await productionNode()}\n`);
