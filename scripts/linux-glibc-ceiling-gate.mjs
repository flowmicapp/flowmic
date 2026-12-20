#!/usr/bin/env node
// Linux ELF symbol-version ceiling gate (Ubuntu 22.04 Jammy baseline).
//
// WHY THIS EXISTS (measured on Ubuntu 24.04 build host, 0.5.3):
//   Before moving builds to an Ubuntu 24.04 (glibc 2.39) host, builds ran on
//   Ubuntu 22.04 (glibc 2.35), so the ceiling held by accident. A binary linked
//   on 24.04 picked up `pidfd_spawnp@GLIBC_2.39` and failed in a stock
//   `ubuntu:22.04` container with:
//     /usr/bin/flowmic-desktop: /lib/x86_64-linux-gnu/libc.so.6:
//       version 'GLIBC_2.39' not found
//
// WHAT IT CHECKS, before any Linux artifact is claimed as output:
//   Walks the whole tree by ELF magic (never following symlinks, never
//   filtering by file extension), reads BOTH `objdump -T` and the "Version
//   References" section of `objdump -p`, and checks the union against Ubuntu
//   22.04 ceilings: GLIBC_ <= 2.35, GLIBCXX_ <= 3.4.30, CXXABI_ <= 1.3.13,
//   GCC_ <= 12.0.0. Any non-numeric tag in those four families (including
//   GLIBC_ABI_DT_RELR and GLIBC_PRIVATE) is refused. Any dynamically linked ELF
//   needing libc.so.6/libm.so.6/libdl.so.2/libpthread.so.0/librt.so.1/ld-linux-x86-64.so.2
//   with zero GLIBC_ tags, libstdc++.so.6 with neither GLIBCXX_ nor CXXABI_,
//   or libgcc_s.so.1 with zero GCC_ tags is refused as BLIND; static ELFs pass.
//   Every gate run starts with a positive control on process.execPath.

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LINUX_PORTABLE_REAL_EXE } from './linux-portable-modes.mjs';
import { elfFilesUnder, isElf } from './linux-runtime-deps-gate.mjs';
import {
  UBUNTU_2204_CXXABI_CEILING,
  UBUNTU_2204_GCC_CEILING,
  UBUNTU_2204_GLIBC_CEILING,
  UBUNTU_2204_GLIBCXX_CEILING,
} from './linux-runtime-libs.mjs';
import {
  isLinuxDebName,
  parseLinuxDebName,
  parsePortableZipName,
} from './pack-portable.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

export const GLIBC_CEILING = UBUNTU_2204_GLIBC_CEILING;
export const SYMBOL_CEILINGS = Object.freeze({
  GLIBC: UBUNTU_2204_GLIBC_CEILING,
  GLIBCXX: UBUNTU_2204_GLIBCXX_CEILING,
  CXXABI: UBUNTU_2204_CXXABI_CEILING,
  GCC: UBUNTU_2204_GCC_CEILING,
});
export const JAMMY_BUILD_COMMAND = 'bash scripts/linux-jammy-build.sh';

const FAMILIES = Object.keys(SYMBOL_CEILINGS);
const GLIBC_NEEDED_LIBS = new Set([
  'libc.so.6',
  'libm.so.6',
  'libdl.so.2',
  'libpthread.so.0',
  'librt.so.1',
  'ld-linux-x86-64.so.2',
]);
const NUMERIC_VERSION_RE = /^\d+\.\d+(?:\.\d+)?$/;
const OBJDUMP_T_TAG_RE = /\((GLIBC|GLIBCXX|CXXABI|GCC)_([^)\s]+)\)\s+(\S+)/;
const OBJDUMP_P_VERREF_RE = /^\s+0x[0-9a-fA-F]+\s+0x[0-9a-fA-F]+\s+\d+\s+(GLIBC|GLIBCXX|CXXABI|GCC)_(\S+)\s*$/;

/** Parse `x.y` or `x.y.z` into `[major, minor, patch]` integers. */
export function parseGlibcVersion(versionStr) {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(versionStr ?? '').trim());
  if (!m) throw new Error(`invalid symbol version ${JSON.stringify(versionStr)}`);
  return [Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : 0];
}

/** Numeric comparison: negative if a < b, 0 if equal, positive if a > b. */
export function compareGlibcVersions(a, b) {
  const pa = Array.isArray(a) ? a : parseGlibcVersion(a);
  const pb = Array.isArray(b) ? b : parseGlibcVersion(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function classifyTag(family, rawVer, symbol, state) {
  if (family === 'GLIBC' && rawVer === 'PRIVATE') {
    state.privateSymbols.push(symbol);
    return;
  }
  const tag = `${family}_${rawVer}`;
  if (!NUMERIC_VERSION_RE.test(rawVer)) {
    state.nonNumericTags.push({ family, tag, symbol });
    return;
  }
  const parsed = parseGlibcVersion(rawVer);
  state.requirements.push({ family, version: rawVer, tag, parsed, symbol });
}

function summarizeRequirements(requirements, privateSymbols, nonNumericTags) {
  const highestByFamily = {};
  for (const r of requirements) {
    const prev = highestByFamily[r.family];
    if (!prev || compareGlibcVersions(r.parsed ?? r.version, prev.parsed ?? prev.version) > 0) {
      highestByFamily[r.family] = { version: r.version, parsed: r.parsed ?? parseGlibcVersion(r.version), symbol: r.symbol ?? null };
    }
  }
  const normalizedHighest = {};
  for (const family of Object.keys(highestByFamily)) {
    normalizedHighest[family] = {
      version: highestByFamily[family].version,
      symbol: highestByFamily[family].symbol,
    };
  }
  return {
    requirements,
    privateSymbols,
    nonNumericTags,
    highestByFamily: normalizedHighest,
    highest: normalizedHighest.GLIBC ?? null,
  };
}

/** Extract dynamic symbol version requirements across all four families from `objdump -T` output. */
export function parseObjdumpGlibcRequirements(output) {
  const state = { requirements: [], privateSymbols: [], nonNumericTags: [] };
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const match = OBJDUMP_T_TAG_RE.exec(line);
    if (!match) continue;
    classifyTag(match[1], match[2], match[3], state);
  }
  return summarizeRequirements(state.requirements, state.privateSymbols, state.nonNumericTags);
}

/** Parse Dynamic Section NEEDED entries and Version References from `objdump -p` output. */
export function parseObjdumpVersionReferences(output) {
  let hasDynamicSection = false;
  const needed = [];
  const state = { requirements: [], privateSymbols: [], nonNumericTags: [] };
  let section = null;
  for (const line of String(output ?? '').split(/\r?\n/)) {
    if (/^\s*Dynamic Section:\s*$/.test(line)) {
      hasDynamicSection = true;
      section = 'dynamic';
      continue;
    }
    if (/^\s*Version References:\s*$/.test(line)) {
      section = 'verref';
      continue;
    }
    if (/^\S/.test(line)) {
      section = null;
      continue;
    }
    if (section === 'dynamic') {
      const m = /^\s+NEEDED\s+(\S+)\s*$/.exec(line);
      if (m) needed.push(m[1]);
    } else if (section === 'verref') {
      const m = OBJDUMP_P_VERREF_RE.exec(line);
      if (m) classifyTag(m[1], m[2], null, state);
    }
  }
  return {
    hasDynamicSection,
    needed,
    ...summarizeRequirements(state.requirements, state.privateSymbols, state.nonNumericTags),
  };
}

/** Union requirements from `objdump -T` and `objdump -p` Version References. */
export function parseObjdumpRequirements({ objdumpTOutput = '', objdumpPOutput = '' } = {}) {
  const hasP = typeof objdumpPOutput === 'string' && objdumpPOutput.length > 0;
  const p = hasP
    ? parseObjdumpVersionReferences(objdumpPOutput)
    : { hasDynamicSection: true, needed: [], requirements: [], privateSymbols: [], nonNumericTags: [] };

  if (hasP && !p.hasDynamicSection) {
    return {
      isStatic: true,
      hasDynamicSection: false,
      needed: [],
      ...summarizeRequirements([], [], []),
    };
  }

  const t = parseObjdumpGlibcRequirements(objdumpTOutput);
  const requirements = [...t.requirements];
  const seenNumeric = new Set(requirements.map((r) => r.tag));
  for (const r of p.requirements) {
    if (!seenNumeric.has(r.tag)) {
      seenNumeric.add(r.tag);
      requirements.push(r);
    }
  }

  const privateSymbols = [...t.privateSymbols];
  if (p.privateSymbols.length > 0 && privateSymbols.length === 0) {
    privateSymbols.push(...p.privateSymbols);
  }

  const nonNumericTags = [...t.nonNumericTags];
  const seenNonNumeric = new Set(nonNumericTags.map((x) => x.tag));
  for (const tagEntry of p.nonNumericTags) {
    if (!seenNonNumeric.has(tagEntry.tag)) {
      seenNonNumeric.add(tagEntry.tag);
      nonNumericTags.push(tagEntry);
    }
  }

  return {
    isStatic: false,
    hasDynamicSection: p.hasDynamicSection,
    needed: p.needed,
    ...summarizeRequirements(requirements, privateSymbols, nonNumericTags),
  };
}

export function assertObjdumpAvailable() {
  const result = spawnSync('objdump', ['--version'], { encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') {
    throw new Error('missing required tool `objdump` (binutils) — cannot verify Linux ELF symbol versions');
  }
  if (result.error || result.status !== 0) {
    throw new Error(
      `required tool \`objdump\` failed (${result.error?.message ?? `exit ${result.status}`}): ` +
        `${(result.stderr || result.stdout || '').trim()}`,
    );
  }
}

function runObjdump(args, filePath) {
  const result = spawnSync('objdump', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      throw new Error('missing required tool `objdump` (binutils) — cannot verify Linux ELF symbol versions');
    }
    throw new Error(`objdump ${args[0]} failed on ${filePath} (${result.error.message})`);
  }
  if (result.status !== 0) {
    throw new Error(
      `objdump ${args[0]} failed on ${filePath} (exit ${result.status}): ` +
        `${(result.stderr || result.stdout || '').trim()}`,
    );
  }
  return result.stdout;
}

/** Run `objdump -p` and `objdump -T` on `filePath` and return the union of requirements. */
export function readObjdumpRequirements(filePath) {
  if (!filePath || !existsSync(filePath) || !statSync(filePath).isFile()) {
    throw new Error(`glibc ceiling gate: ELF file missing at ${filePath}`);
  }
  if (!isElf(filePath)) {
    throw new Error(`glibc ceiling gate: not an ELF binary at ${filePath}`);
  }
  const objdumpPOutput = runObjdump(['-p', filePath], filePath);
  if (!objdumpPOutput.trim()) {
    throw new Error(`BLIND: objdump -p returned empty output on ${filePath} — build with \`${JAMMY_BUILD_COMMAND}\``);
  }
  const p = parseObjdumpVersionReferences(objdumpPOutput);
  if (!p.hasDynamicSection) {
    return parseObjdumpRequirements({ objdumpTOutput: '', objdumpPOutput });
  }
  const objdumpTOutput = runObjdump(['-T', filePath], filePath);
  return parseObjdumpRequirements({ objdumpTOutput, objdumpPOutput });
}

export const readObjdumpGlibcRequirements = readObjdumpRequirements;

/**
 * Pure verdict over scanned ELFs.
 * `elfFiles` = [{ label, isMain?, objdumpOutput?, objdumpPOutput?, needed?, isStatic?, ...parsed }]
 */
export function evaluateLinuxGlibcCeiling({
  elfFiles,
  ceiling = GLIBC_CEILING,
  ceilings = SYMBOL_CEILINGS,
}) {
  const effectiveCeilings = { ...ceilings, GLIBC: ceiling };
  const problems = [];
  const readings = [];

  for (const file of elfFiles) {
    let parsed;
    if (file.objdumpOutput !== undefined || file.objdumpPOutput !== undefined) {
      parsed = parseObjdumpRequirements({
        objdumpTOutput: file.objdumpOutput ?? '',
        objdumpPOutput: file.objdumpPOutput ?? '',
      });
    } else {
      const reqs = (file.requirements ?? []).map((r) => ({
        family: r.family ?? 'GLIBC',
        version: r.version,
        tag: r.tag ?? `${r.family ?? 'GLIBC'}_${r.version}`,
        parsed: r.parsed ?? parseGlibcVersion(r.version),
        symbol: r.symbol ?? null,
      }));
      parsed = {
        isStatic: Boolean(file.isStatic),
        hasDynamicSection: !file.isStatic,
        needed: file.needed ?? [],
        ...summarizeRequirements(reqs, file.privateSymbols ?? [], file.nonNumericTags ?? []),
      };
    }

    const needed = file.needed ?? parsed.needed ?? [];
    const { isStatic, requirements, privateSymbols, nonNumericTags, highestByFamily, highest } = parsed;
    const countFamily = (family) =>
      requirements.filter((r) => r.family === family).length +
      (family === 'GLIBC' ? privateSymbols.length : 0) +
      nonNumericTags.filter((t) => t.family === family).length;
    const glibcCount = countFamily('GLIBC');
    const libstdcxxCount = countFamily('GLIBCXX') + countFamily('CXXABI');
    const gccCount = countFamily('GCC');

    readings.push({
      label: file.label,
      isMain: Boolean(file.isMain),
      isStatic,
      needed,
      highestVersion: highest?.version ?? null,
      exampleSymbol: highest?.symbol ?? null,
      highestByFamily,
      privateSymbols,
      nonNumericTags,
      symbolCount: requirements.length,
    });

    if (isStatic) continue;

    const blindReasons = [];
    const linkedGlibcLibs = needed.filter((lib) => GLIBC_NEEDED_LIBS.has(lib));
    if ((file.isMain || linkedGlibcLibs.length > 0) && glibcCount === 0) {
      const why = [
        ...(file.isMain ? ['main binary'] : []),
        ...(linkedGlibcLibs.length > 0 ? [`links ${linkedGlibcLibs.join(', ')}`] : []),
      ].join('; ');
      blindReasons.push(`(${why}) found no GLIBC_ requirement`);
    }
    if (needed.includes('libstdc++.so.6') && libstdcxxCount === 0) {
      blindReasons.push('(links libstdc++.so.6) found neither GLIBCXX_ nor CXXABI_ requirement');
    }
    if (needed.includes('libgcc_s.so.1') && gccCount === 0) {
      blindReasons.push('(links libgcc_s.so.1) found no GCC_ requirement');
    }
    if (blindReasons.length > 0) {
      problems.push(
        `BLIND: symbol ceiling scan of ${file.label} ${blindReasons.join('; ')} — ` +
          `objdump read nothing or the binary could not be inspected; refusing to pass — build with \`${JAMMY_BUILD_COMMAND}\``,
      );
      continue;
    }

    if (privateSymbols.length > 0) {
      const ex = privateSymbols[0] ? `; example symbol: ${privateSymbols[0]}` : '';
      problems.push(
        `${file.label} requires GLIBC_PRIVATE (exceeds Ubuntu 22.04 ceiling GLIBC_${effectiveCeilings.GLIBC}${ex}) ` +
          `— build with \`${JAMMY_BUILD_COMMAND}\``,
      );
    }

    for (const tagEntry of nonNumericTags) {
      const ex = tagEntry.symbol ? ` (symbol: ${tagEntry.symbol})` : '';
      problems.push(
        `${file.label} requires non-numeric ${tagEntry.family} version tag ${tagEntry.tag}${ex} ` +
          `(unsupported on Ubuntu 22.04 ceiling ${tagEntry.family}_${effectiveCeilings[tagEntry.family]}) ` +
          `— build with \`${JAMMY_BUILD_COMMAND}\``,
      );
    }

    for (const family of FAMILIES) {
      const h = highestByFamily[family];
      if (!h) continue;
      const limit = effectiveCeilings[family];
      if (compareGlibcVersions(h.version, limit) > 0) {
        const ex = h.symbol ? `; example symbol: ${h.symbol}` : '';
        problems.push(
          `${file.label} requires ${family}_${h.version} (exceeds Ubuntu 22.04 ceiling ${family}_${limit}${ex}) ` +
            `— build with \`${JAMMY_BUILD_COMMAND}\``,
        );
      }
    }
  }

  return { problems, readings, ceiling: effectiveCeilings.GLIBC, ceilings: effectiveCeilings };
}

function assertFilePresent(path, label) {
  if (!path || !existsSync(path) || !statSync(path).isFile()) {
    throw new Error(`glibc ceiling gate: ${label} missing at ${path}`);
  }
}

function formatReadingSummary(r) {
  if (r.isStatic) return '(static ELF)';
  const parts = [];
  for (const family of FAMILIES) {
    const h = r.highestByFamily?.[family];
    if (h) parts.push(`${family}_${h.version}${h.symbol ? ` (${h.symbol})` : ''}`);
  }
  for (const t of r.nonNumericTags ?? []) parts.push(t.tag);
  if (r.privateSymbols?.length) parts.push('GLIBC_PRIVATE');
  return parts.length > 0 ? parts.join(', ') : '(no tracked symbol versions)';
}

/**
 * Scan every shipped ELF binary for a Linux artifact set or whole extracted tree
 * and throw if any exceeds Ubuntu 22.04 ceilings or if scanning is BLIND.
 */
export function runLinuxGlibcCeilingGate({
  treeDir = null,
  executable = null,
  launcherPath = null,
  node = null,
  resourcesDir = null,
  ceiling = GLIBC_CEILING,
  ceilings = SYMBOL_CEILINGS,
  controlPath = process.execPath,
  readSymbols = readObjdumpRequirements,
  log = () => {},
}) {
  if (readSymbols === readObjdumpRequirements) assertObjdumpAvailable();

  // Positive control before judging any artifact: prove the reader detects GLIBC_ on Node itself.
  let controlReading;
  try {
    controlReading = readSymbols(controlPath);
  } catch (error) {
    if (/missing required tool `objdump`/.test(error.message)) throw error;
    const detail = error.message.replace(/\s*—\s*build with `[^`]+`$/, '');
    throw new Error(
      `Linux glibc ceiling gate RED (1):\n  - BLIND: positive control failed on host Node (${controlPath}): ` +
        `the gate cannot check itself on this host's Node (static, musl, or not an ELF) [${detail}]`,
    );
  }
  const controlGlibc = (controlReading?.requirements ?? []).filter((r) => r.family === 'GLIBC');
  if (!controlReading || controlReading.isStatic || controlGlibc.length === 0) {
    throw new Error(
      `Linux glibc ceiling gate RED (1):\n  - BLIND: positive control scan of running Node binary (${controlPath}) ` +
        `yielded no GLIBC_ requirement — the gate cannot check itself on this host's Node (static, musl, or not an ELF), ` +
        'refusing before judging anything',
    );
  }

  const targets = [];
  if (treeDir) {
    if (!existsSync(treeDir) || lstatSync(treeDir).isSymbolicLink() || !statSync(treeDir).isDirectory()) {
      throw new Error(`glibc ceiling gate: tree directory missing at ${treeDir}`);
    }
    if (executable !== null) assertFilePresent(executable, 'app binary');
    if (launcherPath !== null) assertFilePresent(launcherPath, 'launcher');
    if (node !== null) assertFilePresent(node, 'bundled node');
    const seen = new Set();
    for (const path of elfFilesUnder(treeDir)) {
      seen.add(resolve(path));
      const relPath = relative(treeDir, path).replace(/\\/g, '/');
      targets.push({
        label: relPath,
        path,
        isMain: executable !== null && resolve(path) === resolve(executable),
      });
    }
    if (executable !== null && !seen.has(resolve(executable))) {
      throw new Error(`glibc ceiling gate: app binary at ${executable} is not an ELF inside ${treeDir}`);
    }
    if (node !== null && !seen.has(resolve(node))) {
      throw new Error(`glibc ceiling gate: bundled node at ${node} is not an ELF inside ${treeDir}`);
    }
    if (launcherPath !== null && !seen.has(resolve(launcherPath))) {
      throw new Error(`glibc ceiling gate: launcher at ${launcherPath} is not an ELF inside ${treeDir}`);
    }
    if (targets.length === 0) {
      throw new Error(
        `Linux glibc ceiling gate RED (1):\n  - BLIND: no ELF binaries found under ${treeDir} — build with \`${JAMMY_BUILD_COMMAND}\``,
      );
    }
  } else {
    assertFilePresent(executable, 'app binary');
    if (launcherPath !== null) assertFilePresent(launcherPath, 'launcher');
    assertFilePresent(node, 'bundled node');
    targets.push({ label: basename(executable), path: executable, isMain: true });
    if (launcherPath !== null) {
      const launcherName = basename(launcherPath);
      const label = launcherName === basename(executable) ? `${launcherName} (launcher)` : launcherName;
      targets.push({ label, path: launcherPath, isMain: false });
    }
    targets.push({ label: 'bundled node', path: node, isMain: false });
    for (const path of elfFilesUnder(resourcesDir)) {
      targets.push({ label: path.slice(resourcesDir.length + 1), path, isMain: false });
    }
  }

  const elfFiles = targets.map((t) => ({
    label: t.label,
    isMain: t.isMain,
    ...readSymbols(t.path),
  }));

  const verdict = evaluateLinuxGlibcCeiling({ elfFiles, ceiling, ceilings });
  for (const r of verdict.readings) {
    log(`symbol ceiling: ${r.label} -> ${formatReadingSummary(r)}`);
  }

  if (verdict.problems.length > 0) {
    throw new Error(
      `Linux glibc ceiling gate RED (${verdict.problems.length}):\n  - ${verdict.problems.join('\n  - ')}`,
    );
  }

  log(
    `symbol ceiling gate green: ${verdict.readings.length} ELF file(s) <= ` +
      `GLIBC_${verdict.ceilings.GLIBC} / GLIBCXX_${verdict.ceilings.GLIBCXX} / ` +
      `CXXABI_${verdict.ceilings.CXXABI} / GCC_${verdict.ceilings.GCC}`,
  );
  return verdict;
}

export function checkDebFile(debPath, log = () => {}) {
  assertFilePresent(debPath, '.deb');
  const scratchRoot = join(REPO_ROOT, '.local');
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, 'linux-glibc-deb-'));
  try {
    const res = spawnSync('dpkg-deb', ['-x', resolve(debPath), scratch], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.error) {
      if (res.error.code === 'ENOENT') {
        throw new Error('missing required tool `dpkg-deb` — cannot extract .deb package for ELF inspection');
      }
      throw new Error(`dpkg-deb -x failed on ${debPath}: ${res.error.message}`);
    }
    if (res.status !== 0) {
      throw new Error(`dpkg-deb -x failed on ${debPath}: ${(res.stderr || res.stdout || '').trim()}`);
    }
    return runLinuxGlibcCeilingGate({
      treeDir: scratch,
      executable: join(scratch, 'usr', 'bin', 'flowmic-desktop'),
      node: join(scratch, 'usr', 'lib', 'FlowMic', 'resources', 'node'),
      log,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const PATH_FLAGS = new Set([
  '--portable-dir',
  '--artifact-dir',
  '--deb',
  '--tree',
  '--executable',
  '--launcher',
  '--node',
  '--resources',
  '--repo-root',
]);
const VALUE_FLAGS = new Set([...PATH_FLAGS, '--sha', '--version']);

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!VALUE_FLAGS.has(flag)) {
      throw new Error(`unknown argument ${JSON.stringify(flag)}`);
    }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    const key = flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    opts[key] = PATH_FLAGS.has(flag) ? resolve(value) : value;
    i += 1;
  }
  return opts;
}

/** Verify `.deb` and portable `.zip` in `--artifact-dir` via `verifyLinuxShippedBytes` (never loose dirs). */
export async function checkArtifactDir(
  artifactDir,
  { repoRoot = REPO_ROOT, expectedBuildSha, version, pin, probeVersion, log = () => {} } = {},
) {
  if (!existsSync(artifactDir) || lstatSync(artifactDir).isSymbolicLink() || !statSync(artifactDir).isDirectory()) {
    throw new Error(`artifact directory missing or not a directory at ${artifactDir}`);
  }
  const names = readdirSync(artifactDir);
  const debMatches = names.filter((n) => isLinuxDebName(n)).sort();
  if (debMatches.length !== 1) {
    throw new Error(
      `expected exactly one .deb matching FlowMic_<version>_amd64.deb in ${artifactDir}, found ${debMatches.length}: ` +
        (debMatches.join(', ') || '(none)'),
    );
  }
  const zipMatches = names.filter((n) => parsePortableZipName(n)?.platform === 'linux-x64').sort();
  if (zipMatches.length !== 1) {
    throw new Error(
      `expected exactly one portable .zip matching FlowMic-<version>-portable-linux-x64.zip in ${artifactDir}, found ${zipMatches.length}: ` +
        (zipMatches.join(', ') || '(none)'),
    );
  }
  const debPath = join(artifactDir, debMatches[0]);
  const zipPath = join(artifactDir, zipMatches[0]);
  const debVersion = parseLinuxDebName(debMatches[0]).version;
  const zipVersion = parsePortableZipName(zipMatches[0]).version;
  if (debVersion !== zipVersion) {
    throw new Error(
      `artifact version mismatch in ${artifactDir}: ${debMatches[0]} (${debVersion}) vs ${zipMatches[0]} (${zipVersion})`,
    );
  }
  const resolvedVersion = version ?? debVersion;
  if (resolvedVersion !== debVersion) {
    throw new Error(`--version ${resolvedVersion} does not match artifacts in ${artifactDir} (${debVersion})`);
  }
  const { currentHead, verifyLinuxShippedBytes } = await import('./linux-shipped-bytes-gate.mjs');
  const buildSha = expectedBuildSha ?? currentHead(repoRoot);
  return verifyLinuxShippedBytes({
    debPath,
    zipPath,
    version: resolvedVersion,
    expectedBuildSha: buildSha,
    repoRoot,
    ...(pin ? { pin } : {}),
    ...(probeVersion ? { probeVersion } : {}),
    log,
  });
}

async function main(argv) {
  const opts = parseCliArgs(argv);
  const log = (message) => console.log(`· ${message}`);

  if (opts.artifactDir) {
    await checkArtifactDir(opts.artifactDir, {
      repoRoot: opts.repoRoot ?? REPO_ROOT,
      expectedBuildSha: opts.sha,
      version: opts.version,
      log,
    });
    return;
  }

  if (opts.tree) {
    runLinuxGlibcCeilingGate({ treeDir: opts.tree, log });
    return;
  }

  if (opts.portableDir) {
    runLinuxGlibcCeilingGate({
      treeDir: opts.portableDir,
      executable: join(opts.portableDir, LINUX_PORTABLE_REAL_EXE),
      launcherPath: join(opts.portableDir, 'flowmic-desktop'),
      node: join(opts.portableDir, 'node'),
      log,
    });
    return;
  }

  if (opts.deb) {
    checkDebFile(opts.deb, log);
    return;
  }

  if (opts.executable && opts.node && opts.resources) {
    runLinuxGlibcCeilingGate({
      executable: opts.executable,
      launcherPath: opts.launcher ?? null,
      node: opts.node,
      resourcesDir: opts.resources,
      log,
    });
    return;
  }

  throw new Error(
    'usage: node scripts/linux-glibc-ceiling-gate.mjs --artifact-dir <dir> [--sha <sha>] [--repo-root <dir>] | --portable-dir <dir> | --deb <file.deb> | --tree <dir>',
  );
}

const thisFile = fileURLToPath(import.meta.url);
const argvEntry = process.argv[1] ? resolve(process.argv[1]) : null;
const sameEntry = (a, b) => {
  const canon = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  return normalize(canon(a)) === normalize(canon(b));
};
if (argvEntry && sameEntry(thisFile, argvEntry)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`GLIBC CEILING GATE FAILED: ${error.message}`);
    process.exit(1);
  });
}
