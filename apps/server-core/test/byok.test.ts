// Console BYOK policy: empty-on-register, enable switch, probe URL guard (now net/endpoint-dial.ts).
import { describe, expect, it } from 'vitest';
import { createDbConnection } from '../src/db/connection';
import { deriveKey } from '../src/auth/crypto';
import { seedDefaultSettings } from '../src/settings/defaults';
import {
  authoredRoutings,
  BYOK_ENABLED_KEY,
  consoleByokEnabled,
  isByokEnabled,
  seedSaasByokEmpty,
} from '../src/settings/byok';
import { loadRoutings } from '../src/stt/engine-factory';
import { checkDialTarget, type DialCheckOptions } from '../src/net/endpoint-dial';
import { SEED_PROVENANCE } from '../src/settings/provenance';

function db() {
  return createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('byok-test-secret-32-bytes-min!!') });
}

function dbWithUser(id = 'u1') {
  const handle = db();
  handle.users.insert({ id, email: `${id}@byok.test`, display_name: id });
  return handle;
}

describe('seedSaasByokEmpty', () => {
  it('writes empty routings + enabled:false, and seedDefaultSettings does not overwrite them', () => {
    const handle = dbWithUser('u1');
    expect(seedSaasByokEmpty(handle.settings, 'u1').sort()).toEqual(['stt.byok_enabled', 'stt.routings']);
    expect(handle.settings.read('u1', 'stt.routings')!.value).toEqual([]);
    expect(handle.settings.read('u1', BYOK_ENABLED_KEY)!.value).toBe(false);
    // Second call is a no-op — never clobber a row that exists.
    expect(seedSaasByokEmpty(handle.settings, 'u1')).toEqual([]);
    seedDefaultSettings(handle.settings, 'u1');
    expect(handle.settings.read('u1', 'stt.routings')!.value).toEqual([]);
  });
});

describe('isByokEnabled vs consoleByokEnabled', () => {
  it('absent key: routing stays on (standalone / grandfather); console infers from authored rows', () => {
    const handle = db();
    expect(isByokEnabled(handle.settings, 'u')).toBe(true);
    expect(consoleByokEnabled(handle.settings, 'u', [])).toBe(false);
    expect(consoleByokEnabled(handle.settings, 'u', [{ language: 'en' }])).toBe(true);
  });

  it('explicit false is OFF for both; explicit true is ON for both', () => {
    const handle = dbWithUser('u');
    handle.settings.write('u', BYOK_ENABLED_KEY, false);
    expect(isByokEnabled(handle.settings, 'u')).toBe(false);
    expect(consoleByokEnabled(handle.settings, 'u', [{ language: 'en' }])).toBe(false);
    handle.settings.write('u', BYOK_ENABLED_KEY, true);
    expect(isByokEnabled(handle.settings, 'u')).toBe(true);
    expect(consoleByokEnabled(handle.settings, 'u', [])).toBe(true);
  });
});

describe('authoredRoutings', () => {
  it('drops seed-marked rows and keeps unmarked ones', () => {
    expect(authoredRoutings([
      { language: 'zh', provenance: SEED_PROVENANCE },
      { language: 'en', engine_id: 'deepgram' },
    ])).toEqual([{ language: 'en', engine_id: 'deepgram' }]);
    expect(authoredRoutings(null)).toEqual([]);
  });
});

describe('loadRoutings honors the switch', () => {
  it('explicit false drops user rows and keeps seed rows', () => {
    const handle = dbWithUser('u');
    handle.settings.write('u', 'stt.routings', [
      { language: 'zh', engine_id: 'funasr', provenance: SEED_PROVENANCE },
      { language: 'en', engine_id: 'deepgram', api_key: 'sk' },
    ]);
    handle.settings.write('u', BYOK_ENABLED_KEY, false);
    expect(loadRoutings(handle.settings, 'u')).toEqual([
      { language: 'zh', engine_id: 'funasr', provenance: SEED_PROVENANCE },
    ]);
  });

  it('absent key returns every row (reverse control: the filter is the switch)', () => {
    const handle = dbWithUser('u');
    const rows = [
      { language: 'zh', engine_id: 'funasr', provenance: SEED_PROVENANCE },
      { language: 'en', engine_id: 'deepgram', api_key: 'sk' },
    ];
    handle.settings.write('u', 'stt.routings', rows);
    expect(loadRoutings(handle.settings, 'u')).toEqual(rows);
  });
});

describe('console TEST endpoint check (relay role of checkDialTarget, NR-15)', () => {
  // No real DNS: every hostname resolves through the fake below.
  const relay = (...addresses: string[]): DialCheckOptions => ({
    role: 'relay',
    extraPrivateCidrs: [],
    resolveHost: async () => addresses.map((address) => ({ address, family: address.includes(':') ? 6 as const : 4 as const })),
  });
  const ok = async (endpoint: string, opts: DialCheckOptions = relay()): Promise<boolean> => (await checkDialTarget(endpoint, opts)).ok;

  it('accepts public http(s)/ws(s) and refuses loopback / metadata / private / junk', async () => {
    expect(await ok('https://asr.example.com/v1', relay('93.184.216.34'))).toBe(true);
    expect(await ok('wss://asr.example.com/ws', relay('93.184.216.34'))).toBe(true);
    expect(await ok('http://10.0.0.68:10095')).toBe(false); // private: a user endpoint on the relay must be public
    expect(await ok('http://127.0.0.1:9/v1')).toBe(false);
    expect(await ok('http://localhost/v1')).toBe(false);
    expect(await ok('http://169.254.169.254/latest')).toBe(false);
    expect(await ok('file:///etc/passwd')).toBe(false);
    expect(await ok('not-a-url')).toBe(false);
    expect(await ok('')).toBe(false);
  });

  it('a hostname is judged by what it resolves to, not by its spelling', async () => {
    const result = await checkDialTarget('http://asr.attacker.example/v1', relay('169.254.169.254'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/not a valid engine endpoint/);
  });

  it('refuses when ANY resolved address is dangerous, not just the first', async () => {
    expect(await ok('http://asr.example.com/v1', relay('93.184.216.34', '169.254.169.254'))).toBe(false);
  });

  it('refuses IPv4-mapped IPv6 spellings and IPv6 link-local; accepts a public IPv6 address', async () => {
    expect(await ok('http://[::ffff:169.254.169.254]/v1')).toBe(false);
    expect(await ok('http://asr.example.com/v1', relay('::ffff:169.254.169.254'))).toBe(false);
    expect(await ok('http://asr.example.com/v1', relay('fe80::1'))).toBe(false);
    expect(await ok('http://asr.example.com/v1', relay('2606:4700::1111'))).toBe(true);
  });

  it('a hostname that fails to resolve is not dialled', async () => {
    const result = await checkDialTarget('http://nowhere.example/v1', {
      role: 'relay',
      resolveHost: async () => { throw new Error('ENOTFOUND nowhere.example'); },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe('unresolved');
  });
});
