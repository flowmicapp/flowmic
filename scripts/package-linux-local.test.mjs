// Fixture-driven drill for the local-only Linux artifact producer and publisher.
// Builds real `.deb` (dpkg-deb) and `.zip` (packPortable) fixtures with tiny
// compiled C ELFs under this worktree's gitignored `.local/` directory, and
// exercises `stageLinuxArtifacts` + `publishLinuxArtifacts` end-to-end through
// the real `verifyLinuxShippedBytes` gate.
// Run: node scripts/package-linux-local.test.mjs

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LINUX_PORTABLE_DIR_NAME, packPortable, readZipEntries } from './pack-portable.mjs';
import { renderLinuxReadme } from './linux-shipped-bytes-gate.mjs';
import {
  OUTPUT_MARKER,
  findVersionedArtifact,
  LINUX_PLATFORM,
  readOsRelease,
  stageLinuxArtifacts,
  verifyBuildStamp,
  verifyPinnedNode,
} from './package-linux-local.mjs';
import { publishLinuxArtifacts } from './publish-linux.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_ROOT = join(ROOT, '.local');
mkdirSync(TEST_ROOT, { recursive: true });
const temp = mkdtempSync(join(TEST_ROOT, 'linux-package-test-'));

let failures = 0;
let skippedReason = null;
const assertTrue = (condition, label) => {
  if (condition) console.log(`PASS ${label}`);
  else {
    console.log(`FAIL ${label}`);
    failures += 1;
  }
};
const put = (path, bytes) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return path;
};
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function compileC(sourceCode, outPath, flags = []) {
  const srcPath = `${outPath}.c`;
  put(srcPath, sourceCode);
  execFileSync('cc', [...flags, srcPath, '-o', outPath], { encoding: 'utf8' });
  rmSync(srcPath, { force: true });
  return outPath;
}

try {
  const version = '9.8.7';
  const buildSha = 'a'.repeat(40);
  const staleBuildSha = 'b'.repeat(40);

  // Pure host-independent unit checks
  const unitTarget = join(temp, 'unit-target');
  const unitRelease = join(unitTarget, 'release');
  put(join(unitRelease, 'bundle', 'appimage', `FlowMic_${version}_amd64.AppImage`), 'appimage-bytes');
  put(join(unitRelease, 'bundle', 'deb', `FlowMic_${version}_amd64.deb`), 'deb-bytes');
  put(join(unitRelease, 'bundle', 'deb', 'FlowMic_9.8.70_amd64.deb'), 'stale-version');
  put(join(unitRelease, 'bundle', 'deb', `FlowMic_${version}_aarch64.deb`), 'wrong-arch');
  put(join(unitRelease, 'flowmic-desktop'), `linux-executable flowmic-build-sha:${buildSha}`);
  const unitNodeBytes = Buffer.from('fixture-linux-node');
  const unitNode = put(join(temp, 'unit-node'), unitNodeBytes);
  const unitPin = { version: 'v22.22.3', bytes: unitNodeBytes.length, sha256: digest(unitNodeBytes) };

  assertTrue(LINUX_PLATFORM === 'linux-x64', 'platform token matches the manifest key');
  assertTrue(
    findVersionedArtifact(join(unitRelease, 'bundle', 'deb'), version, '.deb').endsWith(`_${version}_amd64.deb`),
    'artifact discovery rejects version prefix and wrong architecture',
  );
  assertTrue(
    verifyBuildStamp(join(unitRelease, 'flowmic-desktop'), buildSha) === buildSha,
    'release executable carries the expected FLOWMIC_BUILD_SHA stamp',
  );
  let staleBuildRefused = false;
  try {
    verifyBuildStamp(join(unitRelease, 'flowmic-desktop'), staleBuildSha);
  } catch (error) {
    staleBuildRefused = /unstamped or stale/.test(error.message);
  }
  assertTrue(staleBuildRefused, 'reverse control: a stale release executable is refused');

  const measured = verifyPinnedNode(unitNode, unitPin, () => unitPin.version);
  assertTrue(measured.sha256 === unitPin.sha256, 'positive control: fixture Node matches all pin fields');
  let wrongPinRefused = false;
  try {
    verifyPinnedNode(unitNode, { ...unitPin, sha256: '0'.repeat(64) }, () => unitPin.version);
  } catch (error) {
    wrongPinRefused = /sha256=/.test(error.message);
  }
  assertTrue(wrongPinRefused, 'reverse control: a wrong declared hash is refused by name');

  const osRelease2204 = put(join(temp, 'os-2204'), 'ID=ubuntu\nVERSION_ID="22.04"\n');
  const osRelease2404 = put(join(temp, 'os-2404'), 'ID=ubuntu\nVERSION_ID="24.04"\n');
  assertTrue(
    readOsRelease(osRelease2204).id === 'ubuntu' && readOsRelease(osRelease2204).versionId === '22.04',
    'readOsRelease parses ubuntu 22.04',
  );

  // Full Linux real-tool tests
  const hasLinuxTools =
    process.platform === 'linux' &&
    process.arch === 'x64' &&
    spawnSync('dpkg-deb', ['--version']).status === 0 &&
    spawnSync('objdump', ['--version']).status === 0 &&
    spawnSync('cc', ['--version']).status === 0 &&
    spawnSync('/usr/bin/bsdtar', ['--version']).status === 0;

  if (!hasLinuxTools) {
    skippedReason = 'Linux real-tool packaging/publish assertions require linux-x64 with cc, objdump, dpkg-deb, and bsdtar';
  } else {
    const repo = join(temp, 'repo');
    const target = join(temp, 'target');
    const release = join(target, 'release');
    const resources = join(repo, 'apps', 'desktop', 'src-tauri', 'resources');
    const bins = join(temp, 'bins');

    const realExe = compileC(
      [
        '#include <stdio.h>',
        `const char stamp[] = "flowmic-build-sha:${buildSha}";`,
        'int main(void) { puts(stamp); return 0; }',
      ].join('\n'),
      join(bins, 'flowmic-desktop-ok'),
    );
    const staleExe = compileC(
      `#include <stdio.h>\nconst char stamp[] = "flowmic-build-sha:${staleBuildSha}";\nint main(void) { puts(stamp); return 0; }\n`,
      join(bins, 'flowmic-desktop-stale'),
    );
    const realNode = compileC(
      '#include <stdio.h>\nint main(void) { puts("v22.22.3"); return 0; }\n',
      join(bins, 'node-ok'),
    );
    const realAddon = compileC(
      'int addon_ok(void) { return 1; }\n',
      join(bins, 'addon.node'),
      ['-shared', '-fPIC'],
    );
    const launcherC = [
      '#include <stdio.h>',
      'const char strings[] =',
      '  "libwebkit2gtk-4.1.so.0\\0"',
      '  "libjavascriptcoregtk-4.1.so.0\\0"',
      '  "libsoup-3.0.so.0\\0"',
      '  "libayatana-appindicator3.so.1\\0"',
      '  "sudo apt install libwebkit2gtk-4.1-0 libjavascriptcoregtk-4.1-0 libsoup-3.0-0 libayatana-appindicator3-1\\0"',
      '  ".flowmic-desktop-bin\\0";',
      'int main(void) { puts(strings); return 0; }',
    ].join('\n');
    const realLauncher = compileC(launcherC, join(bins, 'flowmic-desktop-launcher'));

    const nodeBytes = readFileSync(realNode);
    const pin = { version: 'v22.22.3', bytes: nodeBytes.length, sha256: digest(nodeBytes) };
    const readmeTpl = [
      'FlowMic for Linux',
      '    sudo apt install libwebkit2gtk-4.1-0 libjavascriptcoregtk-4.1-0 libsoup-3.0-0 libayatana-appindicator3-1',
      'Download FlowMic_{{VERSION}}_amd64.deb',
      '',
    ].join('\n');

    mkdirSync(join(repo, '.local'), { recursive: true });
    put(join(repo, 'NOTICE'), 'notice\n');
    put(join(repo, 'apps', 'desktop', 'linux-launcher', 'flowmic-launcher.c'), launcherC);
    put(join(repo, 'apps', 'desktop', 'linux-launcher', 'README-LINUX.txt'), readmeTpl);
    mkdirSync(release, { recursive: true });
    copyFileSync(realExe, join(release, 'flowmic-desktop'));
    mkdirSync(join(resources, 'node_modules', 'addon'), { recursive: true });
    copyFileSync(realNode, join(resources, 'node'));
    copyFileSync(realAddon, join(resources, 'node_modules', 'addon', 'addon.node'));
    put(join(resources, 'server.js'), 'server\n');
    put(join(resources, 'package.json'), '{"type":"module"}\n');

    const buildFixtureDeb = (debRootName, debOut, { exeSrc = realExe, controlPkg = 'flow-mic', depends = 'libwebkit2gtk-4.1-0, libjavascriptcoregtk-4.1-0, libsoup-3.0-0', nodeSrc = realNode } = {}) => {
      const debRoot = join(temp, debRootName);
      rmSync(debRoot, { recursive: true, force: true });
      put(
        join(debRoot, 'DEBIAN', 'control'),
        [
          `Package: ${controlPkg}`,
          `Version: ${version}`,
          'Architecture: amd64',
          'Maintainer: test',
          `Depends: ${depends}`,
          'Provides: flow-mic',
          'Conflicts: flow-mic',
          'Replaces: flow-mic',
          'Description: fixture',
          '',
        ].join('\n'),
      );
      mkdirSync(join(debRoot, 'usr', 'bin'), { recursive: true });
      mkdirSync(join(debRoot, 'usr', 'lib', 'FlowMic', 'resources', 'node_modules', 'addon'), { recursive: true });
      mkdirSync(join(debRoot, 'usr', 'share', 'doc', 'flowmic'), { recursive: true });
      copyFileSync(exeSrc, join(debRoot, 'usr', 'bin', 'flowmic-desktop'));
      copyFileSync(nodeSrc, join(debRoot, 'usr', 'lib', 'FlowMic', 'resources', 'node'));
      copyFileSync(realAddon, join(debRoot, 'usr', 'lib', 'FlowMic', 'resources', 'node_modules', 'addon', 'addon.node'));
      put(join(debRoot, 'usr', 'lib', 'FlowMic', 'resources', 'server.js'), 'server\n');
      put(join(debRoot, 'usr', 'lib', 'FlowMic', 'resources', 'package.json'), '{"type":"module"}\n');
      copyFileSync(join(repo, 'NOTICE'), join(debRoot, 'usr', 'share', 'doc', 'flowmic', 'NOTICE'));
      mkdirSync(dirname(debOut), { recursive: true });
      execFileSync('dpkg-deb', ['--root-owner-group', '--nocheck', '-b', debRoot, debOut], { encoding: 'utf8' });
    };

    const tauriDeb = join(release, 'bundle', 'deb', `FlowMic_${version}_amd64.deb`);
    buildFixtureDeb('deb-stale-src', tauriDeb, { exeSrc: staleExe });

    // Stale .deb refused via real dpkg-deb extraction before any output is claimed
    const staleOut = join(temp, 'stale-deb-output');
    let staleDebRefused = false;
    try {
      stageLinuxArtifacts({
        repoRoot: repo,
        targetDir: target,
        outDir: staleOut,
        version,
        expectedBuildSha: buildSha,
        pin,
        osReleasePath: osRelease2204,
        log: () => {},
      });
    } catch (error) {
      staleDebRefused = /unstamped or stale/.test(error.message);
    }
    assertTrue(staleDebRefused && !existsSync(staleOut), 'reverse control: same-version deb containing older build stamp is refused with no output');

    // Valid .deb + verify launcherPath + real end-to-end gates + marker contents + output hygiene
    buildFixtureDeb('deb-ok-src', tauriDeb, { exeSrc: realExe });
    const out = join(temp, 'artifacts', version);
    // Pre-populate stale owned directory + leftover owned/empty/foreign `.staging-<version>-*` siblings
    put(join(out, OUTPUT_MARKER), JSON.stringify({ owner: 'package-linux-local', platform: LINUX_PLATFORM, version }));
    put(join(out, 'stale-leftover.txt'), 'old');
    const leftoverOwnedStaging = join(dirname(out), `.staging-${version}-killed`);
    put(join(leftoverOwnedStaging, OUTPUT_MARKER), JSON.stringify({ owner: 'package-linux-local', platform: LINUX_PLATFORM, version, staging: true }));
    put(join(leftoverOwnedStaging, 'partial.deb'), 'stale');
    const leftoverEmptyStaging = join(dirname(out), `.staging-${version}-empty`);
    mkdirSync(leftoverEmptyStaging, { recursive: true });
    const leftoverForeignStaging = join(dirname(out), `.staging-${version}-foreign`);
    put(join(leftoverForeignStaging, 'unrelated.txt'), 'keep');

    // Fail mid-run on existing owned directory -> old directory and owned/empty `.staging-*` siblings must be gone
    const badReadmeFile = join(repo, 'apps', 'desktop', 'linux-launcher', 'README-LINUX.txt');
    writeFileSync(badReadmeFile, `${readmeTpl}\nDEV: stale copy\n`);
    let failedClearedOld = false;
    try {
      stageLinuxArtifacts({
        repoRoot: repo,
        targetDir: target,
        outDir: out,
        version,
        expectedBuildSha: buildSha,
        pin,
        osReleasePath: osRelease2204,
        log: () => {},
      });
    } catch (error) {
      failedClearedOld = /DEV:` placeholder/.test(error.message) && !existsSync(out);
    }
    writeFileSync(badReadmeFile, readmeTpl);
    assertTrue(failedClearedOld, 'output hygiene: existing owned <version> dir is removed at start so failed run leaves nothing');
    assertTrue(
      !existsSync(leftoverOwnedStaging) && !existsSync(leftoverEmptyStaging) && existsSync(join(leftoverForeignStaging, 'unrelated.txt')),
      'output hygiene: leftover owned/empty .staging-<version>-* siblings removed on start while foreign sibling stays intact',
    );
    rmSync(leftoverForeignStaging, { recursive: true, force: true });

    // Recorder check: verify launcherPath is passed to glibcCeilingGate and runtimeDepsGate + real shippedBytesGate runs
    const recDepsCalls = [];
    const recGlibcCalls = [];
    const recShippedCalls = [];
    const { runLinuxRuntimeDepsGate } = await import('./linux-runtime-deps-gate.mjs');
    const { runLinuxGlibcCeilingGate } = await import('./linux-glibc-ceiling-gate.mjs');
    const { verifyLinuxShippedBytes } = await import('./linux-shipped-bytes-gate.mjs');

    const result = stageLinuxArtifacts({
      repoRoot: repo,
      targetDir: target,
      outDir: out,
      version,
      expectedBuildSha: buildSha,
      pin,
      osReleasePath: osRelease2204,
      runtimeDepsGate: (args) => {
        recDepsCalls.push({ ...args, outputClaimed: existsSync(join(out, OUTPUT_MARKER)) });
        return runLinuxRuntimeDepsGate(args);
      },
      glibcCeilingGate: (args) => {
        recGlibcCalls.push({ ...args, outputClaimed: existsSync(join(out, OUTPUT_MARKER)) });
        return runLinuxGlibcCeilingGate(args);
      },
      shippedBytesGate: (args) => {
        recShippedCalls.push({ ...args, outputClaimed: existsSync(join(out, OUTPUT_MARKER)) });
        return verifyLinuxShippedBytes(args);
      },
      log: () => {},
    });

    assertTrue(recDepsCalls.length === 1 && recDepsCalls[0].outputClaimed === false, 'runtimeDepsGate runs once before output claimed');
    assertTrue(
      recGlibcCalls.length === 1 &&
        recGlibcCalls[0].outputClaimed === false &&
        typeof recGlibcCalls[0].launcherPath === 'string' &&
        recGlibcCalls[0].launcherPath.endsWith('flowmic-desktop') &&
        recGlibcCalls[0].executable === join(release, 'flowmic-desktop') &&
        recGlibcCalls[0].node === join(resources, 'node') &&
        recGlibcCalls[0].resourcesDir === join(resources, 'node_modules'),
      'glibcCeilingGate receives executable, launcherPath, node, and resourcesDir before output claimed',
    );
    assertTrue(
      recShippedCalls.length === 1 &&
        recShippedCalls[0].outputClaimed === false &&
        recShippedCalls[0].debPath.endsWith(`FlowMic_${version}_amd64.deb`) &&
        recShippedCalls[0].zipPath.endsWith(`FlowMic-${version}-portable-linux-x64.zip`),
      'shippedBytesGate runs last on final .deb and .zip before staging dir moves into outDir',
    );
    assertTrue(
      !readdirSync(dirname(out)).some((n) => n.startsWith('.staging-')),
      'no scratch staging directory left beside outDir',
    );
    assertTrue(!existsSync(join(out, 'stale-leftover.txt')), 'stale files from prior run do not survive');
    assertTrue(!existsSync(join(out, LINUX_PORTABLE_DIR_NAME)), 'unpacked FlowMic-linux-x64/ directory is not left in outDir');
    assertTrue((statSync(out).mode & 0o777) === 0o755, `final outDir mode is 0755, not 0700 (got ${(statSync(out).mode & 0o777).toString(8)})`);

    const markerOnDisk = JSON.parse(readFileSync(join(out, OUTPUT_MARKER), 'utf8'));
    assertTrue(
      markerOnDisk.commitSha === buildSha &&
        markerOnDisk.debSha256 === digest(readFileSync(result.deb.path)) &&
        markerOnDisk.zipSha256 === digest(readFileSync(result.portable.zipPath)) &&
        markerOnDisk.buildOs?.id === 'ubuntu' &&
        markerOnDisk.buildOs?.versionId === '22.04',
      'marker records commitSha, debSha256, zipSha256, and buildOs',
    );

    const entries = readZipEntries(readFileSync(result.portable.zipPath)).map((e) => e.name);
    for (const entry of [
      'FlowMic-linux-x64/NOTICE',
      'FlowMic-linux-x64/README-LINUX.txt',
      'FlowMic-linux-x64/flowmic-desktop',
      'FlowMic-linux-x64/.flowmic-desktop-bin',
      'FlowMic-linux-x64/node',
      'FlowMic-linux-x64/resources/node_modules/addon/addon.node',
      'FlowMic-linux-x64/resources/package.json',
      'FlowMic-linux-x64/resources/server.js',
    ]) {
      assertTrue(entries.includes(entry), `portable archive contains ${entry}`);
    }

    // Foreign non-empty outDir refused
    const foreignOut = join(temp, 'foreign-output');
    put(join(foreignOut, 'unrelated.txt'), 'keep');
    let foreignRefused = false;
    try {
      stageLinuxArtifacts({ repoRoot: repo, targetDir: target, outDir: foreignOut, version, expectedBuildSha: buildSha, pin, osReleasePath: osRelease2204, log: () => {} });
    } catch (error) {
      foreignRefused = /not created by this producer/.test(error.message);
    }
    assertTrue(foreignRefused && existsSync(join(foreignOut, 'unrelated.txt')), 'unowned non-empty --out-dir refused intact');

    // Direct host use on ubuntu 24.04 records 24.04 in marker, which publishLinuxArtifacts refuses
    const hostOut = join(temp, 'host-2404-artifacts');
    stageLinuxArtifacts({
      repoRoot: repo,
      targetDir: target,
      outDir: hostOut,
      version,
      expectedBuildSha: buildSha,
      pin,
      osReleasePath: osRelease2404,
      log: () => {},
    });
    assertTrue(
      JSON.parse(readFileSync(join(hostOut, OUTPUT_MARKER), 'utf8')).buildOs?.versionId === '24.04',
      'direct host run records buildOs ubuntu 24.04 in marker',
    );
    assertTrue(
      (() => {
        try {
          publishLinuxArtifacts({ root: repo, outDir: join(temp, 'pub-host-refused'), version, artifactsDir: hostOut, expectedBuildSha: buildSha, pin, log: () => {} });
          return false;
        } catch (error) {
          return /expected ubuntu 22\.04/.test(error.message);
        }
      })(),
      'publishLinuxArtifacts refuses marker built on ubuntu 24.04',
    );

    // ── publishLinuxArtifacts tests (real shipped-bytes verification) ─────────
    const missingOut = join(temp, 'pub-missing');
    let missingRefused = false;
    try {
      publishLinuxArtifacts({ root: repo, outDir: missingOut, version, artifactsDir: join(temp, 'nope'), expectedBuildSha: buildSha, pin });
    } catch (error) {
      missingRefused = /OUTPUT_MARKER|\.flowmic-linux-artifacts\.json not found/.test(error.message);
    }
    assertTrue(missingRefused, 'publishLinuxArtifacts missing marker refusal names .flowmic-linux-artifacts.json');

    // Positive control: delete loose FlowMic-linux-x64/ completely — publishLinuxArtifacts must NOT need it!
    const pubArtifacts = join(temp, 'pub-artifacts-no-loose');
    mkdirSync(pubArtifacts, { recursive: true });
    for (const f of readdirSync(out)) {
      if (f === LINUX_PORTABLE_DIR_NAME) continue;
      copyFileSync(join(out, f), join(pubArtifacts, f));
    }
    const pubOut = join(temp, 'pub-out');
    const pubResult = publishLinuxArtifacts({
      root: repo,
      outDir: pubOut,
      version,
      artifactsDir: pubArtifacts,
      expectedBuildSha: buildSha,
      pin,
      log: () => {},
    });
    assertTrue(
      existsSync(join(pubOut, pubResult.deb.name)) &&
        existsSync(join(pubOut, `${pubResult.deb.name}.sha256`)) &&
        existsSync(join(pubOut, pubResult.portable.zipName)) &&
        existsSync(join(pubOut, `${pubResult.portable.zipName}.sha256`)),
      'publishLinuxArtifacts succeeds using .deb + .zip alone when loose FlowMic-linux-x64/ directory is absent',
    );

    // Tampered loose FlowMic-linux-x64/ does not fool publishLinuxArtifacts, and cannot pass a bad zip
    const copyArtifactsDir = (name) => {
      const dst = join(temp, name);
      rmSync(dst, { recursive: true, force: true });
      mkdirSync(dst, { recursive: true });
      for (const f of readdirSync(pubArtifacts)) copyFileSync(join(pubArtifacts, f), join(dst, f));
      return dst;
    };
    const assertPublishRefused = (artDir, pattern, label) => {
      const badPubOut = join(temp, `${label.replace(/[^a-z0-9]/gi, '_')}-out`);
      let msg = '';
      try {
        publishLinuxArtifacts({ root: repo, outDir: badPubOut, version, artifactsDir: artDir, expectedBuildSha: buildSha, pin, log: () => {} });
      } catch (error) {
        msg = error.message;
      }
      assertTrue(pattern.test(msg) && !existsSync(badPubOut), `publishLinuxArtifacts refuses: ${label} (got: ${msg.split('\n')[0]})`);
    };

    // Wrong marker commitSha
    {
      const d = copyArtifactsDir('pub-bad-commit');
      const m = JSON.parse(readFileSync(join(d, OUTPUT_MARKER), 'utf8'));
      m.commitSha = staleBuildSha;
      writeFileSync(join(d, OUTPUT_MARKER), JSON.stringify(m));
      assertPublishRefused(d, /marker commitSha/, 'marker commitSha mismatch');
    }

    // Sidecar sha256 mismatch
    {
      const d = copyArtifactsDir('pub-bad-sidecar');
      writeFileSync(join(d, `${pubResult.portable.zipName}.sha256`), `${'0'.repeat(64)}  ${pubResult.portable.zipName}\n`);
      assertPublishRefused(d, /sha256 mismatch/, 'sidecar sha256 mismatch');
    }

    // Replaced .zip after build with .zip.sha256 edited to match -> refused naming marker zipSha256
    {
      const d = copyArtifactsDir('pub-replaced-zip-sidecar-edited');
      const altParent = join(temp, 'alt-zip-src');
      const altBundle = join(altParent, LINUX_PORTABLE_DIR_NAME);
      mkdirSync(join(altBundle, 'resources'), { recursive: true });
      copyFileSync(join(bins, 'flowmic-desktop-ok'), join(altBundle, '.flowmic-desktop-bin'));
      put(join(altBundle, 'flowmic-desktop'), 'fake');
      copyFileSync(realNode, join(altBundle, 'node'));
      put(join(altBundle, 'NOTICE'), 'notice\n');
      put(join(altBundle, 'README-LINUX.txt'), renderLinuxReadme(readmeTpl, version));
      put(join(altBundle, 'resources', 'server.js'), 's');
      put(join(altBundle, 'resources', 'package.json'), '{}');
      const altPack = packPortable({ outDir: altParent, version, platform: 'linux-x64', dirName: LINUX_PORTABLE_DIR_NAME });
      copyFileSync(altPack.zipPath, join(d, pubResult.portable.zipName));
      writeFileSync(join(d, `${pubResult.portable.zipName}.sha256`), `${altPack.hash}  ${pubResult.portable.zipName}\n`);
      assertPublishRefused(d, /marker zipSha256 mismatch/, '.zip replaced with matching .sha256 sidecar');

      // Also update marker.zipSha256 to match -> inner shipped-bytes check must STILL refuse (runtime-deps/stamp/ceiling)
      const m = JSON.parse(readFileSync(join(d, OUTPUT_MARKER), 'utf8'));
      m.zipSha256 = altPack.hash;
      writeFileSync(join(d, OUTPUT_MARKER), JSON.stringify(m));
      assertPublishRefused(d, /not a little-endian ELF64|runtime dependency|ceiling|stale/, 'replaced .zip with forged sidecar + forged marker caught inside .zip');
    }

    // Stale .zip (from stale commit) beside a fresh .deb (with matching sidecar + marker) -> refused
    {
      const d = copyArtifactsDir('pub-stale-zip-fresh-deb');
      const staleParent = join(temp, 'stale-zip-src');
      const staleBundle = join(staleParent, LINUX_PORTABLE_DIR_NAME);
      mkdirSync(join(staleBundle, 'resources', 'node_modules', 'addon'), { recursive: true });
      copyFileSync(realLauncher, join(staleBundle, 'flowmic-desktop'));
      copyFileSync(staleExe, join(staleBundle, '.flowmic-desktop-bin'));
      copyFileSync(realNode, join(staleBundle, 'node'));
      copyFileSync(realAddon, join(staleBundle, 'resources', 'node_modules', 'addon', 'addon.node'));
      put(join(staleBundle, 'NOTICE'), 'notice\n');
      put(join(staleBundle, 'README-LINUX.txt'), renderLinuxReadme(readmeTpl, version));
      put(join(staleBundle, 'resources', 'server.js'), 'server\n');
      put(join(staleBundle, 'resources', 'package.json'), '{"type":"module"}\n');
      const stalePack = packPortable({ outDir: staleParent, version, platform: 'linux-x64', dirName: LINUX_PORTABLE_DIR_NAME });
      copyFileSync(stalePack.zipPath, join(d, pubResult.portable.zipName));
      writeFileSync(join(d, `${pubResult.portable.zipName}.sha256`), `${stalePack.hash}  ${pubResult.portable.zipName}\n`);
      const m = JSON.parse(readFileSync(join(d, OUTPUT_MARKER), 'utf8'));
      m.zipSha256 = stalePack.hash;
      writeFileSync(join(d, OUTPUT_MARKER), JSON.stringify(m));
      assertPublishRefused(d, /unstamped or stale/, 'stale .zip beside fresh .deb refused by build stamp check');
    }

    // .deb whose inner binary is too new (GLIBC_2.38 /bin/ls) -> refused by ceiling gate on extracted deb
    {
      const d = copyArtifactsDir('pub-2404-deb');
      const tooNewExe = compileC(
        `#include <stdio.h>\nconst char stamp[] = "flowmic-build-sha:${buildSha}";\nint main(void) { puts(stamp); return 0; }\n`,
        join(bins, 'flowmic-desktop-relr'),
        ['-Wl,-z,pack-relative-relocs'],
      );
      const debBadPath = join(d, pubResult.deb.name);
      buildFixtureDeb('deb-2404-src', debBadPath, { exeSrc: tooNewExe, controlPkg: 'flowmic' });
      const badDebHash = digest(readFileSync(debBadPath));
      writeFileSync(`${debBadPath}.sha256`, `${badDebHash}  ${pubResult.deb.name}\n`);
      const m = JSON.parse(readFileSync(join(d, OUTPUT_MARKER), 'utf8'));
      m.debSha256 = badDebHash;
      writeFileSync(join(d, OUTPUT_MARKER), JSON.stringify(m));
      assertPublishRefused(d, /GLIBC_ABI_DT_RELR/, '.deb whose inner binary needs GLIBC_ABI_DT_RELR refused on extracted deb');
    }

    // Verified hash mismatch between shippedBytesGate and marker -> refused before copying
    for (const [label, override] of [
      ['gate debSha256 mismatch', { debSha256: '0'.repeat(64), zipSha256: markerOnDisk.zipSha256 }],
      ['gate zipSha256 mismatch', { debSha256: markerOnDisk.debSha256, zipSha256: '0'.repeat(64) }],
      ['gate missing hashes', {}],
    ]) {
      const badPubOut = join(temp, `pub-${label.replace(/[^a-z0-9]/gi, '_')}`);
      let msg = '';
      try {
        publishLinuxArtifacts({
          root: repo,
          outDir: badPubOut,
          version,
          artifactsDir: pubArtifacts,
          expectedBuildSha: buildSha,
          pin,
          shippedBytesGate: () => override,
          log: () => {},
        });
      } catch (error) {
        msg = error.message;
      }
      assertTrue(
        /does not match marker/.test(msg) && !existsSync(badPubOut),
        `publishLinuxArtifacts refuses ${label} before copying`,
      );
    }

    // Post-copy destination re-hash mismatch removes what it just copied while sparing existing files
    {
      const corruptPubOut = join(temp, 'pub-corrupt-copy');
      put(join(corruptPubOut, 'existing-windows.msi'), 'keep-me');
      let msg = '';
      try {
        publishLinuxArtifacts({
          root: repo,
          outDir: corruptPubOut,
          version,
          artifactsDir: pubArtifacts,
          expectedBuildSha: buildSha,
          pin,
          copyFile: (src, dst) => {
            copyFileSync(src, dst);
            if (dst.endsWith('.zip')) writeFileSync(dst, Buffer.from('corrupted-zip'));
          },
          log: () => {},
        });
      } catch (error) {
        msg = error.message;
      }
      assertTrue(/differs from verified bytes/.test(msg), 'publishLinuxArtifacts refuses when copied .zip differs from verified bytes');
      assertTrue(
        readdirSync(corruptPubOut).join(',') === 'existing-windows.msi',
        'post-copy refusal removes all copied Linux files while sparing existing files in outDir',
      );
    }

    // Post-copy sidecar mismatch also cleans up and refuses
    {
      const corruptSidecarOut = join(temp, 'pub-corrupt-sidecar');
      let msg = '';
      try {
        publishLinuxArtifacts({
          root: repo,
          outDir: corruptSidecarOut,
          version,
          artifactsDir: pubArtifacts,
          expectedBuildSha: buildSha,
          pin,
          copyFile: (src, dst) => {
            copyFileSync(src, dst);
            if (dst.endsWith('.zip.sha256')) writeFileSync(dst, `${'0'.repeat(64)}  ${pubResult.portable.zipName}\n`);
          },
          log: () => {},
        });
      } catch (error) {
        msg = error.message;
      }
      assertTrue(
        /differs from verified bytes/.test(msg) && !existsSync(corruptSidecarOut),
        'post-copy refusal removes copied files when destination sidecar hash differs',
      );
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`FAIL ${failures} assertion(s)`);
  process.exit(1);
}
if (skippedReason) {
  console.log(`SKIP: ${skippedReason}`);
  process.exit(2);
}
console.log('PASS local Linux artifact producer');
