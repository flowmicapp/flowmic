// Card IT-19 — Authenticode signing for the Windows artifacts: the ONE place
// that knows which certificate we sign with, where signtool lives, how to ask
// "is the private key reachable right now", and how to read signtool's verdict.
//
// Two callers share it, deliberately:
//   · scripts/sign-windows.mjs            — the command Tauri's build hooks run
//                                           (apps/desktop/src-tauri/tauri.windows.conf.json);
//   · scripts/windows-signature-gate.mjs  — the publish-side gate that refuses
//                                           an unsigned / untimestamped artifact.
// One answer to "what does a valid signature look like", asked twice, rather
// than a signer and a checker that each carry their own idea of it.
//
// ── facts this file rests on [measured 2026-10-26, dev-pc-a] ─────────
//
//   · The certificate is a Certum individual code-signing certificate in
//     CurrentUser\My, issuer "Certum Code Signing 2021 CA", chaining to
//     "Certum Trusted Network CA" (in the Windows root store). Its private key
//     is non-exportable and lives in "SimplySign KSP", which only answers while
//     SimplySign Desktop (SimplySignDesktop.exe) is running and logged in.
//   · `signtool verify /pa` EXITS 0 FOR AN UNTIMESTAMPED SIGNATURE. Measured on
//     a scratch DLL signed without /tr: "File is not timestamped." followed by
//     "Successfully verified", exit 0. So the exit code answers "is the
//     signature valid today" and NOT "will it still be valid after the
//     certificate expires" — the timestamp has to be read from the text.
//     (node.exe from the official Node build shows why that matters: its
//     OpenJS Foundation leaf expired on 2026-05-16, and it verifies only
//     because it carries a Microsoft RFC 3161 timestamp from before that.)
//   · The leaf's subject is a CJK personal name and reaches us as an empty
//     "Issued to:" line through signtool's console code page, so the signer is
//     identified by its SHA1 thumbprint, never by name.
//   · One timestamped signature against http://time.certum.pl took ~5 s.
//   · [measured 2026-10-27, dev-pc-a] The store entry OUTLIVES the login
//     session. With SimplySign Desktop running (its window open, autostarted
//     the day before) but its session expired, the certificate was still in
//     CurrentUser\My with HasPrivateKey = True and a key-provider entry naming
//     "SimplySign CSP" (CAPI, PROV_RSA_FULL) — so a metadata-only preflight said
//     "signer ready" while every signtool sign failed with "No certificates were
//     found that met all the given criteria", ~4 minutes into the build.
//     Opening the key itself is what tells the two apart: CryptAcquireContext
//     on that container and NCryptOpenKey through CNG, both with the silent
//     flag, each blocked ~60 s and then returned 0x80090001 (NTE_BAD_UID);
//     CryptAcquireCertificatePrivateKey (what privateKeyState() calls) did not
//     answer within 180 s. No extra window appeared while they waited. The
//     same probe opened a local software key (an expired localhost cert) in
//     7 ms, ~0.35 s wall including PowerShell start-up and Add-Type.
//
// No secret lives here: a thumbprint is printed by every `signtool verify /v`
// of every file we sign.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { refuseDirectRun } from './module-entrypoint-guard.mjs';

refuseDirectRun(import.meta.url, 'node scripts/sign-windows.mjs <file>... | --resources <dir> | --check');

/** The signing identity and timestamp authorities. Change it here and nowhere
 *  else; the env overrides exist for the negative-path proof (point the
 *  thumbprint at one that is not installed) and for a future certificate
 *  renewal tried before it is committed. */
export const WINDOWS_SIGNING = Object.freeze({
  thumbprint: 'F90EBF76A64D423F6CBFEC4AC020D7FC78224879',
  issuer: 'Certum Code Signing 2021 CA',
  keyHostProcess: 'SimplySignDesktop.exe',
  keyHostName: 'SimplySign Desktop',
  // Certum's own RFC 3161 authority first; the others are public RFC 3161
  // authorities used only when Certum's does not answer. A timestamp from any
  // of them is as good as Certum's for Authenticode — the TSA is independent of
  // the code-signing CA. What is never acceptable is no timestamp at all.
  timestampUrls: Object.freeze([
    'http://time.certum.pl',
    'http://timestamp.digicert.com',
    'http://timestamp.sectigo.com',
  ]),
  description: 'FlowMic',
  // How long the preflight waits for the private key to answer before it
  // refuses. A dead SimplySign session answers only after ~60 s (measured,
  // see the header), so waiting for that answer would cost a minute per
  // refused build. A live one is assumed to answer within a few seconds: on
  // 2026-10-26 a whole sign, timestamp included, took ~5 s. That assumption is
  // NOT measured for the acquire step alone. If a logged-in session ever
  // exceeds this, FLOWMIC_SIGN_KEY_PROBE_TIMEOUT_MS raises it.
  keyProbeTimeoutMs: 20000,
});

/** The explicit opt-out. Unset or `on` = sign (and fail if signing cannot
 *  happen); `off` = build unsigned, loudly. Any other value is refused: a typo
 *  must not be read as either answer. */
export const SIGN_OPT_OUT_ENV = 'FLOWMIC_WINDOWS_SIGN';

export function signingMode(env = process.env) {
  const raw = (env[SIGN_OPT_OUT_ENV] ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'on') return 'sign';
  if (raw === 'off') return 'off';
  throw new Error(`${SIGN_OPT_OUT_ENV}=${env[SIGN_OPT_OUT_ENV]} is not understood — use "off" to build unsigned, or unset it to sign.`);
}

export function signingConfig(env = process.env) {
  const thumbprint = (env.FLOWMIC_SIGN_THUMBPRINT ?? WINDOWS_SIGNING.thumbprint).replace(/\s+/g, '').toUpperCase();
  const urls = env.FLOWMIC_SIGN_TIMESTAMP_URLS
    ? env.FLOWMIC_SIGN_TIMESTAMP_URLS.split(',').map((s) => s.trim()).filter(Boolean)
    : [...WINDOWS_SIGNING.timestampUrls];
  if (!/^[0-9A-F]{40}$/.test(thumbprint)) throw new Error(`signing thumbprint "${thumbprint}" is not a 40-hex SHA1 thumbprint`);
  if (urls.length === 0) throw new Error('no timestamp URL configured — refusing to sign without a timestamp');
  const rawTimeout = env.FLOWMIC_SIGN_KEY_PROBE_TIMEOUT_MS;
  const keyProbeTimeoutMs = rawTimeout === undefined || rawTimeout === '' ? WINDOWS_SIGNING.keyProbeTimeoutMs : Number(rawTimeout);
  if (!Number.isInteger(keyProbeTimeoutMs) || keyProbeTimeoutMs < 1000) {
    throw new Error(`FLOWMIC_SIGN_KEY_PROBE_TIMEOUT_MS=${rawTimeout} is not a whole number of milliseconds of at least 1000`);
  }
  return { ...WINDOWS_SIGNING, thumbprint, timestampUrls: urls, keyProbeTimeoutMs };
}

/** The banner every hook prints when the opt-out is on, so an unsigned build
 *  can never look like a signed one in a build log. */
export function unsignedBanner(what) {
  return (
    `[sign-windows] ⚠ ${SIGN_OPT_OUT_ENV}=off — NOT signing ${what}.\n` +
    '[sign-windows]   This build is UNSIGNED by request. publish.mjs refuses to stage unsigned Windows\n' +
    '[sign-windows]   artifacts, so it cannot become a release; it is for local testing only.'
  );
}

// ── signtool ────────────────────────────────────────────────────────────────

function versionKey(name) {
  const parts = name.split('.').map((p) => Number.parseInt(p, 10));
  return parts.every((n) => Number.isFinite(n)) ? parts : null;
}

/** Newest x64 signtool under the Windows 10/11 SDK, by numeric SDK version,
 *  then the unversioned bin\x64 layout, then PATH. FLOWMIC_SIGNTOOL wins. */
export function findSigntool(env = process.env) {
  if (env.FLOWMIC_SIGNTOOL) {
    return existsSync(env.FLOWMIC_SIGNTOOL)
      ? { path: env.FLOWMIC_SIGNTOOL, how: 'FLOWMIC_SIGNTOOL' }
      : null;
  }
  const pf86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const bin = join(pf86, 'Windows Kits', '10', 'bin');
  if (existsSync(bin)) {
    const versions = readdirSync(bin)
      .map((name) => ({ name, key: versionKey(name) }))
      .filter((v) => v.key && existsSync(join(bin, v.name, 'x64', 'signtool.exe')))
      .sort((a, b) => {
        for (let i = 0; i < Math.max(a.key.length, b.key.length); i += 1) {
          const d = (a.key[i] ?? 0) - (b.key[i] ?? 0);
          if (d !== 0) return d;
        }
        return 0;
      });
    if (versions.length > 0) {
      const v = versions[versions.length - 1];
      return { path: join(bin, v.name, 'x64', 'signtool.exe'), how: `Windows Kits ${v.name}` };
    }
    if (existsSync(join(bin, 'x64', 'signtool.exe'))) return { path: join(bin, 'x64', 'signtool.exe'), how: 'Windows Kits bin\\x64' };
  }
  const where = spawnSync('where', ['signtool.exe'], { encoding: 'utf8', windowsHide: true });
  const first = where.status === 0 ? where.stdout.split(/\r?\n/).find((l) => l.trim()) : null;
  return first ? { path: first.trim(), how: 'PATH' } : null;
}

export const SIGNTOOL_MISSING =
  'signtool.exe not found. Install the Windows 10/11 SDK "Signing Tools for Desktop Apps"\n' +
  '  (it lands in C:\\Program Files (x86)\\Windows Kits\\10\\bin\\<version>\\x64), or set FLOWMIC_SIGNTOOL\n' +
  '  to its absolute path.';

// ── PE files ────────────────────────────────────────────────────────────────

/** True when `buf` starts like a Portable Executable: "MZ", then "PE\0\0" at
 *  e_lfanew. Decided by bytes, not extension — MSI-extracted files are named by
 *  their WiX ids, and a `.node` addon is a DLL. */
export function isPeBuffer(buf) {
  if (!buf || buf.length < 0x40 || buf[0] !== 0x4d || buf[1] !== 0x5a) return false;
  const lfanew = buf.readUInt32LE(0x3c);
  if (lfanew + 4 > buf.length) return false;
  return buf[lfanew] === 0x50 && buf[lfanew + 1] === 0x45 && buf[lfanew + 2] === 0 && buf[lfanew + 3] === 0;
}

export function isPeFile(path) {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(4096);
    const n = readSync(fd, head, 0, head.length, 0);
    return isPeBuffer(head.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}

/** Every PE file under `dir`, recursively, as absolute paths, sorted. */
export function listPeFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && statSync(p).size >= 0x40 && isPeFile(p)) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

/** A copy of a PE with its Authenticode certificate table removed (security
 *  data directory zeroed, trailing table cut off). Used to manufacture the
 *  negative control the gate needs on every run: a file we KNOW is unsigned. */
export function stripAuthenticode(buf) {
  if (!isPeBuffer(buf)) throw new Error('not a PE file');
  const lfanew = buf.readUInt32LE(0x3c);
  const opt = lfanew + 4 + 20;
  const magic = buf.readUInt16LE(opt);
  const dirs = opt + (magic === 0x20b ? 112 : 96);
  const sec = dirs + 4 * 8;
  const offset = buf.readUInt32LE(sec);
  const out = Buffer.from(offset > 0 && offset <= buf.length ? buf.subarray(0, offset) : buf);
  out.writeUInt32LE(0, sec);
  out.writeUInt32LE(0, sec + 4);
  return out;
}

// ── reading signtool's verdict ──────────────────────────────────────────────

/** Parse `signtool verify /pa /v` output. Pure, so the drill can feed it the
 *  real outputs captured on this machine (see windows-signature-gate.test.mjs). */
export function parseVerifyOutput(text, exitCode) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const noSignature = lines.some((l) => /No signature found/i.test(l));
  const timestamped = lines.some((l) => /^The signature is timestamped:/i.test(l));
  const notTimestamped = lines.some((l) => /^File is not timestamped/i.test(l));
  const chainStart = lines.findIndex((l) => /^Signing Certificate Chain:/i.test(l));
  let chainSha1s = [];
  if (chainStart !== -1) {
    for (let i = chainStart + 1; i < lines.length; i += 1) {
      const l = lines[i];
      if (/^(The signature is timestamped|File is not timestamped|Timestamp Verified by|Successfully verified|SignTool Error|Number of)/i.test(l)) break;
      const m = l.match(/^SHA1 hash:\s*([0-9A-F]{40})$/i);
      if (m) chainSha1s.push(m[1].toUpperCase());
    }
  }
  const errors = lines.filter((l) => /^SignTool Error:/i.test(l));
  return {
    exitCode,
    verified: exitCode === 0 && lines.some((l) => /^Successfully verified/i.test(l)),
    noSignature,
    timestamped: timestamped && !notTimestamped,
    leafSha1: chainSha1s.length > 0 ? chainSha1s[chainSha1s.length - 1] : null,
    chainSha1s,
    error: errors.join(' | ') || null,
  };
}

/** One verdict per file. Order matters: "unsigned" and "untrusted" are about
 *  the signature existing and chaining; "untimestamped" is only reachable for
 *  a signature that verified; "wrong-signer" only for one that is otherwise
 *  perfect but is not ours where ours is required. */
export function classifySignature(parsed, { requireThumbprint = null } = {}) {
  if (parsed.noSignature) return 'unsigned';
  if (!parsed.verified) return 'untrusted';
  if (!parsed.timestamped) return 'untimestamped';
  if (requireThumbprint && parsed.leafSha1 !== requireThumbprint.toUpperCase()) return 'wrong-signer';
  return 'ok';
}

export function verifyWithSigntool(signtool, file) {
  const r = spawnSync(signtool, ['verify', '/pa', '/v', file], { encoding: 'utf8', windowsHide: true });
  if (r.error) throw new Error(`could not run signtool: ${r.error.message}`);
  return parseVerifyOutput(`${r.stdout ?? ''}\n${r.stderr ?? ''}`, r.status);
}

// ── is the key reachable right now ──────────────────────────────────────────

function keyHostRunning(processName) {
  const r = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${processName}`, '/NH', '/FO', 'CSV'], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return null;
  return r.stdout.toLowerCase().includes(`"${processName.toLowerCase()}"`);
}

function certificateState(thumbprint) {
  // Read-only: the store is opened ReadOnly and never written.
  //
  // 🔴 Through .NET's X509Store, NOT the `Cert:` drive. [measured 2026-10-26,
  // dev-pc-a] The first version used `Get-Item Cert:\CurrentUser\My\<t>`
  // and answered ABSENT for a certificate that was present: Windows PowerShell
  // spawned from node inherits PSModulePath from the PowerShell 7 that started
  // node, loads the wrong Microsoft.PowerShell.Security, gets no `Cert:` drive,
  // and -ErrorAction SilentlyContinue turned "no drive" into "no certificate".
  // (Launched from pwsh directly it worked — pwsh rewrites PSModulePath for
  // powershell.exe, node does not.) Every build would then have been refused
  // with "log in to SimplySign" while SimplySign was logged in.
  // PSModulePath is also dropped from the child's env so 5.1 computes its own.
  const script =
    "$s = New-Object System.Security.Cryptography.X509Certificates.X509Store('My','CurrentUser'); " +
    "$s.Open('ReadOnly'); " +
    `$m = $s.Certificates.Find('FindByThumbprint', '${thumbprint}', $false); ` +
    "if ($m.Count -eq 0) { 'ABSENT' } else { $c = $m[0]; 'PRESENT|' + $c.HasPrivateKey + '|' + $c.NotAfter.ToUniversalTime().ToString('o') + '|' + $c.Issuer }; " +
    '$s.Close()';
  const env = { ...process.env };
  delete env.PSModulePath;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, env });
  if (r.status !== 0) return { state: 'unknown', detail: (r.stderr || r.stdout || '').trim() };
  const out = r.stdout.trim();
  if (out === 'ABSENT') return { state: 'absent' };
  const [, hasKey, notAfter, issuer] = out.split('|');
  return { state: 'present', hasPrivateKey: hasKey === 'True', notAfter, issuer };
}

// The key-acquire step signtool itself goes through before it can sign:
// CryptAcquireCertificatePrivateKey on the certificate, which follows the
// certificate's own key-provider entry (CAPI CSP or CNG KSP, whichever it
// names). Flags: CRYPT_ACQUIRE_SILENT_FLAG (0x40) — never raise UI from a build
// hook — and CRYPT_ACQUIRE_ALLOW_NCRYPT_KEY_FLAG (0x10000) so a future KSP-backed
// certificate is opened the same way. The handle is released straight away.
// NOTHING IS SIGNED: no hash is ever handed to the key, so the probe leaves no
// signature anywhere and nothing that could be replayed.
const KEY_PROBE_CSHARP =
  'using System; using System.Diagnostics; using System.Runtime.InteropServices; ' +
  'public static class FlowMicKeyProbe { ' +
  '[DllImport("crypt32.dll", SetLastError=true)] static extern bool CryptAcquireCertificatePrivateKey(IntPtr cert, uint flags, IntPtr reserved, out IntPtr key, out uint spec, out bool free); ' +
  '[DllImport("advapi32.dll")] static extern bool CryptReleaseContext(IntPtr h, uint f); ' +
  '[DllImport("ncrypt.dll")] static extern int NCryptFreeObject(IntPtr h); ' +
  'public static string Open(IntPtr cert) { ' +
  'var sw = Stopwatch.StartNew(); IntPtr h; uint spec; bool free; ' +
  'bool ok = CryptAcquireCertificatePrivateKey(cert, 0x40u | 0x10000u, IntPtr.Zero, out h, out spec, out free); ' +
  'int err = Marshal.GetLastWin32Error(); long ms = sw.ElapsedMilliseconds; ' +
  'if (!ok) return "FAIL|0x" + err.ToString("X8") + "|" + ms; ' +
  'if (free) { if (spec == 0xFFFFFFFFu) NCryptFreeObject(h); else CryptReleaseContext(h, 0); } ' +
  'return "OK|" + spec + "|" + ms; } }';

/** Can the certificate's private key be opened RIGHT NOW? The store entry
 *  (certificateState) survives an expired SimplySign session; this does not.
 *  Returns { state: 'ok' | 'refused' | 'timeout' | 'absent' | 'unknown', … }.
 *  The PowerShell child is our own and is the only process killed on timeout. */
function privateKeyState(thumbprint, timeoutMs) {
  const script =
    `Add-Type -TypeDefinition '${KEY_PROBE_CSHARP}'; ` +
    "$s = New-Object System.Security.Cryptography.X509Certificates.X509Store('My','CurrentUser'); " +
    "$s.Open('ReadOnly'); " +
    `$m = $s.Certificates.Find('FindByThumbprint', '${thumbprint}', $false); ` +
    "if ($m.Count -eq 0) { 'ABSENT' } else { 'KEY|' + [FlowMicKeyProbe]::Open($m[0].Handle) }; " +
    '$s.Close()';
  const env = { ...process.env };
  delete env.PSModulePath; // same pitfall as certificateState()
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8', windowsHide: true, env, timeout: timeoutMs,
  });
  if (r.error?.code === 'ETIMEDOUT') return { state: 'timeout', ms: timeoutMs };
  if (r.error) return { state: 'unknown', detail: r.error.message };
  const out = (r.stdout ?? '').trim();
  if (r.status !== 0 || !/^(ABSENT|KEY\|)/m.test(out)) return { state: 'unknown', detail: (r.stderr || out || `exit ${r.status}`).trim() };
  if (/^ABSENT$/m.test(out)) return { state: 'absent' };
  const [, verdict, a, ms] = out.match(/^KEY\|(OK|FAIL)\|([^|]+)\|(\d+)/m) ?? [];
  if (verdict === 'OK') return { state: 'ok', keySpec: a, ms: Number(ms) };
  if (verdict === 'FAIL') return { state: 'refused', code: a, ms: Number(ms) };
  return { state: 'unknown', detail: out };
}

/** Everything that can be known WITHOUT making a signature. Returns
 *  { ok, problem, message }. `probe` is injectable so the drill can walk every
 *  branch without touching the machine's real state.
 *
 *  With FLOWMIC_SIGN_AUTOLOGIN=1 (card CERTUM-AUTOLOGIN-1), a refusal that
 *  means "SimplySign is not logged in" starts the on-demand scheduled task
 *  that logs it in (scripts/windows/simplysign-ensure-login.ps1, registered on
 *  the signing host by scripts/windows/simplysign-install.ps1), waits for its
 *  result file, and then runs this same preflight again, unchanged: the build
 *  goes ahead only if the private key really opens the second time. Without
 *  the variable the first answer is returned as it is, byte for byte
 *  (pinned by it19-windows-signature-gate.test.mjs §5b). */
export function preflightSigner(config, opts = {}) {
  const first = preflightOnce(config, opts);
  if (first.ok || !AUTOLOGIN_PROBLEMS.has(first.problem)) return first;
  const env = opts.env ?? process.env;
  const mode = autologinMode(env);
  if (mode === 'off') return first;
  if (mode === 'invalid') {
    return { ...first, message: `${first.message}\n  ${AUTOLOGIN_ENV}=${env[AUTOLOGIN_ENV]} is not understood (use 1, or unset it), so automatic login was NOT tried.` };
  }
  const login = (opts.probe?.autologin ?? (() => runAutologinTask(env)))();
  const second = preflightOnce(config, opts);
  const note = describeAutologin(login);
  if (second.ok) return { ...second, autologin: login, message: `${second.message}; ${note}` };
  return { ...second, autologin: login, message: `${second.message}\n  automatic login: ${note}` };
}

function preflightOnce(config, { platform = process.platform, env = process.env, probe = null } = {}) {
  const p = probe ?? {
    signtool: () => findSigntool(env),
    keyHost: () => keyHostRunning(config.keyHostProcess),
    cert: () => certificateState(config.thumbprint),
    key: () => privateKeyState(config.thumbprint, config.keyProbeTimeoutMs),
  };
  if (platform !== 'win32') {
    return { ok: false, problem: 'not-windows', message: 'Authenticode signing runs only on Windows; this host is ' + platform + '.' };
  }
  const st = p.signtool();
  if (!st) return { ok: false, problem: 'no-signtool', message: SIGNTOOL_MISSING };
  const host = p.keyHost();
  const login =
    `Open ${config.keyHostName} (C:\\Program Files\\Certum\\SimplySign Desktop), log in with the\n` +
    '  owner\'s SimplySign account, wait until it says the card is connected, then re-run the build.\n' +
    `  Building unsigned on purpose (local testing only)? set ${SIGN_OPT_OUT_ENV}=off — publish will refuse the result.`;
  if (host === false) {
    return { ok: false, problem: 'key-host-not-running', signtool: st,
      message: `${config.keyHostName} is not running (${config.keyHostProcess}), so the code-signing private key is unreachable.\n  ${login}` };
  }
  const cert = p.cert();
  if (cert.state === 'absent') {
    return { ok: false, problem: 'cert-missing', signtool: st,
      message: `the code-signing certificate ${config.thumbprint} is not in CurrentUser\\My.\n` +
        '  SimplySign Desktop is what registers it there; if it is logged in and this still fails, the thumbprint\n' +
        `  in scripts/windows-signing.mjs (or FLOWMIC_SIGN_THUMBPRINT) is not the installed certificate. ${login}` };
  }
  if (cert.state === 'present' && !cert.hasPrivateKey) {
    return { ok: false, problem: 'no-private-key', signtool: st,
      message: `certificate ${config.thumbprint} is present but has no reachable private key.\n  ${login}` };
  }
  if (cert.state === 'unknown') {
    return { ok: false, problem: 'cert-unknown', signtool: st,
      message: `could not read CurrentUser\\My for ${config.thumbprint}: ${cert.detail}` };
  }
  if (cert.notAfter && Date.parse(cert.notAfter) < Date.now()) {
    return { ok: false, problem: 'cert-expired', signtool: st,
      message: `certificate ${config.thumbprint} expired on ${cert.notAfter}; a renewed certificate must replace WINDOWS_SIGNING.thumbprint in scripts/windows-signing.mjs.` };
  }
  // The certificate entry above outlives the SimplySign login session (header,
  // measured 2026-10-27) — only opening the key says whether signtool will get it.
  const key = p.key();
  const stale = `the certificate is still listed in CurrentUser\\My, but that entry outlives the ${config.keyHostName} login session,\n` +
    '  and signtool would fail with "No certificates were found that met all the given criteria" after the compile.';
  if (key.state === 'refused') {
    return { ok: false, problem: 'key-unreachable', signtool: st,
      message: `the private key of certificate ${config.thumbprint} refused to open (${key.code} after ${(key.ms / 1000).toFixed(1)} s):\n  ${stale}\n  ${login}` };
  }
  if (key.state === 'timeout') {
    return { ok: false, problem: 'key-unreachable', signtool: st,
      message: `the private key of certificate ${config.thumbprint} did not answer within ${(key.ms / 1000).toFixed(0)} s:\n  ${stale}\n  ${login}\n` +
        '  (A logged-in session that is merely slow can be given longer with FLOWMIC_SIGN_KEY_PROBE_TIMEOUT_MS.)' };
  }
  if (key.state === 'absent') {
    return { ok: false, problem: 'cert-missing', signtool: st,
      message: `the code-signing certificate ${config.thumbprint} disappeared from CurrentUser\\My while its key was being probed. ${login}` };
  }
  if (key.state !== 'ok') {
    return { ok: false, problem: 'key-probe-unknown', signtool: st,
      message: `could not probe the private key of ${config.thumbprint}: ${key.detail}\n  ${login}` };
  }
  return { ok: true, problem: null, signtool: st, cert, key,
    message: `signer ready: ${config.thumbprint} via ${st.how}; private key opened in ${key.ms} ms (nothing signed)` };
}

// ── automatic SimplySign login (card CERTUM-AUTOLOGIN-1) ─────────────────────
//
// Off unless FLOWMIC_SIGN_AUTOLOGIN=1 (set machine-wide on the signing host).
// This file never logs in itself and never sees the seed or a code: it only
// starts the scheduled task, whose agent runs in the console session where
// SimplySign Desktop lives, and reads the agent's result file. The agent's own
// rules live in scripts/windows/simplysign-login-core.ps1 (its header lists
// them): one login at a time, at most 2 attempts per run, a breaker that trips
// at 3 rejected codes and stays tripped until a person resets it, never a
// reused window, refusal when the clock is more than 10 s off or when anything
// could record the account or the code.

export const AUTOLOGIN_ENV = 'FLOWMIC_SIGN_AUTOLOGIN';

export const SIMPLYSIGN_AUTOLOGIN = Object.freeze({
  task: 'FlowMic-SimplySign-Login',
  resultPath: 'F:\\flowmic\\signing-audit\\login-result.json',
  // Worst case (REVIEW-3 N3): up to 150 s waiting for another run's lock
  // ($MutexWaitSeconds in simplysign-ensure-login.ps1), then one run: hazard
  // scan and clock check ~15 s, key probe 20 s, stopping a signed-out
  // SimplySign up to 15 s, then a rejected attempt (up to ~30 s for a fresh
  // window + 45 s for SimplySign's answer in its log + 10 s to stop it; if
  // that process survives, another probe 20 s + stop 15 s) and an accepted
  // one (30 s + 45 s + 45 s for the key). About 445 s. Beyond this the
  // preflight stops waiting and re-probes anyway (the task's own limit is
  // 10 minutes, 600 s).
  waitMs: 520000,
  pollMs: 2000,
});

/** The preflight problems that mean "the key host is not logged in". Others
 *  (no signtool, expired certificate, a probe that cannot run) are not
 *  something a login can fix, so they never start the task. */
export const AUTOLOGIN_PROBLEMS = Object.freeze(new Set(['key-unreachable', 'cert-missing', 'no-private-key', 'key-host-not-running']));

export function autologinMode(env = process.env) {
  const raw = env[AUTOLOGIN_ENV];
  if (raw === undefined || raw === '' || raw === '0') return 'off';
  if (raw === '1') return 'on';
  return 'invalid';
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Parse the agent's result file; null when missing or unreadable (the agent
 *  writes it atomically, but a reader must not trust that). */
export function readAutologinResult(path, read = (p) => readFileSync(p, 'utf8')) {
  try {
    const o = JSON.parse(String(read(path)).replace(/^\uFEFF/, ''));
    return o && typeof o.verdict === 'string' && typeof o.finishedUtc === 'string' ? o : null;
  } catch {
    return null;
  }
}

/** Start the task and wait for a result that finished after the start. Every
 *  dependency is injectable for the drill. Returns { started, verdict, detail?,
 *  attempts?, waitedMs }. Never throws. */
export function runAutologinTask(env = process.env, deps = {}) {
  const cfg = { ...SIMPLYSIGN_AUTOLOGIN, ...(deps.config ?? {}) };
  const now = deps.now ?? (() => Date.now());
  const spawn = deps.spawn ?? ((cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true }));
  const read = deps.read ?? ((p) => readFileSync(p, 'utf8'));
  const sleep = deps.sleep ?? sleepSync;
  const t0 = now();
  const r = spawn('schtasks', ['/run', '/tn', cfg.task]);
  if (r.error || r.status !== 0) {
    return { started: false, verdict: 'task-not-started', detail: r.error ? r.error.message : `schtasks exit ${r.status}`, waitedMs: 0 };
  }
  while (now() - t0 < cfg.waitMs) {
    sleep(cfg.pollMs);
    const res = readAutologinResult(cfg.resultPath, read);
    if (res && Date.parse(res.finishedUtc) >= t0) {
      return { started: true, verdict: res.verdict, detail: res.detail ?? null, attempts: res.attempts ?? null, waitedMs: now() - t0 };
    }
  }
  return { started: true, verdict: 'no-result', detail: null, waitedMs: now() - t0 };
}

const AUTOLOGIN_WORDS = Object.freeze({
  'already-open': 'the login task found SimplySign already logged in',
  'logged-in': 'the login task logged SimplySign in',
  'task-not-started': `the scheduled task ${SIMPLYSIGN_AUTOLOGIN.task} could not be started (is it registered? run scripts/windows/simplysign-install.ps1)`,
  'no-result': `the scheduled task ${SIMPLYSIGN_AUTOLOGIN.task} wrote no result in time; it runs only while Administrator is logged on at the console`,
  'breaker-open': 'stopped: too many failed logins, or a login whose outcome was unknown; a person must check SimplySign and reset the breaker before it tries again',
  'login-unknown': 'the login task could not tell whether SimplySign logged in, so it stopped and now refuses until a person checks SimplySign',
  'key-not-open': 'SimplySign accepted the login, but the code-signing key still did not open',
  'login-start-failed': 'the login task could not start SimplySign Desktop',
  'host-stop-failed': 'the login task could not stop the signed-out SimplySign Desktop, so it sent no code',
  'host-other-session': 'SimplySign Desktop runs in another Windows session; the login task stopped nothing and sent no code',
  'host-unresponsive': 'SimplySign Desktop is signed in by its own log, but its key did not open; the login task stopped nothing and sent no code',
  'host-state-unknown': 'the key did not open and SimplySign Desktop\'s log could not be read; the login task stopped nothing and sent no code',
  'failed': 'the login task tried twice and SimplySign did not log in',
  'logging-on': 'refused: something on this machine could record the account or the login code',
  'seed-unreadable': 'the imported SimplySign seed could not be read (import it again with import-seed.cmd at the console)',
  'wrong-session': 'refused: the login task ran outside the console session',
  'no-seed': 'no SimplySign seed has been imported on this machine (run import-seed.cmd at the console)',
  'clock-skew': 'refused: this machine\'s clock is too far off for a one-time code',
  'clock-unknown': 'refused: the clock offset could not be measured',
});

export function describeAutologin(login) {
  const base = AUTOLOGIN_WORDS[login.verdict] ?? `the login task answered "${login.verdict}"`;
  return login.detail ? `${base} (${login.detail})` : base;
}

// ── per-file signing audit (card CERTUM-AUTOLOGIN-1, A5) ────────────────────
//
// One JSON line per file we sign, appended to <dir>\YYYY-MM.jsonl (UTC month),
// the same file the login agent appends its "login" lines to. Windows only;
// elsewhere a no-op. A line that cannot be written is reported loudly on
// stderr but does not fail the build: the signature itself is already made and
// verified, and the audit trail is a record of it, not a condition for it.

export const SIGNING_AUDIT_DIR = 'F:\\flowmic\\signing-audit';

let gitCommitCache;
function gitCommit() {
  if (gitCommitCache === undefined) {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true });
    gitCommitCache = r.status === 0 ? r.stdout.trim() : null;
  }
  return gitCommitCache;
}

export function sha256File(path) {
  try { return createHash('sha256').update(readFileSync(path)).digest('hex'); } catch { return null; }
}

/** Build the audit line. Pure; the drill asserts its exact field set. */
export function signingAuditEntry({ utc, env, commit, path, sha256Before, sha256After, thumbprint, timestampUrl, verify, ok }) {
  const ssh = String(env.SSH_CLIENT ?? '').trim().split(/\s+/)[0];
  return {
    utc,
    event: 'sign',
    initiator: ssh ? `ssh:${ssh}` : 'local',
    gitCommit: commit,
    path,
    sha256Before,
    sha256After,
    certThumbprint: thumbprint,
    timestampUrl,
    verify,
    ok,
  };
}

/** Append one line; returns the path written, or null off Windows, when the
 *  audit directory does not exist, or on failure. It never creates the
 *  directory: only the signing host's installer does (with its restricted
 *  ACL), so any other Windows machine that signs is left exactly as before. */
export function appendSigningAudit(entry, { platform = process.platform, env = process.env, dir = null } = {}) {
  if (platform !== 'win32') return null;
  const d = dir ?? env.FLOWMIC_SIGN_AUDIT_DIR ?? SIGNING_AUDIT_DIR;
  if (!existsSync(d)) return null;
  const file = join(d, `${String(entry.utc).slice(0, 7)}.jsonl`);
  try {
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
    return file;
  } catch (e) {
    console.error(`[sign-windows] ⚠ signing audit line NOT written to ${file}: ${e.message}`);
    return null;
  }
}

// ── signing ─────────────────────────────────────────────────────────────────

/** What our identity may sign when Tauri hands us a single file (%1): the
 *  product exe and its installers, nothing else.
 *
 *  🔴 [measured 2026-10-26, tauri-cli 2.11.4, `tauri bundle -vv`] Tauri calls
 *  signCommand for FIVE files, not three: flowmic-desktop.exe, both MSIs, AND
 *  `target/release/wix/x64/wix/WixUtilExtension.dll` + `WixUIExtension.dll` —
 *  its private copies of WiX build-tool assemblies that light.exe loads at
 *  build time and that never ship (neither is in the MSI's File or Binary
 *  table). Signing them would put the owner's name on third-party build tools,
 *  so they are declined here (exit 0: Tauri only reads the exit status, and
 *  leaving them as they are is the correct outcome). The first measured run
 *  did sign both copies before this rule existed; they were deleted. */
export function isFlowMicSignTarget(file) {
  const name = String(file).split(/[\\/]/).pop();
  return /^flowmic-desktop\.exe$/i.test(name) || /^FlowMic\.exe$/i.test(name) || /^FlowMic_.+\.msi$/i.test(name);
}

/** Is a signtool sign failure about the timestamp authority (try the next
 *  one) or about the key/certificate (stop — no other URL will help)? */
export function classifySignFailure(text) {
  if (/timestamp/i.test(text)) return 'timestamp';
  if (/No certificates were found|SignerSign\(\) failed|0x8009|keyset|private key|smart card|NTE_/i.test(text)) return 'key';
  return 'other';
}

/** Sign one file with a timestamp, trying each timestamp URL in turn. Never
 *  signs without /tr. Returns { ok, url, attempts }. After a reported success
 *  the file is re-verified here: our signer, chained, timestamped — anything
 *  less is a failure even if signtool said "Successfully signed". */
export function signFile(signtool, file, config, { audit = {} } = {}) {
  const before = sha256File(file);
  const r = signFileOnce(signtool, file, config);
  // A5: one audit line per file, success or failure (Windows only, see above).
  const env = audit.env ?? process.env;
  appendSigningAudit(signingAuditEntry({
    utc: new Date().toISOString(),
    env,
    commit: audit.commit !== undefined ? audit.commit : gitCommit(),
    path: file,
    sha256Before: before,
    sha256After: sha256File(file),
    thumbprint: config.thumbprint,
    timestampUrl: r.ok ? r.url : null,
    verify: r.verify ?? null,
    ok: r.ok,
  }), { platform: audit.platform ?? process.platform, env, dir: audit.dir ?? null });
  return r;
}

function signFileOnce(signtool, file, config) {
  const attempts = [];
  let lastVerdict = null;
  for (const url of config.timestampUrls) {
    const args = ['sign', '/sha1', config.thumbprint, '/fd', 'sha256', '/tr', url, '/td', 'sha256', '/d', config.description, file];
    const r = spawnSync(signtool, args, { encoding: 'utf8', windowsHide: true });
    const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim();
    if (r.error) return { ok: false, kind: 'other', attempts: [...attempts, { url, text: r.error.message }], verify: lastVerdict };
    if (r.status === 0) {
      const v = verifyWithSigntool(signtool, file);
      const verdict = classifySignature(v, { requireThumbprint: config.thumbprint });
      lastVerdict = verdict;
      if (verdict === 'ok') return { ok: true, url, attempts, verify: verdict };
      attempts.push({ url, text: `signtool reported success but the result verifies as "${verdict}"` });
      if (verdict === 'untimestamped') continue;
      return { ok: false, kind: 'other', attempts, verify: verdict };
    }
    const kind = classifySignFailure(text);
    attempts.push({ url, text });
    if (kind !== 'timestamp') return { ok: false, kind, attempts, verify: lastVerdict };
  }
  return { ok: false, kind: 'timestamp', attempts, verify: lastVerdict };
}
