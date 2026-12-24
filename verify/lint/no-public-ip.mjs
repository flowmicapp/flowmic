// verify/lint/no-public-ip.mjs
//
// A real person's network address must not be written into the tree.
//
// WHAT HAPPENED: while a production fault was being explained, a visitor's
// address was copied from a server log into a source comment and a test
// comment, together with the clock times of what that visitor did. Both files
// are part of the public repository. Nobody noticed for months, because a
// comment is read as an explanation and not as data about somebody.
//
// THE RULE: an IPv4 address that could belong to anybody on the internet is
// refused, unless the value stands in ALLOWED below with its reason. To write
// about an incident, use a documentation address (203.0.113.0/24,
// 198.51.100.0/24, 192.0.2.0/24): the lesson does not need the real one.
//
// NOT COVERED, so that a PASS is not read as more than it is:
//   - docs/, scratch/ and .claude/: they do not leave the private repository, and
//     they hold measurements of our own servers all over. A person's address does
//     not belong there either, but only a reader catches that;
//   - IPv6 addresses, which visitors on mobile networks often have;
//   - an address written with dashes (as in a host name) or in pieces;
//   - e-mail addresses, account ids, exact clock times.
//
// WHICH FILES: what git would take, tracked or new. A file git ignores (build
// output, a browser cache, a log) is nobody's to commit, and a gate that read it
// would block every commit for something that is not in the repository. Only a
// tree without git (the drill's, an unpacked archive) is walked instead.
//
// The failure names file and line and does not repeat the address: build logs
// are copied around too.
//
// It is not `no-lan-ip`: that one hunts two office ranges in shipped code. This
// one covers comments, tests and scripts as well, and those two ranges are
// left to it.

import { ROOT, walk, readText } from './_util.mjs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { refuseDirectRun } from '../../scripts/module-entrypoint-guard.mjs';

refuseDirectRun(import.meta.url, 'pnpm verify:lint');

export const name = 'no-public-ip';

/** Values in use on purpose. None of them points at a visitor. Every entry must
 *  still be found in the tree: a leftover entry is a hole nobody needs. */
export const ALLOWED = new Map([
  // Placeholders that nobody reads as a real visitor.
  ...['1.1.1.1', '1.2.3.4', '2.2.2.2', '3.3.3.3', '4.4.4.4', '5.5.5.5', '5.6.7.8', '8.8.8.8', '9.9.9.9']
    .map((ip) => [ip, 'made-up test value or a public resolver']),
  ['93.184.216.34', 'example.com, the public target of the BYOK dial tests'],
  // Just outside a private range: the tests need the neighbour of the edge.
  ...['100.128.0.1', '169.200.100.250', '172.15.0.1', '172.32.0.1', '172.77.78.1', '192.169.1.1', '198.51.101.9']
    .map((ip) => [ip, 'neighbour of a private or special range, for the range tests']),
  // Not addresses at all.
  ...['2.5.4.3', '2.5.29.14', '2.5.29.15', '2.5.29.19', '2.5.29.37'].map((ip) => [ip, 'X.509 object identifier']),
  ['7.6.92.0', 'SimplySign Desktop version number'],
]);

// Four numbers with dots, not part of a longer number. What stands before them
// does not matter (`ip_`, `ec2-`, the `\n` of a copied JSON line), except a `v`
// of its own (a version) and a section sign.
const DOTTED = /(?<!\d|\d\.|§ ?|(?<![a-z])v)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\d|\.\d)/gi;

/** True when the address cannot be a person on the internet. */
export function isReserved([a, b, c, d]) {
  return (b === 0 && c === 0 && d === 0) // a whole network, or a version: Chrome/120.0.0.0
    || a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 172 && b === 77 && c === 77) // the office range, no-lan-ip's subject
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113);
}

/** Every public address in `text`, allowed ones included, with its line. */
export function publicAddresses(text) {
  const out = [];
  if (!/\d\.\d{1,3}\.\d{1,3}\.\d/.test(text)) return out; // most files, cheaply
  text.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(DOTTED)) {
      const parts = m.slice(1, 5).map(Number);
      if (parts.some((n) => n > 255) || isReserved(parts)) continue;
      out.push({ ip: m[0], line: i + 1 });
    }
  });
  return out;
}

const NOT_READ = /^(?:docs|scratch|\.claude)\//;
const SELF = 'verify/lint/no-public-ip.mjs';
const EXPORT_MANIFEST = ['scripts/opensource-manifest', 'mjs'].join('.');

/** Paths below `root`, and whether git named them. */
async function filesOf(root) {
  // A hook runs with GIT_DIR and GIT_INDEX_FILE set; `root` alone decides here.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  try {
    const out = execFileSync('git', ['ls-files', '-z', '-co', '--exclude-standard'], {
      cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { git: true, files: [...new Set(out.split('\0').filter(Boolean))] };
  } catch {
    return { git: false, files: (await walk(root)).map((abs) => path.relative(root, abs).split(path.sep).join('/')) };
  }
}

export default async function noPublicIp(root = ROOT) {
  const { git, files } = await filesOf(root);
  const hits = [];
  const used = new Set();
  let scanned = 0;
  let privateTree = false;
  for (const rel of files) {
    if (rel === EXPORT_MANIFEST) privateTree = true;
    if (rel === SELF || NOT_READ.test(rel)) continue;
    const text = await readText(path.join(root, rel));
    if (text === null) continue;
    scanned += 1;
    for (const { ip, line } of publicAddresses(text)) {
      if (ALLOWED.has(ip)) used.add(ip);
      else hits.push(`${rel}:${line}`);
    }
  }
  if (hits.length) {
    return {
      status: 'FAIL',
      detail: `${hits.length} public IPv4 address(es), at ${hits.slice(0, 20).join(' · ')}`
        + ' -- a visitor\'s address must never be in the tree; use 203.0.113.x in comments and tests,'
        + ' or add the value with its reason to ALLOWED in verify/lint/no-public-ip.mjs',
    };
  }
  // The exported tree leaves files out, so only the private tree can say that an
  // entry is unused. No used entry at all means the scan read nothing.
  const unused = [...ALLOWED.keys()].filter((ip) => !used.has(ip));
  if (privateTree && unused.length) {
    return { status: 'FAIL', detail: `ALLOWED entries no longer in the tree, remove them: ${unused.join(', ')}` };
  }
  if (used.size === 0) return { status: 'FAIL', detail: `blind: ${scanned} files read and not one allowed value seen` };
  return { status: 'PASS', detail: `${scanned} files, no public address outside ${ALLOWED.size} allowed values (not read: docs/, scratch/, .claude/${git ? '' : '; no git here, directory walked'})` };
}
