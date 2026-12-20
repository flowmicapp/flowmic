// NR-107 follow-up drill: the Linux .deb travels the cross-machine path
// (adopt-artifact → publish.mjs --keep-adopted → download center / GitHub
// Release), and no `DEV:` placeholder ships in a Linux portable zip.
//
// Fixtures only (a hand-built stored zip, a hand-built ar archive); nothing here
// touches the real ./publish, the network, or a credential. Every refusal is a
// reverse control: the same fixture minus the offending bytes is adopted.
// Run: node scripts/nr107-linux-adopt-and-dev-gate.test.mjs

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

import { AdoptError, adoptArtifact, looksLikeDeb } from './adopt-artifact.mjs';
import {
  assertLinuxZipHasNoDevCopy,
  findDevPlaceholders,
  verifyLinuxZipsHaveNoDevCopy,
} from './linux-dev-copy-gate.mjs';
import { LINUX_PORTABLE_DIR_NAME, isLinuxDebName, linuxDebName, packPortable, parseLinuxDebName } from './pack-portable.mjs';
import { renderLinuxReadme } from './linux-shipped-bytes-gate.mjs';
import { classifyEntry } from './publish-adopted-artifact-gate.mjs';

let passed = 0;
const pass = (label) => { passed += 1; console.log(`PASS ${label}`); };
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** A classic stored (method 0) zip; enough for listZipEntries/extractZipEntry. */
function storedZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

/** A minimal Debian-shaped ar archive (magic + `debian-binary` first member). */
function fakeDeb(payload = 'control and data') {
  const header = Buffer.alloc(60, 0x20);
  header.write('debian-binary', 0, 'latin1');
  header.write('4', 48, 'latin1');
  header.write('`\n', 58, 'latin1');
  return Buffer.concat([Buffer.from('!<arch>\n', 'latin1'), header, Buffer.from('2.0\n'), Buffer.from(payload)]);
}

const launcherFinal = Buffer.from('\x7fELF\0FlowMic cannot start\0sudo apt install libwebkit2gtk-4.1-0\0');
const launcherDev = Buffer.from('\x7fELF\0DEV: FlowMic cannot start\0sudo apt install libwebkit2gtk-4.1-0\0');
const linuxZip = ({ launcher = launcherFinal, readme = 'FlowMic for Linux (portable)\n', dropReadme = false } = {}) =>
  storedZip([
    ['FlowMic-linux-x64/flowmic-desktop', launcher],
    ['FlowMic-linux-x64/.flowmic-desktop-bin', 'real binary'],
    ...(dropReadme ? [] : [['FlowMic-linux-x64/README-LINUX.txt', readme]]),
  ]);

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '.local');
mkdirSync(root, { recursive: true });
const temp = mkdtempSync(join(root, 'nr107-adopt-'));
const refuses = (fn, pattern, label) => {
  let message = null;
  let adoptError = false;
  try { fn(); } catch (e) { message = e.message; adoptError = e instanceof AdoptError; }
  assert.ok(message !== null, `${label}: did NOT refuse`);
  assert.ok(pattern.test(message), `${label}: message ${JSON.stringify(message.split('\n')[0])} does not match ${pattern}`);
  return adoptError;
};

try {
  // ── names ────────────────────────────────────────────────────────────────
  assert.equal(linuxDebName('1.2.3'), 'FlowMic_1.2.3_amd64.deb');
  assert.deepEqual(parseLinuxDebName('FlowMic_1.2.3_amd64.deb'), { version: '1.2.3', platform: 'linux-x64' });
  for (const bad of ['flow-mic_1.2.3_amd64.deb', 'FlowMic_1.2.3_arm64.deb', 'FlowMic_1.2.3_amd64.deb.sha256', 'x.deb']) {
    assert.equal(isLinuxDebName(bad), false, bad);
  }
  pass('the .deb name has one narrow spelling');

  // ── DEV: scan ────────────────────────────────────────────────────────────
  assert.deepEqual(findDevPlaceholders(launcherDev), ['DEV: FlowMic cannot start']);
  assert.deepEqual(findDevPlaceholders(launcherFinal), []);
  pass('findDevPlaceholders reports the C string around the marker, and nothing on final copy');

  assert.deepEqual(assertLinuxZipHasNoDevCopy(linuxZip(), 'final.zip'),
    ['FlowMic-linux-x64/flowmic-desktop', 'FlowMic-linux-x64/README-LINUX.txt']);
  pass('positive control: a Linux zip with final copy passes, and both user-text files were read');
  refuses(() => assertLinuxZipHasNoDevCopy(linuxZip({ launcher: launcherDev }), 'dev.zip'),
    /flowmic-desktop: DEV: FlowMic cannot start/, 'launcher DEV');
  pass('reverse control: a DEV: string in the launcher is refused, naming file and sentence');
  refuses(() => assertLinuxZipHasNoDevCopy(linuxZip({ readme: 'DEV: FlowMic for Linux (portable)\n' }), 'dev.zip'),
    /README-LINUX\.txt: DEV: FlowMic for Linux/, 'README DEV');
  pass('reverse control: a DEV: sentence in README-LINUX.txt is refused');
  refuses(() => assertLinuxZipHasNoDevCopy(linuxZip({ dropReadme: true }), 'old.zip'),
    /no top-level README-LINUX\.txt/, 'pre-NR-107 zip');
  pass('reverse control: a Linux zip without the NR-107 launcher/README is refused');

  // ── publish.mjs / GitHub Release directory check ─────────────────────────
  const dir = join(temp, 'publish-dir');
  mkdirSync(dir);
  writeFileSync(join(dir, 'FlowMic-1.2.3-portable-linux-x64.zip'), linuxZip());
  writeFileSync(join(dir, 'FlowMic-1.2.3-portable-windows-x64.zip'), storedZip([['FlowMic-portable/README.txt', 'DEV: not linux']]));
  assert.deepEqual(verifyLinuxZipsHaveNoDevCopy(dir, ['FlowMic-1.2.3-portable-linux-x64.zip', 'FlowMic-1.2.3-portable-windows-x64.zip', 'FlowMic_1.2.3_amd64.deb']),
    ['FlowMic-1.2.3-portable-linux-x64.zip']);
  pass('the directory check reads only linux-x64 portable zips');
  writeFileSync(join(dir, 'FlowMic-1.2.3-portable-linux-x64.zip'), linuxZip({ launcher: launcherDev }));
  refuses(() => verifyLinuxZipsHaveNoDevCopy(dir, ['FlowMic-1.2.3-portable-linux-x64.zip']), /DEV: FlowMic cannot start/, 'dir DEV');
  pass('reverse control: the directory check refuses a DEV: Linux zip');

  // ── adopt: the .deb ──────────────────────────────────────────────────────
  const out = join(temp, 'publish');
  mkdirSync(out);
  const debBytes = fakeDeb();
  assert.ok(looksLikeDeb(debBytes));
  const debSource = join(temp, 'FlowMic_1.2.3_amd64.deb');
  writeFileSync(debSource, debBytes);
  const noVerify = ({ debPath, zipPath }) => ({
    debSha256: debPath ? sha256(readFileSync(debPath)) : null,
    zipSha256: zipPath ? sha256(readFileSync(zipPath)) : null,
  });
  const adopted = adoptArtifact({ sourcePath: debSource, attestedSha256: sha256(debBytes), version: '1.2.3', outDir: out, verifyLinuxBytes: noVerify });
  assert.equal(adopted.destName, 'FlowMic_1.2.3_amd64.deb');
  assert.equal(adopted.platform, 'linux-x64');
  assert.equal(readFileSync(join(out, 'FlowMic_1.2.3_amd64.deb.sha256'), 'utf8'), `${sha256(debBytes)}  FlowMic_1.2.3_amd64.deb\n`);
  pass('adopt: the .deb lands under Tauri\'s name with an attested sidecar');
  assert.ok(refuses(() => adoptArtifact({ sourcePath: debSource, attestedSha256: '0'.repeat(64), version: '1.2.3', outDir: join(temp, 'o1'), verifyLinuxBytes: noVerify }),
    /NOT the ones the producing machine attested/, 'deb wrong hash'));
  pass('reverse control: a .deb whose hash disagrees with the attested one is refused');
  assert.ok(refuses(() => adoptArtifact({ sourcePath: debSource, attestedSha256: undefined, version: '1.2.3', outDir: join(temp, 'o1'), verifyLinuxBytes: noVerify }),
    /missing --sha256/, 'deb no hash'));
  pass('reverse control: a .deb without --sha256 is refused');
  assert.ok(refuses(() => adoptArtifact({ sourcePath: debSource, attestedSha256: sha256(debBytes), version: '1.2.4', outDir: join(temp, 'o1'), verifyLinuxBytes: noVerify }),
    /names version 1\.2\.3, but this tree is 1\.2\.4/, 'deb version'));
  pass('reverse control: a .deb from another version is refused');
  assert.ok(refuses(() => adoptArtifact({ sourcePath: debSource, attestedSha256: sha256(debBytes), version: '1.2.3', outDir: join(temp, 'o1'), platform: 'macos-arm64', verifyLinuxBytes: noVerify }),
    /can only be linux-x64/, 'deb platform'));
  pass('reverse control: a .deb claimed for another platform is refused');
  const notDeb = join(temp, 'FlowMic_1.2.3_amd64.deb.fake');
  mkdirSync(notDeb);
  const notDebFile = join(notDeb, 'FlowMic_1.2.3_amd64.deb');
  const zipBytes = linuxZip();
  writeFileSync(notDebFile, zipBytes);
  assert.ok(refuses(() => adoptArtifact({ sourcePath: notDebFile, attestedSha256: sha256(zipBytes), version: '1.2.3', outDir: join(temp, 'o1'), verifyLinuxBytes: noVerify }),
    /is not a Debian package/, 'deb magic'));
  pass('reverse control: a zip renamed to .deb is refused by the ar/debian-binary check');
  const changed = fakeDeb('different build');
  const changedSource = join(temp, 'changed', 'FlowMic_1.2.3_amd64.deb');
  mkdirSync(dirname(changedSource));
  writeFileSync(changedSource, changed);
  assert.ok(refuses(() => adoptArtifact({ sourcePath: changedSource, attestedSha256: sha256(changed), version: '1.2.3', outDir: out, verifyLinuxBytes: noVerify }),
    /already exists and holds DIFFERENT bytes/, 'deb clobber'));
  pass('reverse control: adopting different .deb bytes over an adopted one is refused');

  // ── adopt: the Linux zip and the DEV: rule ───────────────────────────────
  const zipSource = join(temp, 'FlowMic-1.2.3-portable-linux-x64.zip');
  const devZip = linuxZip({ readme: 'DEV: FlowMic for Linux (portable)\n' });
  writeFileSync(zipSource, devZip);
  assert.ok(refuses(() => adoptArtifact({ sourcePath: zipSource, attestedSha256: sha256(devZip), version: '1.2.3', outDir: join(temp, 'o2'), verifyLinuxBytes: noVerify }),
    /DEV:` placeholder/, 'adopt DEV zip'));
  assert.ok(!existsSync(join(temp, 'o2', 'FlowMic-1.2.3-portable-linux-x64.zip')));
  pass('reverse control: adopt refuses a Linux zip that still carries DEV: copy, and writes nothing');
  const goodZip = linuxZip();
  writeFileSync(zipSource, goodZip);
  mkdirSync(join(temp, 'o2'), { recursive: true });
  assert.equal(adoptArtifact({ sourcePath: zipSource, attestedSha256: sha256(goodZip), version: '1.2.3', outDir: join(temp, 'o2'), verifyLinuxBytes: noVerify }).destName,
    'FlowMic-1.2.3-portable-linux-x64.zip');
  pass('restored: the same Linux zip with final copy is adopted');

  // ── gate-verified sha256 must match --sha256 for Linux artifacts ─────────
  {
    const o3 = join(temp, 'o3');
    mkdirSync(o3, { recursive: true });
    assert.ok(refuses(
      () => adoptArtifact({
        sourcePath: debSource,
        attestedSha256: sha256(debBytes),
        version: '1.2.3',
        outDir: o3,
        verifyLinuxBytes: () => ({ debSha256: '0'.repeat(64), zipSha256: null }),
      }),
      /does not match --sha256/,
      'deb gate hash mismatch',
    ));
    assert.ok(refuses(
      () => adoptArtifact({
        sourcePath: zipSource,
        attestedSha256: sha256(goodZip),
        version: '1.2.3',
        outDir: o3,
        verifyLinuxBytes: () => ({ debSha256: null, zipSha256: '0'.repeat(64) }),
      }),
      /does not match --sha256/,
      'zip gate hash mismatch',
    ));
    assert.ok(refuses(
      () => adoptArtifact({
        sourcePath: debSource,
        attestedSha256: sha256(debBytes),
        version: '1.2.3',
        outDir: o3,
        verifyLinuxBytes: () => ({}),
      }),
      /does not match --sha256/,
      'missing gate hash',
    ));
    assert.equal(existsSync(join(o3, 'FlowMic_1.2.3_amd64.deb')), false);
    assert.equal(existsSync(join(o3, 'FlowMic-1.2.3-portable-linux-x64.zip')), false);
    pass('reverse control: adoptArtifact refuses Linux .deb/.zip when verified gate hash disagrees with --sha256');
  }

  // ── the clean step keeps an adopted .deb ─────────────────────────────────
  assert.deepEqual(classifyEntry('FlowMic_1.2.3_amd64.deb', { version: '1.2.3' }),
    { name: 'FlowMic_1.2.3_amd64.deb', platforms: ['linux-x64'], version: '1.2.3', atRisk: true });
  assert.equal(classifyEntry('FlowMic_1.2.2_amd64.deb', { version: '1.2.3' }).atRisk, false);
  assert.equal(classifyEntry('FlowMic_1.2.3_amd64.deb', { version: '1.2.3', roundPlatform: 'linux-x64' }), null);
  assert.equal(classifyEntry('FlowMic_1.2.3_amd64.deb.sha256', { version: '1.2.3' }), null);
  pass('publish.mjs sees an adopted current-version .deb as cross-machine (kept with --keep-adopted), an old one as stale');

  // ── real shipped-bytes verification inside adoptArtifact (deb + zip) ──────
  const hasTools =
    process.platform === 'linux' &&
    spawnSync('cc', ['--version']).status === 0 &&
    spawnSync('dpkg-deb', ['--version']).status === 0 &&
    spawnSync('objdump', ['--version']).status === 0 &&
    spawnSync('git', ['--version']).status === 0;
  if (hasTools) {
    const repo = join(temp, 'e2e-repo');
    mkdirSync(join(repo, '.local'), { recursive: true });
    mkdirSync(join(repo, 'apps', 'desktop', 'linux-launcher'), { recursive: true });
    const readmeTpl = 'Install:\n\n    sudo apt install libwebkit2gtk-4.1-0 libjavascriptcoregtk-4.1-0 libsoup-3.0-0 libayatana-appindicator3-1\n\nDownload FlowMic_{{VERSION}}_amd64.deb\n';
    writeFileSync(join(repo, 'NOTICE'), 'FlowMic e2e adopt notice\n');
    writeFileSync(join(repo, 'apps', 'desktop', 'linux-launcher', 'README-LINUX.txt'), readmeTpl);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    execFileSync('git', ['add', 'NOTICE', 'apps/desktop/linux-launcher/README-LINUX.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    const wrongSha = headSha.startsWith('0') ? `1${headSha.slice(1)}` : `0${headSha.slice(1)}`;

    const bins = join(temp, 'e2e-bins');
    mkdirSync(bins, { recursive: true });
    const compile = (name, src, flags = []) => {
      const c = join(bins, `${name}.c`);
      const o = join(bins, name);
      writeFileSync(c, src);
      execFileSync('cc', [c, '-o', o, ...flags], { encoding: 'utf8' });
      return o;
    };
    const exeOk = compile('exe-ok', `#include <stdio.h>\nconst char s[] = "flowmic-build-sha:${headSha}";\nint main(void){puts(s);return 0;}\n`);
    const exeStale = compile('exe-stale', `#include <stdio.h>\nconst char s[] = "flowmic-build-sha:${wrongSha}";\nint main(void){puts(s);return 0;}\n`);
    const exeRelr = compile('exe-relr', `#include <stdio.h>\nconst char s[] = "flowmic-build-sha:${headSha}";\nint main(void){puts(s);return 0;}\n`, ['-Wl,-z,pack-relative-relocs']);
    const launcherOk = compile(
      'launcher-ok',
      '#include <stdio.h>\nconst char s[] = "libwebkit2gtk-4.1.so.0\\0libjavascriptcoregtk-4.1.so.0\\0libsoup-3.0.so.0\\0libayatana-appindicator3.so.1\\0sudo apt install libwebkit2gtk-4.1-0 libjavascriptcoregtk-4.1-0 libsoup-3.0-0 libayatana-appindicator3-1\\0.flowmic-desktop-bin\\0";\nint main(void){puts(s);return 0;}\n',
    );
    const nodeOk = compile('node-ok', '#include <stdio.h>\nint main(void){puts("v22.22.3");return 0;}\n');
    const nodeBytes = readFileSync(nodeOk);
    const pin = { version: 'v22.22.3', bytes: nodeBytes.length, sha256: sha256(nodeBytes) };
    const control = [
      'Package: flowmic',
      'Version: 1.2.3',
      'Architecture: amd64',
      'Maintainer: flowmic',
      'Depends: libwebkit2gtk-4.1-0, libjavascriptcoregtk-4.1-0, libsoup-3.0-0, libayatana-appindicator3-1',
      'Provides: flow-mic',
      'Conflicts: flow-mic',
      'Replaces: flow-mic',
      'Description: test',
      '',
    ].join('\n');

    const makeRealDeb = (tag, exePath) => {
      const rootDir = join(temp, `deb-${tag}`);
      mkdirSync(join(rootDir, 'DEBIAN'), { recursive: true });
      mkdirSync(join(rootDir, 'usr', 'bin'), { recursive: true });
      mkdirSync(join(rootDir, 'usr', 'lib', 'FlowMic', 'resources'), { recursive: true });
      mkdirSync(join(rootDir, 'usr', 'share', 'doc', 'flowmic'), { recursive: true });
      writeFileSync(join(rootDir, 'DEBIAN', 'control'), control);
      copyFileSync(exePath, join(rootDir, 'usr', 'bin', 'flowmic-desktop'));
      copyFileSync(nodeOk, join(rootDir, 'usr', 'lib', 'FlowMic', 'resources', 'node'));
      writeFileSync(join(rootDir, 'usr', 'lib', 'FlowMic', 'resources', 'server.js'), 'srv\n');
      writeFileSync(join(rootDir, 'usr', 'lib', 'FlowMic', 'resources', 'package.json'), '{"type":"module"}\n');
      writeFileSync(join(rootDir, 'usr', 'share', 'doc', 'flowmic', 'NOTICE'), 'FlowMic e2e adopt notice\n');
      const debFile = join(temp, `${tag}-FlowMic_1.2.3_amd64.deb`);
      execFileSync('dpkg-deb', ['--root-owner-group', '--nocheck', '-b', rootDir, debFile], { encoding: 'utf8' });
      return debFile;
    };

    const makeRealZip = (tag, exePath) => {
      const parent = join(temp, `zip-${tag}`);
      const bundle = join(parent, LINUX_PORTABLE_DIR_NAME);
      mkdirSync(join(bundle, 'resources'), { recursive: true });
      copyFileSync(launcherOk, join(bundle, 'flowmic-desktop'));
      copyFileSync(exePath, join(bundle, '.flowmic-desktop-bin'));
      copyFileSync(nodeOk, join(bundle, 'node'));
      writeFileSync(join(bundle, 'NOTICE'), 'FlowMic e2e adopt notice\n');
      writeFileSync(join(bundle, 'README-LINUX.txt'), renderLinuxReadme(readmeTpl, '1.2.3'));
      writeFileSync(join(bundle, 'resources', 'server.js'), 'srv\n');
      writeFileSync(join(bundle, 'resources', 'package.json'), '{"type":"module"}\n');
      const res = packPortable({ outDir: parent, version: '1.2.3', platform: 'linux-x64', dirName: LINUX_PORTABLE_DIR_NAME });
      return res.zipPath;
    };

    const realOut = join(temp, 'e2e-publish');
    mkdirSync(realOut, { recursive: true });
    const goodRealDeb = makeRealDeb('ok', exeOk);
    const goodRealZip = makeRealZip('ok', exeOk);
    const debAdopted = adoptArtifact({
      sourcePath: goodRealDeb,
      attestedSha256: sha256(readFileSync(goodRealDeb)),
      version: '1.2.3',
      outDir: realOut,
      repoRoot: repo,
      linuxPin: pin,
    });
    assert.equal(debAdopted.destName, 'FlowMic_1.2.3_amd64.deb');
    const zipAdopted = adoptArtifact({
      sourcePath: goodRealZip,
      attestedSha256: sha256(readFileSync(goodRealZip)),
      version: '1.2.3',
      outDir: realOut,
      repoRoot: repo,
      linuxPin: pin,
    });
    assert.equal(zipAdopted.destName, 'FlowMic-1.2.3-portable-linux-x64.zip');
    pass('real end-to-end adoptArtifact verifies and adopts Linux .deb and .zip against repo HEAD');

    const staleDeb = makeRealDeb('stale', exeStale);
    const staleZip = makeRealZip('stale', exeStale);
    assert.ok(refuses(() => adoptArtifact({
      sourcePath: staleDeb,
      attestedSha256: sha256(readFileSync(staleDeb)),
      version: '1.2.3',
      outDir: join(temp, 'e2e-r1'),
      repoRoot: repo,
      linuxPin: pin,
    }), /unstamped or stale/, 'real adopt stale deb'));
    assert.ok(refuses(() => adoptArtifact({
      sourcePath: staleZip,
      attestedSha256: sha256(readFileSync(staleZip)),
      version: '1.2.3',
      outDir: join(temp, 'e2e-r2'),
      repoRoot: repo,
      linuxPin: pin,
    }), /unstamped or stale/, 'real adopt stale zip'));
    pass('reverse control: real adoptArtifact refuses .deb and .zip carrying stale commit stamp vs repo HEAD');

    const relrDeb = makeRealDeb('relr', exeRelr);
    const relrZip = makeRealZip('relr', exeRelr);
    assert.ok(refuses(() => adoptArtifact({
      sourcePath: relrDeb,
      attestedSha256: sha256(readFileSync(relrDeb)),
      version: '1.2.3',
      outDir: join(temp, 'e2e-r3'),
      repoRoot: repo,
      linuxPin: pin,
    }), /GLIBC_ABI_DT_RELR/, 'real adopt relr deb'));
    assert.ok(refuses(() => adoptArtifact({
      sourcePath: relrZip,
      attestedSha256: sha256(readFileSync(relrZip)),
      version: '1.2.3',
      outDir: join(temp, 'e2e-r4'),
      repoRoot: repo,
      linuxPin: pin,
    }), /GLIBC_ABI_DT_RELR/, 'real adopt relr zip'));
    pass('reverse control: real adoptArtifact refuses .deb and .zip failing Ubuntu 22.04 symbol ceiling');

    const origPath = process.env.PATH;
    const onlyObjdump = join(temp, 'only-objdump');
    const onlyDpkg = join(temp, 'only-dpkg');
    mkdirSync(onlyObjdump, { recursive: true });
    mkdirSync(onlyDpkg, { recursive: true });
    execFileSync('ln', ['-s', '/usr/bin/objdump', join(onlyObjdump, 'objdump')]);
    execFileSync('ln', ['-s', '/usr/bin/git', join(onlyObjdump, 'git')]);
    execFileSync('ln', ['-s', '/usr/bin/dpkg-deb', join(onlyDpkg, 'dpkg-deb')]);
    execFileSync('ln', ['-s', '/usr/bin/git', join(onlyDpkg, 'git')]);
    try {
      process.env.PATH = onlyObjdump;
      assert.ok(refuses(() => adoptArtifact({
        sourcePath: goodRealDeb,
        attestedSha256: sha256(readFileSync(goodRealDeb)),
        version: '1.2.3',
        outDir: join(temp, 'e2e-r5'),
        repoRoot: repo,
        linuxPin: pin,
        dryRun: true,
      }), /missing required tool `dpkg-deb`/, 'adopt missing dpkg-deb'));
      process.env.PATH = onlyDpkg;
      assert.ok(refuses(() => adoptArtifact({
        sourcePath: goodRealZip,
        attestedSha256: sha256(readFileSync(goodRealZip)),
        version: '1.2.3',
        outDir: join(temp, 'e2e-r6'),
        repoRoot: repo,
        linuxPin: pin,
        dryRun: true,
      }), /missing required tool `objdump`/, 'adopt missing objdump'));
      pass('reverse control: real adoptArtifact refuses missing dpkg-deb and missing objdump by name');
    } finally {
      process.env.PATH = origPath;
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}

console.log(`PASS nr107-linux-adopt-and-dev-gate.test.mjs (${passed} checks)`);
