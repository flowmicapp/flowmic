// NR-424: a text that went into a window that shows another computer (RustDesk, a VNC viewer) is
// said to have been sent there, on the timeline page and on the capsule. Before, both said that it
// was injected or put in, and on a Mac at the other end nothing had appeared.
// Contract: docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §0.
// The real store takes the verdict, and the real page and the real capsule are rendered.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InjectResult, ReportingKvStore, TimelineRow, TimelineTransport } from '../lib/types';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires -- hoisted before imports
  const { reactive, ref } = require('vue') as typeof import('vue');
  return {
    entries: ref<TimelineRow[]>([]),
    timelineFailure: ref<null>(null),
    timelineQuery: ref(''),
    timelineRetention: ref({ kept: 0, cutoff: null, cutoffs: { text: null, images: null } }),
    timelineStorageFailed: ref(false),
    mobileNames: reactive<Record<string, string>>({}),
    mobileMachines: reactive<Record<string, string | null>>({}),
    timeline: { allRows: () => [] as TimelineRow[] },
    rowImage: async () => null,
  };
});
vi.mock('./store', () => h);

const { createSSRApp } = await import('vue');
const { renderToString } = await import('vue/server-renderer');
const TimelinePage = (await import('./TimelinePage.vue')).default;
const CapsuleApp = (await import('../capsule/CapsuleApp.vue')).default;
const capsule = await import('../capsule/controller');
const { TimelineStore } = await import('../lib/timeline-store');
const { S, S_BY_LOCALE } = await import('../lib/strings');
const { setLocale, UI_LOCALES } = await import('../lib/strings/locale');

class MemStore implements ReportingKvStore {
  m = new Map<string, string>();
  get(k: string): string | null { return this.m.get(k) ?? null; }
  set(k: string, v: string): boolean { this.m.set(k, v); return true; }
}
const transport: TimelineTransport = {
  async reInjectLocally() { return null; },
  async reInjectImageLocally() { return null; },
  async rowImage() { return null; },
  dropRowImages() { /* nothing to drop */ },
};

const sent = (over: Partial<InjectResult> = {}): InjectResult => ({
  ok: true,
  mode: 'clipboard',
  inject_target: { window_title: '123 456 789 - RustDesk', process_name: 'rustdesk', injected_at: '2026-12-29T10:00:00.000Z' },
  focus_window: { window_title: '123 456 789 - RustDesk', process_name: 'rustdesk' },
  // The strongest reading there is: a box of RustDesk's own, not of the other computer.
  focus_evidence: 'editable',
  to_other_computer: true,
  channel: 'lan',
  row_id: 'req:1',
  ...over,
});

function store(old?: MemStore, entry_type?: 'image') {
  const kv = old ?? new MemStore();
  const s = new TimelineStore(transport, kv, () => 1_000);
  if (!old) {
    s.onHistoryUpdated({
      id: 'req:1', mode: 'realtime', status: 'injected', source_text: null, output_text: 'hello',
      created_at: '2026-12-29T10:00:00.000Z', updated_at: '2026-12-29T10:00:00.000Z', entry_type,
    } as never, 'lan');
  }
  return { s, kv };
}

async function page(rows: TimelineRow[]): Promise<{ says: string; tip: string | null }> {
  h.entries.value = rows;
  const html = await renderToString(createSSRApp(TimelinePage));
  const tag = /<span class="[^"]*st-tag[^"]*"([^>]*)>([^<]*)<\/span>/.exec(html);
  if (!tag) throw new Error('no status on the page');
  return { says: tag[2]!, tip: /title="([^"]*)"/.exec(tag[1]!)?.[1] ?? null };
}

async function card(result: InjectResult): Promise<string> {
  capsule.onInjectResult(result);
  capsule.state.form = 'just_injected';
  const html = await renderToString(createSSRApp(CapsuleApp));
  return /<span class="oktxt"[^>]*>([\s\S]*?)<\/span>/.exec(html)![1]!.replace(/<[^>]*>/g, '').trim();
}

const plain = (t: string): string => t.replace(/'/g, '&#39;').replace(/"/g, '&quot;');

beforeEach(() => setLocale('en'));

describe('NR-424: a text for another computer', () => {
  it('the row and the capsule say that it was sent there, and the row says how to paste it on a Mac', async () => {
    const { s } = store();
    s.onInjectResult(sent());
    expect(await page(s.allRows())).toEqual({
      says: '✓ Sent to the other computer → 123 456 789 - RustDesk',
      tip: S.st_sent_other_tip,
    });
    expect(await card(sent())).toBe('Sent to the other computer → 123 456 789 - RustDesk');
  });

  it('a window of this computer is spoken of as before', async () => {
    const { s } = store();
    s.onInjectResult(sent({ to_other_computer: undefined }));
    const there = await page(s.allRows());
    expect(there.says).toBe('✓ Injected → 123 456 789 - RustDesk (input confirmed)');
    expect(there.tip).toContain('RustDesk');
    expect(await card(sent({ to_other_computer: undefined, focus_evidence: 'unknown' }))).toContain(S.cap_delivered);
  });

  it('a picture has no tip: the tip is about a text, and the old one says that it is in', async () => {
    const { s } = store(undefined, 'image');
    s.onInjectResult(sent());
    expect(await page(s.allRows())).toEqual({ says: '✓ Sent to the other computer → 123 456 789 - RustDesk', tip: null });
  });

  it('is still said after a restart, and the next verdict decides anew', async () => {
    const { s, kv } = store();
    s.onInjectResult(sent());
    const again = store(kv).s;
    expect((await page(again.allRows())).says).toBe('✓ Sent to the other computer → 123 456 789 - RustDesk');
    again.onInjectResult(sent({ to_other_computer: undefined, inject_target: { window_title: 'notes', process_name: 'notepad', injected_at: '2026-12-29T10:01:00.000Z' } }));
    expect((await page(again.allRows())).says).not.toContain('other computer');
    again.onInjectResult(sent());
    again.onInjectResult({ ok: false, mode: 'clipboard', error: 'INJECT_CLIPBOARD_FAIL', channel: 'lan', row_id: 'req:1' });
    expect((await page(again.allRows())).says).toContain(S.st_failed);
  });

  it.each([...UI_LOCALES])('%s: three different words, and one word on both screens', async (loc) => {
    setLocale(loc);
    const words = S_BY_LOCALE[loc];
    expect(new Set([words.st_sent_other, words.st_delivered, words.st_injected]).size).toBe(3);
    const { s } = store();
    s.onInjectResult(sent());
    const there = await page(s.allRows());
    expect(there.says).toBe(plain(`✓ ${words.st_sent_other} → 123 456 789 - RustDesk`));
    expect(there.tip).toBe(plain(words.st_sent_other_tip));
    expect(await card(sent())).toContain(plain(words.st_sent_other));
  });
});
