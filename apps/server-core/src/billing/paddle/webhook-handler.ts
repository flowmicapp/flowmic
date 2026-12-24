// SPEC-REF:
//   docs/archive/strategy/2026-08-01-d1-paddle-sandbox-design.md §5.3 (the ordered
//     pipeline and the event table below are from there), §5.2 (signature),
//     §3.2/§3.3 (the two tables), §3.3-bis (outcome vocabulary)
//   apps/server-core/src/db/repos/billing.repo.ts (the obligations its rule-④
//     HONESTY MARKER hands this file: normalize occurred_at, compare it, map
//     price_id → tier — all three are met below and nowhere else)
//   CLAUDE.md red line: no silent failure / one value answers only one question /
//     human review for four sensitive-path classes (billing)
//   *** HUMAN-AUDIT SENSITIVE (billing) — reviewable in isolation ***
//
// The whole webhook decision, as a PURE-ish function: bytes in, `{status, body}`
// out, with the repo and the clock injected. No `req`, no `res`, no socket — so
// the ORDER of the steps (which is the security property; see below) is unit
// testable without an http server.
//
// D1 §5.3 order, not a single step may be reordered, and what each step protects:
//   1. bounded read ......... http/paddle-routes.ts (needs the stream)
//   2. verify signature ..... FIRST, so an unsigned body never reaches the DB
//   3. parse the envelope ... 400, and still no DB write
//   4. claimEvent ........... the notice is on record before anything else happens
//   ── from here to 7: ONE transaction, all of it or none of it ──
//   4b. the idempotency gate  recorded AND finished ⇒ 200 duplicate, STOP
//   5. claim a human ........ unmapped + 200 (a 4xx makes Paddle retry forever)
//   6. route + ordering ..... stale events do not overwrite newer state
//   7. finishEvent .......... the ledger row gets its verdict, then 200
//
// ── WHERE ONE NOTICE BECOMES FINAL (NR-383, 2026-12-22) ────────────────────
// At the COMMIT after step 7, and nowhere earlier. The writes that belong to one
// notice are its effect (one of: the one-time purchase row; the refund
// confirmation; the subscription row, together with the `users.plan` mirror that
// bootstrap-billing-deps.ts hangs on it) and the verdict in `billing_events`.
// They commit together, so a row that says `applied` has its effect and a row
// that is still `pending` has none. (A `pending` row left by a build before this
// one may have its effect already; handling it again writes the same values.)
//
// The claim of step 4 is deliberately OUTSIDE: it commits first, so a notice we
// could not handle leaves a visible `pending` row (`GET /api/cloud/billing/orphans`)
// instead of leaving nothing. It is not the gate by itself. Until 0.5.9 it was:
// a resend of a notice whose first handling had failed was answered 「duplicate」,
// and that payment never took effect.
//
// ── WHY EVERY REFUSAL BELOW STEP 4 IS A 200 ────────────────────────────────
// Paddle retries any non-2xx, with backoff, for days. A 4xx for 「we could not
// tell whose subscription this is」 buys nothing — the next delivery is the same
// bytes and we will fail to recognise it again — while filling the ledger and
// the log with a loop. The refusal is recorded as an `outcome` instead, which is
// the visible half of no silent failure: nothing is dropped, it is written down.
// 401 (bad signature) and 400 (unreadable body) stay non-2xx because those two
// CAN come good on a retry: a rotated secret or a truncated body.

import type { Plan } from '@flowmic/protocol';
import type { TransactionRunner } from '../../db/tx';
import type { BillingRepo, EventOutcome, PaddleSubRow } from '../../db/repos/billing.repo';
import type { UserRepo } from '../../db/repos/user.repo';
import { log } from '../../log';
import type { BillingProviderAdapter, SubscriptionFacts, WebhookEnvelope } from '../webhook-types';

/** Refusal codes. HTTP-LOCAL strings, deliberately NOT protocol `ErrorCode`s —
 *  the same choice `PRESENCE_AUTH_REQUIRED` and the `DIAG_*` codes made. A
 *  protocol code is the cross-boundary vocabulary that carries bilingual
 *  user-facing copy and rides the count guard; these are read by Paddle's
 *  delivery log and by an operator with curl, never by a FlowMic client, and
 *  minting protocol codes with no client reader is exactly the façade this repo
 *  retired `CLOUD_SESSION_NO_HISTORY` for. */
export const PADDLE_SIGNATURE_INVALID = 'PADDLE_SIGNATURE_INVALID';
export const PADDLE_ENVELOPE_INVALID = 'PADDLE_ENVELOPE_INVALID';

/** 🔴 `applied`, NOT `ignored`, and the distinction is the whole point of the
 *  reconciliation view: `ignored` means 「we do not know this event type」, and
 *  an operator seeing it should ask whether we are missing something. These two
 *  ARE known and we chose to do nothing to the subscription. Marking them
 *  `ignored` would make "unknown event" and "known no-op" the same value — one
 *  value answering two questions, and the one that gets buried is the one that
 *  needs a human. */
const LEDGER_ONLY_DETAIL = 'ledger-only by policy (D1 §5.3): recorded, subscription state deliberately unchanged';

export interface BillingWebhookDeps {
  /**
   * WHICH PROVIDER SENT THIS. Supplies signature verification and envelope
   * parsing and nothing else — see BillingProviderAdapter.
   *
   * 🔴 IT IS A DEPENDENCY, NOT A LOOKUP FROM THE BODY. Choosing the adapter by
   * sniffing the payload would let the sender pick which secret its bytes are
   * checked against, which is the whole ballgame: a Creem-shaped body posted to
   * the Paddle route would be verified with the Creem secret and accepted. The
   * route decides, from configuration, before a byte is read.
   */
  adapter: BillingProviderAdapter;
  repo: BillingRepo;
  /** The transaction the effect and the verdict of one notice share. It must be
   *  over the SAME connection as `repo` (`db.transact` beside `db.billing`).
   *  🔴 Required, never defaulted to 「just run it」: db/tx.ts says why. */
  transact: TransactionRunner;
  /** ONLY `findById`, and it is not optional: `paddle_subscriptions.user_id` has
   *  `REFERENCES users(id)` and `PRAGMA foreign_keys = ON` is set in schema.ts,
   *  so upserting a user id that does not exist THROWS. That throw becomes a
   *  500, and every resend throws again until the provider gives up. D1 §5.3
   *  step 5 says to read `custom_data.flowmic_user_id` but never says to check
   *  that it names a real account; this is that check. */
  users: Pick<UserRepo, 'findById'>;
  secret: string;
  toleranceSec: number;
  /** `config.paddle.priceTiers` — 🔴 THE ONLY price_id → tier mapping. An
   *  unmapped price is a ledger row, never a guessed tier (D1 §5.3). */
  priceTiers: Readonly<Record<string, Plan>>;
  now?: () => number;
}

export interface WebhookResponse {
  status: number;
  body: Record<string, unknown>;
}

/** price ids + config → the tier to store, or the sentence explaining why we
 *  will not guess one. */
type TierVerdict = { ok: true; tier: Plan; price_id: string | null } | { ok: false; detail: string };

function resolveTier(
  priceIds: readonly string[],
  priceTiers: Readonly<Record<string, Plan>>,
  existing: PaddleSubRow | null,
): TierVerdict {
  if (priceIds.length === 0) {
    // An event that names no price (some `subscription.paused` payloads) is not
    // a tier change — carry the row's tier over. With no row there is nothing to
    // carry and nothing to guess: 🔴 never default to 'pro', and not to 'free'
    // either (that would silently downgrade a paying account).
    if (existing !== null) return { ok: true, tier: existing.tier, price_id: existing.price_id };
    return { ok: false, detail: 'event names no price id and there is no existing subscription row to inherit a tier from' };
  }
  const hits: { id: string; tier: Plan }[] = [];
  for (const id of priceIds) {
    const tier = priceTiers[id];
    if (tier !== undefined) hits.push({ id, tier });
  }
  const first = hits[0];
  if (first === undefined) {
    return { ok: false, detail: `no configured tier for price id(s) ${priceIds.join(', ')} — see FLOWMIC_PADDLE_PRICE_TIERS` };
  }
  const distinct = new Set(hits.map((h) => h.tier));
  if (distinct.size > 1) {
    // A subscription whose items map to two different tiers has no single right
    // answer. Picking one (the first, the highest, the cheapest) would be a
    // guess wearing a rule; the ledger row says so and a human decides.
    return { ok: false, detail: `price ids map to conflicting tiers: ${hits.map((h) => `${h.id}=>${h.tier}`).join(', ')}` };
  }
  return { ok: true, tier: first.tier, price_id: first.id };
}

/** absent (`undefined`) ⇒ keep what the row has; explicitly `null` ⇒ clear it.
 *  The two cases are separated in envelope.ts's `statedString`; this is the one
 *  place that spends the distinction. */
function merge(stated: string | null | undefined, existing: string | null): string | null {
  return stated === undefined ? existing : stated;
}

export function handlePaddleWebhook(
  deps: BillingWebhookDeps,
  input: { rawBody: string; signature: string | undefined },
): WebhookResponse {
  const nowMs = deps.now?.() ?? Date.now();
  const receivedAt = new Date(nowMs).toISOString();

  // ── step 2 · signature ────────────────────────────────────────────────────
  const verdict = deps.adapter.verifySignature(input.rawBody, input.signature, deps.secret, deps.toleranceSec, nowMs);
  if (!verdict.ok) {
    // 🔴 D1 §5.2 ⑤ — the skew is logged on EVERY verification, pass or fail.
    // The window is five seconds wide; when someone eventually asks "why do we
    // occasionally refuse" this number is the only instrument that can answer, and a number
    // that is only recorded on the days nothing is wrong is not an instrument.
    // The secret is not here and never will be (signature.ts's own red line).
    log.warn(`${deps.adapter.id} webhook: signature refused`, {
      reason: verdict.reason,
      ts_skew_sec: verdict.tsSkewSec ?? null,
      tolerance_sec: deps.toleranceSec,
      body_bytes: input.rawBody.length,
    });
    // The reason IS echoed. It gives an attacker nothing (they know their own
    // timestamp, and the HMAC is unforgeable either way) and it gives whoever
    // is holding a curl the one fact that separates "the clock is wrong" from "the key is wrong".
    return { status: 401, body: { ok: false, error: PADDLE_SIGNATURE_INVALID, reason: verdict.reason } };
  }
  log.info(`${deps.adapter.id} webhook: signature ok`, { ts_skew_sec: verdict.tsSkewSec, tolerance_sec: deps.toleranceSec });

  // ── step 3 · envelope ─────────────────────────────────────────────────────
  let raw: unknown;
  try {
    raw = JSON.parse(input.rawBody);
  } catch {
    log.warn(`${deps.adapter.id} webhook: body is signed but is not JSON`, { body_bytes: input.rawBody.length });
    return { status: 400, body: { ok: false, error: PADDLE_ENVELOPE_INVALID, detail: 'body is not JSON' } };
  }
  const parsed = deps.adapter.parseEnvelope(raw);
  if (!parsed.ok) {
    log.warn(`${deps.adapter.id} webhook: envelope rejected`, { reason: parsed.reason });
    return { status: 400, body: { ok: false, error: PADDLE_ENVELOPE_INVALID, detail: parsed.reason } };
  }
  const env = parsed.envelope;

  // ── step 4 · put it on record ─────────────────────────────────────────────
  // 🔴 Keyed on `event_id` (the EVENT), never `notification_id` (this DELIVERY
  // ATTEMPT — Paddle mints a new one per retry, so deduping on it would let
  // every retry through and the table would exist without ever having worked).
  const firstDelivery = deps.repo.claimEvent({
    event_id: env.event_id,
    notification_id: env.notification_id,
    event_type: env.event_type,
    occurred_at: env.occurred_at,
    received_at: receivedAt,
  });

  // ── steps 4b to 7 · one transaction ───────────────────────────────────────
  // The gate is read INSIDE it, under the write lock: whoever holds the lock
  // second finds the verdict of the first.
  const concluded = deps.transact((): Conclusion | null => {
    if (!deps.repo.isEventUnfinished(env.event_id)) return null;
    const verdict = applyNotice(deps, env, nowMs, receivedAt);
    deps.repo.finishEvent(env.event_id, {
      subscription_id: verdict.subscription_id,
      user_id: verdict.user_id,
      outcome: verdict.outcome,
      detail: verdict.detail,
    });
    return verdict;
  });
  if (concluded === null) {
    // 🔴 200, or Paddle redelivers forever. Zero side effects: the repo's
    // conflict arm has already bumped `redelivery_count`, so "how many times it's been redelivered"
    // is recorded without touching `outcome` — two questions, two columns.
    log.info(`${deps.adapter.id} webhook: redelivery of an event we already own`, {
      event_id: env.event_id,
      event_type: env.event_type,
      notification_id: env.notification_id,
    });
    return { status: 200, body: { ok: true, duplicate: true } };
  }
  // Logged after the commit, so the line cannot name an effect that was undone.
  log.info(`${deps.adapter.id} webhook: concluded`, {
    event_id: env.event_id,
    event_type: env.event_type,
    outcome: concluded.outcome,
    detail: concluded.detail,
    // true ⇒ an earlier delivery was recorded and its handling never completed.
    after_unfinished_delivery: !firstDelivery,
    ...(concluded.user_id !== undefined ? { user_id: concluded.user_id } : {}),
    ...(concluded.subscription_id !== undefined ? { subscription_id: concluded.subscription_id } : {}),
  });
  return { status: 200, body: { ok: true, duplicate: false, outcome: concluded.outcome } };
}

/** What handling a notice came to: the ledger row's verdict, before it is written. */
interface Conclusion {
  outcome: EventOutcome;
  detail: string;
  subscription_id?: string | null;
  user_id?: string | null;
}

function conclude(
  outcome: EventOutcome,
  detail: string,
  ids: { subscription_id?: string | null; user_id?: string | null } = {},
): Conclusion {
  return { ...ids, outcome, detail };
}

/** Steps 5 and 6: write the effect of one notice and say what it came to.
 *  🔴 Only ever called inside `deps.transact`, by the function above. It may
 *  throw at any point; whatever it wrote until then is undone. */
function applyNotice(deps: BillingWebhookDeps, env: WebhookEnvelope, nowMs: number, receivedAt: string): Conclusion {
  // ── step 6a · WHICH EVENT IS THIS — asked BEFORE 「whose is it」 ────────────
  //
  // ⚠️ THIS IS A DELIBERATE DEPARTURE from D1 §5.3's numbering, which puts claiming
  // the owner (step 5) ahead of routing by event_type (step 6). Taken literally, an unrelated
  // Paddle notification — `address.updated`, `payout.paid`, anything from a
  // product we do not sell — carries no `custom_data` and no subscription, so it
  // would fall out of step 5 as `unmapped` and never reach step 6 at all. The
  // ledger would then use ONE value for two different facts: 「a subscription
  // event whose owner we genuinely failed to identify」 (needs a human today) and
  // 「an event type we do not care about」 (needs nobody, ever) — and the first
  // would be buried under a permanent stream of the second. That is this repo's
  // #1 bug shape, in the very table built to prevent it. §5.3's own table footer
  // states the rule this ordering implements: "everything else uniformly gets outcome:'ignored' and is logged".
  const isSubscriptionEvent = deps.adapter.isSubscriptionEvent(env.event_type);
  if (!isSubscriptionEvent && !deps.adapter.isLedgerOnlyEvent(env.event_type)) {
    return conclude('ignored', 'event_type is not handled this round (D1 §5.3 table)');
  }

  const facts = deps.adapter.readSubscriptionFacts(env);
  const existing = facts.subscription_id === null ? null : deps.repo.getSubscription(facts.subscription_id);

  // ── step 5 · WHOSE IS IT ──────────────────────────────────────────────────
  const userId = claimOwner(deps, facts, existing);

  // ── step 5b · A ONE-TIME PURCHASE, WHICH IS NOT A SUBSCRIPTION ────────────
  //
  // 🔴 THIS SITS ABOVE THE `userId === null` RETURN, DELIBERATELY, AND THAT
  // ORDER IS THE WHOLE POINT. Money has already moved by the time this event
  // exists. If an unattributable paid order fell through the `unmapped` return
  // above, we would have taken $200 and written nothing but a ledger line that
  // names no product and no order — and the buyer, who is waiting for a service,
  // would be invisible to every surface we have. `one_time_purchases.user_id` is
  // nullable for exactly this case: the row is written either way, and the
  // outcome still says a human is needed.
  //
  // ⚠️ Subscriptions are NOT treated this way and must not be: an unattributable
  // subscription event has a durable handle (the subscription id) that a later
  // event or a reconciliation pull can still resolve. A checkout that completed
  // once does not come round again.
  const oneTime = deps.adapter.readOneTimePurchase(env);
  if (oneTime !== null) {
    const written = deps.repo.recordOneTimePurchase({
      order_id: oneTime.order_id,
      provider: deps.adapter.id,
      user_id: userId,
      product_id: oneTime.product_id,
      checkout_id: oneTime.checkout_id,
      transaction_id: oneTime.transaction_id,
      customer_id: oneTime.customer_id,
      amount_minor: oneTime.amount_minor,
      currency: oneTime.currency,
      // The only state a webhook may write. Everything after 'paid' is something
      // a person did, and no incoming event is evidence that they did it.
      state: 'paid',
      // No refund has been asked for at the moment a purchase is recorded, and
      // stating that explicitly is cheaper than relying on a default.
      refund_requested_at: null,
      refund_provider_id: null,
      refund_status: null,
      // What the buyer affirmed at checkout, carried on metadata WE set when we
      // built that checkout — never a value the buyer supplied and never one
      // inferred from the event. Null on any purchase whose checkout we did not
      // build (a payment link shared out of band, a provider-side test order),
      // and null there is the conservative reading: no consent on record means
      // the withdrawal right is intact.
      early_start_consent_at: oneTime.early_start_consent_at,
      withdrawal_waiver_ack_at: oneTime.withdrawal_waiver_ack_at,
      consent_terms_version: oneTime.consent_terms_version,
      scheduled_at: null,
      started_at: null,
      delivered_at: null,
      // Nothing has been delivered, so nobody has been told it was. Stated
      // rather than defaulted, like the refund fields above.
      completion_notice_at: null,
      refunded_at: null,
      note: null,
      created_at: receivedAt,
    });
    const what = `${oneTime.order_id} (${oneTime.product_id ?? 'unknown product'})`;
    if (userId === null) {
      // The row exists AND a human is named as needed. Two facts, both kept.
      return conclude('unmapped', `one-time purchase ${what} recorded with no account attached — ${unmappedOwnerDetail(facts)}`);
    }
    // ⚠️ 'applied' COVERS BOTH ARMS, and the detail is what separates them.
    // `EventOutcome` has no value for 「we already had this row」 — 'stale' is
    // about event ordering and 'ignored' is about unknown event types, so
    // borrowing either would make this the third question that column answers.
    // The distinction lives in the sentence instead, where it is at least
    // readable; if a reconciliation view ever needs to COUNT them, that is the
    // moment to add an outcome value rather than to reinterpret one.
    return conclude(
      'applied',
      written === 'inserted' ? `one-time purchase ${what} recorded` : `one-time purchase ${what} was already recorded — nothing changed`,
      { user_id: userId },
    );
  }

  // ── step 5c · a refund the provider is telling us about ───────────────────
  //
  // 🔴 THE ONLY WRITER OF 'refunded'. Not the route the customer presses (it
  // knows we ASKED, which is a different fact), and not any operator surface,
  // which has no control for it at all. Money going back is the provider's
  // statement and this is where we hear it.
  //
  // ⚠️ IT DOES NOT REQUIRE OUR OWN 'refund_requested' FIRST. A refund issued
  // from Creem's dashboard never passes through our route, and insisting on our
  // prior state would leave that row saying the money was still ours while the
  // customer's console went on offering to withdraw it.
  const refund = deps.adapter.readRefund(env);
  if (refund !== null) {
    if (refund.order_id === null) {
      // 🔴 LOUD, NOT SILENT. A refund we cannot attribute is money that moved
      // and a row we did not update; `unmapped` is what puts it in front of a
      // person. Guessing an order here would be worse than saying we cannot.
      return conclude('unmapped', 'refund event carries no readable order id — nothing to key it on');
    }
    const at = new Date(nowMs).toISOString();
    // 🔴 2026-09-02 audit F3 — CHECKED BEFORE `confirmOneTimeRefund`, not after
    // and not instead of. `refund.order_id` is Paddle's `transaction_id`, which
    // names either a one-time purchase OR a subscription charge — the two live
    // in different tables (`one_time_purchases` vs `refund_requests`), and
    // nothing upstream can say which one this adjustment is for. Before this,
    // the ONLY path tried was `confirmOneTimeRefund`, so every subscription
    // refund (submitted by the withdrawal route in billing-routes.ts, which
    // stamps `transaction_id` on its `refund_requests` row for exactly this
    // moment) missed and fell all the way to 'unmapped' — `paddle_status`
    // stayed frozen at `pending_approval` forever, even once Paddle paid it.
    const subscriptionRefund = deps.repo.confirmRefundRequest(refund.order_id, refund.provider_status);
    if (subscriptionRefund === 'confirmed') {
      return conclude(
        'applied',
        `subscription refund for transaction ${refund.order_id} confirmed (paddle_status=${refund.provider_status ?? 'unknown'})`,
        { user_id: userId },
      );
    }
    const out = deps.repo.confirmOneTimeRefund(
      refund.order_id,
      { refunded_at: at, provider_id: refund.provider_id, provider_status: refund.provider_status },
      at,
    );
    // ⚠️ An order we have never seen is 'unmapped' rather than an error: it may
    // be a refund for something bought outside this system entirely, and the
    // ledger row is how anybody finds out.
    return out === 'confirmed'
      ? conclude('applied', `one-time purchase ${refund.order_id} marked refunded`, { user_id: userId })
      : conclude('unmapped', `refund names order ${refund.order_id}, which this system has no record of`);
  }

  if (userId === null) {
    return conclude('unmapped', unmappedOwnerDetail(facts), { subscription_id: facts.subscription_id });
  }

  if (!isSubscriptionEvent) {
    return conclude('applied', LEDGER_ONLY_DETAIL, { subscription_id: facts.subscription_id, user_id: userId });
  }
  if (facts.subscription_id === null) {
    return conclude('unmapped', 'subscription event carries no data.id — nothing to key a row on', { user_id: userId });
  }

  // ── step 6b · out-of-order guard ────────────────────────────────────────────────────
  //
  // ⚠️ `<`, where D1 §5.3 step 6 writes `occurred_at <= last_occurred_at ⇒
  // stale`. The stamps are truncated to milliseconds (envelope.ts explains why
  // the column's width is fixed at 24), while Paddle stamps to the microsecond —
  // so two genuinely different events microseconds apart normalize to the SAME
  // string, and `<=` would silently drop whichever arrived second. Paddle
  // routinely emits such pairs (`subscription.updated` immediately followed by
  // `subscription.canceled`), and dropping the second one there leaves an
  // account marked active with no expiry, forever.
  // `<` refuses only a STRICTLY older event, which is the whole point of the
  // guard ("an old event must not overwrite newer state"); an exact tie falls through to arrival order,
  // and the ledger records both rows either way.
  // 🔴 ARRIVAL ORDER IS THE ORDER OF THE FIRST DELIVERIES, asked below. A notice
  // that failed and is sent again comes last without being the newer one: an
  // `updated` whose first handling failed must not undo the `canceled` of the
  // same millisecond that was applied in between.
  if (existing !== null && env.occurred_at < existing.last_occurred_at) {
    return conclude(
      'stale',
      `occurred_at ${env.occurred_at} is older than this subscription's ${existing.last_occurred_at} — not applied`,
      { subscription_id: facts.subscription_id, user_id: userId },
    );
  }

  if (
    existing !== null &&
    env.occurred_at === existing.last_occurred_at &&
    deps.repo.eventArrivedBefore(env.event_id, existing.last_event_id)
  ) {
    return conclude(
      'stale',
      `same occurred_at as ${existing.last_event_id}, which first arrived later and is already applied — not applied`,
      { subscription_id: facts.subscription_id, user_id: userId },
    );
  }

  // ── the tier, from the price id and NOWHERE ELSE ──────────────────────────
  const tier = resolveTier(facts.price_ids, deps.priceTiers, existing);
  if (!tier.ok) {
    return conclude('unmapped', tier.detail, { subscription_id: facts.subscription_id, user_id: userId });
  }
  const status = (typeof facts.status === 'string' ? facts.status : undefined) ?? existing?.status ?? null;
  if (status === null) {
    // `paddle_subscriptions.status` is NOT NULL and stores Paddle's own word.
    // With no word in the payload and no row to inherit from, there is nothing
    // truthful to write — and inventing 'active' here would be the fastest way
    // to hand someone a plan they did not buy.
    return conclude('unmapped', 'subscription event carries no status and there is no existing row to inherit one from', {
      subscription_id: facts.subscription_id,
      user_id: userId,
    });
  }

  const row: PaddleSubRow = {
    subscription_id: facts.subscription_id,
    user_id: userId,
    provider: 'paddle',
    customer_id: merge(facts.customer_id, existing?.customer_id ?? null),
    status,
    tier: tier.tier,
    price_id: tier.price_id,
    cycle: merge(facts.cycle, existing?.cycle ?? null),
    current_period_end: merge(facts.current_period_end, existing?.current_period_end ?? null),
    canceled_at: merge(facts.canceled_at, existing?.canceled_at ?? null),
    // ── 0.3.25 B1 · the scheduled-change pair ────────────────────────────────
    //
    // 🔴 THE `null` PATH IS THE ONE THAT MATTERS, and `merge` is what preserves
    // it: Paddle sends `scheduled_change: null` when a pending cancellation is
    // REVOKED. Absent ⇒ keep (this event says nothing about it); explicit null
    // ⇒ clear (the change is gone). Round the two together and one of two
    // silent wrongs follows — either every unrelated `subscription.updated`
    // wipes 「will not renew」, or a user who rescued their subscription keeps
    // being told it is ending. Both are invisible except to the person paying.
    scheduled_change_action: merge(facts.scheduled_change_action, existing?.scheduled_change_action ?? null),
    scheduled_change_at: merge(facts.scheduled_change_at, existing?.scheduled_change_at ?? null),
    next_billed_at: merge(facts.next_billed_at, existing?.next_billed_at ?? null),
    // 🔴 FIRST WRITER WINS, and this is the one field where `merge` would be
    // WRONG. It starts a statutory clock (EU 14-day withdrawal), so an existing
    // value outranks anything a later event says: `existing ?? stated`, not
    // `stated ?? existing`. The repo's upsert also omits it from DO UPDATE, so
    // this is belt-and-braces — two independent reasons a legal deadline cannot
    // be moved by a webhook arriving out of order.
    contract_concluded_at:
      existing?.contract_concluded_at ?? (typeof facts.started_at === 'string' ? facts.started_at : null),
    last_event_id: env.event_id,
    last_occurred_at: env.occurred_at,
    // "when this first entered our database" — a later event cannot change it (the repo's
    // upsert leaves the column out of its DO UPDATE list for the same reason).
    created_at: existing?.created_at ?? receivedAt,
    updated_at: receivedAt,
  };
  // If this write throws, the transaction is undone, the request answers 500, the
  // ledger row stays 'pending' and the provider's resend is handled again. The
  // most likely cause — an unknown user id hitting the FK — cannot reach here at
  // all, because `claimOwner` has already proven the account exists.
  // 🔴 STAMPED FROM THE ADAPTER, not from the payload. Which provider sent this
  // is a fact about WHICH VERIFIED ENDPOINT the bytes arrived on — the same
  // fixed-from-configuration value the signature was checked with — and never
  // something the body gets to claim about itself. A payload-chosen provider is
  // a payload choosing its own verifier, one step removed.
  deps.repo.upsertSubscription({ ...row, provider: deps.adapter.id });
  return conclude('applied', `${env.event_type} → status=${status}, tier=${tier.tier}`, {
    subscription_id: row.subscription_id,
    user_id: userId,
  });
}

/**
 * D1 §5.3 step 5 — claim the owner, in the order the design gives:
 *   ① `data.custom_data.flowmic_user_id`, the id WE put on the checkout — but
 *      only if it names an account that exists (see BillingWebhookDeps.users);
 *   ② otherwise the user already attached to this subscription id.
 * A claim naming a stranger falls through to ② rather than being fatal: an
 * account deleted after checkout must not make its subscription unrecognisable.
 */
function claimOwner(deps: BillingWebhookDeps, facts: SubscriptionFacts, existing: PaddleSubRow | null): string | null {
  const claimed = facts.claimed_user_id;
  if (claimed !== null && deps.users.findById(claimed) !== null) return claimed;
  return existing?.user_id ?? null;
}

/** The sentence the ledger keeps when nobody could be claimed. It names WHICH
 *  lookup was tried, because "carries no user id" and "carries one we don't recognize" are two
 *  different repairs and the row is the only place anyone will ever see them. */
function unmappedOwnerDetail(facts: SubscriptionFacts): string {
  const sub = facts.subscription_id ?? '(none in payload)';
  return facts.claimed_user_id === null
    ? `no custom_data.flowmic_user_id, and subscription ${sub} is not mapped to any account`
    : `custom_data.flowmic_user_id=${facts.claimed_user_id} is not a known account, and subscription ${sub} is not mapped either`;
}

/**
 * The name this file was reachable by until 2026-08-29.
 *
 * ⚠️ AN ALIAS, NOT A SECOND TYPE. The pipeline became provider-neutral when
 * Creem arrived; `paddle-routes.ts`, `bootstrap-http-deps.ts` and three test
 * files spell the old name, and renaming them in the same change would have put
 * a large mechanical diff in front of the reviewer of a billing change. The
 * alias costs nothing and can be retired in a rename-only commit.
 */
export type PaddleWebhookDeps = BillingWebhookDeps;
