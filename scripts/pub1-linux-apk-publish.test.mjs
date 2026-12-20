// Drill for card PUB-1 / PUB-1b: Linux release APK checks/staging wired from
// scripts/publish.mjs into scripts/publish-apk-gates.mjs, and unified
// cross-platform aapt/aapt2 location in scripts/publish-apk-gates.mjs and
// scripts/serve-apk.mjs.
//
// SAFETY: never imports and never spawns scripts/publish.mjs (which is a plain
// top-level script). Reads publish.mjs as TEXT only and imports the shared
// stageAndroidApk() helper from scripts/publish-apk-gates.mjs.
//
// Run: `node scripts/pub1-linux-apk-publish.test.mjs`
// Also: `node --test scripts/pub1-linux-apk-publish.test.mjs`

import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { stripJsComments } from '../verify/lint/_util.mjs';
import {
  APK_DISCLOSURE_CONTROL_UTF16LE,
  APK_DISCLOSURE_CONTROL_UTF8,
  APK_DISCLOSURE_NEW_MARKERS,
} from './apk-disclosure-copy-marker.mjs';
import {
  APK_CONTROL_MARKER,
  APK_SELF_UPDATE_MARKER,
} from './apk-self-update-marker.mjs';
import { STAMP_PREFIX } from './build-stamp/artifact-sha-gate.mjs';
import * as apkGates from './publish-apk-gates.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLISH_PATH = join(ROOT, 'scripts', 'publish.mjs');
const GATES_PATH = join(ROOT, 'scripts', 'publish-apk-gates.mjs');
const SERVE_APK_PATH = join(ROOT, 'scripts', 'serve-apk.mjs');

function codeLinesOnly(src) {
  return stripJsComments(src)
    .split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n');
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'flowmic-pub1-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function withSdkEnv(envOverrides, fn) {
  const keys = ['ANDROID_HOME', 'ANDROID_SDK_ROOT', 'LOCALAPPDATA'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) {
      if (envOverrides[k] === undefined) delete process.env[k];
      else process.env[k] = envOverrides[k];
    }
    return fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

function recorder() {
  const fails = [];
  const oks = [];
  return { fails, oks, fail: (m) => fails.push(m), ok: (m) => oks.push(m) };
}

function captureConsoleLog(fn) {
  const logs = [];
  const orig = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    return { result: fn(), logs };
  } finally {
    console.log = orig;
  }
}

function makeFixtureApkBytes({
  sha,
  includeSelfUpdate = true,
  includeDisclosure = true,
} = {}) {
  const parts = [Buffer.from('PK\x03\x04fixture-apk-header\x00')];
  for (let i = 0; i < 3; i += 1) {
    parts.push(Buffer.from(`\x00abi-${i}\x00`));
    parts.push(Buffer.from(APK_CONTROL_MARKER, 'utf8'));
    parts.push(Buffer.from('\x00'));
    if (includeSelfUpdate) parts.push(Buffer.from(APK_SELF_UPDATE_MARKER, 'utf8'));
    for (const s of APK_DISCLOSURE_CONTROL_UTF16LE) parts.push(Buffer.from(s, 'utf16le'));
    for (const s of APK_DISCLOSURE_CONTROL_UTF8) parts.push(Buffer.from(s, 'utf8'));
    if (includeDisclosure) {
      for (const s of APK_DISCLOSURE_NEW_MARKERS) parts.push(Buffer.from(s, 'utf16le'));
    }
    parts.push(Buffer.from(`${STAMP_PREFIX}${sha}\x00`));
  }
  return Buffer.concat(parts);
}

function writePosixAaptShim(sdkRoot, versionDir, { versionName, targetSdk = '36', minSdk = '24' }) {
  const binDir = join(sdkRoot, 'build-tools', versionDir);
  mkdirSync(binDir, { recursive: true });
  const aaptPath = join(binDir, 'aapt');
  const script = [
    '#!/bin/sh',
    `printf "package: name='app.flowmic.android' versionCode='50001' versionName='${versionName}' platformBuildVersionName='16' platformBuildVersionCode='36' compileSdkVersion='36' compileSdkVersionCodename='16'\\n"`,
    `printf "sdkVersion:'${minSdk}'\\n"`,
    `printf "targetSdkVersion:'${targetSdk}'\\n"`,
    '',
  ].join('\n');
  writeFileSync(aaptPath, script, 'utf8');
  chmodSync(aaptPath, 0o755);
  return aaptPath;
}

/** Extract the `{ ... }` block starting at the `{` at or after `fromIdx`,
 *  skipping quoted strings and tracking `${...}` inside template literals. */
function extractBraceBlock(src, fromIdx) {
  const open = src.indexOf('{', fromIdx);
  assert.notEqual(open, -1, 'expected opening brace');
  let depth = 0;
  let mode = 'code'; // 'code' | 'sq' | 'dq' | 'tpl'
  const tplStack = [];
  for (let i = open; i < src.length; i += 1) {
    const c = src[i];
    if (mode === 'sq') {
      if (c === '\\') { i += 1; continue; }
      if (c === "'") mode = 'code';
      continue;
    }
    if (mode === 'dq') {
      if (c === '\\') { i += 1; continue; }
      if (c === '"') mode = 'code';
      continue;
    }
    if (mode === 'tpl') {
      if (c === '\\') { i += 1; continue; }
      if (c === '`') { mode = 'code'; continue; }
      if (c === '$' && src[i + 1] === '{') {
        tplStack.push(depth);
        depth += 1;
        mode = 'code';
        i += 1;
      }
      continue;
    }
    if (c === "'") { mode = 'sq'; continue; }
    if (c === '"') { mode = 'dq'; continue; }
    if (c === '`') { mode = 'tpl'; continue; }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return { start: open, end: i + 1, body: src.slice(open + 1, i) };
      if (tplStack.length > 0 && tplStack[tplStack.length - 1] === depth) {
        tplStack.pop();
        mode = 'tpl';
      }
    }
  }
  assert.fail('unclosed brace block');
}

function extractFunctionBody(src, fnSignatureRe) {
  const m = fnSignatureRe.exec(src);
  assert.ok(m, `expected function matching ${fnSignatureRe}`);
  return extractBraceBlock(src, m.index + m[0].length - 1);
}

// ── 1. unified aapt / aapt2 locator ──────────────────────────────────────────

test('locator finds extensionless aapt (and prefers highest build-tools version)', () => {
  assert.equal(typeof apkGates.findAapt, 'function', 'publish-apk-gates.mjs must export findAapt');
  withTempDir((sdk) => {
    mkdirSync(join(sdk, 'build-tools', '35.0.0'), { recursive: true });
    mkdirSync(join(sdk, 'build-tools', '36.0.0'), { recursive: true });
    const aapt35 = join(sdk, 'build-tools', '35.0.0', 'aapt');
    const aapt36 = join(sdk, 'build-tools', '36.0.0', 'aapt');
    writeFileSync(aapt35, '');
    writeFileSync(aapt36, '');

    assert.equal(
      apkGates.findAapt({ env: { ANDROID_HOME: sdk }, platform: 'linux' }),
      aapt36,
    );
    const viaGates = withSdkEnv({ ANDROID_HOME: sdk }, () => apkGates.findAaptForGates());
    assert.equal(viaGates, aapt36, 'findAaptForGates must also locate extensionless aapt');
  });
});

test('locator finds extensionless aapt2 when aapt is absent, and still finds aapt.exe', () => {
  assert.equal(typeof apkGates.findAapt, 'function', 'publish-apk-gates.mjs must export findAapt');
  withTempDir((dir) => {
    const sdkNoExt = join(dir, 'sdk-aapt2');
    mkdirSync(join(sdkNoExt, 'build-tools', '36.0.0'), { recursive: true });
    const aapt2 = join(sdkNoExt, 'build-tools', '36.0.0', 'aapt2');
    writeFileSync(aapt2, '');
    assert.equal(
      apkGates.findAapt({ env: { ANDROID_HOME: sdkNoExt }, platform: 'linux' }),
      aapt2,
    );

    const sdkExe = join(dir, 'sdk-exe');
    mkdirSync(join(sdkExe, 'build-tools', '36.0.0'), { recursive: true });
    const aaptExe = join(sdkExe, 'build-tools', '36.0.0', 'aapt.exe');
    writeFileSync(aaptExe, '');
    assert.equal(
      apkGates.findAapt({ env: { ANDROID_HOME: sdkExe }, platform: 'win32' }),
      aaptExe,
    );
    assert.equal(
      apkGates.findAapt({ env: { ANDROID_HOME: sdkExe }, platform: 'linux' }),
      aaptExe,
    );
  });
});

test('serve-apk.mjs uses the shared findAapt locator instead of its own copy', () => {
  const serveCode = codeLinesOnly(readFileSync(SERVE_APK_PATH, 'utf8'));
  assert.match(
    serveCode,
    /import\s*\{[^}]*\bfindAapt\b[^}]*\}\s*from\s*'\.\/publish-apk-gates\.mjs'/,
    'serve-apk.mjs must import findAapt from ./publish-apk-gates.mjs',
  );
  assert.equal(
    /function\s+findAapt\s*\(/.test(serveCode),
    false,
    'serve-apk.mjs must not define a second copy of findAapt()',
  );
});

test('missing-aapt refusal on Linux does not falsely claim %LOCALAPPDATA% was checked', () => {
  if (process.platform === 'win32') return;
  withTempDir((emptySdk) => {
    withSdkEnv({ ANDROID_HOME: emptySdk }, () => {
      const rec = recorder();
      const v = apkGates.verifyApkVersion('/tmp/app-direct-release.apk', '0.5.1', rec.fail, rec.ok);
      assert.equal(v, null);
      assert.equal(rec.fails.length, 1);
      assert.equal(/%LOCALAPPDATA%/.test(rec.fails[0]), false, rec.fails[0]);
      assert.match(rec.fails[0], /\$ANDROID_HOME/);

      const sdkMsg = apkGates.targetSdkRefusalMessage('app-direct-release.apk', {
        verdict: 'blind-no-tool',
        reported: null,
        pinned: null,
        minSdk: null,
        pinVerdict: 'literal',
        detail: null,
      });
      assert.equal(/%LOCALAPPDATA%/.test(sdkMsg), false, sdkMsg);
    });
  });
});

// ── 2. publish.mjs stays a plain top-level script and wires both branches ────

test('publish.mjs stays a plain top-level script without main() wrapper, export, or guard', () => {
  const raw = readFileSync(PUBLISH_PATH, 'utf8');
  const lineCount = raw.split('\n').length;
  assert.ok(lineCount <= 800, `scripts/publish.mjs has ${lineCount} lines, must stay <= 800`);

  const code = codeLinesOnly(raw);
  assert.equal(/^\s*export\b/m.test(code), false, 'scripts/publish.mjs must not export anything');
  assert.equal(
    /\basync\s+function\s+main\s*\(|\bfunction\s+main\s*\(/.test(code),
    false,
    'scripts/publish.mjs must not wrap its body in main()',
  );
  assert.equal(
    /process\.argv\[1\]|realpathSync/.test(code),
    false,
    'scripts/publish.mjs must not carry a main-module guard',
  );
});

test('both platform branches in publish.mjs call the single shared stageAndroidApk in publish-apk-gates.mjs', () => {
  const publishRaw = readFileSync(PUBLISH_PATH, 'utf8');
  const gatesRaw = readFileSync(GATES_PATH, 'utf8');
  const gatesLineCount = gatesRaw.split('\n').length;
  assert.ok(
    gatesLineCount <= 800,
    `scripts/publish-apk-gates.mjs has ${gatesLineCount} lines, must stay <= 800`,
  );

  const publishCode = codeLinesOnly(publishRaw);
  const gatesCode = codeLinesOnly(gatesRaw);

  assert.match(
    publishCode,
    /import\s*\{[^}]*\bstageAndroidApk\b[^}]*\}\s*from\s*'\.\/publish-apk-gates\.mjs'/s,
    'publish.mjs must import stageAndroidApk from ./publish-apk-gates.mjs',
  );

  const ifToken = "if (process.platform === 'linux')";
  const ifIdx = publishCode.indexOf(ifToken);
  assert.notEqual(ifIdx, -1, 'expected Linux branch in scripts/publish.mjs');
  const linuxBlock = extractBraceBlock(publishCode, ifIdx);
  const afterLinux = publishCode.slice(linuxBlock.end);
  const elseMatch = /^\s*else\s*\{/.exec(afterLinux);
  assert.ok(elseMatch, 'expected else branch immediately after Linux branch');
  const elseBlock = extractBraceBlock(publishCode, linuxBlock.end);

  assert.match(
    linuxBlock.body,
    /\bstageAndroidApk\s*\(/,
    'Linux branch must call stageAndroidApk()',
  );
  assert.match(
    linuxBlock.body,
    /if\s*\(\s*failed\s*\)\s*\{[\s\S]*publish FAILED[\s\S]*process\.exit\(1\)/,
    'Linux branch must exit non-zero with "publish FAILED" when any APK check fails',
  );
  assert.match(
    elseBlock.body,
    /\bstageAndroidApk\s*\(/,
    'non-Linux branch must call stageAndroidApk()',
  );

  // gated sha is resolved once before branching and reused by both branches.
  const preBranch = publishCode.slice(0, ifIdx);
  assert.match(
    preBranch,
    /\bconst\s+gated\s*=\s*resolveGatedSha\s*\(/,
    'resolveGatedSha must be resolved once before the Linux/other branch',
  );
  assert.equal(
    linuxBlock.body.includes('resolveGatedSha') || elseBlock.body.includes('resolveGatedSha'),
    false,
    'branches must reuse the single resolved gated commit instead of re-resolving',
  );

  // The five checks + staging live once inside stageAndroidApk in publish-apk-gates.mjs.
  assert.equal(
    (gatesCode.match(/export\s+function\s+stageAndroidApk\s*\(/g) || []).length,
    1,
    'stageAndroidApk must be defined once in publish-apk-gates.mjs',
  );
  const fnBlock = extractFunctionBody(
    gatesCode,
    /export\s+function\s+stageAndroidApk\s*\([\s\S]*?\)\s*\{/,
  );
  assert.equal(
    fnBlock.body.includes('resolveGatedSha'),
    false,
    'stageAndroidApk must not resolve gated by itself',
  );
  for (const gateCall of [
    'verifyApkVersion(',
    'verifyApkCarriesSelfUpdate(',
    'verifyApkDisclosureCopy(',
    'verifyApkTargetSdk(',
    'controlMarker: APK_CONTROL_MARKER',
  ]) {
    assert.equal(
      publishCode.includes(gateCall),
      false,
      `publish.mjs must not duplicate ${gateCall}`,
    );
    assert.ok(fnBlock.body.includes(gateCall), `${gateCall} must live inside stageAndroidApk`);
  }
});

// ── 3. runtime fixture tests through the shared function ─────────────────────

test(
  'shared function stages a valid APK with .sha256 sidecar and refuses an invalid one',
  { skip: process.platform === 'win32' ? 'fixture aapt shell shim requires POSIX exec' : false },
  () => {
    assert.equal(typeof apkGates.stageAndroidApk, 'function');
    withTempDir((tmp) => {
      const version = '9.8.7';
      const sha = '4b68c9919edf015bb42f1aab0b3dc8450b4ed68d';
      const sdk = join(tmp, 'sdk');
      writePosixAaptShim(sdk, '36.0.0', { versionName: version, targetSdk: '36', minSdk: '24' });

      const repo = join(tmp, 'repo');
      const apkDir = join(repo, 'apps', 'mobile', 'build', 'app', 'outputs', 'flutter-apk');
      mkdirSync(apkDir, { recursive: true });
      const apkPath = join(apkDir, 'app-direct-release.apk');
      const goodBytes = makeFixtureApkBytes({ sha, includeSelfUpdate: true, includeDisclosure: true });
      writeFileSync(apkPath, goodBytes);

      const outPass = join(tmp, 'out-pass');
      const recPass = recorder();
      const { result: passed } = captureConsoleLog(() =>
        withSdkEnv({ ANDROID_HOME: sdk }, () =>
          apkGates.stageAndroidApk({
            root: repo,
            outDir: outPass,
            version,
            gated: { sha },
            fail: recPass.fail,
            ok: recPass.ok,
          }),
        ),
      );
      assert.equal(passed, true, `expected pass, got fails: ${recPass.fails.join('; ')}`);
      assert.deepEqual(recPass.fails, []);
      assert.equal(recPass.oks.length, 6, 'expected 5 check ✓ lines + 1 staged ✓ line');

      const stagedApk = join(outPass, `FlowMic-${version}-release.apk`);
      const stagedSidecar = `${stagedApk}.sha256`;
      assert.equal(existsSync(stagedApk), true, 'APK must be staged');
      assert.equal(existsSync(stagedSidecar), true, '.sha256 sidecar must be staged');
      assert.equal(readFileSync(stagedApk).equals(goodBytes), true);
      const expectedHash = createHash('sha256').update(goodBytes).digest('hex');
      assert.equal(readFileSync(stagedSidecar, 'utf8'), `${expectedHash}  FlowMic-${version}-release.apk\n`);

      // Failing APK: missing self-update marker -> refused, nothing staged.
      const badBytes = makeFixtureApkBytes({ sha, includeSelfUpdate: false, includeDisclosure: true });
      writeFileSync(apkPath, badBytes);
      const outBadUpdate = join(tmp, 'out-bad-update');
      const recBadUpdate = recorder();
      const { result: failedUpdate } = captureConsoleLog(() =>
        withSdkEnv({ ANDROID_HOME: sdk }, () =>
          apkGates.stageAndroidApk({
            root: repo,
            outDir: outBadUpdate,
            version,
            gated: { sha },
            fail: recBadUpdate.fail,
            ok: recBadUpdate.ok,
          }),
        ),
      );
      assert.equal(failedUpdate, false);
      assert.ok(recBadUpdate.fails.some((m) => m.includes(APK_SELF_UPDATE_MARKER)));
      assert.equal(existsSync(join(outBadUpdate, `FlowMic-${version}-release.apk`)), false);

      // Failing APK: provenance sha mismatch -> refused, nothing staged.
      writeFileSync(apkPath, goodBytes);
      const outBadSha = join(tmp, 'out-bad-sha');
      const recBadSha = recorder();
      const { result: failedSha } = captureConsoleLog(() =>
        withSdkEnv({ ANDROID_HOME: sdk }, () =>
          apkGates.stageAndroidApk({
            root: repo,
            outDir: outBadSha,
            version,
            gated: { sha: '0'.repeat(40) },
            fail: recBadSha.fail,
            ok: recBadSha.ok,
          }),
        ),
      );
      assert.equal(failedSha, false);
      assert.ok(recBadSha.fails.some((m) => m.includes('DIFFERENT commit')));
      assert.equal(existsSync(join(outBadSha, `FlowMic-${version}-release.apk`)), false);

      // Missing reference sha (`{ sha: null }` from resolveGatedSha) -> refused via fail(), nothing staged.
      const outNullSha = join(tmp, 'out-null-sha');
      const recNullSha = recorder();
      const { result: failedNullSha } = captureConsoleLog(() =>
        withSdkEnv({ ANDROID_HOME: sdk }, () =>
          apkGates.stageAndroidApk({
            root: repo,
            outDir: outNullSha,
            version,
            gated: { sha: null },
            fail: recNullSha.fail,
            ok: recNullSha.ok,
          }),
        ),
      );
      assert.equal(failedNullSha, false);
      assert.ok(recNullSha.fails.some((m) => m.includes('FAILED gate')));
      assert.equal(existsSync(join(outNullSha, `FlowMic-${version}-release.apk`)), false);

      // Failing APK: version mismatch -> refused, nothing staged.
      const outBadVer = join(tmp, 'out-bad-ver');
      const recBadVer = recorder();
      const { result: failedVer } = captureConsoleLog(() =>
        withSdkEnv({ ANDROID_HOME: sdk }, () =>
          apkGates.stageAndroidApk({
            root: repo,
            outDir: outBadVer,
            version: '0.0.1',
            gated: { sha },
            fail: recBadVer.fail,
            ok: recBadVer.ok,
          }),
        ),
      );
      assert.equal(failedVer, false);
      assert.ok(recBadVer.fails.some((m) => m.includes("versionName='9.8.7'")));
      assert.equal(existsSync(join(outBadVer, 'FlowMic-0.0.1-release.apk')), false);
    });
  },
);

test('shared function refuses when aapt is missing and skips cleanly when no APK is on disk', () => {
  withTempDir((tmp) => {
    const emptySdk = join(tmp, 'empty-sdk');
    mkdirSync(emptySdk, { recursive: true });
    const repo = join(tmp, 'repo');
    const apkDir = join(repo, 'apps', 'mobile', 'build', 'app', 'outputs', 'flutter-apk');
    mkdirSync(apkDir, { recursive: true });
    const sha = '4b68c9919edf015bb42f1aab0b3dc8450b4ed68d';
    const apkPath = join(apkDir, 'app-direct-release.apk');
    writeFileSync(apkPath, makeFixtureApkBytes({ sha }));

    const outMissingAapt = join(tmp, 'out-no-aapt');
    const rec = recorder();
    const { result: res } = captureConsoleLog(() =>
      withSdkEnv({ ANDROID_HOME: emptySdk }, () =>
        apkGates.stageAndroidApk({
          root: repo,
          outDir: outMissingAapt,
          version: '9.8.7',
          gated: { sha },
          fail: rec.fail,
          ok: rec.ok,
        }),
      ),
    );
    assert.equal(res, false);
    assert.ok(rec.fails.some((m) => m.includes('no aapt/aapt2 found')));
    assert.equal(existsSync(outMissingAapt), false);

    // No APK on disk -> prints skipped line, returns true, stages nothing.
    rmSync(apkPath);
    const outNoApk = join(tmp, 'out-no-apk');
    const recSkip = recorder();
    const { result: skipRes, logs } = captureConsoleLog(() =>
      apkGates.stageAndroidApk({
        root: repo,
        outDir: outNoApk,
        version: '9.8.7',
        gated: { sha },
        fail: recSkip.fail,
        ok: recSkip.ok,
      }),
    );
    assert.equal(skipRes, true);
    assert.deepEqual(recSkip.fails, []);
    assert.deepEqual(recSkip.oks, []);
    assert.ok(logs.some((l) => l.includes('no APK found — skipped')));
    assert.equal(existsSync(outNoApk) ? readdirSync(outNoApk).length : 0, 0);
  });
});

test('shared function throws when gated is missing rather than silently resolving it', () => {
  withTempDir((tmp) => {
    const repo = join(tmp, 'repo');
    const outDir = join(tmp, 'out');
    const rec = recorder();

    // Without an APK on disk, forgetting `gated` must still throw immediately.
    assert.throws(
      () => apkGates.stageAndroidApk({ root: repo, outDir, version: '9.8.7', fail: rec.fail, ok: rec.ok }),
      /gated/,
    );
    assert.throws(
      () => apkGates.stageAndroidApk({ root: repo, outDir, version: '9.8.7', gated: undefined, fail: rec.fail, ok: rec.ok }),
      /gated/,
    );
    assert.throws(
      () => apkGates.stageAndroidApk({ root: repo, outDir, version: '9.8.7', gated: null, fail: rec.fail, ok: rec.ok }),
      /gated/,
    );
    assert.throws(
      () => apkGates.stageAndroidApk({ root: repo, outDir, version: '9.8.7', gated: {}, fail: rec.fail, ok: rec.ok }),
      /gated/,
    );

    // With an APK on disk, forgetting `gated` also throws and never stages.
    const apkDir = join(repo, 'apps', 'mobile', 'build', 'app', 'outputs', 'flutter-apk');
    mkdirSync(apkDir, { recursive: true });
    writeFileSync(join(apkDir, 'app-direct-release.apk'), makeFixtureApkBytes({ sha: 'a'.repeat(40) }));
    assert.throws(
      () => apkGates.stageAndroidApk({ root: repo, outDir, version: '9.8.7', fail: rec.fail, ok: rec.ok }),
      /gated/,
    );
    assert.equal(existsSync(outDir), false);
  });
});
