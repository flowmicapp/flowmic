#!/usr/bin/env node
// Stage and attest signed Windows artifacts on the Windows build host for
// hand-off to the Linux release host (scripts/adopt-artifact.mjs --windows-attestation).
//
// Usage:
//   node scripts/windows-stage.mjs [--out <dir>]
//
// Default output directory:
//   apps/desktop/src-tauri/target/windows-stage/<version>/
// (under the gitignored cargo target; never ./publish).
//
// Runs the exact same Windows verification and portable-assembly functions
// scripts/publish.mjs uses, without requiring a Linux delivery-gate receipt or
// an Android APK. Writes the two direct MSIs, the portable zip, a .sha256
// sidecar for each, and windows-attestation.json (written last, only if every
// gate passed and signtool's controls matched { ok: true, positive: 'ok',
// negative: 'unsigned' }).

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { basename, dirname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DESKTOP_BUILD_COMMAND,
  EXE_CONTROL_MARKER,
  verifyArtifactBuildSha,
} from './build-stamp/artifact-sha-gate.mjs';
import { resolveBuildSha } from './build-stamp/require-clean-sha.mjs';
import {
  PORTABLE_DIR_NAME,
  WINDOWS_ATTESTATION_SCHEMA,
  directMsiName,
  isStoreMsiName,
  portableZipName,
  sidecarLine,
} from './pack-portable.mjs';
import { LAN_IP_SCAN_TARGETS, verifyArtifactsCarryNoLanIp } from './publish-lan-ip-gate.mjs';
import { verifyNoticeCurrent } from './publish-notice-gate.mjs';
import { packAndGatePortableArchive } from './publish-portable-archive.mjs';
import {
  assembleWindowsPortableTree,
  listVersionedMsis,
  verifyWindowsBuildInputs,
} from './publish-windows-gates.mjs';
import {
  EXPECTED_VERIFIER_CONTROLS,
  PORTABLE_MAIN_EXE,
  verifyWindowsArtifactsSigned,
} from './windows-signature-gate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

export class StageError extends Error {}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readExpectedDirectMsis(tauriDir, version) {
  const confPath = join(tauriDir, 'tauri.conf.json');
  let langs = ['en-US', 'zh-CN'];
  if (existsSync(confPath)) {
    const conf = JSON.parse(readFileSync(confPath, 'utf8'));
    const configured = conf?.bundle?.windows?.wix?.language;
    if (Array.isArray(configured) && configured.length > 0) langs = configured;
  }
  return langs.map((lang) => directMsiName(version, lang));
}

function realpathWithMissingTail(targetPath) {
  const abs = resolve(targetPath);
  const missing = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    missing.unshift(basename(cur));
    cur = parent;
  }
  let realBase;
  try {
    realBase = realpathSync(cur);
  } catch {
    realBase = cur;
  }
  return missing.length > 0 ? join(realBase, ...missing) : realBase;
}

function assertSafeOutDir(root, outDir, platform = process.platform) {
  if (typeof outDir !== 'string' || outDir.trim() === '') {
    throw new StageError('--out must be a non-empty directory path.');
  }
  const publishDir = resolve(root, 'publish');
  const resolvedOut = resolve(outDir);
  const fold = (p) => (platform === 'win32' ? p.toLowerCase() : p).replace(/[\\/]+$/, '');
  const normPublish = fold(realpathWithMissingTail(publishDir));
  const normOut = fold(realpathWithMissingTail(resolvedOut));
  if (normOut === normPublish || normOut.startsWith(`${normPublish}${sep}`)) {
    throw new StageError(`refusing --out ${resolvedOut}: windows-stage must never write into publish/.`);
  }
  return resolvedOut;
}

function hasExpectedControls(controls) {
  return Boolean(
    controls
    && typeof controls === 'object'
    && !Array.isArray(controls)
    && controls.ok === EXPECTED_VERIFIER_CONTROLS.ok
    && controls.positive === EXPECTED_VERIFIER_CONTROLS.positive
    && controls.negative === EXPECTED_VERIFIER_CONTROLS.negative,
  );
}

/**
 * Stage, gate, and attest Windows release artifacts into `outDir`.
 * Parameterized so drills on Linux can drive the state machine with injected
 * platform / git / verifier hooks without touching the real tree or signtool.
 */
export function stageWindowsArtifacts({
  root = ROOT,
  outDir = null,
  platform = process.platform,
  git = undefined,
  hostname = () => osHostname(),
  nowUtc = () => new Date().toISOString(),
  log = (m) => console.log(m),
  err = (m) => console.error(m),
  verifyNotice = verifyNoticeCurrent,
  verifyInputs = verifyWindowsBuildInputs,
  verifyBuildSha = verifyArtifactBuildSha,
  verifyNoLanIp = verifyArtifactsCarryNoLanIp,
  verifySigned = verifyWindowsArtifactsSigned,
  assemblePortable = assembleWindowsPortableTree,
  packAndGatePortable = packAndGatePortableArchive,
} = {}) {
  if (platform !== 'win32') {
    throw new StageError(`windows-stage.mjs only runs on Windows (win32); current platform is ${platform}.`);
  }

  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) throw new StageError(`missing root package.json at ${pkgPath}`);
  const version = JSON.parse(readFileSync(pkgPath, 'utf8')).version;

  const desktopDir = join(root, 'apps', 'desktop');
  const tauriDir = join(desktopDir, 'src-tauri');
  const releaseDir = join(tauriDir, 'target', 'release');
  const bundleDir = join(releaseDir, 'bundle', 'msi');
  const defaultOutDir = join(tauriDir, 'target', 'windows-stage', version);
  const resolvedOut = assertSafeOutDir(root, outDir ?? defaultOutDir, platform);

  // Start from a clean output directory for this staging run so stale files or
  // an old windows-attestation.json can never survive if any gate refuses.
  rmSync(resolvedOut, { recursive: true, force: true });
  mkdirSync(resolvedOut, { recursive: true });

  let stamp;
  try {
    stamp = resolveBuildSha({ env: {}, root, git });
  } catch (e) {
    throw new StageError(e.message);
  }
  if (stamp.form !== 'clean' || !/^[0-9a-f]{40}$/.test(stamp.sha ?? '')) {
    throw new StageError(`git tree must be clean at a valid commit; got form=${stamp.form}, sha=${stamp.sha}`);
  }
  const commit = stamp.sha;

  const expectedMsis = readExpectedDirectMsis(tauriDir, version);
  const foundMsis = listVersionedMsis(bundleDir, version).sort();
  if (foundMsis.length === 0) {
    throw new StageError(`no ${version} MSI in ${bundleDir} (stale bundle? run tauri:build)`);
  }
  const storeMsis = foundMsis.filter((f) => isStoreMsiName(f));
  if (storeMsis.length > 0) {
    throw new StageError(`refusing store-variant MSI(s) in ${bundleDir}: ${storeMsis.join(', ')}`);
  }
  const unexpectedMsis = foundMsis.filter((f) => !expectedMsis.includes(f));
  if (unexpectedMsis.length > 0) {
    throw new StageError(`unexpected versioned MSI(s) in ${bundleDir} (expected only ${expectedMsis.join(', ')}): ${unexpectedMsis.join(', ')}`);
  }
  const missingMsis = expectedMsis.filter((f) => !foundMsis.includes(f));
  if (missingMsis.length > 0) {
    throw new StageError(`missing expected direct MSI(s) for ${version} in ${bundleDir}: ${missingMsis.join(', ')}`);
  }

  let firstRefusal = null;
  let hadFailure = false;
  const fail = (m) => {
    hadFailure = true;
    if (firstRefusal === null) firstRefusal = m;
    err(`✗ ${m}`);
  };
  const ok = (m) => log(`✓ ${m}`);

  verifyNotice(root, ok);

  const inputs = verifyInputs({ root, desktopDir, tauriDir, releaseDir, fail, ok });
  if (!inputs.ok || hadFailure) {
    throw new StageError(firstRefusal ?? 'Windows build inputs preflight failed');
  }

  log(`\n── build provenance (exe vs HEAD ${commit.slice(0, 12)}…) ──`);
  const shaOk = verifyBuildSha({
    label: 'desktop exe',
    buf: inputs.exeBuf,
    controlMarker: EXE_CONTROL_MARKER,
    expectedSha: commit,
    buildCommand: DESKTOP_BUILD_COMMAND,
    fail,
    ok,
  });
  if (!shaOk || hadFailure) {
    throw new StageError(firstRefusal ?? 'desktop exe build commit check failed');
  }

  const lanIpOk = verifyNoLanIp(fail, ok, LAN_IP_SCAN_TARGETS, root);
  if (!lanIpOk || hadFailure) {
    throw new StageError(firstRefusal ?? 'LAN-IP artifact scan failed');
  }

  const scratchRoot = join(root, '.local', 'windows-signature-gate');
  let report1 = null;
  const signed1 = verifySigned({
    msis: foundMsis.map((f) => join(bundleDir, f)),
    msiVariant: 'direct',
    trees: [{ dir: join(tauriDir, 'resources'), label: 'staged resources' }],
    files: [{ path: inputs.exePath, label: 'desktop exe', requireOurs: true }],
    scratchRoot,
    fail,
    ok,
    onReport: (r) => { report1 = r; },
  });
  if (!signed1 || hadFailure || !report1?.ok || !hasExpectedControls(report1?.controls)) {
    throw new StageError(firstRefusal ?? 'Windows signature gate (MSIs / resources / exe) failed or controls were BLIND');
  }

  const workBase = join(root, '.local');
  mkdirSync(workBase, { recursive: true });
  const workDir = mkdtempSync(join(workBase, 'windows-stage-work-'));
  let report2 = null;
  let stagedFiles;
  const attestationPath = join(resolvedOut, 'windows-attestation.json');
  try {
    const portableDir = join(workDir, PORTABLE_DIR_NAME);
    assemblePortable({
      desktopDir,
      tauriDir,
      portableDir,
      noticeSrc: inputs.noticeSrc,
      exePath: inputs.exePath,
      serverJs: inputs.serverJs,
      serverPkg: inputs.serverPkg,
      stagedNode: inputs.stagedNode,
      version,
      fail,
      ok,
    });
    if (hadFailure) {
      throw new StageError(firstRefusal ?? 'FlowMic-portable assembly failed');
    }

    const signed2 = verifySigned({
      trees: [{ dir: portableDir, label: PORTABLE_DIR_NAME, mainExe: PORTABLE_MAIN_EXE }],
      scratchRoot,
      fail,
      ok,
      onReport: (r) => { report2 = r; },
    });
    if (!signed2 || hadFailure || !report2?.ok || !hasExpectedControls(report2?.controls)) {
      throw new StageError(firstRefusal ?? 'Windows signature gate (FlowMic-portable) failed or controls were BLIND');
    }
    if (!report1.thumbprint || report1.thumbprint !== report2.thumbprint) {
      throw new StageError(`signer thumbprint mismatch across gates: ${report1.thumbprint} vs ${report2.thumbprint}`);
    }

    let aborted = false;
    const scan = packAndGatePortable({
      outDir: workDir,
      version,
      fail,
      ok,
      err: (m) => err(m),
      exit: () => { aborted = true; return null; },
      log: ok,
    });
    if (aborted || hadFailure || !scan || scan.verdict !== 'ok') {
      throw new StageError(firstRefusal ?? 'portable archive packing or self-update gate failed');
    }

    const zipName = portableZipName(version);
    const sources = [
      ...foundMsis.map((name) => ({ src: join(bundleDir, name), name, kind: 'msi-direct' })),
      { src: join(workDir, zipName), name: zipName, kind: 'portable-zip' },
    ];

    mkdirSync(resolvedOut, { recursive: true });
    // Remove any previous attestation before writing new files so an interrupted
    // copy can never leave a stale attestation beside mismatched bytes.
    rmSync(attestationPath, { force: true });

    stagedFiles = [];
    for (const item of sources) {
      const srcBytes = readFileSync(item.src);
      const srcHash = sha256(srcBytes);
      const destPath = join(resolvedOut, item.name);
      copyFileSync(item.src, destPath);
      // Re-hash after copying and compare.
      const landedBytes = readFileSync(destPath);
      const landedHash = sha256(landedBytes);
      if (landedBytes.length !== srcBytes.length || statSync(destPath).size !== srcBytes.length || landedHash !== srcHash) {
        rmSync(destPath, { force: true });
        rmSync(`${destPath}.sha256`, { force: true });
        throw new StageError(`post-copy re-hash mismatch for ${item.name}: source=${srcHash} landed=${landedHash}`);
      }
      writeFileSync(`${destPath}.sha256`, sidecarLine(landedHash, item.name));
      stagedFiles.push({
        name: item.name,
        kind: item.kind,
        bytes: landedBytes.length,
        sha256: landedHash,
      });
    }

    const attestation = {
      schema: WINDOWS_ATTESTATION_SCHEMA,
      version,
      commit,
      producedAtUtc: nowUtc(),
      host: {
        platform: 'win32',
        hostname: hostname(),
      },
      signer: {
        thumbprint: report1.thumbprint,
      },
      controls: {
        ok: report1.controls.ok,
        positive: report1.controls.positive,
        negative: report1.controls.negative,
      },
      files: stagedFiles,
    };
    writeFileSync(attestationPath, `${JSON.stringify(attestation, null, 2)}\n`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  const summaryLine = `WINDOWS STAGE OK ${version} ${commit} -> ${resolvedOut}`;
  log(summaryLine);
  return {
    version,
    commit,
    outDir: resolvedOut,
    attestationPath,
    files: stagedFiles,
    summaryLine,
  };
}

function parseCliArgs(argv) {
  let outDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new StageError('--out needs a directory path. Usage: node scripts/windows-stage.mjs [--out <dir>]');
      }
      outDir = next;
      i += 1;
    } else if (a.startsWith('--out=')) {
      const val = a.slice('--out='.length);
      if (!val) throw new StageError('--out= needs a non-empty directory path.');
      outDir = val;
    } else {
      throw new StageError(`unexpected argument ${JSON.stringify(a)}. Usage: node scripts/windows-stage.mjs [--out <dir>]`);
    }
  }
  return { outDir };
}

function main(argv) {
  try {
    const { outDir } = parseCliArgs(argv);
    stageWindowsArtifacts({ outDir });
    return 0;
  } catch (e) {
    if (e instanceof StageError) {
      console.error(`✗ ${e.message}`);
      return 1;
    }
    throw e;
  }
}

const thisFile = fileURLToPath(import.meta.url);
const argvEntry = process.argv[1] ? resolve(process.argv[1]) : null;
const sameEntry = (a, b) => {
  const canon = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const na = normalize(canon(a));
  const nb = normalize(canon(b));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
};
if (argvEntry && sameEntry(thisFile, argvEntry)) {
  process.exit(main(process.argv.slice(2)));
} else if (argvEntry && basename(argvEntry).toLowerCase() === basename(thisFile).toLowerCase()) {
  console.error('✗ refused to run as main module: entry path comparison failed');
  console.error(`  import.meta.url → ${thisFile}`);
  console.error(`  process.argv[1] → ${argvEntry}`);
  process.exit(1);
}
