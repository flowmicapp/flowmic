// 06 §3.1 ⑨ (LANG-MATCH step 2): several of the packs we suggest exist only as
// one release archive. These cases drive the REAL download, resume, digest and
// tar code against a small archive built here and a local http server.

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { archivePartPath } from '../src/stt/sherpa/model-archive';
import type { ModelArchive } from '../src/stt/sherpa/model-catalog';
import { resetSherpaModelControllers, SherpaModelController } from '../src/stt/sherpa/model-downloader';
import type { ModelFile } from '../src/stt/sherpa/model-manifest';
import { SPARE_BYTES } from '../src/stt/sherpa/model-part';

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const temp = (): string => mkdtempSync(join(tmpdir(), 'flowmic-archive-'));

// Random bytes, so that the archive is as large as its contents.
const ROOT = 'pack-root';
const MODEL = randomBytes(300_000);
const TOKENS = Buffer.from('a 1\nb 2\n');
const FILES: ModelFile[] = [
  { path: 'model.onnx', size: MODEL.length, sha256: sha(MODEL) },
  { path: 'tokens.txt', size: TOKENS.length, sha256: sha(TOKENS) },
];
function buildArchive(members: Record<string, Buffer>): Buffer {
  const dir = temp();
  mkdirSync(join(dir, ROOT));
  for (const [name, body] of Object.entries(members)) writeFileSync(join(dir, ROOT, name), body);
  const made = spawnSync('tar', ['-cjf', 'a.tar.bz2', ROOT], { cwd: dir });
  expect(made.status, String(made.stderr)).toBe(0);
  return readFileSync(join(dir, 'a.tar.bz2'));
}
const PACK = buildArchive({ 'model.onnx': MODEL, 'tokens.txt': TOKENS, 'README.md': Buffer.from('not ours') });

const servers: Server[] = [];
afterEach(() => {
  resetSherpaModelControllers();
  for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); }
});

/** Serves `body`; stops after `stopAt` bytes and then waits, when given. */
async function serve(body: Buffer, stopAt: number | null = null, status = 200): Promise<{ url: string; ranges: (string | null)[] }> {
  const ranges: (string | null)[] = [];
  const s = createServer((req, res) => {
    const range = req.headers.range ?? null;
    ranges.push(range);
    if (status !== 200) { res.writeHead(status).end(); return; }
    const from = range === null ? 0 : Number(/bytes=(\d+)-/.exec(range)![1]);
    if (from >= body.length) { res.writeHead(416).end(); return; }
    res.writeHead(range === null ? 200 : 206, { 'content-length': String(body.length - from) });
    if (stopAt === null) res.end(body.subarray(from));
    else res.write(body.subarray(from, stopAt));
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}/a.tar.bz2`, ranges };
}
const archiveAt = (url: string, body: Buffer = PACK, digest = true): ModelArchive =>
  ({ url, root: ROOT, size: body.length, ...(digest ? { sha256: sha(body) } : {}) });
const controller = (dir: string, archive: ModelArchive, files = FILES): SherpaModelController =>
  new SherpaModelController(dir, { files, sources: [], archive });
const until = async (ok: () => Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 600; i += 1) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('it never got there');
};
const settled = (c: SherpaModelController): Promise<void> => until(async () => !c.busy);

/** Answers as `answer` says, for the servers that do not keep to the rules. */
interface OddAnswer { status: number; headers?: Record<string, string>; body?: Buffer }
async function serveOdd(answer: (from: number | null, n: number) => OddAnswer): Promise<{ url: string; ranges: (string | null)[] }> {
  const ranges: (string | null)[] = [];
  const s = createServer((req, res) => {
    const range = req.headers.range ?? null;
    ranges.push(range);
    const a = answer(range === null ? null : Number(/bytes=(\d+)-/.exec(range)![1]), ranges.length);
    res.writeHead(a.status, a.headers ?? {}).end(a.body);
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}/a.tar.bz2`, ranges };
}

describe('🔴 the file on the server is not the one we began with', () => {
  /** A cancelled download of `n` bytes that lies in `dir`. */
  const begun = (dir: string, archive: ModelArchive, bytes: Buffer): void => { writeFileSync(archivePartPath(dir, archive), bytes); };

  it('nothing to continue from (416): the same press starts over and finishes', async () => {
    const dir = temp();
    const { url, ranges } = await serve(PACK);
    // What is here is longer than what they have now.
    begun(dir, archiveAt(url), Buffer.concat([PACK, randomBytes(500)]));
    const c = controller(dir, archiveAt(url));
    await c.start();
    await settled(c);
    expect((await c.snapshot()).state).toBe('ready');
    expect(ranges).toEqual([`bytes=${PACK.length + 500}-`, null]);
  });

  it('it continues from another place than asked: started over in the same press, never glued together', async () => {
    const dir = temp();
    const { url, ranges } = await serveOdd((from) => (from === null
      ? { status: 200, body: PACK }
      : { status: 206, headers: { 'content-range': `bytes 10-${PACK.length - 1}/${PACK.length}` }, body: PACK.subarray(10) }));
    begun(dir, archiveAt(url), PACK.subarray(0, 1_000));
    const c = controller(dir, archiveAt(url));
    await c.start();
    await settled(c);
    const s = await c.snapshot();
    expect([s.state, s.resumed_from_bytes]).toEqual(['ready', 0]);
    expect(ranges).toEqual(['bytes=1000-', null]);
  });

  it('a page of the network (200, text/html) is refused, and what we have stays for the next press', async () => {
    const dir = temp();
    const page = Buffer.from('<html>please sign in</html>');
    const { url } = await serveOdd((from, n): OddAnswer => {
      if (n === 1) return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: page };
      return from === null ? { status: 200, body: PACK }
        : { status: 206, headers: { 'content-range': `bytes ${from}-${PACK.length - 1}/${PACK.length}` }, body: PACK.subarray(from) };
    });
    begun(dir, archiveAt(url), PACK.subarray(0, 1_000));
    const c = controller(dir, archiveAt(url));
    await c.start();
    await settled(c);
    const s = await c.snapshot();
    expect([s.state, s.error?.code, s.bytes_done]).toEqual(['failed', 'MODEL_SOURCE_UNREACHABLE', 1_000]);
    await c.start();
    await settled(c);
    const done = await c.snapshot();
    expect([done.state, done.resumed_from_bytes]).toEqual(['ready', 1_000]);
  });

  it('a file of another length is refused before a byte of ours is touched', async () => {
    const dir = temp();
    const longer = Buffer.concat([PACK, randomBytes(500)]);
    const { url } = await serveOdd(() => ({ status: 200, headers: { 'content-length': String(longer.length) }, body: longer }));
    begun(dir, archiveAt(url), PACK.subarray(0, 1_000));
    const c = controller(dir, archiveAt(url));
    await c.start();
    await settled(c);
    expect((await c.snapshot()).state).toBe('failed');
    expect(readFileSync(archivePartPath(dir, archiveAt(url)))).toHaveLength(1_000);
  });

  it('too long without saying so: nothing is left that the next press would have to lose', async () => {
    const dir = temp();
    const { url } = await serveOdd(() => ({ status: 200, headers: { 'transfer-encoding': 'chunked' }, body: Buffer.concat([PACK, randomBytes(500)]) }));
    const c = controller(dir, archiveAt(url));
    await c.start();
    await settled(c);
    expect((await c.snapshot()).state).toBe('failed');
    expect(existsSync(archivePartPath(dir, archiveAt(url)))).toBe(false);
  });
});

describe('🔴 is there room for it', () => {
  const roomFor = (dir: string, archive: ModelArchive, freeAt: () => Promise<number | null>): SherpaModelController =>
    new SherpaModelController(dir, { files: FILES, sources: [], archive, freeAt });
  const FILES_BYTES = MODEL.length + TOKENS.length;

  it('asks for the archive AND the unpacked files before the first byte, and says how much', async () => {
    const dir = temp();
    const { url, ranges } = await serve(PACK);
    const needed = PACK.length + FILES_BYTES + SPARE_BYTES;
    const c = roomFor(dir, archiveAt(url), async () => needed - 1);
    await c.start();
    await settled(c);
    const s = await c.snapshot();
    expect([s.state, s.error?.code, s.error?.needed_bytes]).toEqual(['failed', 'MODEL_DISK_FULL', needed]);
    expect(ranges).toEqual([]);
    // Positive control: one byte more is enough.
    const enough = roomFor(dir, archiveAt(url), async () => needed);
    await enough.start();
    await settled(enough);
    expect((await enough.snapshot()).state).toBe('ready');
  });

  it('a system that does not say how much is free does not stop anybody', async () => {
    const dir = temp();
    const c = roomFor(dir, archiveAt((await serve(PACK)).url), async () => null);
    await c.start();
    await settled(c);
    expect((await c.snapshot()).state).toBe('ready');
  });

  it('somebody else filled the disk during the download: said as that, and the archive is kept', async () => {
    const dir = temp();
    let asked = 0;
    const c = roomFor(dir, archiveAt((await serve(PACK)).url), async () => { asked += 1; return asked === 1 ? 1e12 : 1_000; });
    await c.start();
    await settled(c);
    const s = await c.snapshot();
    // Only the unpacked files are still to come.
    expect([s.error?.code, s.error?.needed_bytes]).toEqual(['MODEL_DISK_FULL', FILES_BYTES + SPARE_BYTES]);
    expect(existsSync(archivePartPath(dir, archiveAt('x')))).toBe(true);
  });

  it('tar stops with a full disk: said as that, not as a server we cannot reach', async () => {
    const dir = temp();
    // Its own digest is right and tar cannot read it, which is what tar tells us
    // about a full disk as well: a status number.
    const unreadable = randomBytes(40_000);
    let asked = 0;
    const make = (): SherpaModelController => roomFor(dir, archiveAt(url, unreadable), async () => { asked += 1; return asked <= 2 ? 1e12 : last; });
    const { url } = await serve(unreadable);
    let last = 0;
    const c = make();
    await c.start();
    await settled(c);
    expect((await c.snapshot()).error?.code).toBe('MODEL_DISK_FULL');
    expect(readdirSync(dir)).toEqual([`${ROOT}.tar.bz2.part`]); // no unpacked rest
    // Control: the same answer of tar with room left is not called a full disk.
    asked = 0;
    last = 1e12;
    const other = make();
    await other.start();
    await settled(other);
    expect((await other.snapshot()).error?.code).toBe('MODEL_DOWNLOAD_FAILED');
  });

  it.runIf(process.platform === 'linux').each([['bzip2', ['tar']], ['tar', []]])(
    'a Linux without %s: the reason is written down and it is not called a server we cannot reach', async (missing, there) => {
      const real = process.env.PATH!;
      const bin = temp();
      for (const name of there) symlinkSync(real.split(':').map((d) => join(d, name)).find((p) => existsSync(p))!, join(bin, name));
      const dir = temp();
      const c = controller(dir, archiveAt((await serve(PACK)).url));
      process.env.PATH = bin;
      try {
        await c.start();
        await settled(c);
      } finally {
        process.env.PATH = real;
      }
      const s = await c.snapshot();
      expect(s.error?.code).toBe('MODEL_DOWNLOAD_FAILED');
      expect(s.error?.message).toContain(missing);
      // The download is kept: with the program there, the next try needs no network.
      expect(existsSync(archivePartPath(dir, archiveAt('x')))).toBe(true);
    });

  it('unpacks our files only', async () => {
    const dir = temp();
    const big = buildArchive({ 'model.onnx': MODEL, 'tokens.txt': TOKENS, 'second-copy.onnx': randomBytes(200_000) });
    const c = controller(dir, archiveAt((await serve(big)).url, big));
    await c.start();
    let seen = false;
    await until(async () => {
      const w = join(dir, '.unpack', ROOT);
      if (existsSync(join(w, 'second-copy.onnx'))) seen = true;
      return !c.busy;
    });
    expect((await c.snapshot()).state).toBe('ready');
    expect(seen).toBe(false);
  });
});

describe('a pack that exists only as an archive', () => {
  it('is installed, checked file by file, and leaves nothing else behind', async () => {
    const dir = temp();
    const c = controller(dir, archiveAt((await serve(PACK)).url));
    await c.start();
    await settled(c);
    expect((await c.snapshot()).state).toBe('ready');
    expect(readFileSync(join(dir, 'model.onnx')).equals(MODEL)).toBe(true);
    // The third one says that these two were checked (06 §3.1 ⑫).
    expect(readdirSync(dir).sort()).toEqual(['.checked.json', 'model.onnx', 'tokens.txt']);
  });

  it('says how far it is in the archive\'s own bytes, and a cancel keeps them for the next press', async () => {
    const dir = temp();
    const half = Math.floor(PACK.length / 2);
    const slow = controller(dir, archiveAt((await serve(PACK, half)).url));
    await slow.start();
    await until(async () => (await slow.snapshot()).bytes_done === half);
    const during = await slow.snapshot();
    expect([during.state, during.bytes_total, during.source]).toEqual(['downloading', PACK.length, 'github-tarball']);
    const after = await slow.cancel();
    expect([after.state, after.bytes_done, after.error]).toEqual(['partial', half, null]);
    expect(existsSync(join(dir, 'model.onnx'))).toBe(false);

    const again = await serve(PACK);
    const c = controller(dir, archiveAt(again.url));
    await c.start();
    await settled(c);
    const done = await c.snapshot();
    expect(done.state).toBe('ready');
    expect(again.ranges).toEqual([`bytes=${half}-`]);
    expect(done.resumed_from_bytes).toBe(half);
  });

  it('a lost connection is a failure that can be continued', async () => {
    const dir = temp();
    const c = controller(dir, archiveAt((await serve(PACK, 1_000)).url));
    await c.start();
    await until(async () => (await c.snapshot()).bytes_done === 1_000);
    servers.at(-1)!.closeAllConnections();
    await settled(c);
    const s = await c.snapshot();
    expect([s.state, s.bytes_done]).toEqual(['failed', 1_000]);
    expect(s.error).not.toBeNull();
  });

  it('🔴 an archive that is not the one we measured is never unpacked, and not continued either', async () => {
    const dir = temp();
    const other = buildArchive({ 'model.onnx': randomBytes(300_000), 'tokens.txt': TOKENS });
    const c = controller(dir, { ...archiveAt((await serve(other)).url, other), sha256: sha(PACK) });
    await c.start();
    await settled(c);
    const s = await c.snapshot();
    expect([s.state, s.error?.code]).toEqual(['failed', 'MODEL_INTEGRITY_MISMATCH']);
    expect(readdirSync(dir), 'neither files nor the wrong bytes').toEqual([]);
  });

  it('🔴 with no digest for the archive, a broken one of the right size is fetched again on a retry', async () => {
    const dir = temp();
    const broken = randomBytes(PACK.length);
    const first = controller(dir, archiveAt((await serve(broken)).url, broken, false));
    await first.start();
    await settled(first);
    expect((await first.snapshot()).state).toBe('failed');
    const good = await serve(PACK);
    const c = controller(dir, archiveAt(good.url, PACK, false));
    await c.start();
    await settled(c);
    expect(good.ranges, 'from the start').toEqual([null]);
    expect((await c.snapshot()).state).toBe('ready');
  });

  it('a member that is missing fails by name and leaves no unpacked rest', async () => {
    const dir = temp();
    const short = buildArchive({ 'model.onnx': MODEL });
    const c = controller(dir, archiveAt((await serve(short)).url, short));
    await c.start();
    await settled(c);
    const s = await c.snapshot();
    expect(s.state).toBe('failed');
    expect(s.error?.message).toContain('tokens.txt');
    expect(readdirSync(dir).filter((f) => f.startsWith('.'))).toEqual([]);
  });

  it('while tar works, the local service keeps answering', async () => {
    // 8 MB of random bytes keep bzip2 busy for a good part of a second; a blocking
    // unpack would hold every timer for as long.
    const big = randomBytes(8_000_000);
    const body = buildArchive({ 'model.onnx': big });
    const c = controller(temp(), archiveAt((await serve(body)).url, body), [{ path: 'model.onnx', size: big.length, sha256: sha(big) }]);
    let last = performance.now();
    let worst = 0;
    const beat = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 10);
    const began = performance.now();
    await c.start();
    await settled(c);
    clearInterval(beat);
    const took = performance.now() - began;
    expect((await c.snapshot()).state).toBe('ready');
    expect(took, 'long enough to have shown a stop').toBeGreaterThan(300);
    expect(worst).toBeLessThan(took / 2);
  }, 30_000);
});

describe('the archive as the last resort of a pack that has files', () => {
  it('counts files, not compressed bytes, and a later success clears the archive away', async () => {
    const dir = temp();
    const half = Math.floor(PACK.length / 2);
    const dead = await serve(PACK, null, 503);
    const sources = [{ name: 'mirror', base: dead.url.replace('/a.tar.bz2', '') }];
    const archive = archiveAt((await serve(PACK, half)).url);
    const c = new SherpaModelController(dir, { files: FILES, sources, archive });
    await c.start();
    await until(async () => existsSync(archivePartPath(dir, archive)));
    expect((await c.snapshot()).bytes_total).toBe(MODEL.length + TOKENS.length);
    await c.cancel();
    expect(existsSync(archivePartPath(dir, archive))).toBe(true);
    for (const [name, body] of [['model.onnx', MODEL], ['tokens.txt', TOKENS]] as const) writeFileSync(join(dir, name), body);
    const s = createServer((req, res) => { res.end(req.url === '/tokens.txt' ? TOKENS : MODEL); });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    writeFileSync(join(dir, 'tokens.txt'), 'x');
    const again = new SherpaModelController(dir, {
      files: FILES, sources: [{ name: 'mirror', base: `http://127.0.0.1:${(s.address() as { port: number }).port}` }], archive,
    });
    await again.start();
    await settled(again);
    expect((await again.snapshot()).state).toBe('ready');
    expect(existsSync(archivePartPath(dir, archive))).toBe(false);
  });
});
