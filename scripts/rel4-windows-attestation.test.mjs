// Drill for rel4: attested Windows hand-off (windows-stage.mjs -> adopt-artifact.mjs
// --windows-attestation -> publish-adopted-artifact-gate.mjs on Linux release host).
//
// Runs on every OS without signtool, bsdtar, or a Windows build box (injects
// platform, git, verify, decompile, and node-probe seams; drives real
// verifyWindowsArtifactsSigned, verifyArtifactsCarryNoLanIp, gatePortableArchive,
// assembleWindowsPortableTree, real attestations, files, sidecars, and real
// build-sha / manifest checks against temp fixtures under os.tmpdir()).
//
// Run: node scripts/rel4-windows-attestation.test.mjs

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';

import { stripJsComments } from '../verify/lint/_util.mjs';
import { AdoptError, adoptArtifact } from './adopt-artifact.mjs';
import { EXE_CONTROL_MARKER, verifyArtifactBuildSha } from './build-stamp/artifact-sha-gate.mjs';
import { STAMP_PREFIX } from './build-stamp/require-clean-sha.mjs';
import { PORTABLE_DIR_NAME, WINDOWS_ATTESTATION_SCHEMA, directMsiName, linuxDebName, portableZipName, sidecarLine, storeMsiName } from './pack-portable.mjs';
import { PORTABLE_CONTROL_MARKER, PORTABLE_SELF_UPDATE_MARKER } from './portable-self-update-marker.mjs';
import { DISCARD_FLAG, KEEP_FLAG, applyLinuxAdoptedDisposition, classifyEntry, hostRoundPlatform, verifyAdoptedArtifactsSurvive } from './publish-adopted-artifact-gate.mjs';
import { gatePortableArchive, packAndGatePortableArchive } from './publish-portable-archive.mjs';
import { assembleWindowsPortableTree, verifyShippedReadmeVersion, verifyWindowsBuildInputs } from './publish-windows-gates.mjs';
import { adoptedKeepDecision } from './ship-adopted.mjs';
import { EXPECTED_VERIFIER_CONTROLS, verifyWindowsArtifactsSigned } from './windows-signature-gate.mjs';
import { parseVerifyOutput, signingConfig } from './windows-signing.mjs';
import { StageError, stageWindowsArtifacts } from './windows-stage.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SECTION_NAMES = [
  '§1 happy path off Windows (MSI + zip + CLI + manifest)',
  '§2 adopt refusals (controls, thumbprint, entry shape, commit, host, bsdtar-free)',
  '§3 classifyEntry + adopted gate + ship-adopted + Linux disposition',
  '§4 windows-stage state machine + real gates + attestation output',
  '§5 structural wiring (publish.mjs + windows-stage.mjs + adopt-artifact.mjs + ship-adopted.mjs)',
];

let failures = 0;
const section = (t) => console.log(`\n=== ${t} ===`);
function check(cond, label) {
  if (cond) console.log(`  PASS  ${label}`);
  else { console.log(`  FAIL  ${label}`); failures += 1; }
}
function checkRefuses(fn, ErrType, pattern, label) {
  let caught = null;
  try { fn(); } catch (e) { caught = e; }
  if (!caught) { console.log(`  FAIL  ${label} (did NOT refuse)`); failures += 1; return; }
  check(caught instanceof ErrType && pattern.test(caught.message), `${label} — "${caught.message.split('\n')[0].slice(0, 120)}"`);
}

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const fakeZip = (payload) => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(payload)]);
const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OTHER_COMMIT = 'f0e1d2c3b4a5968778695a4b3c2d1e0f99887766';
const VERSION = '9.9.9';
const EXPECTED_THUMBPRINT = signingConfig({}).thumbprint;

const OURS_TS = `Verifying: fixture.exe\nSignature Index: 0 (Primary Signature)\nSigning Certificate Chain:\n    SHA1 hash: 07E032E020B72C3F192F0628A2593A19A70F069E\n                SHA1 hash: ${EXPECTED_THUMBPRINT}\nThe signature is timestamped: Mon Oct 26 13:31:10 2026\nSuccessfully verified: fixture.exe\nNumber of errors: 0`;
const NONE_SIG = 'Verifying: fixture.exe\nNumber of errors: 1\nSignTool Error: No signature found.';

function syntheticPe({ withCert = true } = {}) {
  const buf = Buffer.alloc(0x400);
  buf.write('MZ', 0, 'latin1');
  buf.writeUInt32LE(0x80, 0x3c);
  buf.write('PE\0\0', 0x80, 'latin1');
  const opt = 0x80 + 4 + 20;
  buf.writeUInt16LE(0x20b, opt);
  const sec = opt + 112 + 4 * 8;
  if (withCert) { buf.writeUInt32LE(0x300, sec); buf.writeUInt32LE(0x100, sec + 4); buf.fill(0xab, 0x300); }
  return buf;
}

function storedZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data); centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function initGitRepo(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function makeAttestationFixture(root, overrides = {}) {
  const stageDir = join(root, 'stage');
  const outDir = join(root, 'publish');
  mkdirSync(stageDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const msiEnName = directMsiName(VERSION, 'en-US');
  const msiZhName = directMsiName(VERSION, 'zh-CN');
  const zipName = portableZipName(VERSION, 'windows-x64');
  const msiEnBytes = Buffer.from('signed direct en-US MSI fixture payload');
  const msiZhBytes = Buffer.from('signed direct zh-CN MSI fixture payload');
  const zipBytes = fakeZip('signed portable windows-x64 zip payload');

  const msiEnPath = join(stageDir, msiEnName);
  const msiZhPath = join(stageDir, msiZhName);
  const zipPath = join(stageDir, zipName);
  writeFileSync(msiEnPath, msiEnBytes);
  writeFileSync(msiZhPath, msiZhBytes);
  writeFileSync(zipPath, zipBytes);

  const baseAtt = {
    schema: WINDOWS_ATTESTATION_SCHEMA,
    version: VERSION,
    commit: COMMIT,
    producedAtUtc: '2026-12-19T00:00:00.000Z',
    host: { platform: 'win32', hostname: 'win-builder-01' },
    signer: { thumbprint: EXPECTED_THUMBPRINT },
    controls: { ...EXPECTED_VERIFIER_CONTROLS },
    files: [
      { name: msiEnName, kind: 'msi-direct', bytes: msiEnBytes.length, sha256: sha256(msiEnBytes) },
      { name: msiZhName, kind: 'msi-direct', bytes: msiZhBytes.length, sha256: sha256(msiZhBytes) },
      { name: zipName, kind: 'portable-zip', bytes: zipBytes.length, sha256: sha256(zipBytes) },
    ],
    ...overrides,
  };
  const attPath = join(stageDir, 'windows-attestation.json');
  writeFileSync(attPath, `${JSON.stringify(baseAtt, null, 2)}\n`);
  return {
    stageDir, outDir, attPath, baseAtt,
    msiEn: { name: msiEnName, path: msiEnPath, bytes: msiEnBytes, sha256: sha256(msiEnBytes) },
    msiZh: { name: msiZhName, path: msiZhPath, bytes: msiZhBytes, sha256: sha256(msiZhBytes) },
    zip: { name: zipName, path: zipPath, bytes: zipBytes, sha256: sha256(zipBytes) },
  };
}

// ── §1 happy path off Windows (MSI + zip + CLI + manifest) ───────────────────
section('§1 happy path off Windows with valid attestation (MSI + zip + CLI + manifest)');
{
  const tmp = mkdtempSync(join(tmpdir(), 'rel4-happy-'));
  try {
    const f = makeAttestationFixture(tmp);
    const freshOutDir = join(tmp, 'fresh-publish');
    const dryMsi = adoptArtifact({
      sourcePath: f.msiEn.path, attestedSha256: f.msiEn.sha256, version: VERSION,
      outDir: freshOutDir, windowsAttestation: f.attPath, hostPlatform: 'linux', expectedCommit: COMMIT, dryRun: true,
    });
    check(dryMsi.dryRun && !existsSync(freshOutDir), '--dry-run passes without creating missing outDir');

    const rMsi = adoptArtifact({
      sourcePath: f.msiEn.path, attestedSha256: f.msiEn.sha256, version: VERSION,
      outDir: freshOutDir, windowsAttestation: f.attPath, hostPlatform: 'linux', expectedCommit: COMMIT,
    });
    check(rMsi.destName === f.msiEn.name && readFileSync(rMsi.destPath).equals(f.msiEn.bytes), `direct MSI adopted into new outDir as ${rMsi.destName}`);
    check(readFileSync(rMsi.sidecarPath, 'utf8') === sidecarLine(f.msiEn.sha256, f.msiEn.name), 'MSI sidecar matches sha256sum contract');

    const rZip = adoptArtifact({
      sourcePath: f.zip.path, attestedSha256: f.zip.sha256, version: VERSION,
      outDir: freshOutDir, windowsAttestation: f.attPath, hostPlatform: 'linux', expectedCommit: COMMIT,
    });
    check(rZip.destName === f.zip.name && readFileSync(rZip.destPath).equals(f.zip.bytes), `windows-x64 zip adopted as ${rZip.destName}`);
    check(readFileSync(rZip.sidecarPath, 'utf8') === sidecarLine(f.zip.sha256, f.zip.name), 'zip sidecar matches sha256sum contract');

    const repo = join(tmp, 'repo');
    const outsideCwd = join(tmp, 'outside-cwd');
    const repoFiles = { 'package.json': JSON.stringify({ version: VERSION }) };
    const srcScripts = resolve(ROOT, 'scripts');
    const visited = new Set();
    function collectScriptWithImports(relPath) {
      if (visited.has(relPath)) return;
      visited.add(relPath);
      const srcFile = join(srcScripts, relPath);
      const text = readFileSync(srcFile, 'utf8');
      repoFiles[`scripts/${relPath}`] = text;
      for (const m of text.matchAll(/(?:from|import\s*\()\s*['"](\.[^'"]+)['"]/g)) {
        const targetAbs = resolve(dirname(srcFile), m[1]);
        const relToScripts = relative(srcScripts, targetAbs);
        if (relToScripts.startsWith('..') || relToScripts === '') continue;
        collectScriptWithImports(relToScripts.split(sep).join('/'));
      }
    }
    collectScriptWithImports('build-update-manifest.mjs');
    collectScriptWithImports('adopt-artifact.mjs');
    // The relay's own check bundles server-core's source, which this tree does not
    // have, so the copy here is a door to the real one in this repository.
    repoFiles['scripts/update-manifest-relay-check.mjs'] =
      `export * from ${JSON.stringify(pathToFileURL(join(srcScripts, 'update-manifest-relay-check.mjs')).href)};\n`;
    const repoHead = initGitRepo(repo, repoFiles);
    const outsideHead = initGitRepo(outsideCwd, { 'README.md': 'decoy cwd repo\n' });
    assert.notEqual(repoHead, outsideHead);

    const cliAttPath = join(tmp, 'cli-attestation.json');
    writeFileSync(cliAttPath, JSON.stringify({ ...f.baseAtt, commit: repoHead }, null, 2));
    const relCliAtt = relative(outsideCwd, cliAttPath);

    // Host-independent CLI execution via exported runAdoptCli from outsideCwd (runs identically on win32 + POSIX).
    const { runAdoptCli } = await import(pathToFileURL(join(repo, 'scripts', 'adopt-artifact.mjs')).href);
    for (const item of [f.msiEn, f.msiZh, f.zip]) {
      const cliErrs = [];
      const code = runAdoptCli(
        [relative(outsideCwd, item.path), '--sha256', item.sha256, '--windows-attestation', relCliAtt],
        { hostPlatform: 'linux', cwd: outsideCwd, log: () => {}, error: (m) => cliErrs.push(m) },
      );
      check(code === 0, `runAdoptCli from outsideCwd adopts ${item.name} (exit ${code}) ${cliErrs.join(' | ')}`);
    }

    const cwdAttPath = join(tmp, 'cli-outside-head-att.json');
    writeFileSync(cwdAttPath, JSON.stringify({ ...f.baseAtt, commit: outsideHead }, null, 2));
    const commitErrs = [];
    const badCommitCode = runAdoptCli(
      [f.msiEn.path, '--sha256', f.msiEn.sha256, '--windows-attestation', relative(outsideCwd, cwdAttPath)],
      { hostPlatform: 'linux', cwd: outsideCwd, log: () => {}, error: (m) => commitErrs.push(m) },
    );
    check(badCommitCode === 1 && /"commit" mismatch/.test(commitErrs.join('\n')), 'CLI reads HEAD from repo ROOT, not outsideCwd, and refuses mismatched commit');

    // Host-independent real CLI subprocess refusal checks (all platforms).
    const adoptBin = join(repo, 'scripts', 'adopt-artifact.mjs');
    const missingAttVal = spawnSync(process.execPath, [adoptBin, f.msiEn.path, '--sha256', f.msiEn.sha256, '--windows-attestation'], { cwd: outsideCwd, encoding: 'utf8', timeout: 20_000 });
    check(missingAttVal.status === 1 && /--windows-attestation needs a value/.test(missingAttVal.stderr ?? ''), 'CLI subprocess refuses bare --windows-attestation without value');

    const macSrc = join(tmp, 'FlowMic-9.9.9-macos-arm64.zip');
    const macBytes = fakeZip('mac payload');
    writeFileSync(macSrc, macBytes);
    const macWithAtt = spawnSync(process.execPath, [adoptBin, macSrc, '--sha256', sha256(macBytes), '--windows-attestation', relCliAtt], { cwd: outsideCwd, encoding: 'utf8', timeout: 20_000 });
    check(macWithAtt.status === 1 && /--windows-attestation is only valid for Windows artifacts/.test(macWithAtt.stderr ?? ''), 'CLI subprocess refuses misplaced --windows-attestation on macos-arm64');

    const storeCliSrc = join(tmp, storeMsiName(VERSION, 'en-US'));
    writeFileSync(storeCliSrc, 'store');
    const storeCli = spawnSync(process.execPath, [adoptBin, storeCliSrc, '--sha256', sha256(Buffer.from('store')), '--windows-attestation', relCliAtt], { cwd: outsideCwd, encoding: 'utf8', timeout: 20_000 });
    check(storeCli.status === 1 && /Store-variant MSI/.test(storeCli.stderr ?? ''), 'CLI subprocess refuses _store.msi even with --windows-attestation');

    if (process.platform !== 'win32') {
      const repoSub = join(tmp, 'repo-sub');
      const subHead = initGitRepo(repoSub, repoFiles);
      const subAtt = join(tmp, 'cli-sub-att.json');
      writeFileSync(subAtt, JSON.stringify({ ...f.baseAtt, commit: subHead }, null, 2));
      const subCli = spawnSync(process.execPath, [join(repoSub, 'scripts', 'adopt-artifact.mjs'), relative(outsideCwd, f.zip.path), '--sha256', f.zip.sha256, '--windows-attestation', relative(outsideCwd, subAtt)], { cwd: outsideCwd, encoding: 'utf8', timeout: 20_000 });
      check(subCli.status === 0, `CLI subprocess off Windows adopts windows-x64 zip from outsideCwd (exit ${subCli.status}) ${subCli.stderr || ''}`);
    }

    const gen = spawnSync(process.execPath, [join(repo, 'scripts', 'build-update-manifest.mjs'), '--check', '--skip-remote-verify'], { cwd: repo, encoding: 'utf8', timeout: 20_000 });
    check(gen.status === 0, `manifest generator accepts all three adopted Windows artifacts (exit ${gen.status})`);
    const txt = gen.stdout ?? '';
    const manifest = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
    const winArts = manifest?.platforms?.['windows-x64']?.artifacts ?? [];
    check(winArts.length === 3, `windows-x64 manifest lists all 3 artifacts (got ${winArts.length})`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── §2 adopt refusals off Windows ────────────────────────────────────────────
section('§2 adopt refusals off Windows (controls, thumbprint, entry shape, commit, host, bsdtar-free)');
{
  const tmp = mkdtempSync(join(tmpdir(), 'rel4-refuse-'));
  try {
    const f = makeAttestationFixture(tmp);
    const base = { version: VERSION, outDir: f.outDir, hostPlatform: 'linux', expectedCommit: COMMIT };
    const writeAtt = (name, obj) => { const p = join(tmp, name); writeFileSync(p, JSON.stringify(obj)); return p; };

    const origBsdtar = process.env.FLOWMIC_BSDTAR;
    process.env.FLOWMIC_BSDTAR = join(tmp, 'no-such-bsdtar');
    try {
      let zipVerifyCalls = 0;
      checkRefuses(
        () => adoptArtifact({ ...base, sourcePath: f.zip.path, attestedSha256: f.zip.sha256, verifyWindowsZip: () => { zipVerifyCalls += 1; return true; } }),
        AdoptError,
        /(?=[\s\S]*--windows-attestation)(?=[\s\S]*scripts\/windows-stage\.mjs)(?=[\s\S]*can only be signature-checked on Windows)/,
        'no --windows-attestation on windows-x64 zip off Windows ⇒ AdoptError without touching archiver',
      );
      check(zipVerifyCalls === 0, 'verifyWindowsZip / archiver was never invoked off Windows without attestation');
    } finally {
      if (origBsdtar === undefined) delete process.env.FLOWMIC_BSDTAR;
      else process.env.FLOWMIC_BSDTAR = origBsdtar;
    }

    checkRefuses(() => adoptArtifact({ ...base, sourcePath: f.msiEn.path, attestedSha256: f.msiEn.sha256 }), AdoptError, /(?=[\s\S]*--windows-attestation)(?=[\s\S]*scripts\/windows-stage\.mjs)/, 'no --windows-attestation on direct MSI ⇒ refused');
    checkRefuses(() => adoptArtifact({ ...base, sourcePath: f.msiEn.path, attestedSha256: f.msiEn.sha256, windowsAttestation: '' }), AdoptError, /missing --windows-attestation/, 'empty --windows-attestation ⇒ refused');
    checkRefuses(() => adoptArtifact({ ...base, sourcePath: f.msiEn.path, attestedSha256: f.msiEn.sha256, windowsAttestation: join(tmp, 'absent.json') }), AdoptError, /--windows-attestation file not found/, 'missing attestation file ⇒ refused');
    writeFileSync(join(tmp, 'att-bad.json'), '{not json');
    checkRefuses(() => adoptArtifact({ ...base, sourcePath: f.msiEn.path, attestedSha256: f.msiEn.sha256, windowsAttestation: join(tmp, 'att-bad.json') }), AdoptError, /not valid JSON/, 'malformed JSON attestation ⇒ refused');
    checkRefuses(() => adoptArtifact({ ...base, sourcePath: f.msiEn.path, attestedSha256: f.msiEn.sha256, windowsAttestation: writeAtt('att-arr.json', []) }), AdoptError, /must be a JSON object/, 'array JSON attestation ⇒ refused');

    const tamperedMsi = join(tmp, directMsiName(VERSION, 'en-US'));
    const tamperedBytes = Buffer.from(f.msiEn.bytes);
    tamperedBytes[0] ^= 0xff;
    writeFileSync(tamperedMsi, tamperedBytes);
    checkRefuses(() => adoptArtifact({ ...base, sourcePath: tamperedMsi, attestedSha256: f.msiEn.sha256, windowsAttestation: f.attPath }), AdoptError, /NOT the ones the producing machine attested/, 'tampered byte + original --sha256 ⇒ refused');
    checkRefuses(() => adoptArtifact({ ...base, sourcePath: tamperedMsi, attestedSha256: sha256(tamperedBytes), windowsAttestation: f.attPath }), AdoptError, /"sha256" mismatch/, 'tampered byte + recomputed --sha256 ⇒ refused naming sha256');
    const truncatedMsi = join(tmp, 'trunc', directMsiName(VERSION, 'en-US'));
    mkdirSync(dirname(truncatedMsi), { recursive: true });
    const truncBytes = f.msiEn.bytes.subarray(0, f.msiEn.bytes.length - 1);
    writeFileSync(truncatedMsi, truncBytes);
    checkRefuses(() => adoptArtifact({ ...base, sourcePath: truncatedMsi, attestedSha256: sha256(truncBytes), windowsAttestation: f.attPath }), AdoptError, /"bytes" mismatch/, 'truncated byte + recomputed --sha256 ⇒ refused naming bytes');

    const attCases = [
      ['att-ver.json', { ...f.baseAtt, version: '9.9.8' }, /"version" mismatch/, 'wrong version ⇒ refused naming version'],
      ['att-commit.json', { ...f.baseAtt, commit: OTHER_COMMIT }, /"commit" mismatch/, 'wrong commit ⇒ refused naming commit'],
      ['att-dirty.json', { ...f.baseAtt, commit: `dirty-${COMMIT}` }, /"commit" must be a 40-char/, 'dirty commit ⇒ refused naming commit'],
      ['att-short.json', { ...f.baseAtt, commit: COMMIT.slice(0, 7) }, /"commit" must be a 40-char/, 'short-hash commit ⇒ refused naming commit'],
      ['att-upper.json', { ...f.baseAtt, commit: COMMIT.toUpperCase() }, /"commit" must be a 40-char/, 'uppercase commit ⇒ refused naming commit'],
      ['att-blind-neg.json', { ...f.baseAtt, controls: { ok: true, positive: 'ok', negative: 'ok' } }, /(?=[\s\S]*"controls\.negative" must be "unsigned")(?=[\s\S]*BLIND)/, 'controls.negative === "ok" ⇒ refused as BLIND'],
      ['att-blind-raw.json', { ...f.baseAtt, controls: { ok: false, positive: 'ok', negative: 'ok' } }, /(?=[\s\S]*"controls\.negative" must be "unsigned")(?=[\s\S]*BLIND)/, 'raw blind controls ⇒ refused naming controls.negative'],
      ['att-bad-pos.json', { ...f.baseAtt, controls: { ok: true, positive: 'unsigned', negative: 'unsigned' } }, /"controls\.positive" must be "ok"/, 'controls.positive !== "ok" ⇒ refused naming controls.positive'],
      ['att-bad-ok.json', { ...f.baseAtt, controls: { ok: false, positive: 'ok', negative: 'unsigned' } }, /"controls\.ok" must be true/, 'controls.ok !== true ⇒ refused naming controls.ok'],
      ['att-no-ok.json', { ...f.baseAtt, controls: { positive: 'ok', negative: 'unsigned' } }, /"controls\.ok" must be true/, 'missing controls.ok ⇒ refused naming controls.ok'],
      ['att-no-ctrl.json', { ...f.baseAtt, controls: null }, /field "controls" must be an object/, 'null controls ⇒ refused naming controls'],
      ['att-no-signer.json', { ...f.baseAtt, signer: undefined }, /"signer\.thumbprint"/, 'missing signer.thumbprint ⇒ refused naming signer.thumbprint'],
      ['att-bad-thumb.json', { ...f.baseAtt, signer: { thumbprint: '0'.repeat(40) } }, /"signer\.thumbprint" mismatch/, 'wrong signer.thumbprint ⇒ refused naming signer.thumbprint'],
      ['att-host.json', { ...f.baseAtt, host: { platform: 'linux', hostname: 'box' } }, /"host\.platform" mismatch/, 'host.platform !== "win32" ⇒ refused naming host.platform'],
      ['att-schema.json', { ...f.baseAtt, schema: 'wrong/0' }, /"schema" mismatch/, 'wrong schema ⇒ refused naming schema'],
      ['att-no-files.json', { ...f.baseAtt, files: 'bad' }, /field "files" must be an array/, 'non-array files ⇒ refused naming files'],
      ['att-missing.json', { ...f.baseAtt, files: f.baseAtt.files.filter((e) => e.name !== f.msiEn.name) }, /field "files" does not list/, 'missing entry ⇒ refused naming files'],
      ['att-dup.json', { ...f.baseAtt, files: [...f.baseAtt.files, f.baseAtt.files[0]] }, /field "files" has duplicate entries/, 'duplicate names ⇒ refused naming files'],
      ['att-str-bytes.json', { ...f.baseAtt, files: f.baseAtt.files.map((e) => (e.name === f.msiEn.name ? { ...e, bytes: String(e.bytes) } : e)) }, /field "bytes" mismatch/, 'bytes as string ⇒ refused naming bytes'],
      ['att-kind.json', { ...f.baseAtt, files: f.baseAtt.files.map((e) => (e.name === f.msiEn.name ? { ...e, kind: 'portable-zip' } : e)) }, /field "kind" mismatch/, 'kind mismatch ⇒ refused naming kind'],
    ];
    for (const [name, obj, re, label] of attCases) {
      checkRefuses(() => adoptArtifact({ ...base, sourcePath: f.msiEn.path, attestedSha256: f.msiEn.sha256, windowsAttestation: writeAtt(name, obj) }), AdoptError, re, label);
    }

    const origThumbEnv = process.env.FLOWMIC_SIGN_THUMBPRINT;
    process.env.FLOWMIC_SIGN_THUMBPRINT = '0'.repeat(40);
    try {
      checkRefuses(() => adoptArtifact({ ...base, sourcePath: f.msiEn.path, attestedSha256: f.msiEn.sha256, windowsAttestation: join(tmp, 'att-bad-thumb.json') }), AdoptError, /"signer\.thumbprint" mismatch/, 'FLOWMIC_SIGN_THUMBPRINT env override cannot redefine pinned signer.thumbprint');
    } finally {
      if (origThumbEnv === undefined) delete process.env.FLOWMIC_SIGN_THUMBPRINT;
      else process.env.FLOWMIC_SIGN_THUMBPRINT = origThumbEnv;
    }

    const wrongHash = sha256(Buffer.from('different build'));
    checkRefuses(() => adoptArtifact({ ...base, sourcePath: f.zip.path, attestedSha256: wrongHash, windowsAttestation: f.attPath }), AdoptError, /NOT the ones the producing machine attested \(--sha256 mismatch\)/, '--sha256 differing from file/attestation ⇒ refused at --sha256 mismatch');
    checkRefuses(() => adoptArtifact({ ...base, sourcePath: f.zip.path, attestedSha256: f.zip.sha256, windowsAttestation: writeAtt('att-entry-sha.json', { ...f.baseAtt, files: f.baseAtt.files.map((e) => (e.name === f.zip.name ? { ...e, sha256: wrongHash } : e)) }) }), AdoptError, /"sha256" mismatch/, 'attestation entry sha256 differing from file ⇒ refused naming sha256');

    for (const badMsiName of ['foo.msi', `FlowMic_${VERSION}_x64_en-US.MSI`, `FlowMic_${VERSION}_en-US.msi`]) {
      const badMsiPath = join(tmp, badMsiName);
      const b = Buffer.from('not canonical msi');
      writeFileSync(badMsiPath, b);
      checkRefuses(() => adoptArtifact({ ...base, sourcePath: badMsiPath, attestedSha256: sha256(b), windowsAttestation: f.attPath }), AdoptError, /not a canonical direct Windows MSI/, `non-canonical MSI ${badMsiName} ⇒ refused`);
    }
    const macZipPath = join(tmp, 'FlowMic-9.9.9-macos-arm64.zip');
    writeFileSync(macZipPath, f.zip.bytes);
    checkRefuses(() => adoptArtifact({ ...base, sourcePath: macZipPath, attestedSha256: f.zip.sha256, windowsAttestation: f.attPath }), AdoptError, /--windows-attestation is only valid for Windows artifacts/, 'misplaced --windows-attestation on macos-arm64 ⇒ refused');

    const storePath = join(tmp, storeMsiName(VERSION, 'en-US'));
    const storeBytes = Buffer.from('store msi bytes');
    writeFileSync(storePath, storeBytes);
    const attWithStore = writeAtt('att-store.json', { ...f.baseAtt, files: [...f.baseAtt.files, { name: storeMsiName(VERSION, 'en-US'), kind: 'msi-direct', bytes: storeBytes.length, sha256: sha256(storeBytes) }] });
    checkRefuses(() => adoptArtifact({ ...base, sourcePath: storePath, attestedSha256: sha256(storeBytes), windowsAttestation: attWithStore }), AdoptError, /Store-variant MSI/, '_store.msi off Windows even with attestation ⇒ refused');
    checkRefuses(() => adoptArtifact({ ...base, hostPlatform: 'win32', sourcePath: storePath, attestedSha256: sha256(storeBytes) }), AdoptError, /Store-variant MSI/, '_store.msi on win32 ⇒ refused');

    let msiCalls = 0;
    const winOk = adoptArtifact({ ...base, hostPlatform: 'win32', sourcePath: f.msiEn.path, attestedSha256: f.msiEn.sha256, dryRun: true, verifyWindowsMsi: () => { msiCalls += 1; return true; } });
    check(winOk.dryRun && msiCalls === 1, 'win32 direct MSI routes through MSI signature gate seam');
    let zipCalls = 0;
    const winZipOk = adoptArtifact({ ...base, hostPlatform: 'win32', sourcePath: f.zip.path, attestedSha256: f.zip.sha256, dryRun: true, verifyWindowsZip: () => { zipCalls += 1; return true; } });
    check(winZipOk.dryRun && zipCalls === 1, 'win32 portable zip routes through zip signature gate seam');

    check(readdirSync(f.outDir).length === 0, 'publish/ remained empty across every refusal');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── §3 classifyEntry + adopted gate + ship-adopted + Linux disposition ────────
section('§3 classifyEntry, adopted gate, ship-adopted, and Linux disposition');
{
  const msiCur = directMsiName(VERSION, 'en-US');
  const msiOld = directMsiName('9.9.8', 'en-US');
  const winZip = portableZipName(VERSION, 'windows-x64');
  const winZipOld = portableZipName('9.9.8', 'windows-x64');
  const storeMsi = storeMsiName(VERSION, 'en-US');
  const debCur = linuxDebName(VERSION);
  const linuxZipCur = portableZipName(VERSION, 'linux-x64');

  assert.deepEqual(classifyEntry(msiCur, { version: VERSION, roundPlatform: 'linux-x64' }), { name: msiCur, platforms: ['windows-x64'], version: VERSION, atRisk: true });
  check(classifyEntry(msiOld, { version: VERSION, roundPlatform: 'linux-x64' })?.atRisk === false, 'Linux round: old direct MSI ⇒ atRisk: false (stale)');
  check(classifyEntry(winZip, { version: VERSION, roundPlatform: 'linux-x64' })?.atRisk === true, 'Linux round: current windows-x64 zip ⇒ atRisk: true');
  check(classifyEntry(winZipOld, { version: VERSION, roundPlatform: 'linux-x64' })?.atRisk === false, 'Linux round: old windows-x64 zip ⇒ atRisk: false (stale)');
  check(classifyEntry(storeMsi, { version: VERSION, roundPlatform: 'linux-x64' }) === null, 'Linux round: _store.msi ⇒ null');
  check(classifyEntry(msiCur, { version: VERSION, roundPlatform: 'windows-x64' }) === null && classifyEntry(winZip, { version: VERSION, roundPlatform: 'windows-x64' }) === null, 'Windows round: current MSI & win-zip ⇒ null');
  check(
    hostRoundPlatform('linux') === 'linux-x64' && hostRoundPlatform('win32') === 'windows-x64' && hostRoundPlatform('darwin') === 'windows-x64' && hostRoundPlatform('freebsd') === 'windows-x64',
    'hostRoundPlatform maps linux -> linux-x64 and every other host -> previous default (windows-x64)',
  );

  const tmp = mkdtempSync(join(tmpdir(), 'rel4-gate-'));
  try {
    const outDir = join(tmp, 'publish');
    mkdirSync(outDir, { recursive: true });
    const msiBytes = Buffer.from('adopted msi');
    const winZipBytes = fakeZip('adopted win zip');
    writeFileSync(join(outDir, msiCur), msiBytes);
    writeFileSync(join(outDir, `${msiCur}.sha256`), sidecarLine(sha256(msiBytes), msiCur));
    writeFileSync(join(outDir, winZip), winZipBytes);
    writeFileSync(join(outDir, `${winZip}.sha256`), sidecarLine(sha256(winZipBytes), winZip));

    const linuxDec = adoptedKeepDecision({ outDir, version: VERSION, roundPlatform: hostRoundPlatform('linux') });
    check(linuxDec.keepAdopted && linuxDec.kept.includes(msiCur) && linuxDec.kept.includes(winZip), 'ship-adopted on Linux round sees adopted Windows MSI + zip and sets keepAdopted: true');
    check(!adoptedKeepDecision({ outDir, version: VERSION, roundPlatform: hostRoundPlatform('win32') }).keepAdopted, 'ship-adopted on Windows round sees Windows MSI + zip as local');

    writeFileSync(join(outDir, msiOld), Buffer.from('old msi'));
    const linuxNoFlag = verifyAdoptedArtifactsSurvive({ outDir, version: VERSION, argv: [], roundPlatform: 'linux-x64' });
    check(
      linuxNoFlag.refusal !== null && linuxNoFlag.refusal.includes(msiCur) && linuxNoFlag.refusal.includes('--windows-attestation')
      && /does not rebuild or wipe publish\//.test(linuxNoFlag.refusal) && !/DESTROYED by the clean step/.test(linuxNoFlag.refusal),
      'Linux refusal text describes Linux non-wipe behavior accurately (not Windows clean step)',
    );
    const linuxKeep = verifyAdoptedArtifactsSurvive({ outDir, version: VERSION, argv: ['node', 'publish', KEEP_FLAG], roundPlatform: 'linux-x64' });
    check(linuxKeep.refusal === null && linuxKeep.keep.includes(msiCur) && /left untouched by Linux staging/.test(linuxKeep.notice), 'Linux --keep-adopted keeps artifacts and notes stale files left untouched');

    writeFileSync(join(outDir, debCur), 'deb');
    writeFileSync(join(outDir, `${debCur}.sha256`), 'deb-sha');
    writeFileSync(join(outDir, linuxZipCur), 'linux-zip');
    writeFileSync(join(outDir, `FlowMic-${VERSION}-release.apk`), 'apk');
    writeFileSync(join(outDir, `${msiOld}.sha256`), 'old-sha');
    writeFileSync(join(outDir, `${winZip}.sha256`), '');

    const midRoundRefusal = applyLinuxAdoptedDisposition({ outDir, version: VERSION, argv: [], roundPlatform: 'linux-x64' });
    check(midRoundRefusal.refusal !== null && existsSync(join(outDir, msiCur)), 'applyLinuxAdoptedDisposition refuses unflagged at-risk MSI without deleting anything');

    const discRes = applyLinuxAdoptedDisposition({ outDir, version: VERSION, argv: ['node', 'publish', DISCARD_FLAG], roundPlatform: 'linux-x64' });
    check(
      discRes.refusal === null && !existsSync(join(outDir, msiCur)) && !existsSync(join(outDir, `${msiCur}.sha256`))
      && !existsSync(join(outDir, winZip)) && !existsSync(join(outDir, `${winZip}.sha256`))
      && existsSync(join(outDir, debCur)) && existsSync(join(outDir, linuxZipCur)) && existsSync(join(outDir, `FlowMic-${VERSION}-release.apk`))
      && existsSync(join(outDir, msiOld)) && existsSync(join(outDir, `${msiOld}.sha256`)),
      'Linux --discard-adopted removes current cross-machine artifacts + sidecars (even empty) and spares Linux/APK/older files',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── §4 windows-stage.mjs state machine + real gates + attestation ────────────
section('§4 windows-stage.mjs state machine + real gates + attestation generation');
{
  const tmp = mkdtempSync(join(tmpdir(), 'rel4-stage-'));
  try {
    const repo = join(tmp, 'repo');
    const desktopDir = join(repo, 'apps', 'desktop');
    const tauriDir = join(desktopDir, 'src-tauri');
    const releaseDir = join(tauriDir, 'target', 'release');
    const bundleDir = join(releaseDir, 'bundle', 'msi');
    const stageOut = join(tmp, 'stage-out');
    mkdirSync(bundleDir, { recursive: true });
    mkdirSync(join(tauriDir, 'resources'), { recursive: true });
    mkdirSync(join(desktopDir, 'dist', 'assets'), { recursive: true });
    mkdirSync(join(desktopDir, 'scripts'), { recursive: true });

    writeFileSync(join(repo, 'package.json'), JSON.stringify({ version: VERSION }));
    writeFileSync(join(tauriDir, 'tauri.conf.json'), JSON.stringify({ bundle: { windows: { wix: { language: ['en-US', 'zh-CN'] } } } }));
    writeFileSync(join(repo, 'NOTICE'), 'notice text');

    const msiEn = directMsiName(VERSION, 'en-US');
    const msiZh = directMsiName(VERSION, 'zh-CN');
    writeFileSync(join(bundleDir, msiEn), 'direct en-US msi bytes');
    writeFileSync(join(bundleDir, msiZh), 'direct zh-CN msi bytes');

    const exePath = join(releaseDir, 'flowmic-desktop.exe');
    const goodExe = Buffer.concat([syntheticPe({ withCert: true }), Buffer.from(`\0main-test.js\0${EXE_CONTROL_MARKER}\0${STAMP_PREFIX}${COMMIT}\0`)]);
    writeFileSync(exePath, goodExe);

    const serverJsPath = join(tauriDir, 'resources', 'server.js');
    const serverPkgPath = join(tauriDir, 'resources', 'package.json');
    const stagedNodePath = join(tauriDir, 'resources', 'node.exe');
    const cleanServerJs = 'console.log("flowmic", "stt:refined", "PC_BUSY");\n';
    writeFileSync(serverJsPath, cleanServerJs);
    writeFileSync(serverPkgPath, '{"type":"module"}\n');
    writeFileSync(stagedNodePath, syntheticPe({ withCert: true }));
    writeFileSync(join(desktopDir, 'dist', 'assets', 'main-test.js'), 'export const brand = "flowmic";\n');

    const nativePkg = `sherpa-onnx-${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`;
    mkdirSync(join(tauriDir, 'resources', 'node_modules', 'sherpa-onnx-node'), { recursive: true });
    mkdirSync(join(tauriDir, 'resources', 'node_modules', nativePkg), { recursive: true });
    writeFileSync(join(tauriDir, 'resources', 'node_modules', 'sherpa-onnx-node', 'package.json'), '{"name":"sherpa-onnx-node"}\n');
    writeFileSync(join(tauriDir, 'resources', 'node_modules', nativePkg, 'sherpa-onnx.node'), syntheticPe({ withCert: false }));
    writeFileSync(join(desktopDir, 'scripts', 'verify-sherpa-sidecar-addon.mjs'), 'process.exit(0);\n');

    const toolsDir = join(tmp, 'win-tools');
    mkdirSync(toolsDir, { recursive: true });
    const fakeSigntool = join(toolsDir, 'signtool.exe');
    const fakeDark = join(toolsDir, 'dark.exe');
    writeFileSync(fakeSigntool, syntheticPe({ withCert: true }));
    writeFileSync(fakeDark, 'dark');
    const stubDecompile = (_dark, _msi, outDir) => {
      const fileDir = join(outDir, 'File');
      mkdirSync(fileDir, { recursive: true });
      const innerExe = join(fileDir, 'flowmic-desktop.exe');
      writeFileSync(innerExe, goodExe);
      return {
        wxs: '<Wix><Product><Property Id="INSTALLED_WEBVIEW2_VERSION"><RegistrySearch Id="rs" Name="pv" /></Property><CustomAction Id="DownloadAndInvokeBootstrapper" /><InstallExecuteSequence><Custom Action="DownloadAndInvokeBootstrapper">NOT INSTALLED_WEBVIEW2_VERSION AND NOT REMOVE</Custom></InstallExecuteSequence></Product></Wix>',
        pes: [{ path: innerExe, name: 'flowmic-desktop.exe', display: 'File:flowmic-desktop.exe' }],
      };
    };
    const healthyVerify = (_st, file) => parseVerifyOutput(file.endsWith('negative-control-unsigned.exe') ? NONE_SIG : OURS_TS, file.endsWith('negative-control-unsigned.exe') ? 1 : 0);
    const blindVerify = () => parseVerifyOutput(OURS_TS, 0);
    const makeRealVerifySigned = (verifyFn) => (opts) => verifyWindowsArtifactsSigned({
      ...opts, platform: 'win32', env: { FLOWMIC_SIGNTOOL: fakeSigntool, FLOWMIC_WIX_DARK: fakeDark }, verify: verifyFn, decompile: stubDecompile,
    });

    const cleanGit = (args) => (args[0] === 'rev-parse' ? `${COMMIT}\n` : args[0] === 'status' ? '' : null);
    const testInputs = ({ releaseDir: rDir }) => ({
      ok: true, exePath: join(rDir, 'flowmic-desktop.exe'), exeBuf: readFileSync(join(rDir, 'flowmic-desktop.exe')),
      serverJs: serverJsPath, serverPkg: serverPkgPath, stagedNode: stagedNodePath, noticeSrc: join(repo, 'NOTICE'), mainAsset: 'main-test.js',
    });
    const realAssembleWithStubProbe = (opts) => assembleWindowsPortableTree({ ...opts, probeNodeVersion: () => 'v22.22.3' });
    const makeZipAndGate = ({ includeSelfUpdate = true, errCapture = [] } = {}) => ({ outDir, version, fail, ok, exit }) => {
      const zName = portableZipName(version, 'windows-x64');
      const exePayload = Buffer.concat([Buffer.from('MZ\0'), Buffer.from(PORTABLE_CONTROL_MARKER), ...(includeSelfUpdate ? [Buffer.from(PORTABLE_SELF_UPDATE_MARKER)] : [])]);
      const zipBuf = storedZip([[`${PORTABLE_DIR_NAME}/FlowMic.exe`, exePayload]]);
      writeFileSync(join(outDir, zName), zipBuf);
      writeFileSync(join(outDir, `${zName}.sha256`), sidecarLine(sha256(zipBuf), zName));
      return gatePortableArchive({ outDir, version, fail, ok, err: (m) => errCapture.push(m), exit, outLabel: outDir, afterFailNote: '  The archive was NOT staged into the output directory and no attestation was written.' });
    };

    const common = {
      root: repo, outDir: stageOut, platform: 'win32', git: cleanGit, hostname: () => 'win-box-test',
      nowUtc: () => '2026-12-19T01:02:03.000Z', log: () => {}, err: () => {},
      verifyNotice: () => {}, verifyInputs: testInputs, verifyBuildSha: verifyArtifactBuildSha,
      verifySigned: makeRealVerifySigned(healthyVerify), assemblePortable: realAssembleWithStubProbe, packAndGatePortable: makeZipAndGate({ includeSelfUpdate: true }),
    };

    // Direct tests on extracted publish-windows-gates.mjs helpers
    {
      const fails = [];
      const badInputs = verifyWindowsBuildInputs({ root: tmp, desktopDir: join(tmp, 'm-d'), tauriDir: join(tmp, 'm-t'), releaseDir: join(tmp, 'm-r'), fail: (m) => fails.push(m), ok: () => {} });
      check(!badInputs.ok && fails.length >= 4, 'real verifyWindowsBuildInputs refuses missing build artifacts');

      const pinRepo = join(tmp, 'pin-repo');
      mkdirSync(join(pinRepo, 'apps', 'desktop', 'src-tauri', 'resources'), { recursive: true });
      mkdirSync(join(pinRepo, 'apps', 'desktop', 'src-tauri', 'target', 'release'), { recursive: true });
      writeFileSync(join(pinRepo, 'NOTICE'), 'notice');
      writeFileSync(join(pinRepo, 'apps', 'desktop', 'src-tauri', 'target', 'release', 'flowmic-desktop.exe'), 'exe');
      writeFileSync(join(pinRepo, 'apps', 'desktop', 'src-tauri', 'resources', 'server.js'), 'stt:refined PC_BUSY');
      writeFileSync(join(pinRepo, 'apps', 'desktop', 'src-tauri', 'resources', 'package.json'), '{}');
      writeFileSync(join(pinRepo, 'apps', 'desktop', 'src-tauri', 'resources', 'node.exe'), 'wrong-node-bytes');
      const pinFails = [];
      const badPin = verifyWindowsBuildInputs({ root: pinRepo, desktopDir: join(pinRepo, 'apps', 'desktop'), tauriDir: join(pinRepo, 'apps', 'desktop', 'src-tauri'), releaseDir: join(pinRepo, 'apps', 'desktop', 'src-tauri', 'target', 'release'), fail: (m) => pinFails.push(m), ok: () => {} });
      check(!badPin.ok && pinFails.some((m) => /NOT the runtime/.test(m)), 'real verifyWindowsBuildInputs GATE 0c refuses mismatched node.exe bytes');

      const sherpaFails = [];
      assembleWindowsPortableTree({ desktopDir, tauriDir: join(pinRepo, 'apps', 'desktop', 'src-tauri'), portableDir: join(tmp, 'no-sherpa-port'), noticeSrc: join(repo, 'NOTICE'), exePath, serverJs: serverJsPath, serverPkg: serverPkgPath, stagedNode: stagedNodePath, version: VERSION, fail: (m) => sherpaFails.push(m), ok: () => {}, probeNodeVersion: () => 'v22.22.3' });
      check(sherpaFails.some((m) => /sherpa addon incomplete/.test(m)), 'real assembleWindowsPortableTree refuses missing sherpa addon via fail()');

      const staleFile = join(tmp, 'README-stale.txt');
      writeFileSync(staleFile, `FlowMic ${VERSION}\nOld 0.1.0 reference\n`);
      check(!verifyShippedReadmeVersion({ label: 'README.txt', file: staleFile, version: VERSION, nodeVersion: 'v22.22.3', fail: () => {} }), 'real verifyShippedReadmeVersion refuses stale version literal');
    }

    checkRefuses(() => stageWindowsArtifacts({ ...common, platform: 'linux' }), StageError, /only runs on Windows/, 'windows-stage refuses off win32');
    checkRefuses(() => stageWindowsArtifacts({ ...common, git: (a) => (a[0] === 'rev-parse' ? `${COMMIT}\n` : ' M dirty.txt\n') }), StageError, /DIRTY tree/, 'windows-stage refuses dirty git tree');

    mkdirSync(join(repo, 'publish'), { recursive: true });
    const publishLink = join(tmp, 'publish-junction');
    symlinkSync(join(repo, 'publish'), publishLink, process.platform === 'win32' ? 'junction' : 'dir');
    for (const badOut of [join(repo, 'publish'), join(repo, 'Publish'), join(repo, 'PUBLISH', 'nested'), publishLink, join(publishLink, 'sub')]) {
      checkRefuses(() => stageWindowsArtifacts({ ...common, outDir: badOut }), StageError, /never write into publish\//, `windows-stage refuses unsafe outDir ${badOut}`);
    }

    const extraMsi = join(bundleDir, `FlowMic_${VERSION}_x64_fr-FR.msi`);
    writeFileSync(extraMsi, 'extra');
    checkRefuses(() => stageWindowsArtifacts(common), StageError, /unexpected versioned MSI/, 'windows-stage refuses unexpected extra versioned MSI');
    rmSync(extraMsi, { force: true });

    const storeMsiPath = join(bundleDir, storeMsiName(VERSION, 'en-US'));
    writeFileSync(storeMsiPath, 'store');
    checkRefuses(() => stageWindowsArtifacts(common), StageError, /store-variant MSI/, 'windows-stage refuses store MSI in bundleDir');
    rmSync(storeMsiPath, { force: true });

    rmSync(join(bundleDir, msiZh), { force: true });
    checkRefuses(() => stageWindowsArtifacts(common), StageError, /missing expected direct MSI/, 'windows-stage refuses missing direct MSI');
    writeFileSync(join(bundleDir, msiZh), 'direct zh-CN msi bytes');

    const seedStaleOut = () => {
      mkdirSync(stageOut, { recursive: true });
      writeFileSync(join(stageOut, 'FlowMic_9.9.8_x64_en-US.msi'), 'stale msi');
      writeFileSync(join(stageOut, 'windows-attestation.json'), '{"stale":true}\n');
    };

    seedStaleOut();
    checkRefuses(() => stageWindowsArtifacts({ ...common, verifyNotice: () => { throw new StageError('NOTICE is missing or stale'); } }), StageError, /NOTICE is missing or stale/, 'windows-stage invokes verifyNotice before gates and refuses on failure');
    check(readdirSync(stageOut).length === 0, 'stageOut was wiped clean before gates ran (old attestation gone after notice failure)');

    writeFileSync(exePath, Buffer.from(`MZ\0${EXE_CONTROL_MARKER}\0${STAMP_PREFIX}${OTHER_COMMIT}\0`));
    checkRefuses(() => stageWindowsArtifacts(common), StageError, /DIFFERENT commit/, 'windows-stage refuses exe built from another commit');
    writeFileSync(exePath, goodExe);

    writeFileSync(serverJsPath, `${cleanServerJs}const leak = "100.64.7.68";\n`);
    checkRefuses(() => stageWindowsArtifacts(common), StageError, /UNDECLARED/, 'real verifyArtifactsCarryNoLanIp refuses undeclared LAN IP in server.js');
    writeFileSync(serverJsPath, cleanServerJs);

    seedStaleOut();
    checkRefuses(() => stageWindowsArtifacts({ ...common, verifySigned: makeRealVerifySigned(blindVerify) }), StageError, /BLIND/, 'real verifyWindowsArtifactsSigned refuses when negative control verifies "ok" (BLIND)');
    check(readdirSync(stageOut).length === 0, 'stageOut stays empty and holds no stale attestation on BLIND failure');

    checkRefuses(() => stageWindowsArtifacts({ ...common, verifySigned: ({ onReport }) => { onReport?.({ ok: true, controls: { ok: true, positive: 'ok', negative: 'ok' }, thumbprint: EXPECTED_THUMBPRINT }); return true; } }), StageError, /controls were BLIND/, 'refuses even when verifySigned returns true with controls.negative === "ok"');
    checkRefuses(() => stageWindowsArtifacts({ ...common, verifySigned: ({ onReport }) => { onReport?.({ ok: true, controls: { positive: 'ok', negative: 'unsigned' }, thumbprint: EXPECTED_THUMBPRINT }); return true; } }), StageError, /controls were BLIND/, 'refuses when report1.controls.ok is missing');
    checkRefuses(() => stageWindowsArtifacts({ ...common, verifySigned: () => true }), StageError, /controls were BLIND/, 'refuses when verifySigned returns true without calling onReport');

    let signCall = 0;
    checkRefuses(() => stageWindowsArtifacts({
      ...common,
      verifySigned: (opts) => { signCall += 1; if (signCall === 1) return makeRealVerifySigned(healthyVerify)(opts); opts.onReport?.({ ok: true, controls: { ...EXPECTED_VERIFIER_CONTROLS }, thumbprint: '0'.repeat(40) }); return true; },
    }), StageError, /thumbprint mismatch/, 'refuses mismatched thumbprint from second verifySigned gate');

    checkRefuses(() => stageWindowsArtifacts({ ...common, assemblePortable: ({ fail }) => { fail('assemble failed without throw'); return { nodeVersion: 'v22.22.3' }; } }), StageError, /assemble failed without throw/, 'refuses when assemblePortable calls fail() without throwing');

    const gateErrs = [];
    checkRefuses(() => stageWindowsArtifacts({ ...common, packAndGatePortable: makeZipAndGate({ includeSelfUpdate: false, errCapture: gateErrs }) }), StageError, /STALE BINARY/, 'real gatePortableArchive refuses portable zip lacking self-update marker');
    check(gateErrs.length > 0 && gateErrs.every((m) => !m.includes('./publish')), 'gatePortableArchive error text for non-publish workDir never mentions hardcoded ./publish');
    {
      const absentErrs = [];
      let absentExit = null;
      packAndGatePortableArchive({ outDir: join(tmp, 'no-such-pack-dir'), version: VERSION, fail: (m) => absentErrs.push(m), ok: () => {}, err: (m) => absentErrs.push(m), exit: (c) => { absentExit = c; } });
      check(absentExit === 1 && absentErrs.length > 0, 'packAndGatePortableArchive fails cleanly without throwing');
    }

    seedStaleOut();
    const logs = [];
    const res = stageWindowsArtifacts({ ...common, log: (m) => logs.push(m) });
    const att = JSON.parse(readFileSync(res.attestationPath, 'utf8'));
    check(att.schema === WINDOWS_ATTESTATION_SCHEMA && att.version === VERSION && att.commit === COMMIT, 'attestation records schema, version, and HEAD commit');
    check(att.host?.platform === 'win32' && att.host?.hostname === 'win-box-test' && att.signer?.thumbprint === EXPECTED_THUMBPRINT, 'attestation records win32 host, hostname, and pinned thumbprint');
    assert.deepEqual(att.controls, EXPECTED_VERIFIER_CONTROLS);
    check(att.controls?.ok === true && att.controls?.positive === 'ok' && att.controls?.negative === 'unsigned', 'attestation records raw controls { ok: true, positive: "ok", negative: "unsigned" }');
    check(att.files.length === 3 && att.files.filter((x) => x.kind === 'msi-direct').length === 2 && att.files.filter((x) => x.kind === 'portable-zip').length === 1, 'attestation lists both direct MSIs and portable zip with kinds');
    check(readdirSync(stageOut).length === 7, 'stageOut contains only 3 artifacts, 3 sidecars, and 1 attestation (stale files wiped)');
    check(logs[logs.length - 1] === `WINDOWS STAGE OK ${VERSION} ${COMMIT} -> ${stageOut}`, `final line: ${logs[logs.length - 1]}`);
    for (const file of att.files) {
      check(readFileSync(join(stageOut, `${file.name}.sha256`), 'utf8') === sidecarLine(file.sha256, file.name), `sidecar written for ${file.name}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── §5 comment-stripped structural wiring ────────────────────────────────────
section('§5 structural wiring (publish.mjs + windows-stage.mjs + adopt-artifact.mjs + ship-adopted.mjs)');
{
  const codeOf = (relPath) => stripJsComments(readFileSync(join(ROOT, relPath), 'utf8'));
  const publishCode = codeOf('scripts/publish.mjs');
  const stageCode = codeOf('scripts/windows-stage.mjs');
  const adoptCode = codeOf('scripts/adopt-artifact.mjs');
  const shipAdoptedCode = codeOf('scripts/ship-adopted.mjs');
  const winGatesCode = codeOf('scripts/publish-windows-gates.mjs');

  const roundPlatIdx = publishCode.indexOf('const ROUND_PLAT = hostRoundPlatform();');
  const earlyAdoptIdx = publishCode.indexOf('verifyAdoptedArtifactsSurvive({ outDir: OUT, version: VERSION, roundPlatform: ROUND_PLAT })');
  const linuxBranchIdx = publishCode.indexOf("if (process.platform === 'linux')");
  const linuxPublishIdx = publishCode.indexOf('publishLinuxArtifacts(', linuxBranchIdx);
  const linuxApkIdx = publishCode.indexOf('stageAndroidApk(', linuxBranchIdx);
  const linuxFailedIdx = publishCode.indexOf('if (failed)', linuxBranchIdx);
  const linuxDispIdx = publishCode.indexOf('applyLinuxAdoptedDisposition(', linuxBranchIdx);
  check(roundPlatIdx > -1 && earlyAdoptIdx > roundPlatIdx, 'publish.mjs computes ROUND_PLAT = hostRoundPlatform() and passes it to verifyAdoptedArtifactsSurvive');
  check(
    linuxBranchIdx > -1 && linuxPublishIdx > linuxBranchIdx && linuxApkIdx > linuxPublishIdx && linuxFailedIdx > linuxApkIdx && linuxDispIdx > linuxFailedIdx,
    'publish.mjs Linux branch runs applyLinuxAdoptedDisposition AFTER publishLinuxArtifacts, stageAndroidApk, and if (failed)',
  );

  const stageOutIdx = publishCode.indexOf('stage(noticeSrc, OUT);');
  const stagePortableIdx = publishCode.indexOf('stage(noticeSrc, PORTABLE);');
  const installersIdx = publishCode.indexOf('const staged = msis.map');
  check(stageOutIdx > -1 && stagePortableIdx > stageOutIdx && stagePortableIdx < installersIdx && publishCode.includes('stageNotice: false'), 'publish.mjs restores NOTICE staging into both OUT and PORTABLE before installers');

  const noticeIdx = stageCode.indexOf('verifyNotice(root, ok);');
  const inputsIdx = stageCode.indexOf('verifyInputs(');
  const shaIdx = stageCode.indexOf('verifyBuildSha(');
  const lanIpIdx = stageCode.indexOf('verifyNoLanIp(');
  const sign1Idx = stageCode.indexOf('verifySigned(');
  const writeAttIdx = stageCode.indexOf('writeFileSync(attestationPath');
  check(
    stageCode.includes('verifyNoticeCurrent') && stageCode.includes('verifyArtifactsCarryNoLanIp') && stageCode.includes('EXPECTED_VERIFIER_CONTROLS')
    && noticeIdx > -1 && inputsIdx > noticeIdx && shaIdx > inputsIdx && lanIpIdx > shaIdx && sign1Idx > lanIpIdx && writeAttIdx > sign1Idx,
    'windows-stage.mjs wires verifyNoticeCurrent, verifyWindowsBuildInputs, verifyBuildSha, verifyArtifactsCarryNoLanIp, and verifySigned before writing attestation',
  );

  check(adoptCode.includes('EXPECTED_VERIFIER_CONTROLS') && adoptCode.includes('signingConfig({})'), 'adopt-artifact.mjs imports EXPECTED_VERIFIER_CONTROLS and pins thumbprint via signingConfig({})');
  check(shipAdoptedCode.includes('hostRoundPlatform()') && shipAdoptedCode.includes('roundPlatform'), 'ship-adopted.mjs passes hostRoundPlatform() to findCrossMachineArtifacts');
  check(winGatesCode.includes('stagePortableSherpaAddon') && winGatesCode.includes('if (stageNotice) stage(noticeSrc, PORTABLE)'), 'publish-windows-gates.mjs owns sherpa addon staging and optional NOTICE staging');
}

console.log(`\nACCOUNTING: sections run ${SECTION_NAMES.length}/${SECTION_NAMES.length}, no sections skipped`);
console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}`);
process.exit(failures === 0 ? 0 : 1);
