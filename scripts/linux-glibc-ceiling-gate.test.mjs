// Drill for the Linux ELF symbol-version ceiling gate (scripts/linux-glibc-ceiling-gate.mjs).
// Uses real captured `objdump -T` / `objdump -p` shapes plus real ELFs compiled
// or present on Linux so the parser, union, ceilings, BLIND controls, and tool
// checks are exercised against actual `objdump` and `dpkg-deb` output.
// Run: node scripts/linux-glibc-ceiling-gate.test.mjs

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GLIBC_CEILING,
  JAMMY_BUILD_COMMAND,
  SYMBOL_CEILINGS,
  checkArtifactDir,
  checkDebFile,
  compareGlibcVersions,
  evaluateLinuxGlibcCeiling,
  parseGlibcVersion,
  parseObjdumpGlibcRequirements,
  parseObjdumpRequirements,
  parseObjdumpVersionReferences,
  readObjdumpRequirements,
  runLinuxGlibcCeilingGate,
} from './linux-glibc-ceiling-gate.mjs';
import { LINUX_PORTABLE_DIR_NAME, packPortable } from './pack-portable.mjs';
import { renderLinuxReadme } from './linux-shipped-bytes-gate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..');

let passed = 0;
let skippedReason = null;
const pass = (label) => {
  passed += 1;
  console.log(`PASS ${label}`);
};

// Real captured `objdump -T` lines from .local/linux-artifacts/0.5.3/.flowmic-desktop-bin + node + sherpa-onnx.node
const OBJDUMP_T_REAL_MAIN = [
  '.local/linux-artifacts/0.5.3/FlowMic-linux-x64/.flowmic-desktop-bin:     file format elf64-x86-64',
  '',
  'DYNAMIC SYMBOL TABLE:',
  '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.34) __libc_start_main',
  '0000000000000000  w   DF *UND*\t0000000000000000 (GLIBC_2.2.5) __cxa_finalize',
  '0000000000000000      DF *UND*\t0000000000000000 (GCC_3.0)    _Unwind_Resume',
  '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.14) memcpy',
  '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.4)  __stack_chk_fail',
  '0000000000000000      DF *UND*\t0000000000000000 (OPENSSL_3.0.0) SSL_CTX_free',
  '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.35) posix_spawn_file_actions_addchdir_np',
].join('\n');

const OBJDUMP_P_REAL_MAIN = [
  '.local/linux-artifacts/0.5.3/FlowMic-linux-x64/.flowmic-desktop-bin:     file format elf64-x86-64',
  '',
  'Dynamic Section:',
  '  NEEDED               libwebkit2gtk-4.1.so.0',
  '  NEEDED               libgcc_s.so.1',
  '  NEEDED               libm.so.6',
  '  NEEDED               libc.so.6',
  '  NEEDED               ld-linux-x86-64.so.2',
  '',
  'Version References:',
  '  required from libgcc_s.so.1:',
  '    0x0b792650 0x00 04 GCC_3.0',
  '    0x09276060 0x00 32 GCC_4.2.0',
  '  required from libc.so.6:',
  '    0x09691a75 0x00 03 GLIBC_2.2.5',
  '    0x0d696914 0x00 19 GLIBC_2.4',
  '    0x069691b4 0x00 02 GLIBC_2.34',
  '  required from ld-linux-x86-64.so.2:',
  '    0x0d696913 0x00 06 GLIBC_2.3',
].join('\n');

// Real captured `objdump -T` shape from /usr/bin/apt (24.04) and sherpa-onnx.node (22.04)
const OBJDUMP_T_REAL_APT_CXX = [
  '/usr/bin/apt:     file format elf64-x86-64',
  '',
  'DYNAMIC SYMBOL TABLE:',
  '0000000000000000      DF *UND*\t0000000000000000 (GCC_3.3.1)  __gcc_personality_v0',
  '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.34) __libc_start_main',
  '0000000000000000      DF *UND*\t0000000000000000 (GLIBCXX_3.4) _Znwm',
  '0000000000000000      DF *UND*\t0000000000000000 (CXXABI_1.3.9) _ZdlPvm',
  '0000000000000000      DF *UND*\t0000000000000000 (GLIBCXX_3.4.32) _ZSt21ios_base_library_initv',
].join('\n');

const OBJDUMP_P_REAL_APT_CXX = [
  'Dynamic Section:',
  '  NEEDED               libstdc++.so.6',
  '  NEEDED               libgcc_s.so.1',
  '  NEEDED               libc.so.6',
  '',
  'Version References:',
  '  required from libstdc++.so.6:',
  '    0x0297f842 0x00 11 GLIBCXX_3.4.32',
  '    0x0bafd179 0x00 08 CXXABI_1.3.9',
  '  required from libc.so.6:',
  '    0x069691b4 0x00 06 GLIBC_2.34',
  '  required from libgcc_s.so.1:',
  '    0x09265f61 0x00 03 GCC_3.3.1',
].join('\n');

// Real captured `objdump -p` / `objdump -T` from -Wl,-z,pack-relative-relocs binary on Ubuntu 24.04
const OBJDUMP_T_REAL_RELR = [
  'DYNAMIC SYMBOL TABLE:',
  '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.34) __libc_start_main',
  '0000000000000000  w   DF *UND*\t0000000000000000 (GLIBC_2.2.5) __cxa_finalize',
].join('\n');

const OBJDUMP_P_REAL_RELR = [
  'Dynamic Section:',
  '  NEEDED               libc.so.6',
  '  RELR                 0x00000000000005c8',
  '',
  'Version References:',
  '  required from libc.so.6:',
  '    0x00fd0e42 0x00 04 GLIBC_ABI_DT_RELR',
  '    0x09691a75 0x00 03 GLIBC_2.2.5',
  '    0x069691b4 0x00 02 GLIBC_2.34',
].join('\n');

// Real captured `objdump -T` / `objdump -p` shape from /bin/ls on Ubuntu 24.04
const OBJDUMP_T_REAL_LS = [
  '/bin/ls:     file format elf64-x86-64',
  '',
  'DYNAMIC SYMBOL TABLE:',
  '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.3)  __ctype_toupper_loc',
  '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.34) __libc_start_main',
  '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.38) __isoc23_strtol',
].join('\n');

const OBJDUMP_P_REAL_LS = [
  'Dynamic Section:',
  '  NEEDED               libc.so.6',
  '',
  'Version References:',
  '  required from libc.so.6:',
  '    0x069691b8 0x00 13 GLIBC_2.38',
  '    0x069691b4 0x00 05 GLIBC_2.34',
].join('\n');

const OBJDUMP_P_STATIC = [
  'static:     file format elf64-x86-64',
  '',
  'Program Header:',
  '    LOAD off    0x0000000000000000 vaddr 0x0000000000400000',
].join('\n');

const OBJDUMP_T_NODE = [
  '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.28) fcntl64',
  '0000000000000000      DF *UND*\t0000000000000000 (GLIBCXX_3.4.21) _ZNSt7__cxx1112basic_stringIcSt11char_traitsIcESaIcEE9_M_assignERKS4_',
  '0000000000000000      DF *UND*\t0000000000000000 (CXXABI_1.3.9) _ZdaPvm',
  '0000000000000000      DF *UND*\t0000000000000000 (GCC_3.4)    __modti3',
].join('\n');

const OBJDUMP_P_NODE = [
  'Dynamic Section:',
  '  NEEDED               libstdc++.so.6',
  '  NEEDED               libgcc_s.so.1',
  '  NEEDED               libc.so.6',
  '',
  'Version References:',
  '  required from libstdc++.so.6:',
  '    0x0297f871 0x00 20 GLIBCXX_3.4.21',
  '    0x0bafd179 0x00 09 CXXABI_1.3.9',
  '  required from libgcc_s.so.1:',
  '    0x0b792654 0x00 39 GCC_3.4',
  '  required from libc.so.6:',
  '    0x06969188 0x00 16 GLIBC_2.28',
].join('\n');

// ── numeric comparison & ceiling constants ──────────────────────────────────
assert.equal(GLIBC_CEILING, '2.35');
assert.deepEqual(SYMBOL_CEILINGS, {
  GLIBC: '2.35',
  GLIBCXX: '3.4.30',
  CXXABI: '1.3.13',
  GCC: '12.0.0',
});
assert.deepEqual(parseGlibcVersion('2.4'), [2, 4, 0]);
assert.deepEqual(parseGlibcVersion('3.4.30'), [3, 4, 30]);
assert.deepEqual(parseGlibcVersion('12.0.0'), [12, 0, 0]);
assert.ok(compareGlibcVersions('2.4', '2.35') < 0);
assert.ok(compareGlibcVersions('3.4.30', '3.4.31') < 0);
assert.ok(compareGlibcVersions('1.3.9', '1.3.13') < 0);
assert.ok(compareGlibcVersions('12.0.0', '12.1.0') < 0);
assert.throws(() => parseGlibcVersion('2.x'), /invalid symbol version/);
pass('symbol ceiling constants and numeric comparisons for GLIBC/GLIBCXX/CXXABI/GCC');

// ── objdump -T + objdump -p parser and union ────────────────────────────────
{
  const parsed = parseObjdumpRequirements({
    objdumpTOutput: OBJDUMP_T_REAL_MAIN,
    objdumpPOutput: OBJDUMP_P_REAL_MAIN,
  });
  assert.deepEqual(parsed.highestByFamily.GLIBC, { version: '2.35', symbol: 'posix_spawn_file_actions_addchdir_np' });
  assert.deepEqual(parsed.highestByFamily.GCC, { version: '4.2.0', symbol: null });
  assert.deepEqual(parsed.needed, ['libwebkit2gtk-4.1.so.0', 'libgcc_s.so.1', 'libm.so.6', 'libc.so.6', 'ld-linux-x86-64.so.2']);
  pass('parseObjdumpRequirements computes the union of objdump -T and objdump -p Version References');
}

{
  // Version definitions (exports) must NOT be misparsed as Version References (requirements).
  const pWithVerdef = [
    'Dynamic Section:',
    '  NEEDED               libc.so.6',
    '',
    'Version definitions:',
    '1 0x01 0x00010000 libfoo.so',
    '  0x069691b9 0x00 02 GLIBC_2.99',
    '',
    'Version References:',
    '  required from libc.so.6:',
    '    0x09691a75 0x00 02 GLIBC_2.2.5',
  ].join('\n');
  const parsed = parseObjdumpVersionReferences(pWithVerdef);
  assert.equal(parsed.highestByFamily.GLIBC.version, '2.2.5');
  pass('parseObjdumpVersionReferences ignores Version definitions and reads only Version References');
}

// ── pure verdict: positive & reverse controls across all 4 families ─────────
{
  const ok = evaluateLinuxGlibcCeiling({
    elfFiles: [
      { label: '.flowmic-desktop-bin', isMain: true, objdumpOutput: OBJDUMP_T_REAL_MAIN, objdumpPOutput: OBJDUMP_P_REAL_MAIN },
      { label: 'node', objdumpOutput: OBJDUMP_T_NODE, objdumpPOutput: OBJDUMP_P_NODE },
      {
        label: 'exact-ceilings.node',
        objdumpOutput: [
          '0000000000000000      DF *UND*\t0000000000000000 (GLIBCXX_3.4.30) _Znwm',
          '0000000000000000      DF *UND*\t0000000000000000 (CXXABI_1.3.13) __cxa_pure_virtual',
          '0000000000000000      DF *UND*\t0000000000000000 (GCC_12.0.0)   __modti3',
          '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.35)   posix_spawn',
        ].join('\n'),
        objdumpPOutput: 'Dynamic Section:\n  NEEDED libc.so.6\n',
      },
      { label: 'static-helper', objdumpPOutput: OBJDUMP_P_STATIC },
    ],
  });
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.readings[3].isStatic, true);
  pass('positive control: GLIBC_2.35 / GLIBCXX_3.4.30 / CXXABI_1.3.13 / GCC_12.0.0 and static ELF pass');
}

{
  // GLIBCXX_3.4.31 refused, GLIBCXX_3.4.30 accepted
  const redCxx = evaluateLinuxGlibcCeiling({
    elfFiles: [{
      label: 'addon.node',
      objdumpOutput: '0000000000000000      DF *UND*\t0000000000000000 (GLIBCXX_3.4.31) _ZSt28__throw_bad_array_new_lengthv\n',
      objdumpPOutput: 'Dynamic Section:\n  NEEDED libstdc++.so.6\n  NEEDED libc.so.6\nVersion References:\n  required from libc.so.6:\n    0x09691a75 0x00 02 GLIBC_2.2.5\n',
    }],
  });
  assert.equal(redCxx.problems.length, 1);
  assert.match(redCxx.problems[0], /GLIBCXX_3\.4\.31/);
  assert.match(redCxx.problems[0], /3\.4\.30/);
  assert.ok(redCxx.problems[0].includes(JAMMY_BUILD_COMMAND));

  const redAbi = evaluateLinuxGlibcCeiling({
    elfFiles: [{
      label: 'addon.node',
      objdumpOutput: '0000000000000000      DF *UND*\t0000000000000000 (CXXABI_1.3.14) __cxa_init_primary_exception\n',
      objdumpPOutput: 'Dynamic Section:\n  NEEDED libc.so.6\nVersion References:\n  required from libc.so.6:\n    0x09691a75 0x00 02 GLIBC_2.2.5\n',
    }],
  });
  assert.equal(redAbi.problems.length, 1);
  assert.match(redAbi.problems[0], /CXXABI_1\.3\.14/);

  const redGcc = evaluateLinuxGlibcCeiling({
    elfFiles: [{
      label: 'addon.node',
      objdumpOutput: '0000000000000000      DF *UND*\t0000000000000000 (GCC_13.0.0) __bfloat16\n',
      objdumpPOutput: 'Dynamic Section:\n  NEEDED libc.so.6\nVersion References:\n  required from libc.so.6:\n    0x09691a75 0x00 02 GLIBC_2.2.5\n',
    }],
  });
  assert.equal(redGcc.problems.length, 1);
  assert.match(redGcc.problems[0], /GCC_13\.0\.0/);
  pass('reverse controls: GLIBCXX_3.4.31, CXXABI_1.3.14, and GCC_13.0.0 refused');
}

{
  // GLIBC_ABI_DT_RELR in objdump -p only (objdump -T shows only GLIBC_2.34)
  const redRelr = evaluateLinuxGlibcCeiling({
    elfFiles: [{
      label: 'helper',
      isMain: true,
      objdumpOutput: OBJDUMP_T_REAL_RELR,
      objdumpPOutput: OBJDUMP_P_REAL_RELR,
    }],
  });
  assert.equal(redRelr.problems.length, 1);
  assert.match(redRelr.problems[0], /GLIBC_ABI_DT_RELR/);
  assert.ok(redRelr.problems[0].includes(JAMMY_BUILD_COMMAND));
  pass('reverse control: non-numeric tag GLIBC_ABI_DT_RELR in objdump -p Version References refused');
}

{
  const redPrivate = evaluateLinuxGlibcCeiling({
    elfFiles: [{
      label: 'flowmic-desktop',
      isMain: true,
      objdumpOutput: '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_PRIVATE) __libc_start_main\n',
    }],
  });
  assert.equal(redPrivate.problems.length, 1);
  assert.match(redPrivate.problems[0], /GLIBC_PRIVATE/);
  pass('reverse control: GLIBC_PRIVATE refused');
}

{
  // BLIND rules for every dynamically linked glibc-family lib, libstdc++.so.6, and libgcc_s.so.1
  for (const glibcLib of ['libc.so.6', 'libm.so.6', 'libdl.so.2', 'libpthread.so.0', 'librt.so.1', 'ld-linux-x86-64.so.2']) {
    const blind = evaluateLinuxGlibcCeiling({
      elfFiles: [
        { label: '.flowmic-desktop-bin', isMain: true, objdumpOutput: OBJDUMP_T_REAL_MAIN, objdumpPOutput: OBJDUMP_P_REAL_MAIN },
        { label: `resources/helper-${glibcLib}`, isMain: false, objdumpOutput: '', objdumpPOutput: `Dynamic Section:\n  NEEDED ${glibcLib}\n` },
      ],
    });
    assert.equal(blind.problems.length, 1);
    assert.match(blind.problems[0], /BLIND/);
    assert.match(blind.problems[0], /GLIBC_/);
    assert.ok(blind.problems[0].includes(JAMMY_BUILD_COMMAND));
  }

  const blindCxx = evaluateLinuxGlibcCeiling({
    elfFiles: [{
      label: 'resources/cxx-helper',
      objdumpOutput: '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.34) __libc_start_main\n',
      objdumpPOutput: 'Dynamic Section:\n  NEEDED libstdc++.so.6\n  NEEDED libc.so.6\n',
    }],
  });
  assert.equal(blindCxx.problems.length, 1);
  assert.match(blindCxx.problems[0], /BLIND.*libstdc\+\+\.so\.6/);

  const okCxxOnly = evaluateLinuxGlibcCeiling({
    elfFiles: [
      {
        label: 'only-glibcxx',
        objdumpOutput: '0000000000000000      DF *UND*\t0000000000000000 (GLIBCXX_3.4) _Znwm\n',
        objdumpPOutput: 'Dynamic Section:\n  NEEDED libstdc++.so.6\n',
      },
      {
        label: 'only-cxxabi',
        objdumpOutput: '0000000000000000      DF *UND*\t0000000000000000 (CXXABI_1.3) __cxa_pure_virtual\n',
        objdumpPOutput: 'Dynamic Section:\n  NEEDED libstdc++.so.6\n',
      },
    ],
  });
  assert.deepEqual(okCxxOnly.problems, []);

  const blindGcc = evaluateLinuxGlibcCeiling({
    elfFiles: [{
      label: 'resources/gcc-helper',
      objdumpOutput: '0000000000000000      DF *UND*\t0000000000000000 (GLIBC_2.34) __libc_start_main\n',
      objdumpPOutput: 'Dynamic Section:\n  NEEDED libgcc_s.so.1\n  NEEDED libc.so.6\n',
    }],
  });
  assert.equal(blindGcc.problems.length, 1);
  assert.match(blindGcc.problems[0], /BLIND.*libgcc_s\.so\.1/);

  const okGcc = evaluateLinuxGlibcCeiling({
    elfFiles: [{
      label: 'ok-gcc',
      objdumpOutput: '0000000000000000      DF *UND*\t0000000000000000 (GCC_3.0) _Unwind_Resume\n',
      objdumpPOutput: 'Dynamic Section:\n  NEEDED libgcc_s.so.1\n',
    }],
  });
  assert.deepEqual(okGcc.problems, []);
  pass('BLIND rules: all 6 glibc libs, libstdc++.so.6, and libgcc_s.so.1 require version tags');
}

// ── tree walking by magic, symlinks, positive control, and real tools ───────
const root = join(REPO_ROOT, '.local');
mkdirSync(root, { recursive: true });
const temp = mkdtempSync(join(root, 'linux-glibc-ceiling-test-'));
try {
  const elfStub = Buffer.from('\x7fELF\x02\x01\x01\x00' + '\x00'.repeat(56));
  const put = (rel, bytes = elfStub) => {
    const p = join(temp, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, bytes);
    return p;
  };

  const tree = join(temp, 'bundle');
  const executable = put('bundle/.flowmic-desktop-bin');
  const launcherPath = put('bundle/flowmic-desktop');
  const node = put('bundle/node');
  const extlessHelper = put('bundle/resources/helper-bin');
  const addonNode = put('bundle/resources/node_modules/sherpa-onnx-linux-x64/sherpa-onnx.node');
  put('bundle/resources/index.js', 'module.exports = {};\n');

  const outputs = new Map([
    [process.execPath, { objdumpOutput: OBJDUMP_T_NODE, objdumpPOutput: OBJDUMP_P_NODE }],
    [executable, { objdumpOutput: OBJDUMP_T_REAL_MAIN, objdumpPOutput: OBJDUMP_P_REAL_MAIN }],
    [launcherPath, { objdumpOutput: OBJDUMP_T_REAL_MAIN, objdumpPOutput: OBJDUMP_P_REAL_MAIN }],
    [node, { objdumpOutput: OBJDUMP_T_NODE, objdumpPOutput: OBJDUMP_P_NODE }],
    [extlessHelper, { objdumpOutput: OBJDUMP_T_REAL_MAIN, objdumpPOutput: OBJDUMP_P_REAL_MAIN }],
    [addonNode, { objdumpOutput: OBJDUMP_T_NODE, objdumpPOutput: OBJDUMP_P_NODE }],
  ]);
  const reader = (p) => parseObjdumpRequirements({
    objdumpTOutput: outputs.get(p)?.objdumpOutput ?? '',
    objdumpPOutput: outputs.get(p)?.objdumpPOutput ?? '',
  });

  if (process.platform === 'linux') {
    // Symlink inside tree pointing outside/inside must not be followed
    symlinkSync('/bin/ls', join(tree, 'resources', 'symlink-to-ls'));
  }

  const logs = [];
  const verdict = runLinuxGlibcCeilingGate({
    treeDir: tree,
    executable,
    launcherPath,
    node,
    readSymbols: reader,
    log: (m) => logs.push(m),
  });
  assert.equal(verdict.readings.length, 5);
  assert.ok(verdict.readings.some((r) => r.label === 'resources/helper-bin'), 'extensionless ELF helper discovered by magic');
  assert.ok(!verdict.readings.some((r) => r.label.includes('symlink-to-ls')), 'symlinks are not followed');
  pass('tree walker finds extensionless ELF by magic and does not follow symlinks');

  // Positive control failure on process.execPath aborts as BLIND BEFORE judging anything, without Jammy rebuild hint
  outputs.set(process.execPath, { objdumpOutput: '', objdumpPOutput: 'Dynamic Section:\n  NEEDED libc.so.6\n' });
  assert.throws(
    () => runLinuxGlibcCeilingGate({ treeDir: tree, executable, launcherPath, node, readSymbols: reader }),
    (err) =>
      /BLIND: positive control scan of running Node binary/.test(err.message) &&
      /cannot check itself on this host's Node \(static, musl, or not an ELF\)/.test(err.message) &&
      !/linux-jammy-build\.sh|build with/i.test(err.message),
  );
  // Musl-like dynamic Node (links libc.musl-x86_64.so.1, no GLIBC_ tags)
  outputs.set(process.execPath, { objdumpOutput: '', objdumpPOutput: 'Dynamic Section:\n  NEEDED libc.musl-x86_64.so.1\n' });
  assert.throws(
    () => runLinuxGlibcCeilingGate({ treeDir: tree, executable, launcherPath, node, readSymbols: reader }),
    (err) =>
      /cannot check itself on this host's Node \(static, musl, or not an ELF\)/.test(err.message) &&
      !/linux-jammy-build\.sh|build with/i.test(err.message),
  );
  outputs.set(process.execPath, { objdumpOutput: OBJDUMP_T_NODE, objdumpPOutput: OBJDUMP_P_NODE });
  pass('ruler control: failed/musl positive control on process.execPath explains host Node limitation without rebuild hint');

  // Extensionless helper requiring GLIBC_2.38 (/bin/ls capture) is refused
  outputs.set(extlessHelper, { objdumpOutput: OBJDUMP_T_REAL_LS, objdumpPOutput: OBJDUMP_P_REAL_LS });
  assert.throws(
    () => runLinuxGlibcCeilingGate({ treeDir: tree, executable, launcherPath, node, readSymbols: reader }),
    /resources\/helper-bin requires GLIBC_2\.38/,
  );
  outputs.set(extlessHelper, { objdumpOutput: OBJDUMP_T_REAL_MAIN, objdumpPOutput: OBJDUMP_P_REAL_MAIN });
  pass('reverse control: extensionless ELF helper with GLIBC_2.38 is caught and refused');

  // Real Linux tools: objdump, dpkg-deb, cc, CLI flags, missing tool handling
  const hasObjdump = process.platform === 'linux' && spawnSync('objdump', ['--version']).status === 0;
  const hasDpkgDeb = process.platform === 'linux' && spawnSync('dpkg-deb', ['--version']).status === 0;
  const hasCc = process.platform === 'linux' && spawnSync('cc', ['--version']).status === 0;

  if (!hasObjdump || !hasDpkgDeb || !hasCc) {
    skippedReason = 'real objdump/dpkg-deb/cc checks require Linux with binutils, dpkg-deb, and cc';
  } else {
    const nonElf = put('not-an-elf.bin', 'hello');
    assert.throws(() => readObjdumpRequirements(nonElf), /not an ELF binary/);

    // Real objdump on process.execPath must read multiple GLIBC_ versions AND C++ versions
    const realNode = readObjdumpRequirements(process.execPath);
    const glibcVersions = new Set(realNode.requirements.filter((r) => r.family === 'GLIBC').map((r) => r.version));
    assert.ok(glibcVersions.has('2.2.5') && glibcVersions.has('2.17') && glibcVersions.has('2.28'),
      `expected multiple GLIBC versions on Node, got ${[...glibcVersions].join(',')}`);
    assert.ok(realNode.highestByFamily.GLIBCXX && realNode.highestByFamily.CXXABI, 'must read GLIBCXX & CXXABI too');
    pass(`real objdump on host Node read ${realNode.requirements.length} requirements (GLIBC_${realNode.highest.version}, GLIBCXX_${realNode.highestByFamily.GLIBCXX.version})`);

    // Real /bin/ls (GLIBC_2.38) and /usr/bin/apt (GLIBCXX_3.4.32) refused by real gate
    const lsV = evaluateLinuxGlibcCeiling({ elfFiles: [{ label: '/bin/ls', isMain: true, ...readObjdumpRequirements('/bin/ls') }] });
    assert.ok(lsV.problems.some((p) => /GLIBC_2\.38/.test(p)));
    const aptV = evaluateLinuxGlibcCeiling({ elfFiles: [{ label: '/usr/bin/apt', isMain: true, ...readObjdumpRequirements('/usr/bin/apt') }] });
    assert.ok(aptV.problems.some((p) => /GLIBCXX_3\.4\.32/.test(p)));
    pass('real objdump refuses /bin/ls (GLIBC_2.38) and /usr/bin/apt (GLIBCXX_3.4.32)');

    // Real cc static ELF passes; cc -Wl,-z,pack-relative-relocs refuses on GLIBC_ABI_DT_RELR
    const cSrc = put('tiny.c', 'int main(void) { return 0; }\n');
    const okBin = join(temp, 'ok-cc');
    const staticBin = join(temp, 'static-cc');
    const relrBin = join(temp, 'relr-cc');
    execFileSync('cc', [cSrc, '-o', okBin]);
    execFileSync('cc', ['-static', cSrc, '-o', staticBin]);
    execFileSync('cc', ['-Wl,-z,pack-relative-relocs', cSrc, '-o', relrBin]);

    const realTree = join(temp, 'real-tree');
    mkdirSync(join(realTree, 'resources'), { recursive: true });
    execFileSync('cp', [okBin, join(realTree, '.flowmic-desktop-bin')]);
    execFileSync('cp', [okBin, join(realTree, 'node')]);
    execFileSync('cp', [staticBin, join(realTree, 'resources', 'static-helper')]);
    const realPass = runLinuxGlibcCeilingGate({
      treeDir: realTree,
      executable: join(realTree, '.flowmic-desktop-bin'),
      node: join(realTree, 'node'),
    });
    assert.ok(realPass.readings.find((r) => r.label === 'resources/static-helper')?.isStatic === true);
    pass('real runLinuxGlibcCeilingGate passes dynamic + static ELFs');

    execFileSync('cp', [relrBin, join(realTree, 'resources', 'relr-helper')]);
    assert.throws(
      () => runLinuxGlibcCeilingGate({ treeDir: realTree, executable: join(realTree, '.flowmic-desktop-bin'), node: join(realTree, 'node') }),
      /GLIBC_ABI_DT_RELR/,
    );
    pass('real objdump -p catches real GLIBC_ABI_DT_RELR helper binary');

    // Missing objdump refused naming `objdump`; empty-stdout fake objdump refused as BLIND
    const emptyPathDir = join(temp, 'no-tools');
    mkdirSync(emptyPathDir, { recursive: true });
    const fakeEnv = (dir) => ({ ...process.env, PATH: dir });
    const resMissing = spawnSync(
      process.execPath,
      [join(HERE, 'linux-glibc-ceiling-gate.mjs'), '--tree', realTree],
      { encoding: 'utf8', env: fakeEnv(emptyPathDir) },
    );
    assert.notEqual(resMissing.status, 0);
    assert.match(resMissing.stderr, /missing required tool `objdump`/);
    pass('CLI reverse control: missing objdump refuses naming `objdump`');

    const fakeObjdumpDir = join(temp, 'fake-objdump-bin');
    mkdirSync(fakeObjdumpDir, { recursive: true });
    writeFileSync(join(fakeObjdumpDir, 'objdump'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(fakeObjdumpDir, 'objdump'), 0o755);
    const resSilent = spawnSync(
      process.execPath,
      [join(HERE, 'linux-glibc-ceiling-gate.mjs'), '--tree', realTree],
      { encoding: 'utf8', env: fakeEnv(fakeObjdumpDir) },
    );
    assert.notEqual(resSilent.status, 0);
    assert.match(resSilent.stderr, /BLIND/);
    assert.match(resSilent.stderr, /cannot check itself on this host's Node \(static, musl, or not an ELF\)/);
    assert.doesNotMatch(resSilent.stderr, /linux-jammy-build\.sh|build with/i);
    pass('CLI reverse control: silent-exit-0 objdump fails positive control without rebuild hint');

    // Real static ELF and non-ELF script as controlPath fail with host-Node message and no rebuild hint
    assert.throws(
      () => runLinuxGlibcCeilingGate({ treeDir: realTree, executable: join(realTree, '.flowmic-desktop-bin'), node: join(realTree, 'node'), controlPath: staticBin }),
      (err) =>
        /cannot check itself on this host's Node \(static, musl, or not an ELF\)/.test(err.message) &&
        !/linux-jammy-build\.sh|build with/i.test(err.message),
    );
    assert.throws(
      () => runLinuxGlibcCeilingGate({ treeDir: realTree, executable: join(realTree, '.flowmic-desktop-bin'), node: join(realTree, 'node'), controlPath: nonElf }),
      (err) =>
        /cannot check itself on this host's Node \(static, musl, or not an ELF\)/.test(err.message) &&
        !/linux-jammy-build\.sh|build with/i.test(err.message),
    );
    pass('positive control refuses static ELF and non-ELF host Node truthfully without rebuild hint');

    // Non-zero objdump exit refused
    writeFileSync(join(fakeObjdumpDir, 'objdump'), '#!/bin/sh\necho boom >&2; exit 42\n');
    chmodSync(join(fakeObjdumpDir, 'objdump'), 0o755);
    const resNonZero = spawnSync(
      process.execPath,
      [join(HERE, 'linux-glibc-ceiling-gate.mjs'), '--tree', realTree],
      { encoding: 'utf8', env: fakeEnv(fakeObjdumpDir) },
    );
    assert.notEqual(resNonZero.status, 0);
    assert.match(resNonZero.stderr, /exit 42/);
    pass('CLI reverse control: non-zero objdump exit refuses');

    // checkDebFile + --deb CLI on real .deb containing too-new binary
    const debRoot = join(temp, 'deb-root');
    mkdirSync(join(debRoot, 'DEBIAN'), { recursive: true });
    mkdirSync(join(debRoot, 'usr', 'bin'), { recursive: true });
    mkdirSync(join(debRoot, 'usr', 'lib', 'FlowMic', 'resources'), { recursive: true });
    writeFileSync(join(debRoot, 'DEBIAN', 'control'), 'Package: flowmic\nVersion: 1.0.0\nArchitecture: amd64\nMaintainer: t\nDescription: t\n');
    execFileSync('cp', [okBin, join(debRoot, 'usr', 'bin', 'flowmic-desktop')]);
    execFileSync('cp', [staticBin, join(debRoot, 'usr', 'lib', 'FlowMic', 'resources', 'node')]);
    const okDeb = join(temp, 'ok.deb');
    execFileSync('dpkg-deb', ['--build', '--nocheck', debRoot, okDeb]);
    const debVerdict = checkDebFile(okDeb);
    assert.equal(debVerdict.readings.length, 2);
    pass('checkDebFile scans real extracted .deb successfully');

    execFileSync('cp', ['/bin/ls', join(debRoot, 'usr', 'bin', 'flowmic-desktop')]);
    const badDeb = join(temp, 'bad.deb');
    execFileSync('dpkg-deb', ['--build', '--nocheck', debRoot, badDeb]);
    const cliBadDeb = spawnSync(
      process.execPath,
      [join(HERE, 'linux-glibc-ceiling-gate.mjs'), '--deb', badDeb],
      { encoding: 'utf8' },
    );
    assert.notEqual(cliBadDeb.status, 0);
    assert.match(cliBadDeb.stderr, /GLIBC_2\.38/);
    pass('CLI --deb refuses a .deb whose inner binary requires GLIBC_2.38');

    // --artifact-dir CLI / checkArtifactDir: checks .deb + .zip (never loose FlowMic-linux-x64/), fails if either missing
    if (spawnSync('/usr/bin/bsdtar', ['--version']).status === 0) {
      const artRepo = join(temp, 'art-repo');
      const artSha = 'c'.repeat(40);
      const artVer = '9.8.7';
      mkdirSync(join(artRepo, '.local'), { recursive: true });
      mkdirSync(join(artRepo, 'apps', 'desktop', 'linux-launcher'), { recursive: true });
      writeFileSync(join(artRepo, 'NOTICE'), 'notice\n');
      const tpl = 'sudo apt install libwebkit2gtk-4.1-0 libjavascriptcoregtk-4.1-0 libsoup-3.0-0 libayatana-appindicator3-1\n{{VERSION}}\n';
      writeFileSync(join(artRepo, 'apps', 'desktop', 'linux-launcher', 'README-LINUX.txt'), tpl);

      const compileArt = (srcText, outPath) => {
        const srcFile = `${outPath}.c`;
        writeFileSync(srcFile, srcText);
        execFileSync('cc', [srcFile, '-o', outPath], { encoding: 'utf8' });
        rmSync(srcFile, { force: true });
        return outPath;
      };
      const artExe = compileArt(
        `#include <stdio.h>\nconst char s[] = "flowmic-build-sha:${artSha}";\nint main(void){puts(s);return 0;}\n`,
        join(temp, 'art-exe'),
      );
      const artLauncher = compileArt(
        '#include <stdio.h>\nconst char s[] = "libwebkit2gtk-4.1.so.0\\0libjavascriptcoregtk-4.1.so.0\\0libsoup-3.0.so.0\\0libayatana-appindicator3.so.1\\0sudo apt install libwebkit2gtk-4.1-0 libjavascriptcoregtk-4.1-0 libsoup-3.0-0 libayatana-appindicator3-1\\0.flowmic-desktop-bin\\0";\nint main(void){puts(s);return 0;}\n',
        join(temp, 'art-launcher'),
      );
      const artNode = compileArt('#include <stdio.h>\nint main(void){puts("v22.22.3");return 0;}\n', join(temp, 'art-node'));
      const artNodeBytes = readFileSync(artNode);
      const artPin = {
        version: 'v22.22.3',
        bytes: artNodeBytes.length,
        sha256: createHash('sha256').update(artNodeBytes).digest('hex'),
      };

      const artDebRoot = join(temp, 'art-deb-root');
      mkdirSync(join(artDebRoot, 'DEBIAN'), { recursive: true });
      mkdirSync(join(artDebRoot, 'usr', 'bin'), { recursive: true });
      mkdirSync(join(artDebRoot, 'usr', 'lib', 'FlowMic', 'resources'), { recursive: true });
      mkdirSync(join(artDebRoot, 'usr', 'share', 'doc', 'flowmic'), { recursive: true });
      writeFileSync(
        join(artDebRoot, 'DEBIAN', 'control'),
        `Package: flowmic\nVersion: ${artVer}\nArchitecture: amd64\nMaintainer: t\nDepends: libwebkit2gtk-4.1-0, libjavascriptcoregtk-4.1-0, libsoup-3.0-0, libayatana-appindicator3-1\nProvides: flow-mic\nConflicts: flow-mic\nReplaces: flow-mic\nDescription: t\n`,
      );
      copyFileSync(artExe, join(artDebRoot, 'usr', 'bin', 'flowmic-desktop'));
      copyFileSync(artNode, join(artDebRoot, 'usr', 'lib', 'FlowMic', 'resources', 'node'));
      writeFileSync(join(artDebRoot, 'usr', 'lib', 'FlowMic', 'resources', 'server.js'), 'srv\n');
      writeFileSync(join(artDebRoot, 'usr', 'lib', 'FlowMic', 'resources', 'package.json'), '{"type":"module"}\n');
      writeFileSync(join(artDebRoot, 'usr', 'share', 'doc', 'flowmic', 'NOTICE'), 'notice\n');

      const artDir = join(temp, 'art-dir');
      mkdirSync(artDir, { recursive: true });
      const artDeb = join(artDir, `FlowMic_${artVer}_amd64.deb`);
      execFileSync('dpkg-deb', ['--root-owner-group', '--nocheck', '-b', artDebRoot, artDeb]);

      const packStage = join(temp, 'art-zip-stage');
      const artBundle = join(packStage, LINUX_PORTABLE_DIR_NAME);
      mkdirSync(join(artBundle, 'resources'), { recursive: true });
      copyFileSync(artLauncher, join(artBundle, 'flowmic-desktop'));
      copyFileSync(artExe, join(artBundle, '.flowmic-desktop-bin'));
      copyFileSync(artNode, join(artBundle, 'node'));
      writeFileSync(join(artBundle, 'NOTICE'), 'notice\n');
      writeFileSync(join(artBundle, 'README-LINUX.txt'), renderLinuxReadme(tpl, artVer));
      writeFileSync(join(artBundle, 'resources', 'server.js'), 'srv\n');
      writeFileSync(join(artBundle, 'resources', 'package.json'), '{"type":"module"}\n');
      const goodZipRes = packPortable({ outDir: packStage, version: artVer, platform: 'linux-x64', dirName: LINUX_PORTABLE_DIR_NAME });

      // Missing .zip refused via CLI (even when clean loose FlowMic-linux-x64/ is present!)
      execFileSync('cp', ['-r', artBundle, join(artDir, LINUX_PORTABLE_DIR_NAME)]);
      const noZipCli = spawnSync(
        process.execPath,
        [join(HERE, 'linux-glibc-ceiling-gate.mjs'), '--artifact-dir', artDir, '--repo-root', artRepo, '--sha', artSha],
        { encoding: 'utf8' },
      );
      assert.notEqual(noZipCli.status, 0);
      assert.match(noZipCli.stderr, /portable \.zip/);
      pass('CLI --artifact-dir refuses when portable .zip is missing');

      // Bad .zip (helper with GLIBC_ABI_DT_RELR) beside clean loose FlowMic-linux-x64/ -> refused (reads .zip, not loose dir)
      const badZipStage = join(temp, 'art-bad-zip-stage');
      mkdirSync(badZipStage, { recursive: true });
      const badArtBundle = join(badZipStage, LINUX_PORTABLE_DIR_NAME);
      execFileSync('cp', ['-r', artBundle, badArtBundle]);
      copyFileSync(relrBin, join(badArtBundle, 'resources', 'relr-helper'));
      const badZipRes = packPortable({ outDir: badZipStage, version: artVer, platform: 'linux-x64', dirName: LINUX_PORTABLE_DIR_NAME });
      const artZipDest = join(artDir, goodZipRes.zipName);
      copyFileSync(badZipRes.zipPath, artZipDest);
      await assert.rejects(
        () => checkArtifactDir(artDir, { repoRoot: artRepo, expectedBuildSha: artSha, pin: artPin }),
        /GLIBC_ABI_DT_RELR/,
      );
      pass('--artifact-dir inspects .zip (not clean decoy FlowMic-linux-x64/) and refuses GLIBC_ABI_DT_RELR');

      // Missing .deb refused via CLI
      rmSync(artDeb);
      copyFileSync(goodZipRes.zipPath, artZipDest);
      const noDebCli = spawnSync(
        process.execPath,
        [join(HERE, 'linux-glibc-ceiling-gate.mjs'), '--artifact-dir', artDir, '--repo-root', artRepo, '--sha', artSha],
        { encoding: 'utf8' },
      );
      assert.notEqual(noDebCli.status, 0);
      assert.match(noDebCli.stderr, /missing|expected exactly one \.deb/);
      pass('CLI --artifact-dir refuses when .deb is missing');

      // Valid .deb + .zip with no loose FlowMic-linux-x64/ passes
      execFileSync('dpkg-deb', ['--root-owner-group', '--nocheck', '-b', artDebRoot, artDeb]);
      rmSync(join(artDir, LINUX_PORTABLE_DIR_NAME), { recursive: true, force: true });
      const artPass = await checkArtifactDir(artDir, { repoRoot: artRepo, expectedBuildSha: artSha, pin: artPin });
      assert.ok(artPass.debSha256 && artPass.zipSha256);
      pass('--artifact-dir passes on valid .deb + .zip without loose FlowMic-linux-x64/');
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}

if (skippedReason) {
  console.log(`SKIP: ${skippedReason}`);
  process.exit(2);
}
console.log(`PASS linux-glibc-ceiling-gate.test.mjs (${passed} checks)`);
