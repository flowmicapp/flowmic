// Linux staging for publish.mjs, after its shared release/NOTICE gates and
// before its shared upload/manifest gates. Consumes the Ubuntu 22.04 Jammy
// artifacts produced under `.local/linux-artifacts/<version>/` by
// `bash scripts/linux-jammy-build.sh` and re-verifies the actual deliverable
// `.deb` and `.zip` bytes before copying them to `publish/`.
//
// The loose sibling `FlowMic-linux-x64/` directory is never read or required:
// every check runs on the extracted `.deb` and `.zip` contents themselves.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  LINUX_PLATFORM,
  currentHead,
  verifyLinuxShippedBytes,
} from './linux-shipped-bytes-gate.mjs';
import {
  linuxDebName,
  portableZipName,
} from './pack-portable.mjs';
import { OUTPUT_MARKER } from './package-linux-local.mjs';
import { BUNDLED_NODE } from './vendor/bundled-node.mjs';

const JAMMY_BUILD_HINT = 'Build Linux artifacts in Ubuntu 22.04 first with `bash scripts/linux-jammy-build.sh`.';

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function assertSidecarMatches(artifactPath) {
  const sidecarPath = `${artifactPath}.sha256`;
  if (!existsSync(artifactPath) || !statSync(artifactPath).isFile()) {
    throw new Error(`missing Linux artifact at ${artifactPath}. ${JAMMY_BUILD_HINT}`);
  }
  if (!existsSync(sidecarPath) || !statSync(sidecarPath).isFile()) {
    throw new Error(`missing Linux artifact sidecar at ${sidecarPath}. ${JAMMY_BUILD_HINT}`);
  }
  const expected = readFileSync(sidecarPath, 'utf8').trim().split(/\s+/)[0];
  const actual = sha256(artifactPath);
  if (expected !== actual) {
    throw new Error(
      `Linux artifact sha256 mismatch for ${artifactPath} (sidecar=${expected}, actual=${actual}). ${JAMMY_BUILD_HINT}`,
    );
  }
  return actual;
}

export function publishLinuxArtifacts({
  root,
  outDir,
  version,
  artifactsDir = join(root, '.local', 'linux-artifacts', version),
  expectedBuildSha = currentHead(root),
  pin = BUNDLED_NODE[LINUX_PLATFORM],
  probeVersion,
  shippedBytesGate = verifyLinuxShippedBytes,
  copyFile = copyFileSync,
  platform = process.platform,
  arch = process.arch,
  log = console.log,
}) {
  if (platform !== 'linux' || arch !== 'x64') {
    throw new Error('Linux publication requires linux-x64');
  }
  if (!/^[0-9a-f]{40}$/.test(expectedBuildSha ?? '')) {
    throw new Error(
      `Linux publication requires a 40-hex expectedBuildSha, got ${JSON.stringify(expectedBuildSha)}. ${JAMMY_BUILD_HINT}`,
    );
  }

  const markerPath = join(artifactsDir, OUTPUT_MARKER);
  if (!existsSync(markerPath)) {
    throw new Error(`Linux artifacts missing at ${artifactsDir} (${OUTPUT_MARKER} not found). ${JAMMY_BUILD_HINT}`);
  }
  let marker;
  try {
    marker = JSON.parse(readFileSync(markerPath, 'utf8'));
  } catch {
    throw new Error(`Linux artifact marker is invalid JSON at ${markerPath}. ${JAMMY_BUILD_HINT}`);
  }
  if (marker.owner !== 'package-linux-local' || marker.platform !== LINUX_PLATFORM || marker.version !== version) {
    throw new Error(`Linux artifact marker mismatch at ${markerPath}. ${JAMMY_BUILD_HINT}`);
  }
  if (marker.commitSha !== expectedBuildSha) {
    throw new Error(
      `Linux artifact marker commitSha (${marker.commitSha ?? 'missing'}) does not match expected commit ` +
        `(${expectedBuildSha}) at ${markerPath}. ${JAMMY_BUILD_HINT}`,
    );
  }
  if (marker.buildOs?.id !== 'ubuntu' || marker.buildOs?.versionId !== '22.04') {
    throw new Error(
      `Linux artifacts were built on ${marker.buildOs?.id ?? 'unknown'} ${marker.buildOs?.versionId ?? 'unknown'}, ` +
        `expected ubuntu 22.04. ${JAMMY_BUILD_HINT}`,
    );
  }

  const debName = linuxDebName(version);
  const zipName = portableZipName(version, LINUX_PLATFORM);
  const debPath = join(artifactsDir, debName);
  const zipPath = join(artifactsDir, zipName);

  const debActual = assertSidecarMatches(debPath);
  const zipActual = assertSidecarMatches(zipPath);

  if (!/^[0-9a-f]{64}$/.test(marker.debSha256 ?? '') || marker.debSha256 !== debActual) {
    throw new Error(
      `Linux artifact marker debSha256 mismatch for ${debName} ` +
        `(marker=${marker.debSha256 ?? 'missing'}, actual=${debActual}). ${JAMMY_BUILD_HINT}`,
    );
  }
  if (!/^[0-9a-f]{64}$/.test(marker.zipSha256 ?? '') || marker.zipSha256 !== zipActual) {
    throw new Error(
      `Linux artifact marker zipSha256 mismatch for ${zipName} ` +
        `(marker=${marker.zipSha256 ?? 'missing'}, actual=${zipActual}). ${JAMMY_BUILD_HINT}`,
    );
  }

  let gateResult;
  try {
    gateResult = shippedBytesGate({
      debPath,
      zipPath,
      version,
      expectedBuildSha,
      repoRoot: root,
      pin,
      probeVersion,
      log,
    });
  } catch (error) {
    if (error.message.includes('linux-jammy-build.sh')) throw error;
    throw new Error(`${error.message}\n${JAMMY_BUILD_HINT}`);
  }

  if (!gateResult || gateResult.debSha256 !== marker.debSha256) {
    throw new Error(
      `Linux shipped-bytes gate verified .deb sha256 (${gateResult?.debSha256 ?? 'missing'}) does not match marker ` +
        `debSha256 (${marker.debSha256}) for ${debName}. ${JAMMY_BUILD_HINT}`,
    );
  }
  if (!gateResult || gateResult.zipSha256 !== marker.zipSha256) {
    throw new Error(
      `Linux shipped-bytes gate verified .zip sha256 (${gateResult?.zipSha256 ?? 'missing'}) does not match marker ` +
        `zipSha256 (${marker.zipSha256}) for ${zipName}. ${JAMMY_BUILD_HINT}`,
    );
  }

  const outExisted = existsSync(outDir);
  mkdirSync(outDir, { recursive: true });
  // Copy only the two validated artifacts and their hashes; never clean the
  // multi-platform publish directory or replace another platform's artifacts.
  // No AppImage (NR-107): it needs libfuse2, absent on a stock Ubuntu 22.04
  // desktop, so it failed silently there; it is no longer built.
  const copiedPaths = [];
  const artifacts = [
    [debName, gateResult.debSha256],
    [zipName, gateResult.zipSha256],
  ];
  try {
    for (const [name, verifiedSha] of artifacts) {
      const destArtifact = join(outDir, name);
      const destSidecar = `${destArtifact}.sha256`;
      copyFile(join(artifactsDir, name), destArtifact);
      copiedPaths.push(destArtifact);
      copyFile(join(artifactsDir, `${name}.sha256`), destSidecar);
      copiedPaths.push(destSidecar);

      const landedSha = sha256(destArtifact);
      if (landedSha !== verifiedSha) {
        throw new Error(
          `copied Linux artifact ${destArtifact} sha256 (${landedSha}) differs from verified bytes (${verifiedSha})`,
        );
      }
      const sidecarHash = readFileSync(destSidecar, 'utf8').trim().split(/\s+/)[0];
      if (sidecarHash !== verifiedSha) {
        throw new Error(
          `copied Linux sidecar ${destSidecar} sha256 (${sidecarHash || 'empty'}) differs from verified bytes (${verifiedSha})`,
        );
      }
      log(`Linux artifact staged: ${name}`);
    }
  } catch (error) {
    for (const p of copiedPaths) rmSync(p, { force: true });
    if (!outExisted && existsSync(outDir) && readdirSync(outDir).length === 0) {
      rmSync(outDir, { recursive: true, force: true });
    }
    throw error;
  }
  return { deb: { name: debName }, portable: { zipName } };
}
