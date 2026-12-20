#!/usr/bin/env node
// Shared verifier for the actual Linux deliverable bytes (.deb and portable .zip).
//
// Extracts the delivered archive(s) into a scratch directory under `<repoRoot>/.local/`
// (never `/tmp`), removes scratch in `finally`, and runs every check on the
// EXTRACTED trees only. Nothing here trusts the loose `FlowMic-linux-x64/`
// staging sibling or host build directories.

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

import { readStampValues } from './build-stamp/artifact-sha-gate.mjs';
import { STAMP_PREFIX } from './build-stamp/require-clean-sha.mjs';
import { parseDebControl } from './linux-deb-package-name.mjs';
import { assertLinuxZipHasNoDevCopy, assertNoDevCopy } from './linux-dev-copy-gate.mjs';
import { JAMMY_BUILD_COMMAND, assertObjdumpAvailable, runLinuxGlibcCeilingGate } from './linux-glibc-ceiling-gate.mjs';
import { LINUX_PORTABLE_EXECUTABLES, LINUX_PORTABLE_REAL_EXE, normalizeLinuxPortableModes } from './linux-portable-modes.mjs';
import { runLinuxDebRuntimeDepsGate, runLinuxPortableRuntimeDepsGate } from './linux-runtime-deps-gate.mjs';
import { LINUX_PORTABLE_DIR_NAME, verifyPortableArchive, walkPortableTree } from './pack-portable.mjs';
import { extractZipEntry, listZipEntries } from './release-portable-cjk-scan.mjs';
import { BUNDLED_NODE } from './vendor/bundled-node.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..');
export const LINUX_PLATFORM = 'linux-x64';
export const LINUX_LAUNCHER_DIR = join('apps', 'desktop', 'linux-launcher');
/** Where the .deb carries the aggregate NOTICE (tauri.linux.conf.json bundle.linux.deb.files). */
export const DEB_NOTICE_PATH = join('usr', 'share', 'doc', 'flowmic', 'NOTICE');

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sha256(path) {
  return sha256Bytes(readFileSync(path));
}

/** Verify `relPath` under `rootDir` is a regular non-empty file with no symlink segments inside `rootDir`. */
function assertNoSymlinkComponents(rootDir, relPath, label) {
  const parts = relPath.split(sep).filter(Boolean);
  let cur = rootDir;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]);
    let info;
    try {
      info = lstatSync(cur);
    } catch {
      throw new Error(`${label} missing at ${cur}`);
    }
    if (info.isSymbolicLink()) {
      throw new Error(`${label} must be a regular file and not traverse symlinks (found symlink at ${cur})`);
    }
    const isLast = i === parts.length - 1;
    if (isLast ? !info.isFile() : !info.isDirectory()) {
      throw new Error(`${label} ${isLast ? 'is not a regular file' : 'parent is not a directory'} at ${cur}`);
    }
    if (isLast && info.size === 0) {
      throw new Error(`${label} is empty at ${cur}`);
    }
  }
  return cur;
}

export function requireNonEmptyFile(path, label) {
  if (!path || !existsSync(path) || !statSync(path).isFile()) {
    throw new Error(`${label} missing at ${path}`);
  }
  if (statSync(path).size === 0) throw new Error(`${label} is empty at ${path}`);
  return path;
}

export function currentHead(repoRoot = REPO_ROOT) {
  const value = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error(`git rev-parse HEAD returned invalid sha ${JSON.stringify(value)}`);
  return value;
}

export function verifyBuildStamp(executablePath, expectedBuildSha) {
  requireNonEmptyFile(executablePath, 'Linux release executable');
  if (!/^[0-9a-f]{40}$/.test(expectedBuildSha ?? '')) {
    throw new Error(`expected build sha must be 40 lowercase hex, got ${JSON.stringify(expectedBuildSha)}`);
  }
  const bytes = readFileSync(executablePath);
  for (const refused of [`${STAMP_PREFIX}unstamped-dev`, `${STAMP_PREFIX}nogit`, `${STAMP_PREFIX}dirty-`]) {
    if (bytes.includes(Buffer.from(refused))) {
      throw new Error(
        `Linux release executable carries refused build stamp ${refused} — build with \`${JAMMY_BUILD_COMMAND}\``,
      );
    }
  }
  const expected = `${STAMP_PREFIX}${expectedBuildSha}`;
  if (!bytes.includes(Buffer.from(expected))) {
    throw new Error(
      `Linux release executable does not carry current ${expected}; refusing an unstamped or stale binary — ` +
        `build with \`${JAMMY_BUILD_COMMAND}\``,
    );
  }
  const stamps = readStampValues(bytes);
  const unexpected = stamps.filter((s) => s !== expectedBuildSha);
  if (unexpected.length > 0) {
    throw new Error(
      `Linux release executable carries unexpected build stamp(s) ${unexpected.join(', ')} (expected only ${expectedBuildSha}) — ` +
        `build with \`${JAMMY_BUILD_COMMAND}\``,
    );
  }
  return expectedBuildSha;
}

export function verifyPinnedNode(
  nodePath,
  pin = BUNDLED_NODE[LINUX_PLATFORM],
  probeVersion = (path) => execFileSync(path, ['--version'], { encoding: 'utf8' }).trim(),
) {
  requireNonEmptyFile(nodePath, 'staged Linux Node runtime');
  if (!pin) throw new Error(`no ${LINUX_PLATFORM} entry in scripts/vendor/bundled-node.mjs`);
  const measured = {
    version: probeVersion(nodePath),
    bytes: statSync(nodePath).size,
    sha256: sha256(nodePath),
  };
  const problems = [];
  if (measured.version !== pin.version) problems.push(`version=${measured.version}, declared=${pin.version}`);
  if (measured.bytes !== pin.bytes) problems.push(`bytes=${measured.bytes}, declared=${pin.bytes}`);
  if (measured.sha256 !== pin.sha256) problems.push(`sha256=${measured.sha256}, declared=${pin.sha256}`);
  if (problems.length > 0) {
    throw new Error(`staged Linux Node is not the pinned runtime: ${problems.join('; ')}`);
  }
  return measured;
}

/** README-LINUX.txt with the release version filled in; refuses a template
 *  that still carries a placeholder after rendering. */
export function renderLinuxReadme(template, version) {
  const text = template.replaceAll('{{VERSION}}', version);
  if (/\{\{[A-Z_]+\}\}/.test(text)) throw new Error('README-LINUX.txt has an unrendered placeholder');
  return text;
}

function assertDpkgDebAvailable() {
  const result = spawnSync('dpkg-deb', ['--version'], { encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') {
    throw new Error('missing required tool `dpkg-deb` — cannot extract .deb package for verification');
  }
  if (result.error || result.status !== 0) {
    throw new Error(
      `required tool \`dpkg-deb\` failed (${result.error?.message ?? `exit ${result.status}`}): ` +
        `${(result.stderr || result.stdout || '').trim()}`,
    );
  }
}

function runDpkgDeb(args, label) {
  const result = spawnSync('dpkg-deb', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      throw new Error('missing required tool `dpkg-deb` — cannot extract .deb package for verification');
    }
    throw new Error(`${label} failed (${result.error.message})`);
  }
  if (result.status !== 0) {
    throw new Error(`${label} failed (exit ${result.status}): ${(result.stderr || result.stdout || '').trim()}`);
  }
}

export function extractDebTree(debPath, dataDir, controlDir) {
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(controlDir, { recursive: true });
  runDpkgDeb(['-x', resolve(debPath), dataDir], 'dpkg-deb -x');
  runDpkgDeb(['-e', resolve(debPath), controlDir], 'dpkg-deb -e');
  const controlPath = join(controlDir, 'control');
  requireNonEmptyFile(controlPath, '.deb DEBIAN/control');
  return {
    dataDir,
    controlDir,
    controlText: readFileSync(controlPath, 'utf8'),
  };
}

/** Require classic EOCD as the final 22 bytes with zero-length archive comment
 *  so trailing polyglot EOCDs inside a ZIP comment cannot diverge from `unzip`. */
export function assertStrictPortableZipContainer(zipBuf, zipName = 'portable.zip') {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error(`${zipName}: not a portable ZIP (file shorter than 22-byte end-of-central-directory record)`);
  }
  const eocdOffset = zipBuf.length - 22;
  if (zipBuf.readUInt32LE(eocdOffset) !== 0x06054b50) {
    throw new Error(
      `${zipName}: end-of-central-directory record must be the last 22 bytes of the file (no archive comment or trailing data allowed)`,
    );
  }
  const commentLen = zipBuf.readUInt16LE(eocdOffset + 20);
  if (commentLen !== 0) {
    throw new Error(
      `${zipName}: ZIP archive comment length must be 0 (got ${commentLen}); end-of-central-directory must be the last 22 bytes of the file`,
    );
  }
}

function centralDirectoryCrcs(zipBuf) {
  assertStrictPortableZipContainer(zipBuf, 'portable ZIP');
  const map = new Map();
  const eocd = zipBuf.length - 22;
  const count = zipBuf.readUInt16LE(eocd + 10);
  let p = zipBuf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i += 1) {
    if (p + 46 > eocd || zipBuf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error(`portable ZIP central-directory record ${i} is corrupt`);
    }
    const crc = zipBuf.readUInt32LE(p + 16);
    const nlen = zipBuf.readUInt16LE(p + 28);
    const elen = zipBuf.readUInt16LE(p + 30);
    const clen = zipBuf.readUInt16LE(p + 32);
    if (p + 46 + nlen + elen + clen > eocd) {
      throw new Error(`portable ZIP central-directory record ${i} exceeds directory boundary`);
    }
    const name = zipBuf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    map.set(name, crc);
    p += 46 + nlen + elen + clen;
  }
  return map;
}

export function extractPortableZipTree(zipPath, destDir, preloadedBuf = null) {
  const zipName = basename(zipPath);
  const zipBuf = preloadedBuf ?? readFileSync(zipPath);
  assertStrictPortableZipContainer(zipBuf, zipName);
  const normalized = normalizeLinuxPortableModes(zipBuf, LINUX_PORTABLE_DIR_NAME);
  if (!zipBuf.equals(normalized)) {
    throw new Error(
      `${zipName}: portable ZIP UNIX modes or creator metadata do not match normalized 0755/0644 rules`,
    );
  }
  const { entries, reason } = listZipEntries(zipBuf);
  if (reason) throw new Error(`${zipName}: cannot read portable ZIP (${reason})`);
  const crcByName = centralDirectoryCrcs(zipBuf);
  const bundleRoot = resolve(destDir, LINUX_PORTABLE_DIR_NAME);
  mkdirSync(bundleRoot, { recursive: true });

  for (const entry of entries) {
    const target = resolve(destDir, entry.name);
    if (target !== bundleRoot && !target.startsWith(`${bundleRoot}${sep}`)) {
      throw new Error(`${zipName}: entry ${JSON.stringify(entry.name)} escapes ${LINUX_PORTABLE_DIR_NAME}/`);
    }
    if (entry.isDir) {
      mkdirSync(target, { recursive: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    const bytes = extractZipEntry(zipBuf, entry);
    if (!bytes) throw new Error(`${zipName}: failed to extract ${entry.name}`);
    if (bytes.length !== entry.usize) {
      throw new Error(`${zipName}: extracted size mismatch for ${entry.name} (${bytes.length} vs ${entry.usize})`);
    }
    const expectedCrc = crcByName.get(entry.name);
    if (expectedCrc !== undefined && crc32(bytes) !== expectedCrc) {
      throw new Error(`${zipName}: CRC mismatch extracting ${entry.name}`);
    }
    writeFileSync(target, bytes);
    if (process.platform !== 'win32') {
      const isExec = LINUX_PORTABLE_EXECUTABLES.some((name) => entry.name === `${LINUX_PORTABLE_DIR_NAME}/${name}`);
      chmodSync(target, isExec ? 0o755 : 0o644);
    }
  }

  const sourceFiles = walkPortableTree(bundleRoot);
  verifyPortableArchive(zipBuf, sourceFiles, LINUX_PORTABLE_DIR_NAME);
  return { zipBuf, bundleDir: bundleRoot };
}

function verifyExtractedDeb({
  debPath,
  debDataDir,
  debControlDir,
  version,
  expectedBuildSha,
  noticePath,
  pin,
  probeVersion,
  extractDeb,
  runtimeDepsDebGate,
  glibcCeilingGate,
  log,
}) {
  requireNonEmptyFile(debPath, '.deb package');
  const debBytes = readFileSync(debPath);
  if (debBytes.length === 0) throw new Error(`.deb package is empty at ${debPath}`);
  const debSha256 = sha256Bytes(debBytes);
  let extracted;
  if (extractDeb === extractDebTree) {
    const debSnapshot = join(dirname(debDataDir), 'verified-input.deb');
    writeFileSync(debSnapshot, debBytes);
    extracted = extractDeb(debSnapshot, debDataDir, debControlDir);
  } else {
    extracted = extractDeb(debPath, debDataDir, debControlDir);
    if (sha256Bytes(readFileSync(debPath)) !== debSha256) {
      throw new Error(`.deb package changed on disk during verification at ${debPath}`);
    }
  }
  const debExe = assertNoSymlinkComponents(
    extracted.dataDir,
    join('usr', 'bin', 'flowmic-desktop'),
    '.deb usr/bin/flowmic-desktop',
  );
  const debNode = assertNoSymlinkComponents(
    extracted.dataDir,
    join('usr', 'lib', 'FlowMic', 'resources', 'node'),
    '.deb resources/node',
  );
  const debNotice = assertNoSymlinkComponents(
    extracted.dataDir,
    DEB_NOTICE_PATH,
    `.deb ${DEB_NOTICE_PATH}`,
  );
  const debServerJs = assertNoSymlinkComponents(
    extracted.dataDir,
    join('usr', 'lib', 'FlowMic', 'resources', 'server.js'),
    '.deb resources/server.js',
  );
  const debServerPkg = assertNoSymlinkComponents(
    extracted.dataDir,
    join('usr', 'lib', 'FlowMic', 'resources', 'package.json'),
    '.deb resources/package.json',
  );

  verifyBuildStamp(debExe, expectedBuildSha);
  if (!readFileSync(debNotice).equals(readFileSync(noticePath))) {
    throw new Error(`.deb ${DEB_NOTICE_PATH} differs from the repository NOTICE`);
  }
  const nodeMeasured = verifyPinnedNode(debNode, pin, probeVersion);
  const debFields = parseDebControl(extracted.controlText);
  if (!debFields.Version) {
    throw new Error(`.deb DEBIAN/control is missing required Version: field (expected ${version})`);
  }
  if (debFields.Version !== version) {
    throw new Error(`.deb DEBIAN/control Version (${debFields.Version}) does not match expected version (${version})`);
  }
  requireNonEmptyFile(debServerJs, '.deb resources/server.js');
  requireNonEmptyFile(debServerPkg, '.deb resources/package.json');

  runtimeDepsDebGate({
    treeDir: extracted.dataDir,
    executable: debExe,
    node: debNode,
    debControlText: extracted.controlText,
    log,
  });
  glibcCeilingGate({
    treeDir: extracted.dataDir,
    executable: debExe,
    node: debNode,
    log,
  });

  return {
    controlText: extracted.controlText,
    debSha256,
    executableSha256: sha256(debExe),
    nodeSha256: nodeMeasured.sha256,
    version,
  };
}

function verifyExtractedZip({
  zipPath,
  zipExtractDir,
  version,
  expectedBuildSha,
  noticePath,
  readmeTemplatePath,
  pin,
  probeVersion,
  debControlText,
  extractZip,
  runtimeDepsPortableGate,
  glibcCeilingGate,
  log,
}) {
  requireNonEmptyFile(zipPath, 'portable Linux zip');
  const zipBytes = readFileSync(zipPath);
  if (zipBytes.length === 0) throw new Error(`portable Linux zip is empty at ${zipPath}`);
  const zipSha256 = sha256Bytes(zipBytes);
  let extractedZip;
  if (extractZip === extractPortableZipTree) {
    extractedZip = extractPortableZipTree(zipPath, zipExtractDir, zipBytes);
  } else {
    extractedZip = extractZip(zipPath, zipExtractDir);
    if (sha256Bytes(readFileSync(zipPath)) !== zipSha256) {
      throw new Error(`portable Linux zip changed on disk during verification at ${zipPath}`);
    }
    if (Buffer.isBuffer(extractedZip?.zipBuf) && sha256Bytes(extractedZip.zipBuf) !== zipSha256) {
      throw new Error(`portable Linux zip extracted buffer does not match ${zipPath}`);
    }
  }
  const { zipBuf, bundleDir } = extractedZip;

  const zipLauncher = requireNonEmptyFile(join(bundleDir, 'flowmic-desktop'), 'portable flowmic-desktop launcher');
  const zipExe = join(bundleDir, LINUX_PORTABLE_REAL_EXE);
  const zipNode = join(bundleDir, 'node');
  const zipNotice = requireNonEmptyFile(join(bundleDir, 'NOTICE'), 'portable NOTICE');
  const zipReadme = requireNonEmptyFile(join(bundleDir, 'README-LINUX.txt'), 'portable README-LINUX.txt');
  requireNonEmptyFile(join(bundleDir, 'resources', 'server.js'), 'portable resources/server.js');
  requireNonEmptyFile(join(bundleDir, 'resources', 'package.json'), 'portable resources/package.json');

  verifyBuildStamp(zipExe, expectedBuildSha);
  const nodeMeasured = verifyPinnedNode(zipNode, pin, probeVersion);
  if (!readFileSync(zipNotice).equals(readFileSync(noticePath))) {
    throw new Error('portable NOTICE differs from the repository NOTICE');
  }
  const expectedReadme = renderLinuxReadme(readFileSync(readmeTemplatePath, 'utf8'), version);
  const actualReadme = readFileSync(zipReadme, 'utf8');
  if (actualReadme !== expectedReadme) {
    throw new Error('portable README-LINUX.txt does not match rendered repository template');
  }

  assertLinuxZipHasNoDevCopy(zipBuf, basename(zipPath));
  assertNoDevCopy('the Linux portable bundle', [
    { file: 'flowmic-desktop (launcher)', bytes: readFileSync(zipLauncher) },
    { file: 'README-LINUX.txt', bytes: Buffer.from(actualReadme, 'utf8') },
  ]);

  runtimeDepsPortableGate({
    treeDir: bundleDir,
    executable: zipExe,
    node: zipNode,
    launcherPath: zipLauncher,
    launcherTarget: LINUX_PORTABLE_REAL_EXE,
    readmePath: zipReadme,
    debControlText,
    log,
  });
  glibcCeilingGate({
    treeDir: bundleDir,
    executable: zipExe,
    launcherPath: zipLauncher,
    node: zipNode,
    log,
  });

  return {
    zipSha256,
    executableSha256: sha256(zipExe),
    nodeSha256: nodeMeasured.sha256,
  };
}

/**
 * Verify the actual shipped Linux deliverables (.deb and/or portable .zip) by
 * extracting them under `<repoRoot>/.local/` and verifying the extracted trees.
 */
export function verifyLinuxShippedBytes({
  debPath = null,
  zipPath = null,
  version,
  expectedBuildSha,
  repoRoot = REPO_ROOT,
  pin = BUNDLED_NODE[LINUX_PLATFORM],
  probeVersion,
  extractDeb = extractDebTree,
  extractZip = extractPortableZipTree,
  runtimeDepsPortableGate = runLinuxPortableRuntimeDepsGate,
  runtimeDepsDebGate = runLinuxDebRuntimeDepsGate,
  glibcCeilingGate = runLinuxGlibcCeilingGate,
  log = () => {},
} = {}) {
  if (!debPath && !zipPath) {
    throw new Error('linux shipped-bytes gate: at least one of debPath or zipPath is required');
  }
  if (!version) throw new Error('linux shipped-bytes gate: version is required');
  if (!/^[0-9a-f]{40}$/.test(expectedBuildSha ?? '')) {
    throw new Error(`linux shipped-bytes gate: expectedBuildSha must be 40 lowercase hex, got ${JSON.stringify(expectedBuildSha)}`);
  }
  if (!pin) throw new Error(`no ${LINUX_PLATFORM} entry in scripts/vendor/bundled-node.mjs`);
  if (debPath && extractDeb === extractDebTree) assertDpkgDebAvailable();
  if (glibcCeilingGate === runLinuxGlibcCeilingGate) assertObjdumpAvailable();

  const noticePath = requireNonEmptyFile(join(repoRoot, 'NOTICE'), 'repository NOTICE');
  const readmeTemplatePath = requireNonEmptyFile(
    join(repoRoot, LINUX_LAUNCHER_DIR, 'README-LINUX.txt'),
    'README-LINUX.txt template',
  );

  const scratchRoot = join(repoRoot, '.local');
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, 'linux-shipped-gate-'));

  try {
    let deb = null;
    let zip = null;
    if (debPath) {
      deb = verifyExtractedDeb({
        debPath,
        debDataDir: join(scratch, 'deb-data'),
        debControlDir: join(scratch, 'deb-control'),
        version,
        expectedBuildSha,
        noticePath,
        pin,
        probeVersion,
        extractDeb,
        runtimeDepsDebGate,
        glibcCeilingGate,
        log,
      });
      log(`shipped bytes verified (.deb): exe ${deb.executableSha256.slice(0, 12)}…, node ${deb.nodeSha256.slice(0, 12)}…`);
    }
    if (zipPath) {
      zip = verifyExtractedZip({
        zipPath,
        zipExtractDir: join(scratch, 'zip-extracted'),
        version,
        expectedBuildSha,
        noticePath,
        readmeTemplatePath,
        pin,
        probeVersion,
        debControlText: deb?.controlText ?? null,
        extractZip,
        runtimeDepsPortableGate,
        glibcCeilingGate,
        log,
      });
      log(`shipped bytes verified (.zip): exe ${zip.executableSha256.slice(0, 12)}…, node ${zip.nodeSha256.slice(0, 12)}…`);
    }
    return {
      deb,
      zip,
      debSha256: deb?.debSha256 ?? null,
      zipSha256: zip?.zipSha256 ?? null,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!['--deb', '--zip', '--version', '--sha', '--repo-root'].includes(flag)) {
      throw new Error(`unknown argument ${JSON.stringify(flag)}`);
    }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    const key = flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    opts[key] = ['deb', 'zip', 'repoRoot'].includes(key) ? resolve(value) : value;
    i += 1;
  }
  return opts;
}

function main(argv) {
  const opts = parseCliArgs(argv);
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const version = opts.version ?? JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version;
  const expectedBuildSha = opts.sha ?? currentHead(repoRoot);
  verifyLinuxShippedBytes({
    debPath: opts.deb ?? null,
    zipPath: opts.zip ?? null,
    version,
    expectedBuildSha,
    repoRoot,
    log: (m) => console.log(`· ${m}`),
  });
  console.log('LINUX SHIPPED BYTES GATE PASS');
}

const thisFile = fileURLToPath(import.meta.url);
const argvEntry = process.argv[1] ? resolve(process.argv[1]) : null;
const sameEntry = (a, b) => {
  const canon = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  return normalize(canon(a)) === normalize(canon(b));
};
if (argvEntry && sameEntry(thisFile, argvEntry)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`LINUX SHIPPED BYTES GATE FAILED: ${error.message}`);
    process.exit(1);
  }
}
