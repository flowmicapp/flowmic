// Can the server inside a desktop bundle read compressed sound? Not "are the bytes in it":
// it is started the way the desktop starts it, with the Node runtime that ships beside it,
// and a recording is sent to it (docs/rebuild/04-PROTOCOL-SPEC.md §3.3-f).
//
// WHY IT HAS TO BE RUN: a server whose decoder does not start keeps running and merely
// stops saying `audio.chunk_opus`. Nothing fails, every phone sends uncompressed sound, and
// nobody would ever be told.
//
// `verify-bundle.mjs` runs this on the staged files. By hand, on Windows, macOS and Linux,
// from a checkout with its packages installed, on the staged files or on an installed app:
//   node apps/desktop/scripts/check-staged-opus.mjs
//   node apps/desktop/scripts/check-staged-opus.mjs <the app's node> <the app's server.js>
//
// The ability is off by default (FLOWMIC_AUDIO_OPUS_ENABLED, 04 §3.3-f) and is turned on here:
// the question is whether this bundle could do it, not whether it does.
//
// It uses a home, a database and a port of its own, talks to nothing outside this machine,
// and stops the server and removes its files whatever happens.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIBOPUS_WASM } from '../../server-core/src/stt/audio/vendor/libopus-wasm.mjs';
import { newOpusEncoder, opusPieces } from '../../server-core/test/helpers/opus-encoder.mjs';
import { BUNDLED_NODE, hostPlatformKey } from '../../../scripts/vendor/bundled-node.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const { io } = createRequire(join(REPO_ROOT, 'apps/server-core/package.json'))('socket.io-client');
const RATE = 16_000;
const HZ = 440;
const START = { sample_rate: RATE, channels: 1, encoding: 'pcm_s16le', mode: 'realtime', source_lang: 'en', send_policy: 'direct' };

const within = (ms, what, run) => new Promise((ok, no) => {
  const timer = setTimeout(() => no(new Error(`${what} (${ms / 1000} s)`)), ms);
  run((v) => { clearTimeout(timer); ok(v); }, (e) => { clearTimeout(timer); no(e); });
});

/** How much of [sound] is the tone that was sent: 1 = all of it. */
function toneShare(sound) {
  let s = 0; let c = 0; let all = 0;
  sound.forEach((v, i) => { const w = 2 * Math.PI * HZ * i / RATE; s += v * Math.sin(w); c += v * Math.cos(w); all += v * v; });
  return all === 0 ? 0 : (2 * (s * s + c * c)) / (sound.length * all);
}
/** The samples of the WAVE file inside an upload. */
function samplesOf(upload) {
  const at = upload.indexOf('data', Math.max(0, upload.indexOf('WAVE')));
  if (at < 0) return [];
  const sound = upload.subarray(at + 8, at + 8 + upload.readUInt32LE(at + 4));
  return Array.from({ length: sound.length >> 1 }, (_, i) => sound.readInt16LE(i * 2));
}

/** Throws, with a reason a person can act on, unless [serverJs] run by [node] says it can
 *  read compressed sound and does. Resolves to one line saying what was seen. */
export async function checkStagedOpus(node, serverJs) {
  if (!readFileSync(serverJs).includes(LIBOPUS_WASM.hex)) {
    throw new Error('the bundled server does not contain the Opus decoder of apps/server-core/src/stt/audio/vendor (stale bundle?)');
  }
  const home = mkdtempSync(join(tmpdir(), 'flowmic-opus-check-'));
  const uploads = [];
  const engine = createServer((req, res) => {
    const parts = [];
    req.on('data', (d) => parts.push(d));
    req.on('end', () => { uploads.push(Buffer.concat(parts)); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"text":"a tone"}'); });
  });
  await new Promise((ok) => { engine.listen(0, '127.0.0.1', ok); });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('FLOWMIC_') && k !== 'NODE_OPTIONS'));
  const child = spawn(node, [serverJs, '--mode', 'standalone', '--port', '0'], {
    cwd: home,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...env,
      FLOWMIC_AUDIO_OPUS_ENABLED: '1', FLOWMIC_MODE: 'standalone', FLOWMIC_HOST: '127.0.0.1', FLOWMIC_PORT: '0', FLOWMIC_HOME: home,
      FLOWMIC_DB_PATH: join(home, 'check.sqlite'), FLOWMIC_LOG_PATH: join(home, 'server.log'),
      FLOWMIC_STT_POOL: JSON.stringify([{ id: 'check', provider: 'custom-openai-compatible', model: 'check', api: `http://127.0.0.1:${engine.address().port}/v1`, api_key: 'check', enabled: true, priority: 1 }]),
    },
  });
  const gone = new Promise((ok) => { child.once('exit', ok); child.once('error', ok); });
  const sockets = [];
  let said = '';
  const plug = async (port) => {
    const socket = io(`http://127.0.0.1:${port}`, { transports: ['websocket'], forceNew: true, reconnection: false });
    sockets.push(socket);
    await within(10_000, 'the bundled server took no connection', (ok, no) => { socket.on('connect', ok); socket.on('connect_error', no); });
    return socket;
  };
  const ask = async (socket, event, payload) => {
    const answer = await within(10_000, `the bundled server did not answer ${event}`, (ok) => { socket.emit(event, payload, ok); });
    if (answer?.error) throw new Error(`${event} was refused: ${JSON.stringify(answer.error)}`);
    return answer;
  };
  try {
    const port = await within(60_000, 'the bundled server did not start', (ok, no) => {
      const read = (d) => { said += d; const m = /FLOWMIC_LISTENING port=(\d+)/.exec(said); if (m) ok(Number(m[1])); };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('error', no);
      child.once('exit', (code) => no(new Error(`the bundled server ended with ${code}: ${said.slice(-600)}`)));
    });
    const pc = await plug(port);
    const { short_code: code } = await ask(pc, 'pc:register', { device_name: 'check', client_instance_id: 'inst-opus-check-000001' });
    const phone = await plug(port);
    const paired = await ask(phone, 'mobile:pair', { short_code: code, mobile_name: 'check', device_uid: 'mu-opus-check', client_caps: ['audio.chunk_opus'] });
    if (!paired.capabilities?.includes('audio.chunk_opus')) {
      throw new Error(`the bundled server does not say that it can read compressed sound; its log: ${/[^\n]*opus decoder[^\n]*/i.exec(said)?.[0] ?? 'nothing about it'}`);
    }
    const receipt = within(20_000, 'the recording brought no text', (ok) => { phone.on('stt:final', ok); });
    receipt.catch(() => {}); // it is awaited below; until then something else may fail first
    await ask(phone, 'audio:start', START);
    const tone = Int16Array.from({ length: RATE }, (_, i) => Math.round(8_000 * Math.sin(2 * Math.PI * HZ * i / RATE)));
    opusPieces(newOpusEncoder(), tone).forEach((piece, seq) => { phone.emit('audio:chunk', { seq, ts_ms: seq * 200, ...piece }); });
    await ask(phone, 'audio:stop', {});
    const { fed_frames: fed, drops } = await receipt;
    const heard = samplesOf(uploads.at(-1) ?? Buffer.alloc(0));
    const share = toneShare(heard);
    if (fed !== 5 || drops !== 0 || heard.length !== RATE || share < 0.9) {
      throw new Error(`the bundled server decoded one second of a tone wrongly: ${fed} pieces taken, ${drops} dropped, ${heard.length} samples reached the engine, ${share.toFixed(2)} of them the tone`);
    }
    return `reads compressed sound (${heard.length} samples reached the engine, ${share.toFixed(2)} of them the tone that was sent)`;
  } finally {
    for (const s of sockets) s.disconnect();
    engine.closeAllConnections();
    engine.close();
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) { child.kill(); await gone; }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const resources = join(REPO_ROOT, 'apps/desktop/src-tauri/resources');
  const pinned = BUNDLED_NODE[hostPlatformKey()]?.stagedPath.split('/').pop() ?? 'node';
  const [node = join(resources, pinned), serverJs = join(resources, 'server.js')] = process.argv.slice(2);
  try {
    console.log(`✓ ${serverJs} ${await checkStagedOpus(resolve(node), resolve(serverJs))}`);
  } catch (e) {
    console.error(`✗ ${serverJs}: ${e.message}`);
    process.exitCode = 1;
  }
}
