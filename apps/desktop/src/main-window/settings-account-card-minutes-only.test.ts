// The account card of the REAL Settings page (owner 2026-12-28: only minutes are
// promised, and no screen shows how much AI processing an account has used).
//
// cloud-account-card.test.ts renders the card component on its own. What the reader
// sees is the card inside SettingsPage.vue, so this file renders that page, in every
// language, and looks at the row that lost its second half. Two things are replaced:
// the signed-in state (server rendering runs no onMounted, so the page would stay
// signed out) and the binding that asks the relay. The answer itself goes through the
// production parser and the production card builder.

import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from './SettingsPage.vue';
import { S, setLocale, UI_LOCALES, type UiLocale } from '../lib/strings';

const NOW = Date.UTC(2026, 11, 29, 12);

vi.mock('../lib/channel', async (original) => {
  const real = await original<typeof import('../lib/channel')>();
  return { ...real, EMPTY_CLOUD_STATUS: { ...real.EMPTY_CLOUD_STATUS, key_set: true, readiness: 'ready' } };
});
vi.mock('../lib/use-cloud-account', async () => {
  const { ref } = await import('vue');
  const { deriveAccountCard, parseLiveAccount } = await import('../lib/cloud-account');
  return {
    useCloudAccount: (cloud: { value: never }) => {
      const raw = {
        outcome: 'ok' as const,
        fetched_at: Math.floor(NOW / 1000),
        detail: null,
        me: { user: { id: 'u-1', email: 'reader@example.com', display_name: 'reader', plan: 'pro' } },
        summary: {
          plan: { plan: 'pro', source: 'creem', quota_exempt: false, cycle: 'monthly', state: 'active', expires_at: null },
          quota: {
            stt: { used_min: 300, limit_min: 1200 },
            llm: { used: 7_770_000, used_in: 999_999_999, limit: 8_880_000 },
            month: '2026-12',
            period: { start: '2026-12-10', end: '2027-01-10' },
          },
          devices: { pc_count: 1, mobile_count: 1 },
        },
      };
      const account = parseLiveAccount(raw);
      const card = deriveAccountCard({
        cloud: cloud.value,
        raw,
        lastLive: account === null ? null : { account, at: raw.fetched_at },
        loading: false,
        nowMs: NOW,
      });
      return { card: ref(card), refresh: async () => undefined };
    },
  };
});

afterEach(() => setLocale('zh-CN'));

/** The account section, from its id to the next section. */
async function accountSection(loc: UiLocale): Promise<string> {
  setLocale(loc);
  const html = await renderToString(createSSRApp({ render: () => h(SettingsPage, { platform: 'windows' }) }));
  const from = html.indexOf('id="set-account"');
  const to = html.indexOf('id="set-stt"');
  expect(from, 'the account section is on the page').toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  return html.slice(from, to);
}

describe('Settings > Account shows minutes and nothing about AI processing', () => {
  for (const loc of UI_LOCALES as readonly UiLocale[]) {
    it(`${loc}`, async () => {
      const html = await accountSection(loc);
      // Positive control: the row is there, with this account's own minutes.
      const minutes = S.cloud_usage_minutes.replace('{used}', '300').replace('{limit}', '1200');
      expect(html).toContain(`>${minutes}</div>`);
      expect(html).toContain('width:25%');
      // One bar, no second fill, no mark in the middle.
      expect(html.match(/qg-fill/g)).toHaveLength(1);
      expect(html).not.toContain('qg-tick');
      // None of the AI figures, in any rounding.
      expect(html).not.toMatch(/7[.,]8|7770000|8[.,]9|8880000|999999999/);
    });
  }

  it('the gauge row holds the bar, the minutes and the reset date, and no empty box', async () => {
    const html = (await accountSection('en')).replace(/<!--[\s\S]*?-->/g, '');
    const qg = html.slice(html.indexOf('<div class="qg"'), html.indexOf('<div class="ca-sep"'));
    const boxes = [...qg.matchAll(/<div class="(qg-[a-z]+)/g)].map((m) => m[1]);
    expect(boxes).toEqual(['qg-track', 'qg-fill', 'qg-min', 'qg-reset']);
    // Only the bar itself has no text.
    const empty = [...qg.matchAll(/<(?:div|span) class="([^"]*)"[^>]*><\/(?:div|span)>/g)].map((m) => m[1]);
    expect(empty).toEqual(['qg-fill min']);
  });
});
