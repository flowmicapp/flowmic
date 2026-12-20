#!/usr/bin/env node
// Adopt an artifact built on ANOTHER machine into ./publish (card UP-6).
//
//     node scripts/adopt-artifact.mjs <path> --sha256 <hash-from-the-producing-machine>
//     node scripts/adopt-artifact.mjs <path> --sha256 <hash> --platform macos-arm64
//     node scripts/adopt-artifact.mjs <path> --sha256 <hash> --dry-run
//     node scripts/adopt-artifact.mjs FlowMic_<v>_amd64.deb --sha256 <hash>   (NR-107)
//     node scripts/adopt-artifact.mjs FlowMic_<v>_x64_en-US.msi --sha256 <hash> --windows-attestation windows-attestation.json
//     node scripts/adopt-artifact.mjs FlowMic-<v>-portable-windows-x64.zip --sha256 <hash> --windows-attestation windows-attestation.json
//
// ── the problem this exists for ─────────────────────────────────────────────
//
// scripts/publish-download-center.mjs only uploads files it can prove
// scripts/publish.mjs vetted, and the proof is the `.sha256` sidecar sitting
// beside them. That rule is right, and it has one consequence nobody wrote
// down: an artifact built somewhere else can never satisfy it, because
// publish.mjs never touched it. The macOS build is exactly that — produced,
// signed and notarized on a Mac mini — so today it cannot reach the download
// center at all, and the owner has no way to get it.
//
// This script is the missing, EXPLICIT step: a cross-machine handshake that
// ends with the artifact holding the same evidence every local artifact holds.
//
// ── 🔴 why --sha256 is REQUIRED and will not be made optional ───────────────
//
// The obvious shortcut is to hash whatever bytes arrived and write that into
// the sidecar. That attests NOTHING. It is the cross-machine form of the trap
// scripts/build-update-manifest.mjs already names in its own comment:
// 「抄下来的哈希只证明侧车里写着什么，重算出来的才证明即将被下载的那些字节是什么」——
// except here even recomputing does not help, because the question is not "do
// these bytes hash to this" but "are these the bytes the OTHER machine built".
// Only a hash carried out-of-band from the producing machine answers that, so
// the flag is mandatory and the failure direction is deliberate:
//
//     forget the flag  ⇒ refusal ⇒ we fall back to today's state (the owner
//                        downloads by hand), which is inconvenient but honest
//     make it optional ⇒ a silent upload of unattested bytes under a name that
//                        claims they were vetted
//
// A refusal costs a round-trip. The other branch costs the meaning of every
// sidecar in ./publish.
//
// ── what this does NOT check, said out loud ────────────────────────────────
//
// · It does not verify a code signature or a notarization ticket. It checks
//   that the bytes match what the producing machine reported. If that machine
//   reported the hash of an unsigned build, this script cannot tell.
// · It does not open the archive. It checks the zip magic bytes and stops
//   there — deliberately NOT reusing pack-portable.mjs's verifyPortableArchive,
//   which encodes OUR bundle's shape (one top-level `FlowMic-portable/`). A
//   macOS artifact's top level is `FlowMic.app/`; imposing the Windows shape on
//   it would reject a perfectly good artifact.
// · When the source filename carries no version, it CANNOT cross-check the
//   version it is about to write into the name, and says so on every run
//   rather than letting the filename quietly speak for bytes nobody asked.
// · When --windows-attestation <path> is used off Windows (for a direct MSI
//   or windows-x64 zip staged by scripts/windows-stage.mjs), this script
//   verifies the attestation schema, host.platform === 'win32', pinned
//   signer.thumbprint (empty-env signingConfig), expected signtool verifier
//   controls ({ ok: true, positive: 'ok', negative: 'unsigned' }), round
//   version, commit === git rev-parse HEAD, the file's name/kind/bytes/sha256,
//   and --sha256 agreement. It TRUSTS the Windows build box's verdict and does
//   NOT re-verify an Authenticode signature on this non-Windows host. A
//   store-variant MSI (*_store.msi) is never adoptable into publish/.
//
// ── NR-107: the Linux .deb and the no-DEV: rule ──────────────────────────────
//
// A source ending in `.deb` is adopted under the same trust rules (mandatory
// out-of-band --sha256, version cross-check, never clobber different bytes,
// re-hash what landed) as `FlowMic_<version>_amd64.deb` — Tauri's name, the
// one the download center and the GitHub Release collect. Its platform can only
// be linux-x64; the magic check is the ar(1) header plus the Debian package's
// first member, `debian-binary`. A linux-x64 portable zip is additionally
// opened to refuse any `DEV:` placeholder in its launcher or README-LINUX.txt
// (scripts/linux-dev-copy-gate.mjs); the .deb carries neither file.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertLinuxZipHasNoDevCopy } from './linux-dev-copy-gate.mjs';
import { verifyLinuxShippedBytes } from './linux-shipped-bytes-gate.mjs';
import {
  PORTABLE_PLATFORMS,
  WINDOWS_ATTESTATION_SCHEMA,
  directMsiName,
  isStoreMsiName,
  linuxDebName,
  parseDirectMsiName,
  portableZipName,
  sidecarLine,
} from './pack-portable.mjs';
import { BUNDLED_NODE } from './vendor/bundled-node.mjs';
import {
  EXPECTED_VERIFIER_CONTROLS,
  verifyWindowsArtifactsSigned,
  verifyWindowsPortableZipSigned,
} from './windows-signature-gate.mjs';
import { signingConfig } from './windows-signing.mjs';

/** Debian binary package: an ar(1) archive whose first member is `debian-binary`. */
export function looksLikeDeb(bytes) {
  return bytes.length >= 68 &&
    bytes.subarray(0, 8).toString('latin1') === '!<arch>\n' &&
    bytes.subarray(8, 21).toString('latin1') === 'debian-binary';
}

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

/** 64 lower-case hex. Same shape the update endpoint's SHA256_RE enforces and
 *  the same shape publish.mjs's sidecars carry — uppercase, short, and
 *  whitespace-padded forms are REFUSED BY NAME rather than normalised, because
 *  a hash the caller typed differently from the one the other machine printed
 *  is a hash worth stopping on. */
const SHA256_RE = /^[0-9a-f]{64}$/;

/** A version-shaped token anywhere in a filename, used only to cross-check the
 *  version this script is about to bake into the canonical name. */
const VERSION_TOKEN_RE = /\d+\.\d+\.\d+/g;

export class AdoptError extends Error {}

/** Pick the platform for the canonical name.
 *
 *  Explicit `--platform` always wins. Otherwise infer, but ONLY when the source
 *  filename contains exactly one known platform token — an ambiguous or absent
 *  token is a refusal, never a guess. (The repo's rule: a loud refusal beats
 *  quiet wrong data.) */
export function choosePlatform(sourceName, explicit) {
  if (explicit !== undefined) {
    if (!PORTABLE_PLATFORMS.has(explicit)) {
      throw new AdoptError(
        `--platform ${explicit} is not a known portable platform. Known: ${[...PORTABLE_PLATFORMS].join(', ')}.\n` +
        '  Adding one is an edit to PORTABLE_PLATFORMS in scripts/pack-portable.mjs, and that edit is the moment\n' +
        '  to re-check the cross-language `kind` contract — not something to work around here.',
      );
    }
    return { platform: explicit, how: 'given by --platform' };
  }
  const hits = [...PORTABLE_PLATFORMS].filter((p) => sourceName.includes(p));
  if (hits.length === 1) return { platform: hits[0], how: `inferred from the source filename (${hits[0]})` };
  if (hits.length === 0) {
    throw new AdoptError(
      `cannot tell which platform ${sourceName} is for — no known platform token in the name.\n` +
      `  Pass --platform <${[...PORTABLE_PLATFORMS].join('|')}> explicitly. Guessing here would write a filename\n` +
      '  that claims something nobody checked.',
    );
  }
  throw new AdoptError(
    `${sourceName} mentions more than one platform (${hits.join(', ')}) — refusing to guess. Pass --platform explicitly.`,
  );
}

/** The version cross-check. Returns a note to print. Throws when the source
 *  filename states a version that disagrees with the reference version, because
 *  copying it to a name carrying a DIFFERENT version reproduces the exact bug
 *  publish.mjs's aapt check exists to stop: a filename that actively lies about
 *  what is inside it (13 册 D5). */
export function checkVersionAgreement(sourceName, version) {
  const found = [...new Set(sourceName.match(VERSION_TOKEN_RE) ?? [])];
  if (found.length === 0) {
    return {
      verified: false,
      note:
        `⚠ ${sourceName} carries no version in its name, so the version in the adopted name (${version}, from the root\n` +
        '  package.json) is NOT verified against the artifact. If this build is not that version, the name will lie.',
    };
  }
  const disagreeing = found.filter((v) => v !== version);
  if (disagreeing.length > 0) {
    throw new AdoptError(
      `${sourceName} names version ${disagreeing.join(', ')}, but this tree is ${version}.\n` +
      `  Adopting it would file those bytes under a name claiming ${version} — a filename that lies about its own\n` +
      '  contents, which is the failure the per-round version bump exists to end. Rebuild on the producing machine\n' +
      '  for this version, or bump/checkout the tree to match the artifact.',
    );
  }
  return { verified: true, note: `✓ source filename agrees with the reference version (${version})` };
}

function readRepoHead(repoRoot) {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
  if (r.error || r.status !== 0) {
    throw new AdoptError(
      `cannot read git rev-parse HEAD in ${repoRoot}: ${(r.stderr || r.error?.message || `exit ${r.status}`).trim()}`,
    );
  }
  const sha = r.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new AdoptError(`git rev-parse HEAD in ${repoRoot} returned invalid sha ${JSON.stringify(sha)}`);
  }
  return sha;
}

/** Read 40-char HEAD commit SHA from `repoRoot`, or null if unavailable. */
export function readRepoHeadSha(repoRoot = ROOT) {
  try {
    return readRepoHead(repoRoot);
  } catch {
    return null;
  }
}

/** Validate a windows-attestation.json written by scripts/windows-stage.mjs. */
export function verifyWindowsAttestation({
  attestationPath,
  sourceName,
  expectedKind,
  actualBytes,
  actualSha256,
  version,
  repoRoot = ROOT,
  expectedCommit = undefined,
}) {
  if (typeof attestationPath !== 'string' || attestationPath.trim() === '') {
    throw new AdoptError('missing --windows-attestation <path> value.');
  }
  if (!existsSync(attestationPath) || !statSync(attestationPath).isFile()) {
    throw new AdoptError(`--windows-attestation file not found: ${attestationPath}`);
  }
  let att;
  try {
    att = JSON.parse(readFileSync(attestationPath, 'utf8'));
  } catch (e) {
    throw new AdoptError(`--windows-attestation is not valid JSON (${attestationPath}): ${e.message}`);
  }
  if (!att || typeof att !== 'object' || Array.isArray(att)) {
    throw new AdoptError(`--windows-attestation must be a JSON object (${attestationPath}).`);
  }
  if (att.schema !== WINDOWS_ATTESTATION_SCHEMA) {
    throw new AdoptError(
      `attestation field "schema" mismatch: expected ${JSON.stringify(WINDOWS_ATTESTATION_SCHEMA)}, got ${JSON.stringify(att.schema)}.`,
    );
  }
  if (att.host?.platform !== 'win32') {
    throw new AdoptError(
      `attestation field "host.platform" mismatch: expected "win32", got ${JSON.stringify(att.host?.platform)}.`,
    );
  }
  // `{}` not `process.env`: an env override must not redefine our signing cert.
  const expectedThumbprint = signingConfig({}).thumbprint;
  const signerThumbprint = att.signer?.thumbprint;
  if (typeof signerThumbprint !== 'string' || signerThumbprint.trim() === '') {
    throw new AdoptError('attestation field "signer.thumbprint" is missing or empty.');
  }
  if (signerThumbprint !== expectedThumbprint) {
    throw new AdoptError(
      `attestation field "signer.thumbprint" mismatch: expected ${JSON.stringify(expectedThumbprint)}, got ${JSON.stringify(signerThumbprint)}.`,
    );
  }
  if (!att.controls || typeof att.controls !== 'object' || Array.isArray(att.controls)) {
    throw new AdoptError('attestation field "controls" must be an object.');
  }
  if (att.controls.positive !== EXPECTED_VERIFIER_CONTROLS.positive) {
    throw new AdoptError(
      `attestation field "controls.positive" must be ${JSON.stringify(EXPECTED_VERIFIER_CONTROLS.positive)}, got ${JSON.stringify(att.controls.positive)} (verifier control failed or was blind).`,
    );
  }
  if (att.controls.negative !== EXPECTED_VERIFIER_CONTROLS.negative) {
    throw new AdoptError(
      `attestation field "controls.negative" must be ${JSON.stringify(EXPECTED_VERIFIER_CONTROLS.negative)}, got ${JSON.stringify(att.controls.negative)} (` +
      `${att.controls.negative === 'ok' ? 'verifier is BLIND — it accepted an unsigned negative control' : 'verifier control failed or was blind'}).`,
    );
  }
  if (att.controls.ok !== EXPECTED_VERIFIER_CONTROLS.ok) {
    throw new AdoptError(
      `attestation field "controls.ok" must be ${JSON.stringify(EXPECTED_VERIFIER_CONTROLS.ok)}, got ${JSON.stringify(att.controls.ok)} (verifier control failed or was blind).`,
    );
  }
  if (att.version !== version) {
    throw new AdoptError(
      `attestation field "version" mismatch: expected ${JSON.stringify(version)}, got ${JSON.stringify(att.version)}.`,
    );
  }
  if (typeof att.commit !== 'string' || !/^[0-9a-f]{40}$/.test(att.commit)) {
    throw new AdoptError(
      `attestation field "commit" must be a 40-char lower-case hex git SHA, got ${JSON.stringify(att.commit)}.`,
    );
  }
  const head = expectedCommit !== undefined ? expectedCommit : readRepoHeadSha(repoRoot);
  if (typeof head !== 'string' || !/^[0-9a-f]{40}$/.test(head)) {
    throw new AdoptError(
      `cannot verify attestation field "commit": \`git rev-parse HEAD\` did not return a 40-char git SHA in ${repoRoot}.`,
    );
  }
  if (att.commit !== head) {
    throw new AdoptError(
      `attestation field "commit" mismatch: attestation is for ${att.commit}, but repo HEAD is ${head}.`,
    );
  }
  if (!Array.isArray(att.files)) {
    throw new AdoptError('attestation field "files" must be an array.');
  }
  const matches = att.files.filter((f) => f && typeof f === 'object' && f.name === sourceName);
  if (matches.length === 0) {
    throw new AdoptError(`attestation field "files" does not list file name ${JSON.stringify(sourceName)}.`);
  }
  if (matches.length > 1) {
    throw new AdoptError(`attestation field "files" has duplicate entries for name ${JSON.stringify(sourceName)}.`);
  }
  const entry = matches[0];
  if (entry.kind !== expectedKind) {
    throw new AdoptError(
      `attestation file "${sourceName}" field "kind" mismatch: expected ${JSON.stringify(expectedKind)}, got ${JSON.stringify(entry.kind)}.`,
    );
  }
  if (entry.bytes !== actualBytes) {
    throw new AdoptError(
      `attestation file "${sourceName}" field "bytes" mismatch: attestation says ${JSON.stringify(entry.bytes)}, source file is ${actualBytes}.`,
    );
  }
  if (typeof entry.sha256 !== 'string' || entry.sha256 !== actualSha256) {
    throw new AdoptError(
      `attestation file "${sourceName}" field "sha256" mismatch: attestation says ${JSON.stringify(entry.sha256)}, source file hashes to ${actualSha256}.`,
    );
  }
  return att;
}

/** The whole adoption, as a parameterised function so tests drive fixtures
 *  instead of the real ./publish (and so importing this module adopts nothing). */
export function adoptArtifact({
  sourcePath,
  attestedSha256,
  version,
  outDir,
  platform,
  windowsAttestation,
  dryRun = false,
  log = () => {},
  verifyWindowsZip = verifyWindowsPortableZipSigned,
  verifyWindowsMsi = null,
  verifyLinuxBytes = verifyLinuxShippedBytes,
  hostPlatform = process.platform,
  repoRoot = ROOT,
  expectedCommit = undefined,
  expectedBuildSha = undefined,
  linuxPin = BUNDLED_NODE['linux-x64'],
  probeLinuxNodeVersion,
}) {
  if (typeof attestedSha256 !== 'string' || attestedSha256 === '') {
    throw new AdoptError(
      'missing --sha256 <hash>. It is REQUIRED: the sidecar this script writes is the evidence the uploader trusts,\n' +
      '  and bytes that arrived from another machine carry no such evidence on their own. Hashing whatever arrived\n' +
      '  would attest nothing — only the hash the PRODUCING machine reported can. Ask that machine for it.',
    );
  }
  if (!SHA256_RE.test(attestedSha256)) {
    const why = /^[0-9a-fA-F]+$/.test(attestedSha256)
      ? (attestedSha256.length !== 64
        ? `it is ${attestedSha256.length} hex characters, not 64`
        : 'it contains upper-case hex')
      : 'it is not hexadecimal';
    throw new AdoptError(
      `--sha256 ${attestedSha256} is not a valid sha256: ${why}.\n` +
      '  Expected exactly 64 lower-case hex characters, as printed by `sha256sum` / `shasum -a 256`.\n' +
      '  Not normalising it on your behalf: a hash typed differently from the one the other machine printed is\n' +
      '  a hash worth stopping on.',
    );
  }
  if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
    throw new AdoptError(`no such file: ${sourcePath}`);
  }

  const sourceName = basename(sourcePath);
  if (isStoreMsiName(sourceName)) {
    throw new AdoptError(
      `${sourceName} is a Store-variant MSI (*_store.msi) and is NEVER adoptable into publish/.\n` +
      '  The download center, GitHub Release, and in-app update feed serve direct MSIs only.',
    );
  }
  const isDeb = sourceName.endsWith('.deb');
  const isMsi = sourceName.toLowerCase().endsWith('.msi');
  const msiInfo = isMsi ? parseDirectMsiName(sourceName) : null;
  if (isMsi && !msiInfo) {
    throw new AdoptError(
      `${sourceName} is not a canonical direct Windows MSI (expected FlowMic_<version>_x64_<locale>.msi).`,
    );
  }
  if (isDeb && platform !== undefined && platform !== 'linux-x64') {
    throw new AdoptError(`${sourceName} is a Debian package; its platform can only be linux-x64, not --platform ${platform}.`);
  }
  if (msiInfo && platform !== undefined && platform !== 'windows-x64') {
    throw new AdoptError(`${sourceName} is a direct Windows MSI; its platform can only be windows-x64, not --platform ${platform}.`);
  }
  const { platform: plat, how } = isDeb
    ? { platform: 'linux-x64', how: 'a .deb is the linux-x64 package' }
    : msiInfo
      ? { platform: 'windows-x64', how: 'a direct MSI is the windows-x64 installer' }
      : choosePlatform(sourceName, platform);
  if (windowsAttestation !== undefined && plat !== 'windows-x64') {
    throw new AdoptError(`--windows-attestation is only valid for Windows artifacts, not ${plat}.`);
  }
  const versionCheck = checkVersionAgreement(sourceName, version);

  const bytes = readFileSync(sourcePath);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== attestedSha256) {
    throw new AdoptError(
      `these bytes are NOT the ones the producing machine attested (--sha256 mismatch).\n` +
      `      attested : ${attestedSha256}\n` +
      `      actual   : ${actual}\n` +
      `      file     : ${sourcePath} (${bytes.length} bytes)\n` +
      '  Refusing to adopt. Either the transfer corrupted it, or this is a different build than the one whose hash\n' +
      '  you were given. Re-copy it and re-check on the producing machine.',
    );
  }
  // Magic bytes only — see the header for why this deliberately does not
  // impose the Windows bundle's internal shape on a foreign artifact.
  if (isDeb && !looksLikeDeb(bytes)) {
    throw new AdoptError(
      `${sourceName} is not a Debian package (expected an ar archive whose first member is debian-binary; got ${bytes.subarray(0, 8).toString('hex')}).\n` +
      '  Filing it under a .deb name would make the name lie.',
    );
  }
  if (!isDeb && !msiInfo && (bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50)) {
    throw new AdoptError(
      `${sourceName} does not begin with the zip magic (got ${bytes.subarray(0, 4).toString('hex')}, expected 504b0304).\n` +
      '  The canonical portable artifact name ends in .zip, so filing a non-zip under it would make the name lie.',
    );
  }
  if (msiInfo && bytes.length === 0) {
    throw new AdoptError(`${sourceName} is empty (0 bytes) — not a valid MSI.`);
  }

  // NR-107: no `DEV:` placeholder ships in a Linux portable bundle.
  if (!isDeb && !msiInfo && plat === 'linux-x64') {
    try {
      assertLinuxZipHasNoDevCopy(bytes, sourceName);
    } catch (error) {
      throw new AdoptError(error.message);
    }
  }

  // Verify the actual delivered Linux .deb / portable .zip contents (stamp,
  // Node pin, runtime deps, Ubuntu 22.04 symbol ceilings, archive structure).
  if (plat === 'linux-x64') {
    const expectedSha = expectedBuildSha ?? readRepoHead(repoRoot);
    let gateResult;
    try {
      gateResult = verifyLinuxBytes({
        debPath: isDeb ? sourcePath : null,
        zipPath: isDeb ? null : sourcePath,
        version,
        expectedBuildSha: expectedSha,
        repoRoot,
        pin: linuxPin,
        probeVersion: probeLinuxNodeVersion,
        log,
      });
    } catch (error) {
      throw new AdoptError(error.message);
    }
    const verifiedSha = isDeb ? gateResult?.debSha256 : gateResult?.zipSha256;
    if (verifiedSha !== attestedSha256) {
      throw new AdoptError(
        `Linux shipped-bytes gate verified sha256 (${verifiedSha ?? 'missing'}) does not match --sha256 (${attestedSha256}) for ${sourceName}.`,
      );
    }
  }

  // IT-19: on Windows, run the real signtool gate directly. Off Windows,
  // signtool cannot run, so a direct MSI or windows-x64 zip requires a valid
  // --windows-attestation produced by scripts/windows-stage.mjs on win32.
  if (!isDeb && plat === 'windows-x64') {
    const scratchRoot = join(dirname(resolve(outDir)), '.local', 'windows-signature-gate');
    if (hostPlatform === 'win32') {
      const problems = [];
      if (msiInfo) {
        const checkMsi = verifyWindowsMsi ?? (({ msiPath, scratchRoot: sr, fail, ok }) =>
          verifyWindowsArtifactsSigned({ msis: [msiPath], msiVariant: 'direct', scratchRoot: sr, fail, ok }));
        const signed = checkMsi({ msiPath: sourcePath, scratchRoot, fail: (m) => problems.push(m), ok: log });
        if (!signed) throw new AdoptError(`${sourceName} is not a fully signed Windows direct MSI:\n  ${problems.join('\n  ')}`);
      } else {
        const signed = verifyWindowsZip({
          zipPath: sourcePath,
          scratchRoot,
          fail: (m) => problems.push(m),
          ok: log,
          platform: hostPlatform,
        });
        if (!signed) throw new AdoptError(`${sourceName} is not a fully signed Windows bundle:\n  ${problems.join('\n  ')}`);
      }
    } else if (windowsAttestation !== undefined) {
      verifyWindowsAttestation({
        attestationPath: windowsAttestation,
        sourceName,
        expectedKind: msiInfo ? 'msi-direct' : 'portable-zip',
        actualBytes: bytes.length,
        actualSha256: actual,
        version,
        repoRoot,
        expectedCommit,
      });
      log(`· windows-attestation verified (${windowsAttestation})`);
    } else {
      throw new AdoptError(
        `${sourceName} cannot be signature-checked off Windows: Windows artifacts can only be signature-checked on Windows (signtool). Refusing rather than guessing.\n` +
        '  Off Windows, stage on a Windows build host with `node scripts/windows-stage.mjs` and pass --windows-attestation <path>.',
      );
    }
  }

  const destName = msiInfo
    ? directMsiName(version, msiInfo.locale)
    : isDeb
      ? linuxDebName(version)
      : portableZipName(version, plat);
  const destPath = join(outDir, destName);
  const sidecarPath = `${destPath}.sha256`;

  log(`· source    ${sourcePath}`);
  log(`· platform  ${plat} (${how})`);
  log(`· ${versionCheck.verified ? versionCheck.note : versionCheck.note}`);
  log(`· attested  ${attestedSha256} — matches the bytes on disk`);
  log(`· adopt as  ${destName} (${(bytes.length / 1024 / 1024).toFixed(1)} MB)`);

  // Never clobber a DIFFERENT artifact: ./publish is shared between windows
  // (measured 2026-08-08 — another window staged an artifact there mid-card).
  // Re-adopting the identical bytes is idempotent and fine; anything else stops.
  if (existsSync(destPath)) {
    const existing = createHash('sha256').update(readFileSync(destPath)).digest('hex');
    if (existing !== attestedSha256) {
      throw new AdoptError(
        `${destPath} already exists and holds DIFFERENT bytes (${existing.slice(0, 12)}… vs ${attestedSha256.slice(0, 12)}…).\n` +
        '  Refusing to overwrite it. ./publish is shared; if the existing file is stale, remove it deliberately and re-run.',
      );
    }
    log('· destination already holds these exact bytes — re-adopting is a no-op apart from the sidecar');
  }

  if (dryRun) {
    log(`· --dry-run: would write ${destName} and ${destName}.sha256 into ${outDir} (nothing written)`);
    return { dryRun: true, destName, destPath, sidecarPath, platform: plat, sha256: attestedSha256, size: bytes.length, versionVerified: versionCheck.verified };
  }

  mkdirSync(outDir, { recursive: true });
  copyFileSync(sourcePath, destPath);
  // Re-hash what actually landed rather than trusting the copy: a truncated
  // copy is exactly the failure a sidecar is supposed to make visible, and
  // writing the attested hash beside bytes we never re-read would bake in a
  // claim we did not check.
  const landed = createHash('sha256').update(readFileSync(destPath)).digest('hex');
  if (landed !== attestedSha256) {
    throw new AdoptError(`the copy at ${destPath} hashes to ${landed}, not ${attestedSha256} — the copy itself went wrong. Not writing a sidecar.`);
  }
  writeFileSync(sidecarPath, sidecarLine(attestedSha256, destName));

  return { dryRun: false, destName, destPath, sidecarPath, platform: plat, sha256: attestedSha256, size: bytes.length, versionVerified: versionCheck.verified };
}

// ── CLI ─────────────────────────────────────────────────────────────────────
export function runAdoptCli(argv, {
  hostPlatform = process.platform,
  cwd = process.cwd(),
  log = (m) => console.log(m),
  error = (m) => console.error(m),
} = {}) {
  // Presence-only booleans reject the valued spelling by name (IT-07). Valued
  // flags reject the bare spelling for the mirror-image reason: `--sha256`
  // with no value must not silently become "no attestation".
  for (const name of ['dry-run']) {
    const bad = argv.find((a) => a.startsWith(`--${name}=`));
    if (bad) {
      error(`✗ --${name}=… is not accepted. Use bare --${name} (no =value). Got: ${bad}`);
      return 1;
    }
  }
  const valued = (name) => {
    const i = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    if (i < 0) return { found: false, value: undefined };
    const a = argv[i];
    if (a.includes('=')) return { found: true, value: a.slice(a.indexOf('=') + 1) };
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      error(`✗ --${name} needs a value (got nothing). Spelling: --${name} <value> or --${name}=<value>.`);
      return { found: true, error: true, value: undefined };
    }
    return { found: true, value: next };
  };

  const dryRun = argv.includes('--dry-run');
  const shaArg = valued('sha256');
  if (shaArg.error) return 1;
  const platformArg = valued('platform');
  if (platformArg.error) return 1;
  const attArg = valued('windows-attestation');
  if (attArg.error) return 1;

  const sha = shaArg.value;
  const platform = platformArg.value;
  const windowsAttestation = attArg.value;
  const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--sha256', '--platform', '--windows-attestation'].includes(argv[i - 1])));

  if (positional.length !== 1) {
    error('✗ expected exactly one <path> to adopt.');
    error('  usage: node scripts/adopt-artifact.mjs <path> --sha256 <hash-from-the-producing-machine> [--platform <token>] [--windows-attestation <path>] [--dry-run]');
    return 1;
  }

  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
  try {
    const r = adoptArtifact({
      sourcePath: resolve(cwd, positional[0]),
      attestedSha256: sha,
      version,
      outDir: join(ROOT, 'publish'),
      repoRoot: ROOT,
      platform,
      windowsAttestation: windowsAttestation === undefined ? undefined : (windowsAttestation === '' ? '' : resolve(cwd, windowsAttestation)),
      dryRun,
      log,
      hostPlatform,
    });
    if (r.dryRun) {
      log('✓ --dry-run: every check passed, nothing written');
    } else {
      log(`✓ ${r.destName}`);
      log(`✓ ${r.destName}.sha256`);
      if (!r.versionVerified) log('⚠ (the version in that name was NOT verified against the artifact — see above)');
    }
    return 0;
  } catch (e) {
    if (e instanceof AdoptError) { error(`✗ ${e.message}`); return 1; }
    throw e;
  }
}

function main(argv) {
  process.exit(runAdoptCli(argv));
}

const thisFile = fileURLToPath(import.meta.url);
const argvEntry = process.argv[1] ? resolve(process.argv[1]) : null;
const sameEntry = (a, b) => {
  // realpath BOTH sides: Node's ESM loader resolves symlinks in module URLs
  // while argv[1] arrives as typed, so on macOS a script under the /tmp or
  // /var symlink family compares /private/var/... against /var/... and the
  // guard refuses its own direct invocation. Measured on the first macOS CI
  // dispatch (up6, 2026-08-15); same fix in pack-portable.mjs and
  // publish-download-center.mjs — the guard has three copies.
  const canon = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const na = normalize(canon(a));
  const nb = normalize(canon(b));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
};
if (argvEntry && sameEntry(thisFile, argvEntry)) {
  main(process.argv.slice(2));
} else if (argvEntry && basename(argvEntry).toLowerCase() === basename(thisFile).toLowerCase()) {
  console.error('✗ refused to run as main module: entry path comparison failed');
  console.error(`  import.meta.url → ${thisFile}`);
  console.error(`  process.argv[1] → ${argvEntry}`);
  process.exit(1);
}
