// Drill for the shared Linux shipped-bytes verifier (scripts/linux-shipped-bytes-gate.mjs).
// Builds real `.deb` (dpkg-deb) and real `.zip` (packPortable / bsdtar) archives
// carrying real compiled ELF binaries under `<repo>/.local/`, and tests every
// check on the extracted trees plus tool-missing refusals.
// Run: node scripts/linux-shipped-bytes-gate.test.mjs

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

import { verifyLinuxShippedBytes } from './linux-shipped-bytes-gate.mjs';
import { normalizeLinuxPortableModes } from './linux-portable-modes.mjs';
import { LINUX_PORTABLE_DIR_NAME, packPortable } from './pack-portable.mjs';
import { renderLinuxReadme } from './package-linux-local.mjs';
import { listZipEntries } from './release-portable-cjk-scan.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_ROOT = join(HERE, '..');

const hasTools =
  process.platform === 'linux' &&
  process.arch === 'x64' &&
  spawnSync('dpkg-deb', ['--version']).status === 0 &&
  spawnSync('objdump', ['--version']).status === 0 &&
  spawnSync('cc', ['--version']).status === 0 &&
  spawnSync('/usr/bin/bsdtar', ['--version']).status === 0;

if (!hasTools) {
  console.log('SKIP: linux-shipped-bytes-gate.test.mjs requires linux-x64 with cc, objdump, dpkg-deb, and bsdtar');
  process.exit(2);
}

const localRoot = join(REAL_ROOT, '.local');
mkdirSync(localRoot, { recursive: true });
const temp = mkdtempSync(join(localRoot, 'linux-shipped-bytes-test-'));

let passed = 0;
const pass = (label) => {
  passed += 1;
  console.log(`PASS ${label}`);
};
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function compileC(sourceCode, outPath, flags = []) {
  const srcPath = `${outPath}.c`;
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(srcPath, sourceCode);
  execFileSync('cc', [srcPath, '-o', outPath, ...flags], { encoding: 'utf8' });
  rmSync(srcPath, { force: true });
  return outPath;
}

function buildDebFromTree(debRoot, outDeb) {
  mkdirSync(dirname(outDeb), { recursive: true });
  execFileSync('dpkg-deb', ['--root-owner-group', '--nocheck', '-b', debRoot, outDeb], { encoding: 'utf8' });
  return outDeb;
}

function buildRawZip(parentDir, dirName, outZip) {
  execFileSync('/usr/bin/bsdtar', ['-c', '--format', 'zip', '--options', 'zip:hdrcharset=UTF-8', '-f', outZip, '-C', parentDir, dirName]);
  return outZip;
}

function findCentralEntryOffset(buf, name) {
  const eocd = buf.lastIndexOf(Buffer.from('504b0506', 'hex'));
  let p = buf.readUInt32LE(eocd + 16);
  while (p < eocd) {
    const nlen = buf.readUInt16LE(p + 28);
    const entryName = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    if (entryName === name) return p;
    p += 46 + nlen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return -1;
}

function buildStoredZipBuffer(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const isDir = name.endsWith('/');
    const data = isDir ? Buffer.alloc(0) : (Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'));
    const crc = isDir ? 0 : crc32(data);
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
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

try {
  const version = '9.8.7';
  const sha = 'a'.repeat(40);
  const staleSha = 'b'.repeat(40);

  const repo = join(temp, 'repo');
  mkdirSync(join(repo, '.local'), { recursive: true });
  mkdirSync(join(repo, 'apps', 'desktop', 'linux-launcher'), { recursive: true });
  writeFileSync(join(repo, 'NOTICE'), 'FlowMic test notice\n');
  const readmeTpl = 'Install:\n\n    sudo apt install libwebkit2gtk-4.1-0 libjavascriptcoregtk-4.1-0 libsoup-3.0-0 libayatana-appindicator3-1\n\nDownload FlowMic_{{VERSION}}_amd64.deb\n';
  writeFileSync(join(repo, 'apps', 'desktop', 'linux-launcher', 'README-LINUX.txt'), readmeTpl);

  // Compile real tiny ELFs for exe, launcher, node, addon, and relr
  const bins = join(temp, 'bins');
  const exePath = compileC(
    `#include <stdio.h>\nconst char stamp[] = "flowmic-build-sha:${sha}";\nint main(void) { puts(stamp); return 0; }\n`,
    join(bins, 'flowmic-desktop-ok'),
  );
  const staleExePath = compileC(
    `#include <stdio.h>\nconst char stamp[] = "flowmic-build-sha:${staleSha}";\nint main(void) { puts(stamp); return 0; }\n`,
    join(bins, 'flowmic-desktop-stale'),
  );
  const dirtyExePath = compileC(
    `#include <stdio.h>\nconst char stamp[] = "flowmic-build-sha:dirty-${sha}";\nint main(void) { puts(stamp); return 0; }\n`,
    join(bins, 'flowmic-desktop-dirty'),
  );
  const launcherPath = compileC(
    [
      '#include <stdio.h>',
      'const char strings[] =',
      '  "libwebkit2gtk-4.1.so.0\\0"',
      '  "libjavascriptcoregtk-4.1.so.0\\0"',
      '  "libsoup-3.0.so.0\\0"',
      '  "libayatana-appindicator3.so.1\\0"',
      '  "sudo apt install libwebkit2gtk-4.1-0 libjavascriptcoregtk-4.1-0 libsoup-3.0-0 libayatana-appindicator3-1\\0"',
      '  ".flowmic-desktop-bin\\0";',
      'int main(void) { puts(strings); return 0; }',
    ].join('\n'),
    join(bins, 'launcher-ok'),
  );
  const launcherDevPath = compileC(
    `#include <stdio.h>\nconst char s[] = "DEV: FlowMic cannot start\\0sudo apt install libwebkit2gtk-4.1-0\\0.flowmic-desktop-bin\\0";\nint main(void) { puts(s); return 0; }\n`,
    join(bins, 'launcher-dev'),
  );
  const launcherMathPath = compileC(
    `#include <math.h>\n#include <stdio.h>\nvolatile double v = 1.0;\nconst char s[] = "sudo apt install libwebkit2gtk-4.1-0\\0.flowmic-desktop-bin\\0";\nint main(void) { printf("%f %s\\n", sin(v), s); return 0; }\n`,
    join(bins, 'launcher-libm'),
    ['-Wl,--no-as-needed', '-lm'],
  );
  const nodePath = compileC(
    `#include <stdio.h>\nint main(void) { puts("v22.22.3"); return 0; }\n`,
    join(bins, 'node-ok'),
  );
  const otherNodePath = compileC(
    `#include <stdio.h>\nint main(void) { puts("v22.22.4"); return 0; }\n`,
    join(bins, 'node-wrong'),
  );
  const addonPath = compileC(
    'int addon_ok(void) { return 42; }\n',
    join(bins, 'addon.node'),
    ['-shared', '-fPIC'],
  );
  const relrPath = compileC(
    `const char stamp[] = "flowmic-build-sha:${sha}";\nint main(void) { return stamp[0]; }\n`,
    join(bins, 'helper-relr'),
    ['-Wl,-z,pack-relative-relocs'],
  );
  const cppTooNewSrc = join(bins, 'helper-glibcxx.cpp');
  const cppTooNewPath = join(bins, 'helper-glibcxx');
  writeFileSync(cppTooNewSrc, '#include <iostream>\nint main() { std::cout << "hi\\n"; return 0; }\n');
  execFileSync('g++', [cppTooNewSrc, '-o', cppTooNewPath], { encoding: 'utf8' });
  rmSync(cppTooNewSrc, { force: true });
  // Compile a shared lib that is not in stock/NEEDS_INSTALL and link an ELF helper against it
  const customSo = compileC('int custom_sym(void) { return 1; }\n', join(bins, 'libunclassified.so.1'), ['-shared', '-fPIC', '-Wl,-soname,libunclassified.so.1']);
  const unclassifiedHelper = compileC(
    'int custom_sym(void); int main(void) { return custom_sym(); }\n',
    join(bins, 'helper-unclassified'),
    [customSo],
  );

  const nodeBytes = readFileSync(nodePath);
  const pin = { version: 'v22.22.3', bytes: nodeBytes.length, sha256: sha256(nodeBytes) };

  const baseControl = [
    'Package: flowmic',
    `Version: ${version}`,
    'Architecture: amd64',
    'Maintainer: flowmic',
    'Priority: optional',
    'Depends: libwebkit2gtk-4.1-0, libjavascriptcoregtk-4.1-0, libsoup-3.0-0',
    'Provides: flow-mic',
    'Conflicts: flow-mic',
    'Replaces: flow-mic',
    'Description: FlowMic fixture',
    '',
  ].join('\n');

  function makeDeb({
    dirName = 'deb-ok',
    exe = exePath,
    node = nodePath,
    noticeText = 'FlowMic test notice\n',
    controlText = baseControl,
    serverJs = 'console.log("server");\n',
    serverPkg = '{"type":"module"}\n',
    extraFiles = {},
    symlinks = {},
  } = {}) {
    const d = join(temp, dirName);
    rmSync(d, { recursive: true, force: true });
    mkdirSync(join(d, 'DEBIAN'), { recursive: true });
    mkdirSync(join(d, 'usr', 'bin'), { recursive: true });
    mkdirSync(join(d, 'usr', 'lib', 'FlowMic', 'resources', 'node_modules', 'addon'), { recursive: true });
    mkdirSync(join(d, 'usr', 'share', 'doc', 'flowmic'), { recursive: true });
    writeFileSync(join(d, 'DEBIAN', 'control'), controlText);
    if (!symlinks['usr/bin/flowmic-desktop']) copyFileSync(exe, join(d, 'usr', 'bin', 'flowmic-desktop'));
    if (!symlinks['usr/lib/FlowMic/resources/node']) copyFileSync(node, join(d, 'usr', 'lib', 'FlowMic', 'resources', 'node'));
    copyFileSync(addonPath, join(d, 'usr', 'lib', 'FlowMic', 'resources', 'node_modules', 'addon', 'addon.node'));
    if (serverJs !== null && !symlinks['usr/lib/FlowMic/resources/server.js']) {
      writeFileSync(join(d, 'usr', 'lib', 'FlowMic', 'resources', 'server.js'), serverJs);
    }
    if (serverPkg !== null && !symlinks['usr/lib/FlowMic/resources/package.json']) {
      writeFileSync(join(d, 'usr', 'lib', 'FlowMic', 'resources', 'package.json'), serverPkg);
    }
    if (!symlinks['usr/share/doc/flowmic/NOTICE']) {
      writeFileSync(join(d, 'usr', 'share', 'doc', 'flowmic', 'NOTICE'), noticeText);
    }
    for (const [rel, src] of Object.entries(extraFiles)) {
      const dst = join(d, rel);
      mkdirSync(dirname(dst), { recursive: true });
      if (typeof src === 'string' && existsSync(src)) copyFileSync(src, dst);
      else writeFileSync(dst, src);
    }
    for (const [rel, target] of Object.entries(symlinks)) {
      const dst = join(d, rel);
      rmSync(dst, { recursive: true, force: true });
      mkdirSync(dirname(dst), { recursive: true });
      symlinkSync(target, dst);
    }
    return buildDebFromTree(d, join(temp, `${dirName}.deb`));
  }

  function makeZip({
    dirName = 'zip-ok',
    exe = exePath,
    launcher = launcherPath,
    node = nodePath,
    noticeText = 'FlowMic test notice\n',
    readmeText = renderLinuxReadme(readmeTpl, version),
    serverJs = 'console.log("server");\n',
    serverPkg = '{"type":"module"}\n',
    extraFiles = {},
    rawOnly = false,
  } = {}) {
    const parent = join(temp, dirName);
    rmSync(parent, { recursive: true, force: true });
    const bundle = join(parent, LINUX_PORTABLE_DIR_NAME);
    mkdirSync(join(bundle, 'resources', 'node_modules', 'addon'), { recursive: true });
    copyFileSync(launcher, join(bundle, 'flowmic-desktop'));
    copyFileSync(exe, join(bundle, '.flowmic-desktop-bin'));
    copyFileSync(node, join(bundle, 'node'));
    copyFileSync(addonPath, join(bundle, 'resources', 'node_modules', 'addon', 'addon.node'));
    writeFileSync(join(bundle, 'NOTICE'), noticeText);
    writeFileSync(join(bundle, 'README-LINUX.txt'), readmeText);
    if (serverJs !== null) writeFileSync(join(bundle, 'resources', 'server.js'), serverJs);
    if (serverPkg !== null) writeFileSync(join(bundle, 'resources', 'package.json'), serverPkg);
    chmodSync(join(bundle, 'flowmic-desktop'), 0o755);
    chmodSync(join(bundle, '.flowmic-desktop-bin'), 0o755);
    chmodSync(join(bundle, 'node'), 0o755);
    for (const [rel, src] of Object.entries(extraFiles)) {
      const dst = join(bundle, rel);
      mkdirSync(dirname(dst), { recursive: true });
      if (typeof src === 'string' && existsSync(src)) copyFileSync(src, dst);
      else writeFileSync(dst, src);
    }
    if (rawOnly) return buildRawZip(parent, LINUX_PORTABLE_DIR_NAME, join(temp, `${dirName}.zip`));
    return packPortable({ outDir: parent, version, platform: 'linux-x64', dirName: LINUX_PORTABLE_DIR_NAME }).zipPath;
  }

  const goodDeb = makeDeb();
  const goodZip = makeZip();

  // ── 1. Positive control + returned hashes + scratch cleanup ───────────────
  const res = verifyLinuxShippedBytes({
    debPath: goodDeb,
    zipPath: goodZip,
    version,
    expectedBuildSha: sha,
    repoRoot: repo,
    pin,
  });
  assert.ok(res.deb && res.zip);
  assert.equal(res.debSha256, sha256(readFileSync(goodDeb)));
  assert.equal(res.zipSha256, sha256(readFileSync(goodZip)));
  const debOnlyRes = verifyLinuxShippedBytes({ debPath: goodDeb, version, expectedBuildSha: sha, repoRoot: repo, pin });
  assert.equal(debOnlyRes.debSha256, res.debSha256);
  assert.equal(debOnlyRes.zipSha256, null);
  const zipOnlyRes = verifyLinuxShippedBytes({ zipPath: goodZip, version, expectedBuildSha: sha, repoRoot: repo, pin });
  assert.equal(zipOnlyRes.zipSha256, res.zipSha256);
  assert.equal(zipOnlyRes.debSha256, null);
  assert.equal(readdirSync(join(repo, '.local')).filter((n) => n.startsWith('linux-shipped-gate-')).length, 0);
  pass('positive control: valid real .deb and .zip pass, return exact verified sha256s, and clean up scratch');

  // TOCTOU check: if underlying archive changes during custom extraction, refuse
  {
    const swapDeb = join(temp, 'swap.deb');
    copyFileSync(goodDeb, swapDeb);
    assert.throws(
      () => verifyLinuxShippedBytes({
        debPath: swapDeb,
        version,
        expectedBuildSha: sha,
        repoRoot: repo,
        pin,
        extractDeb: (p, dataDir, controlDir) => {
          const out = { dataDir, controlDir };
          execFileSync('dpkg-deb', ['-x', p, dataDir]);
          execFileSync('dpkg-deb', ['-e', p, controlDir]);
          writeFileSync(p, 'tampered');
          return { ...out, controlText: readFileSync(join(controlDir, 'control'), 'utf8') };
        },
      }),
      /changed on disk during verification/,
    );
    pass('reverse control: .deb swapped during extraction is refused');
  }

  // ── 2. Portable zip negative controls ─────────────────────────────────────
  const assertZipRefused = (zipPath, pattern, label) => {
    assert.throws(
      () => verifyLinuxShippedBytes({ debPath: goodDeb, zipPath, version, expectedBuildSha: sha, repoRoot: repo, pin }),
      pattern,
      label,
    );
    assert.equal(readdirSync(join(repo, '.local')).filter((n) => n.startsWith('linux-shipped-gate-')).length, 0);
    pass(`zip reverse control: ${label}`);
  };

  // Double-EOCD polyglot construction: outer normalized ZIP carrying DEV: launcher + STORED decoy clean ZIP (`blob`)
  // and a 22-byte outer comment holding a fake EOCD (`commentLen = 999`) pointing at `blob`'s central directory.
  {
    const decoyBuf = Buffer.from(readFileSync(goodZip));
    const decoyEocd = decoyBuf.lastIndexOf(Buffer.from('504b0506', 'hex'));
    const decoyCount = decoyBuf.readUInt16LE(decoyEocd + 10);
    const decoyCdSize = decoyBuf.readUInt32LE(decoyEocd + 12);
    const decoyCdRel = decoyBuf.readUInt32LE(decoyEocd + 16);

    const outerFiles = [
      [`${LINUX_PORTABLE_DIR_NAME}/`, null],
      [`${LINUX_PORTABLE_DIR_NAME}/resources/`, null],
      [`${LINUX_PORTABLE_DIR_NAME}/flowmic-desktop`, readFileSync(launcherDevPath)],
      [`${LINUX_PORTABLE_DIR_NAME}/.flowmic-desktop-bin`, readFileSync(exePath)],
      [`${LINUX_PORTABLE_DIR_NAME}/node`, readFileSync(nodePath)],
      [`${LINUX_PORTABLE_DIR_NAME}/NOTICE`, Buffer.from('FlowMic test notice\n')],
      [`${LINUX_PORTABLE_DIR_NAME}/README-LINUX.txt`, Buffer.from(renderLinuxReadme(readmeTpl, version))],
      [`${LINUX_PORTABLE_DIR_NAME}/resources/server.js`, Buffer.from('console.log("server");\n')],
      [`${LINUX_PORTABLE_DIR_NAME}/resources/package.json`, Buffer.from('{"type":"module"}\n')],
      [`${LINUX_PORTABLE_DIR_NAME}/resources/blob`, decoyBuf],
    ];
    const outerBuf = normalizeLinuxPortableModes(buildStoredZipBuffer(outerFiles), LINUX_PORTABLE_DIR_NAME);
    const blobOffset = outerBuf.indexOf(decoyBuf);
    assert.ok(blobOffset > 0);

    // Relocate inner decoy CD local-header offsets so fake EOCD extracts valid inner entries from `blob`.
    let innerP = blobOffset + decoyCdRel;
    for (let i = 0; i < decoyCount; i += 1) {
      assert.equal(outerBuf.readUInt32LE(innerP), 0x02014b50);
      outerBuf.writeUInt32LE(outerBuf.readUInt32LE(innerP + 42) + blobOffset, innerP + 42);
      innerP += 46 + outerBuf.readUInt16LE(innerP + 28) + outerBuf.readUInt16LE(innerP + 30) + outerBuf.readUInt16LE(innerP + 32);
    }
    const newBlobCrc = crc32(outerBuf.subarray(blobOffset, blobOffset + decoyBuf.length));
    const blobLocalHeader = blobOffset - 30 - Buffer.byteLength(`${LINUX_PORTABLE_DIR_NAME}/resources/blob`);
    outerBuf.writeUInt32LE(newBlobCrc, blobLocalHeader + 14);
    const blobCdOffset = findCentralEntryOffset(outerBuf, `${LINUX_PORTABLE_DIR_NAME}/resources/blob`);
    outerBuf.writeUInt32LE(newBlobCrc, blobCdOffset + 16);

    const outerEocd = outerBuf.length - 22;
    outerBuf.writeUInt16LE(22, outerEocd + 20);
    const fakeEocd = Buffer.alloc(22);
    fakeEocd.writeUInt32LE(0x06054b50, 0);
    fakeEocd.writeUInt16LE(decoyCount, 8);
    fakeEocd.writeUInt16LE(decoyCount, 10);
    fakeEocd.writeUInt32LE(decoyCdSize, 12);
    fakeEocd.writeUInt32LE(blobOffset + decoyCdRel, 16);
    fakeEocd.writeUInt16LE(999, 20);
    const polyglotBuf = Buffer.concat([outerBuf, fakeEocd]);

    // Prove the old readers were fooled: normalizer sees outer archive, listZipEntries sees only decoy.
    assert.equal(normalizeLinuxPortableModes(polyglotBuf, LINUX_PORTABLE_DIR_NAME).equals(polyglotBuf), true);
    const decoyView = listZipEntries(polyglotBuf);
    assert.equal(decoyView.reason, null);
    assert.ok(!decoyView.entries.some((e) => e.name.endsWith('/resources/blob')));

    const polyglotZip = join(temp, 'polyglot-double-eocd.zip');
    writeFileSync(polyglotZip, polyglotBuf);
    assertZipRefused(polyglotZip, /comment length must be 0/, 'double-EOCD archive comment polyglot refused');
  }

  // Non-empty plain archive comment (EOCD not the last 22 bytes)
  {
    const commentBuf = Buffer.from(readFileSync(goodZip));
    const eocd = commentBuf.length - 22;
    commentBuf.writeUInt16LE(5, eocd + 20);
    const withCommentZip = join(temp, 'with-comment.zip');
    writeFileSync(withCommentZip, Buffer.concat([commentBuf, Buffer.from('hello')]));
    assertZipRefused(withCommentZip, /last 22 bytes/, 'non-empty ZIP archive comment refused');
  }

  // Bad UNIX mode (0644 on launcher)
  {
    const badModeBuf = Buffer.from(readFileSync(goodZip));
    const at = findCentralEntryOffset(badModeBuf, `${LINUX_PORTABLE_DIR_NAME}/flowmic-desktop`);
    assert.ok(at >= 0);
    badModeBuf.writeUInt32LE((0o100644 << 16) >>> 0, at + 38);
    const badModeZip = join(temp, 'bad-mode.zip');
    writeFileSync(badModeZip, badModeBuf);
    assertZipRefused(badModeZip, /UNIX modes/, 'unnormalized 0644 mode on launcher refused');
  }

  // Symlink inside zip
  {
    const symBuf = Buffer.from(readFileSync(goodZip));
    const at = findCentralEntryOffset(symBuf, `${LINUX_PORTABLE_DIR_NAME}/NOTICE`);
    symBuf.writeUInt32LE((0o120777 << 16) >>> 0, at + 38);
    const symZip = join(temp, 'sym.zip');
    writeFileSync(symZip, symBuf);
    assertZipRefused(symZip, /special file/, 'symlink entry in zip refused');
  }

  // Wrong top-level entry
  {
    const rawParent = join(temp, 'bad-top');
    mkdirSync(join(rawParent, 'OtherDir'), { recursive: true });
    writeFileSync(join(rawParent, 'OtherDir', 'x.txt'), 'hi');
    const badTopZip = buildRawZip(rawParent, 'OtherDir', join(temp, 'bad-top.zip'));
    assertZipRefused(badTopZip, /outside the portable directory/, 'wrong top-level directory refused');
  }

  assertZipRefused(makeZip({ dirName: 'z-stale', exe: staleExePath }), /unstamped or stale/, 'stale build stamp in zip');
  assertZipRefused(makeZip({ dirName: 'z-dirty', exe: dirtyExePath }), /refused build stamp/, 'dirty- build stamp in zip');
  assertZipRefused(makeZip({ dirName: 'z-node', node: otherNodePath }), /not the pinned runtime/, 'wrong Node binary in zip');
  assertZipRefused(makeZip({ dirName: 'z-notice', noticeText: 'wrong notice\n' }), /portable NOTICE differs/, 'wrong NOTICE in zip');
  assertZipRefused(makeZip({ dirName: 'z-readme', readmeText: 'stale readme\n' }), /README-LINUX\.txt does not match/, 'wrong README-LINUX.txt in zip');
  assertZipRefused(makeZip({ dirName: 'z-empty-srv', serverJs: '' }), /resources\/server\.js is empty/, 'empty resources/server.js in zip');
  assertZipRefused(makeZip({ dirName: 'z-no-pkg', serverPkg: null }), /resources\/package\.json missing/, 'missing resources/package.json in zip');
  assertZipRefused(makeZip({ dirName: 'z-dev', launcher: launcherDevPath }), /DEV:` placeholder/, 'DEV: copy in zip launcher');
  assertZipRefused(makeZip({ dirName: 'z-libm', launcher: launcherMathPath }), /launcher links libm\.so\.6/, 'launcher linking > libc in zip');
  assertZipRefused(
    makeZip({ dirName: 'z-unclassified', extraFiles: { 'resources/helper': unclassifiedHelper } }),
    /resources\/helper needs libunclassified\.so\.1/,
    'extensionless ELF helper with unclassified DT_NEEDED found by magic in zip',
  );
  assertZipRefused(
    makeZip({ dirName: 'z-env-helper', extraFiles: { 'resources/helper': '/usr/bin/env' } }),
    /resources\/helper requires GLIBC_2\.38/,
    'extensionless ELF helper requiring GLIBC_2.38 caught by ceiling gate in zip',
  );
  assertZipRefused(
    makeZip({ dirName: 'z-cpp', extraFiles: { 'resources/helper': cppTooNewPath } }),
    /GLIBCXX_3\.4\.32/,
    'ELF requiring GLIBCXX_3.4.32 caught in zip',
  );
  assertZipRefused(
    makeZip({ dirName: 'z-relr', extraFiles: { 'resources/helper': relrPath } }),
    /GLIBC_ABI_DT_RELR/,
    'ELF requiring GLIBC_ABI_DT_RELR caught in zip',
  );

  // ── 3. .deb negative controls ─────────────────────────────────────────────
  const assertDebRefused = (debPath, pattern, label) => {
    assert.throws(
      () => verifyLinuxShippedBytes({ debPath, zipPath: goodZip, version, expectedBuildSha: sha, repoRoot: repo, pin }),
      pattern,
      label,
    );
    assert.equal(readdirSync(join(repo, '.local')).filter((n) => n.startsWith('linux-shipped-gate-')).length, 0);
    pass(`.deb reverse control: ${label}`);
  };

  assertDebRefused(makeDeb({ dirName: 'd-stale', exe: staleExePath }), /unstamped or stale/, 'stale build stamp in .deb');
  assertDebRefused(makeDeb({ dirName: 'd-notice', noticeText: 'wrong\n' }), /NOTICE differs/, 'wrong NOTICE in .deb');
  assertDebRefused(makeDeb({ dirName: 'd-node', node: otherNodePath }), /not the pinned runtime/, 'wrong Node binary in .deb');
  assertDebRefused(makeDeb({ dirName: 'd-pkg', controlText: baseControl.replace('Package: flowmic', 'Package: flow-mic') }), /Package is "flow-mic"/, 'wrong Package name in .deb');
  assertDebRefused(makeDeb({ dirName: 'd-ver', controlText: baseControl.replace(`Version: ${version}`, 'Version: 0.0.1') }), /Version \(0\.0\.1\) does not match/, 'wrong Version in .deb control');
  assertDebRefused(
    makeDeb({ dirName: 'd-no-ver', controlText: baseControl.replace(`Version: ${version}\n`, '') }),
    /missing required Version:/,
    'missing Version: in .deb control refused (not skipped)',
  );
  assertDebRefused(
    makeDeb({ dirName: 'd-sym-exe', symlinks: { 'usr/bin/flowmic-desktop': exePath } }),
    /symlink/,
    'symlink at .deb usr/bin/flowmic-desktop refused',
  );
  assertDebRefused(
    makeDeb({ dirName: 'd-sym-node', symlinks: { 'usr/lib/FlowMic/resources/node': nodePath } }),
    /symlink/,
    'symlink at .deb resources/node refused',
  );
  assertDebRefused(
    makeDeb({ dirName: 'd-sym-notice', symlinks: { 'usr/share/doc/flowmic/NOTICE': join(repo, 'NOTICE') } }),
    /symlink/,
    'symlink at .deb NOTICE refused',
  );
  assertDebRefused(
    makeDeb({ dirName: 'd-sym-srv', symlinks: { 'usr/lib/FlowMic/resources/server.js': join(repo, 'NOTICE') } }),
    /symlink/,
    'symlink at .deb resources/server.js refused',
  );
  assertDebRefused(
    makeDeb({ dirName: 'd-sym-pkg', symlinks: { 'usr/lib/FlowMic/resources/package.json': join(repo, 'NOTICE') } }),
    /symlink/,
    'symlink at .deb resources/package.json refused',
  );
  assertDebRefused(
    makeDeb({ dirName: 'd-sym-dir', symlinks: { 'usr/share/doc/flowmic': join(repo) } }),
    /symlink/,
    'symlink parent directory at .deb usr/share/doc/flowmic refused',
  );
  assertDebRefused(
    makeDeb({ dirName: 'd-unclassified', extraFiles: { 'usr/lib/FlowMic/resources/helper': unclassifiedHelper } }),
    /helper needs libunclassified\.so\.1/,
    'extensionless ELF helper inside .deb caught by runtime-deps ELF scan',
  );
  assertDebRefused(
    makeDeb({ dirName: 'd-env-helper', extraFiles: { 'usr/lib/FlowMic/resources/helper': '/usr/bin/env' } }),
    /GLIBC_2\.38/,
    'extensionless ELF helper inside .deb caught by ceiling gate (GLIBC_2.38)',
  );
  assertDebRefused(
    makeDeb({ dirName: 'd-cpp', extraFiles: { 'usr/lib/FlowMic/resources/helper': cppTooNewPath } }),
    /GLIBCXX_3\.4\.32/,
    'ELF inside .deb caught by ceiling gate (GLIBCXX_3.4.32)',
  );
  assertDebRefused(
    makeDeb({ dirName: 'd-relr', extraFiles: { 'usr/lib/FlowMic/resources/helper': relrPath } }),
    /GLIBC_ABI_DT_RELR/,
    'ELF inside .deb caught by ceiling gate (GLIBC_ABI_DT_RELR)',
  );

  // ── 4. Missing tool refusals ──────────────────────────────────────────────
  const onlyDpkgDir = join(temp, 'only-dpkg');
  mkdirSync(onlyDpkgDir, { recursive: true });
  execFileSync('ln', ['-s', '/usr/bin/dpkg-deb', join(onlyDpkgDir, 'dpkg-deb')]);
  const noObjdump = spawnSync(
    process.execPath,
    [
      join(HERE, 'linux-shipped-bytes-gate.mjs'),
      '--deb', goodDeb,
      '--zip', goodZip,
      '--version', version,
      '--sha', sha,
      '--repo-root', repo,
    ],
    { encoding: 'utf8', env: { ...process.env, PATH: onlyDpkgDir } },
  );
  assert.notEqual(noObjdump.status, 0);
  assert.match(noObjdump.stderr, /missing required tool `objdump`/);
  pass('missing objdump refused naming `objdump`');

  const onlyObjdumpDir = join(temp, 'only-objdump');
  mkdirSync(onlyObjdumpDir, { recursive: true });
  execFileSync('ln', ['-s', '/usr/bin/objdump', join(onlyObjdumpDir, 'objdump')]);
  const noDpkgDeb = spawnSync(
    process.execPath,
    [
      join(HERE, 'linux-shipped-bytes-gate.mjs'),
      '--deb', goodDeb,
      '--zip', goodZip,
      '--version', version,
      '--sha', sha,
      '--repo-root', repo,
    ],
    { encoding: 'utf8', env: { ...process.env, PATH: onlyObjdumpDir } },
  );
  assert.notEqual(noDpkgDeb.status, 0);
  assert.match(noDpkgDeb.stderr, /missing required tool `dpkg-deb`/);
  pass('missing dpkg-deb refused naming `dpkg-deb`');
} finally {
  rmSync(temp, { recursive: true, force: true });
}

console.log(`PASS linux-shipped-bytes-gate.test.mjs (${passed} checks)`);
