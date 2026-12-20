// NR-80 (DW-1, 2026-12-16) — the main window says the FULL reason why nothing
// was typed; the capsule keeps the short one. Contract: docs/rebuild/
// 15-UI-STATE-COPY.md §2.5c addendum (「词必须一致，详略可以不同」 for the
// reason sentence).
//
// Asserted on the RENDERED timeline row (CLAUDE.md ⑥: the deliverable is what
// the user sees on that screen), plus the catalogue shape the row reads.

import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TimelineRow } from '../types';
import type { RetentionFacts } from '../timeline-store';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires -- hoisted before imports
  const { reactive, ref } = require('vue') as typeof import('vue');
  return {
    entries: ref<TimelineRow[]>([]),
    timelineFailure: ref<null>(null),
    timelineQuery: ref(''),
    timelineRetention: ref<RetentionFacts>({ kept: 0, cutoff: null, cutoffs: { text: null, images: null } }),
    timelineStorageFailed: ref(false),
    mobileNames: reactive<Record<string, string>>({}),
    mobileMachines: reactive<Record<string, string | null>>({}),
    timeline: {
      edit: vi.fn(),
      remove: vi.fn(),
      reInject: vi.fn(),
      refresh: vi.fn(),
      search: vi.fn(),
      clearSearch: vi.fn(),
      clearFailure: vi.fn(),
      textOf: vi.fn(),
      allRows: vi.fn(() => [] as TimelineRow[]),
    },
    rowImage: vi.fn(async () => null),
  };
});

vi.mock('../../main-window/store', () => ({
  entries: h.entries,
  timelineFailure: h.timelineFailure,
  timelineQuery: h.timelineQuery,
  timelineRetention: h.timelineRetention,
  timelineStorageFailed: h.timelineStorageFailed,
  mobileNames: h.mobileNames,
  mobileMachines: h.mobileMachines,
  timeline: h.timeline,
  rowImage: h.rowImage,
}));

const TimelinePage = (await import('../../main-window/TimelinePage.vue')).default;
const { setLocale } = await import('../strings');
const { UI_LOCALES } = await import('./locale');
const {
  INJECT_FAIL_REASON,
  INJECT_FAIL_REASON_CATALOGUES,
  INJECT_FAIL_REASON_FULL,
  INJECT_FAIL_REASON_FULL_CATALOGUES,
} = await import('./capsule');

function row(over: Partial<TimelineRow> = {}): TimelineRow {
  return {
    id: 'req:1',
    mode: 'realtime',
    status: 'failed',
    edited: false,
    source_text: null,
    output_text: 'one sentence',
    created_at: '2026-12-16T10:00:00.000Z',
    updated_at: '2026-12-16T10:00:00.000Z',
    entry_type: 'transcript',
    control_kind: null,
    control_outcome: null,
    thumb_b64: null,
    full_image: false,
    target: null,
    cached_cause: 'INJECT_CLIPBOARD_FAIL',
    focus_process: null,
    focus_evidence: null,
    mobile_id: null,
    device_label: null,
    duration_ms: null,
    channel: 'lan',
    ...over,
  };
}

/** Vue SSR escapes text; compare against the same escaping. */
function escaped(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

afterEach(() => {
  h.entries.value = [];
  setLocale('zh-CN');
});

describe('NR-80 — one full reason per code, in every locale', () => {
  it('covers exactly the short catalogue\'s codes, non-empty, and every code is exposed', () => {
    const codes = Object.keys(INJECT_FAIL_REASON_CATALOGUES.en).sort();
    for (const loc of UI_LOCALES) {
      const full = INJECT_FAIL_REASON_FULL_CATALOGUES[loc];
      expect(Object.keys(full).sort(), `${loc} codes`).toEqual(codes);
      for (const code of codes) {
        expect((full as Record<string, string>)[code]?.trim().length, `${loc} ${code}`).toBeGreaterThan(0);
      }
    }
    expect(Object.keys(INJECT_FAIL_REASON_FULL).sort(), 'exposed getters').toEqual(codes);
  });

  it('the full sentence is not the short one', () => {
    setLocale('en');
    for (const code of Object.keys(INJECT_FAIL_REASON_CATALOGUES.en)) {
      expect(INJECT_FAIL_REASON_FULL[code], code).not.toBe(INJECT_FAIL_REASON[code]);
    }
  });
});

describe('NR-80 — the main window row renders the full reason', () => {
  it('a failed row and an uncertain row show the full sentence, not the capsule\'s short one', async () => {
    setLocale('en');
    for (const [status, code] of [
      ['failed', 'INJECT_CLIPBOARD_FAIL'],
      ['cached', 'INJECT_SUBMISSION_UNCERTAIN'],
    ] as const) {
      h.entries.value = [row({ status, cached_cause: code })];
      const html = await renderToString(createSSRApp(TimelinePage));
      expect(html, `${code} full`).toContain(escaped(INJECT_FAIL_REASON_FULL[code]!));
      expect(html, `${code} short`).not.toContain(escaped(INJECT_FAIL_REASON[code]!));
    }
  });
});
