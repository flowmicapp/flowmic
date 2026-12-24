// SPEC-REF:
//   src/mail/provider.ts (the interface, and why no no-op implements it)
//   src/mail/config.ts (FLOWMIC_MAIL_* → MailConfig)
//   docs/rebuild/10-OPS-DEPLOY.md §4.1
//
// The Resend HTTP transport: one POST, no SDK.
//
// WHY NO SDK. `resend`'s npm package would add a dependency to a server that
// today has three (protocol, socket.io, ws) for one JSON POST. It also puts a
// vendor's retry/timeout policy inside our process where nobody would read it.
//
// 🔴 NOT SENT ANYWHERE IN THIS FILE'S TESTS, AND NOT IN THIS CARD'S ACCEPTANCE.
// owner has not handed over the API key, so nothing in this repo has ever made
// this function talk to api.resend.com. What IS proven is the layer above it
// (mail/password-reset-mailer.ts + the route) against an injected fake provider.
// The honest status of THIS file is [untested] — written from the vendor's
// documented contract, never once observed. Whoever first sets a real key must
// treat that first send as the measurement, not as a formality.
//
// ✅ THAT FIRST MEASUREMENT HAPPENED — 2026-08-11, owner-supplied key, dev box
// (the paragraph above is kept as the record of the state it described):
//   · this exact function (compiled verbatim, driven through mailConfigFromEnv
//     and makePasswordResetMailer) dispatched the production-shaped reset mail
//     against the real api.resend.com in 756 ms, and the vendor's own status
//     read back `last_event: delivered`;
//   · the error branch was measured too: an unverified from-domain came back
//     HTTP 403 with the vendor's named reason, surfaced by the throw below.
// ⚠️ Account fact with no in-repo enforcement: the VERIFIED sending domain is
//   `mail.flowmic.app` — a FROM under flowmic.app is refused (403). The
//   operator sets FLOWMIC_MAIL_FROM; nothing here can pre-check domain
//   ownership, so a wrong domain fails loud per send, not at boot.
// This measures the TRANSPORT from a dev box. The production deployment
// (VPS env + relay restart + a real forgot-password click) is still unmeasured
// and is scheduled with the 2026-08-11 human-presence batch.

import type { MailConfig } from './config';
import type { MailMessage, MailProvider } from './provider';

/** How long we will wait on the mail API before giving up on ONE message.
 *
 *  A constant, not an env knob: the only sane values are all near this one, and
 *  every knob is a thing that can be set to a number nobody meant. The bound
 *  matters because the caller dispatches without awaiting the HTTP response
 *  (see password-reset-routes.ts) — an unbounded fetch would leave a pending
 *  socket per forgotten password, forever, with nothing to notice it. */
const SEND_TIMEOUT_MS = 10_000;

/** Vendor error bodies are echoed into our log line, so they are capped: a
 *  provider having a bad day must not be able to write megabytes into
 *  server.log through us. */
const ERROR_BODY_CAP = 400;

/** NR-14 — the cap, applied to EVERY foreign string this file puts into an
 *  Error message, and saying so when it bites.
 *
 *  Three foreign strings reach the log through here and only one of them used
 *  to be capped: `res.text()` was, while `res.statusText` (the server's own
 *  reason phrase — not a constant; any HTTP server may put any bytes there) and
 *  the message of a REJECTED fetch (timeout, DNS, TLS — a runtime string we do
 *  not author) were not. When this was written the caller logged
 *  `Error.message` verbatim.
 *
 *  Since NR-370 (2026-12-22) no caller logs it: a refused address can be quoted
 *  in Resend's answer. `errorPlace` prints the HTTP `status` set below and the
 *  kind of the `cause`; the sentence stays on the Error, capped, for tests and a
 *  debugger.
 *
 *  The `…(+N more)` suffix is not decoration: an unmarked truncation reads as a
 *  complete message, which is the operator-facing shape of a silent failure —
 *  someone would stop looking for the rest of a sentence that was never short. */
function capped(raw: string): string {
  if (raw.length <= ERROR_BODY_CAP) return raw;
  return `${raw.slice(0, ERROR_BODY_CAP)}…(+${raw.length - ERROR_BODY_CAP} more)`;
}

/** What to say when `fetch` itself rejected — nothing was refused, because
 *  nothing was answered. The timeout is named apart from every other transport
 *  failure because the two send an operator to two different places: 「we gave
 *  up after ten seconds」 is about the vendor or the route, 「connection
 *  refused」 is about this box's egress. The runtime's own text is kept (it is
 *  the only detail we have) but capped. */
function describeTransportFailure(err: unknown): string {
  const detail = capped(err instanceof Error ? err.message : String(err));
  // `AbortSignal.timeout` is the ONLY signal passed to this fetch, so a
  // TimeoutError here can have come from nowhere else.
  return err instanceof Error && err.name === 'TimeoutError'
    ? `gave up after ${SEND_TIMEOUT_MS} ms without a response — ${detail}`
    : `the request never completed — ${detail}`;
}

export function createResendMailProvider(config: MailConfig): MailProvider {
  return {
    id: 'resend',
    async send(message: MailMessage): Promise<void> {
      const request = (): Promise<Response> => fetch(config.endpoint, {
        method: 'POST',
        headers: {
          // 🔴 The key appears HERE and nowhere else — not in a log line, not in
          // the thrown Error below, not in the message. The one place an
          // operator can see anything about it is the boot line in
          // mail/index.ts, which prints its length.
          authorization: `Bearer ${config.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          from: config.from,
          // Resend's API takes an array here; `MailMessage.to` is deliberately
          // one address (see its doc comment) and this is the only place that
          // asymmetry lives.
          to: [message.to],
          subject: message.subject,
          text: message.text,
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      // NR-14 — the REJECTION path. `SEND_TIMEOUT_MS` above only guarantees that
      // the wait ENDS; what it ends with is a runtime-authored Error whose
      // message goes straight into server.log at the caller. Re-thrown with our
      // own sentence and the vendor text capped, so a failure cannot write an
      // unbounded line. Nothing is swallowed: the send still fails, loudly.
      let res: Response;
      try {
        res = await request();
      } catch (err) {
        throw new Error(`resend: ${describeTransportFailure(err)}`, { cause: err });
      }
      if (!res.ok) {
        // Read the body for the reason — a bare "422" sends an operator to the
        // vendor's dashboard to find out what we already had in our hands. The
        // read is best-effort: a failure to read the reason must not replace the
        // failure itself.
        const detail = await res.text().catch(() => '');
        throw Object.assign(new Error(
          `resend: refused the message with HTTP ${res.status} ${capped(res.statusText)}` +
            (detail === '' ? '' : ` — ${capped(detail)}`),
        ), { status: res.status });
      }
      // 🔴 A 2xx means Resend ACCEPTED it, which is not the same as a mailbox
      // receiving it (bounces are asynchronous and arrive on a webhook this repo
      // does not have). `MailProvider.send`'s contract says exactly that, and the
      // caller's log line says "dispatched" for this reason.
    },
  };
}
