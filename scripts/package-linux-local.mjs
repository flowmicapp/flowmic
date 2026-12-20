#!/usr/bin/env node
// Assemble Linux artifacts locally after a successful Tauri build.
//
// This is deliberately separate from publish.mjs: it reads build output and
// writes only under `.local/linux-artifacts/`. It does not run release gates,
// upload, deploy, update a manifest, or touch the shared `publish/` directory.
//
// Output shape:
//   .local/linux-artifacts/<version>/
//     *.deb      + sha256 sidecar
//     FlowMic-<version>-portable-linux-x64.zip + sha256 sidecar
//     .flowmic-linux-artifacts.json
//
// NR-114: the .deb Tauri built is rewritten to Debian package name `flowmic`
// (scripts/linux-deb-package-name.mjs says why Tauri cannot be told) BEFORE any
// check below reads it; every check and the staged copy use the rewritten file.
//
// NR-107 + Ubuntu 22.04 Jammy ceiling:
//   Every build runs inside `bash scripts/linux-jammy-build.sh` so binaries stay
//   within Ubuntu 22.04 symbol ceilings (`GLIBC_2.35`, `GLIBCXX_3.4.30`,
//   `CXXABI_1.3.13`, `GCC_12.0.0`). Staging runs into a scratch sibling dir and
//   verifies the final `.deb` and `.zip` through `linux-shipped-bytes-gate.mjs`
//   before moving them into `.local/linux-artifacts/<version>/`.

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUNDLED_NODE } from './vendor/bundled-node.mjs';
import { assertNoDevCopy } from './linux-dev-copy-gate.mjs';
import { runLinuxGlibcCeilingGate } from './linux-glibc-ceiling-gate.mjs';
import { runLinuxRuntimeDepsGate } from './linux-runtime-deps-gate.mjs';
import { renameDebPackage } from './linux-deb-package-name.mjs';
import { LINUX_PORTABLE_REAL_EXE } from './linux-portable-modes.mjs';
import {
  DEB_NOTICE_PATH,
  LINUX_LAUNCHER_DIR,
  LINUX_PLATFORM,
  currentHead,
  renderLinuxReadme,
  verifyBuildStamp,
  verifyLinuxShippedBytes,
  verifyPinnedNode,
} from './linux-shipped-bytes-gate.mjs';
import {
  LINUX_PORTABLE_DIR_NAME,
  packPortable,
  sidecarLine,
} from './pack-portable.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..');
export const OUTPUT_MARKER = '.flowmic-linux-artifacts.json';
const LINUX_RESOURCE_DIR = 'FlowMic';

export {
  DEB_NOTICE_PATH,
  LINUX_LAUNCHER_DIR,
  LINUX_PLATFORM,
  currentHead,
  renderLinuxReadme,
  verifyBuildStamp,
  verifyPinnedNode,
};

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function requireFile(path, label) {
  if (!existsSync(path) || !statSync(path).isFile()) {
    throw new Error(`${label} missing at ${path}`);
  }
  if (statSync(path).size === 0) throw new Error(`${label} is empty at ${path}`);
  return path;
}

function requireDirectory(path, label) {
  if (!existsSync(path) || !statSync(path).isDirectory()) {
    throw new Error(`${label} missing at ${path}`);
  }
  return path;
}

export function readOsRelease(osReleasePath = '/etc/os-release') {
  if (!existsSync(osReleasePath)) return { id: null, versionId: null };
  const fields = {};
  for (const line of readFileSync(osReleasePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    fields[key] = val;
  }
  return { id: fields.ID ?? null, versionId: fields.VERSION_ID ?? null };
}

export function findVersionedArtifact(dir, version, suffix) {
  requireDirectory(dir, `${suffix} bundle directory`);
  const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedSuffix = suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const artifactName = new RegExp(`(?:^|[-_])${escapedVersion}[-_]amd64${escapedSuffix}$`, 'i');
  const matches = readdirSync(dir)
    .filter((name) => artifactName.test(name))
    .sort();
  if (matches.length !== 1) {
    throw new Error(
      `expected exactly one ${version} ${suffix} in ${dir}, found ${matches.length}: ` +
        (matches.join(', ') || '(none)'),
    );
  }
  return requireFile(join(dir, matches[0]), `${suffix} artifact`);
}

function runExtractor(command, args, cwd, label) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${label} failed (${result.error?.message ?? `exit ${result.status}`}): ` +
        `${(result.stderr || result.stdout || '').trim()}`,
    );
  }
}

export function extractLinuxBundle(kind, artifactPath, destination) {
  if (process.platform !== 'linux') {
    throw new Error(`real Linux bundle extraction requires Linux, got ${process.platform}`);
  }
  const absoluteArtifact = resolve(artifactPath);
  if (kind === 'deb') {
    runExtractor('dpkg-deb', ['-x', absoluteArtifact, destination], destination, 'dpkg-deb extraction');
    return {
      executable: join(destination, 'usr', 'bin', 'flowmic-desktop'),
      node: join(destination, 'usr', 'lib', LINUX_RESOURCE_DIR, 'resources', 'node'),
      notice: join(destination, DEB_NOTICE_PATH),
    };
  }
  throw new Error(`unknown Linux bundle kind ${JSON.stringify(kind)}`);
}

export function verifyArtifactPayload({
  kind,
  artifactPath,
  repoRoot,
  expectedBuildSha,
  pin,
  probeVersion,
  extractBundle,
  noticePath,
}) {
  const scratchRoot = join(repoRoot, '.local');
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, `linux-${kind}-inspect-`));
  try {
    const payload = extractBundle(kind, artifactPath, scratch);
    verifyBuildStamp(payload.executable, expectedBuildSha);
    if (kind === 'deb') {
      requireFile(payload.notice ?? '', `.deb ${DEB_NOTICE_PATH}`);
      if (!readFileSync(payload.notice).equals(readFileSync(noticePath))) {
        throw new Error(`.deb ${DEB_NOTICE_PATH} differs from the repository NOTICE`);
      }
    }
    const node = verifyPinnedNode(payload.node, pin, probeVersion);
    return {
      executableSha256: sha256(payload.executable),
      nodeSha256: node.sha256,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function parseOwnedMarker(dirPath, version) {
  const marker = join(dirPath, OUTPUT_MARKER);
  if (!existsSync(marker)) return { exists: false, owned: false };
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(marker, 'utf8'));
  } catch {
    return { exists: true, owned: false, invalidJson: true, marker };
  }
  const owned =
    recorded?.owner === 'package-linux-local' &&
    recorded?.platform === LINUX_PLATFORM &&
    recorded?.version === version;
  return { exists: true, owned, invalidJson: false, marker };
}

/** Verify ownership of an existing `outDir` and remove it before staging. */
function assertAndCleanOwnedOutput(outDir, version) {
  if (!existsSync(outDir)) return;
  const info = lstatSync(outDir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`output path must be a real directory, not a link or file: ${outDir}`);
  }
  const entries = readdirSync(outDir);
  const status = parseOwnedMarker(outDir, version);
  if (!status.exists && entries.length > 0) {
    throw new Error(`refusing non-empty output directory not created by this producer: ${outDir}`);
  }
  if (status.exists) {
    if (status.invalidJson) throw new Error(`output ownership marker is not valid JSON: ${status.marker}`);
    if (!status.owned) throw new Error(`output ownership marker does not match ${LINUX_PLATFORM} ${version}: ${status.marker}`);
  }
  rmSync(outDir, { recursive: true, force: true });
}

/** Remove leftover `.staging-<version>-*` siblings owned by this script from an earlier killed run. */
function cleanOwnedStagingSiblings(outDir, version) {
  const resolvedOut = resolve(outDir);
  const outParent = dirname(resolvedOut);
  if (!existsSync(outParent)) return;
  const prefix = `.staging-${basename(resolvedOut)}-`;
  for (const name of readdirSync(outParent)) {
    if (!name.startsWith(prefix)) continue;
    const candidate = join(outParent, name);
    const info = lstatSync(candidate);
    if (info.isSymbolicLink() || !info.isDirectory()) continue;
    const status = parseOwnedMarker(candidate, version);
    const removable = status.exists ? status.owned : readdirSync(candidate).length === 0;
    if (removable) rmSync(candidate, { recursive: true, force: true });
  }
}

/** Compile the NR-107 launcher with the build distro's C compiler. */
export function buildLinuxLauncher({ source, output }) {
  const compiler = process.env.FLOWMIC_CC || 'cc';
  const result = spawnSync(
    compiler,
    ['-std=c11', '-O2', '-s', '-Wall', '-Wextra', '-Werror', '-Wl,--as-needed', '-o', output, source],
    { encoding: 'utf8' },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `Linux launcher compile failed (${compiler}: ${result.error?.message ?? `exit ${result.status}`}): ` +
        `${(result.stderr || result.stdout || '').trim()}`,
    );
  }
  return requireFile(output, 'compiled Linux launcher');
}

function copyWithSidecar(source, outDir) {
  const name = basename(source);
  const destination = join(outDir, name);
  copyFileSync(source, destination);
  const hash = sha256(destination);
  writeFileSync(`${destination}.sha256`, sidecarLine(hash, name));
  return { name, path: destination, bytes: statSync(destination).size, sha256: hash };
}

export function stageLinuxArtifacts({
  repoRoot = REPO_ROOT,
  targetDir = join(repoRoot, 'apps', 'desktop', 'src-tauri', 'target'),
  outDir,
  version,
  expectedBuildSha = currentHead(repoRoot),
  pin = BUNDLED_NODE[LINUX_PLATFORM],
  probeVersion,
  extractBundle = extractLinuxBundle,
  buildLauncher = buildLinuxLauncher,
  runtimeDepsGate = runLinuxRuntimeDepsGate,
  glibcCeilingGate = runLinuxGlibcCeilingGate,
  shippedBytesGate = verifyLinuxShippedBytes,
  renameDeb = renameDebPackage,
  osReleasePath = '/etc/os-release',
  log = (message) => console.log(`· ${message}`),
}) {
  if (!outDir) throw new Error('outDir is required');
  if (!version) throw new Error('version is required');

  // Remove any stale owned `<version>` directory and leftover `.staging-*`
  // siblings upfront so a failed or killed run never leaves partial/stale files behind.
  assertAndCleanOwnedOutput(outDir, version);
  cleanOwnedStagingSiblings(outDir, version);

  const releaseDir = join(targetDir, 'release');
  const tauriDeb = findVersionedArtifact(join(releaseDir, 'bundle', 'deb'), version, '.deb');
  const executable = requireFile(join(releaseDir, 'flowmic-desktop'), 'Linux release executable');
  const resources = join(repoRoot, 'apps', 'desktop', 'src-tauri', 'resources');
  const stagedNode = requireFile(join(resources, 'node'), 'staged Linux Node runtime');
  const serverJs = requireFile(join(resources, 'server.js'), 'staged server.js');
  const serverPackage = requireFile(join(resources, 'package.json'), 'staged resources/package.json');
  const nodeModules = requireDirectory(join(resources, 'node_modules'), 'staged resources/node_modules');
  const notice = requireFile(join(repoRoot, 'NOTICE'), 'repository NOTICE');

  verifyPinnedNode(stagedNode, pin, probeVersion);
  verifyBuildStamp(executable, expectedBuildSha);

  // NR-114: from here on `deb` is the rewritten file (same name, Package: flowmic).
  const renameRoot = join(repoRoot, '.local');
  mkdirSync(renameRoot, { recursive: true });
  const renameScratch = mkdtempSync(join(renameRoot, 'linux-deb-named-'));
  try {
    const deb = renameDeb({
      debPath: tauriDeb,
      outPath: join(renameScratch, basename(tauriDeb)),
      scratchRoot: renameRoot,
    });
    log(`set the .deb package name (${basename(deb)})`);
    return stageFromNamedDeb({
      repoRoot, version, expectedBuildSha, pin, probeVersion, extractBundle, buildLauncher,
      runtimeDepsGate, glibcCeilingGate, shippedBytesGate, osReleasePath, log, outDir,
      deb, executable, stagedNode, serverJs, serverPackage, nodeModules, notice,
    });
  } finally {
    rmSync(renameScratch, { recursive: true, force: true });
  }
}

function stageFromNamedDeb({
  repoRoot, version, expectedBuildSha, pin, probeVersion, extractBundle, buildLauncher,
  runtimeDepsGate, glibcCeilingGate, shippedBytesGate, osReleasePath, log, outDir,
  deb, executable, stagedNode, serverJs, serverPackage, nodeModules, notice,
}) {
  for (const [kind, artifactPath] of [['deb', deb]]) {
    const measured = verifyArtifactPayload({
      kind,
      artifactPath,
      repoRoot,
      expectedBuildSha,
      pin,
      probeVersion,
      extractBundle,
      noticePath: notice,
    });
    log(`verified ${kind} payload (exe ${measured.executableSha256.slice(0, 12)}…, node ${measured.nodeSha256.slice(0, 12)}…)`);
  }

  const launcherSource = requireFile(join(repoRoot, LINUX_LAUNCHER_DIR, 'flowmic-launcher.c'), 'Linux launcher source');
  const readmeTemplate = requireFile(join(repoRoot, LINUX_LAUNCHER_DIR, 'README-LINUX.txt'), 'README-LINUX.txt template');
  const scratchRoot = join(repoRoot, '.local');
  mkdirSync(scratchRoot, { recursive: true });
  const launcherScratch = mkdtempSync(join(scratchRoot, 'linux-launcher-'));
  let launcherBytes;
  let readmeText;
  try {
    const launcher = buildLauncher({ source: launcherSource, output: join(launcherScratch, 'flowmic-desktop') });
    const readme = join(launcherScratch, 'README-LINUX.txt');
    readmeText = renderLinuxReadme(readFileSync(readmeTemplate, 'utf8'), version);
    writeFileSync(readme, readmeText);
    runtimeDepsGate({
      executable,
      node: stagedNode,
      resourcesDir: nodeModules,
      debPath: deb,
      launcherPath: launcher,
      launcherTarget: LINUX_PORTABLE_REAL_EXE,
      readmePath: readme,
      log,
    });
    glibcCeilingGate({
      executable,
      launcherPath: launcher,
      node: stagedNode,
      resourcesDir: nodeModules,
      log,
    });
    launcherBytes = readFileSync(launcher);
    assertNoDevCopy('the Linux portable bundle', [
      { file: 'flowmic-desktop (launcher)', bytes: launcherBytes },
      { file: 'README-LINUX.txt', bytes: Buffer.from(readmeText, 'utf8') },
    ]);
  } finally {
    rmSync(launcherScratch, { recursive: true, force: true });
  }

  const resolvedOutDir = resolve(outDir);
  const outParent = dirname(resolvedOutDir);
  mkdirSync(outParent, { recursive: true });
  const stagingDir = mkdtempSync(join(outParent, `.staging-${basename(resolvedOutDir)}-`));
  try {
    writeFileSync(
      join(stagingDir, OUTPUT_MARKER),
      `${JSON.stringify({ owner: 'package-linux-local', platform: LINUX_PLATFORM, version, staging: true })}\n`,
    );
    const stagedDeb = copyWithSidecar(deb, stagingDir);
    log(`staged ${stagedDeb.name} (${stagedDeb.bytes} bytes)`);

    const portableDir = join(stagingDir, LINUX_PORTABLE_DIR_NAME);
    mkdirSync(join(portableDir, 'resources'), { recursive: true });
    writeFileSync(join(portableDir, 'flowmic-desktop'), launcherBytes);
    copyFileSync(executable, join(portableDir, LINUX_PORTABLE_REAL_EXE));
    copyFileSync(stagedNode, join(portableDir, 'node'));
    copyFileSync(notice, join(portableDir, 'NOTICE'));
    writeFileSync(join(portableDir, 'README-LINUX.txt'), readmeText);
    copyFileSync(serverJs, join(portableDir, 'resources', 'server.js'));
    copyFileSync(serverPackage, join(portableDir, 'resources', 'package.json'));
    cpSync(nodeModules, join(portableDir, 'resources', 'node_modules'), {
      recursive: true,
      dereference: true,
    });
    if (process.platform !== 'win32') {
      chmodSync(join(portableDir, 'flowmic-desktop'), 0o755);
      chmodSync(join(portableDir, LINUX_PORTABLE_REAL_EXE), 0o755);
      chmodSync(join(portableDir, 'node'), 0o755);
    }

    verifyPinnedNode(join(portableDir, 'node'), pin, probeVersion);
    verifyBuildStamp(join(portableDir, LINUX_PORTABLE_REAL_EXE), expectedBuildSha);
    const portable = packPortable({
      outDir: stagingDir,
      version,
      platform: LINUX_PLATFORM,
      dirName: LINUX_PORTABLE_DIR_NAME,
      log,
    });
    log(`staged ${portable.zipName} (${portable.size} bytes)`);
    rmSync(portableDir, { recursive: true, force: true });

    const marker = {
      owner: 'package-linux-local',
      platform: LINUX_PLATFORM,
      version,
      commitSha: expectedBuildSha,
      debSha256: stagedDeb.sha256,
      zipSha256: portable.hash,
      buildOs: readOsRelease(osReleasePath),
    };
    writeFileSync(join(stagingDir, OUTPUT_MARKER), `${JSON.stringify(marker, null, 2)}\n`);

    // Final check on the actual deliverable `.deb` and `.zip` bytes before claiming `outDir`.
    const gateRes = shippedBytesGate({
      debPath: stagedDeb.path,
      zipPath: portable.zipPath,
      version,
      expectedBuildSha,
      repoRoot,
      pin,
      probeVersion,
      log,
    });
    if (gateRes?.debSha256 !== stagedDeb.sha256) {
      throw new Error(
        `shipped-bytes gate verified .deb sha256 (${gateRes?.debSha256 ?? 'missing'}) does not match staged ${stagedDeb.sha256}`,
      );
    }
    if (gateRes?.zipSha256 !== portable.hash) {
      throw new Error(
        `shipped-bytes gate verified .zip sha256 (${gateRes?.zipSha256 ?? 'missing'}) does not match staged ${portable.hash}`,
      );
    }

    if (process.platform !== 'win32') chmodSync(stagingDir, 0o755);
    renameSync(stagingDir, outDir);
    return {
      deb: { ...stagedDeb, path: join(outDir, stagedDeb.name) },
      portable: { ...portable, zipPath: join(outDir, portable.zipName) },
      marker,
    };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg !== '--target-dir' && arg !== '--out-dir') {
      throw new Error(`unknown argument ${JSON.stringify(arg)}; expected --target-dir <path> or --out-dir <path>`);
    }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`${arg} requires a path`);
    parsed[arg.slice(2).replace('-dir', 'Dir')] = resolve(value);
    i += 1;
  }
  return parsed;
}

function main(argv) {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error(`Linux local packaging requires linux-x64, got ${process.platform}-${process.arch}`);
  }
  const args = parseArgs(argv);
  const version = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version;
  const targetDir = args.targetDir ?? resolve(process.env.CARGO_TARGET_DIR ?? join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'target'));
  const outDir = args.outDir ?? join(REPO_ROOT, '.local', 'linux-artifacts', version);
  const result = stageLinuxArtifacts({
    targetDir,
    outDir,
    version,
    log: (message) => console.log(`· ${message}`),
  });
  console.log(`LOCAL LINUX ARTIFACTS READY: ${outDir}`);
  console.log(`  deb: ${result.deb.name}`);
  console.log(`  portable: ${result.portable.zipName} (top-level ${LINUX_PORTABLE_DIR_NAME}/)`);
}

const thisFile = fileURLToPath(import.meta.url);
const argvEntry = process.argv[1] ? resolve(process.argv[1]) : null;
const sameEntry = (a, b) => {
  const canon = (path) => { try { return realpathSync(path); } catch { return resolve(path); } };
  const left = normalize(canon(a));
  const right = normalize(canon(b));
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};
if (argvEntry && sameEntry(thisFile, argvEntry)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`LOCAL LINUX PACKAGING FAILED: ${error.message}`);
    process.exit(1);
  }
}
