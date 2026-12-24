// The desktop refuses the WHOLE update list over one field it cannot read, and
// then no computer gets updates. So the relay must never serve a list the desktop
// or the phone would refuse. The same lists go to all three real parsers; the
// other two readers are named in verify/fixtures/update-list-cases.json.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateUpdateManifest } from '../src/http/update-routes';

interface Case { part: string; json: string; desktop: boolean; phone: boolean; relay: boolean; why?: string }
const read = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const { parts, cases } = JSON.parse(read('verify/fixtures/update-list-cases.json')) as { parts: [string, string][]; cases: Case[] };
const listWith = (part: string, json: string): string =>
  parts.reduce((text, [name, usual]) => (name === 'list' ? (part === name ? json : usual) : text.replace(`@${name}@`, () => (name === part ? json : usual))), '');
const verdict = (text: string) => validateUpdateManifest(JSON.parse(text));

describe('the relay, the desktop and the phone about the same update list', () => {
  it('no case lets the relay say yes where another reader says no, and its extra strictness is explained', () => {
    expect(cases.length).toBeGreaterThan(100);
    for (const c of cases) {
      const both = c.desktop && c.phone;
      if (c.relay) expect(both, `${c.part} ${c.json}`).toBe(true);
      expect(c.why !== undefined, `${c.part} ${c.json}: "why" is for a refusal only the relay makes`).toBe(both && !c.relay);
    }
  });

  it.each(cases)('$part = $json => $relay', (c) => {
    expect(verdict(listWith(c.part, c.json)).ok).toBe(c.relay);
  });

  it('a list too long for the desktop to read is refused, one that just fits is not', () => {
    // The desktop stops reading there (fetch.rs); its parser never sees the length.
    expect(read('apps/desktop/src-tauri/src/update/fetch.rs')).toContain('const MAX_MANIFEST_BYTES: u64 = 512 * 1024;');
    const withPad = (n: number) => verdict(listWith('locale', `"locale": "${'\u00e9'.repeat(n)}",`));
    const usual = withPad(0);
    if (!usual.ok) throw new Error('the usual list must be accepted');
    const room = 512 * 1024 - Buffer.byteLength(JSON.stringify(usual.manifest));
    expect(withPad(Math.floor(room / 2)).ok).toBe(true);
    expect(withPad(Math.floor(room / 2) + 1)).toEqual({ ok: false, reason: 'too_large' });
  });

  it('a whole number written another way is served as the plain number the desktop reads', () => {
    for (const written of ['1e3', '1000.0']) {
      const v = verdict(listWith('size', written));
      expect(v.ok && JSON.stringify(v.manifest)).toContain('"size":1000}');
    }
  });

  it('the list that was live on 2026-12-23 is accepted and served unchanged', () => {
    const live = JSON.parse(read('verify/fixtures/update-list-0.5.6.json')) as unknown;
    expect(validateUpdateManifest(live)).toEqual({ ok: true, manifest: live });
  });
});
