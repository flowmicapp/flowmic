// SPEC-REF: src/bootstrap-http-deps.ts (the one consumer)
//
// MOVED OUT OF bootstrap-http-deps.ts VERBATIM (2026-12-16, card RL-2): that
// file stood at 799 of the 800-line cap. No line of the interface or its
// comments changed; it is re-exported from bootstrap-http-deps.ts, so every
// existing import is untouched.

import type { Socket } from 'socket.io';
import type { ServerConfig } from './config';
import type { BillingService } from './billing/billing-service';
import type { DbConnection } from './db/connection';
import type { AuthService } from './auth/auth-service';
import type { RegisterRateLimiter } from './auth/register-rate-limit';
import type { WebRoomWiring } from './bootstrap-web-room-deps';
import type { QrGrantStore } from './auth/qr-grant';
import type { VerificationSendLimiter } from './auth/email-verification';
import type { GoogleIdTokenVerifier } from './auth/google-id-token';
import type { Registry } from './room/registry';
import type { RoomStore } from './room/store';
import type { ReleaseSuppression } from './room/release-suppression';
import type { InjectPendingRegistry } from './socket/inject-pending';
import type { NodeRuntime } from './node/node-runtime';
import type { ForwardLedger } from './node/forward-ledger';
import type { PaddleClient } from './billing/paddle/client';
import type { ServiceMailer } from './mail/service-mailer';
import type { SubscriptionMailer } from './mail/subscription-mailer';
import type { EmailVerificationMailer, PasswordResetMailer } from './mail';
import type { ProbedTargets } from './status/status-probes';
import type { SessionCloser } from './socket/session-close';

/** Everything the HttpDeps composition read out of `startServer`'s closure,
 *  named. Each field is the SAME instance bootstrap uses elsewhere — handing a
 *  fresh instance for any of them re-creates the two-answers trap the original
 *  closure avoided by construction (ReleaseSuppression's own comment is the
 *  canonical statement). */
export interface HttpDepsWiring {
  config: ServerConfig;
  billing: BillingService;
  /** bootstrap's SERVER_VERSION (passed in — importing it back would be a cycle). */
  version: string;
  /** bootstrap's STANDALONE_USER_ID (same cycle argument as `version`). */
  standaloneUserId: string;
  db: DbConnection;
  /** 2026-08-29 multi-node: which node this is, the metering seam that implies,
   *  and the snapshot producer if this one is the writer (node/node-runtime.ts).
   *
   *  Passed in whole rather than rebuilt here for the same reason `paddleClient`
   *  is: a second instance is a second place the same rules can be wrong. Passed
   *  as ONE object rather than three fields because they are one decision — the
   *  role determines the other two, and three fields is three chances to wire a
   *  writer's snapshot into a replica. */
  nodeRuntime: NodeRuntime;
  /** The SAME quota guard the STT path uses — passed rather than rebuilt so the
   *  number a replica asks this writer for is produced by the one authority on
   *  what a remaining budget is. On a replica this guard is itself the wrapped
   *  one, which is harmless: a replica never mounts the route that reads it. */
  quota: { remainingSttMs(userId: string): number };
  /** NR-233 — bootstrap's one session closer (socket/session-close.ts). */
  sessions: Pick<SessionCloser, 'closeDead'>;
  authService: AuthService;
  registerLimiter: RegisterRateLimiter;
  /** Separate per-IP limiter for POST /api/site/collect. */
  siteAnalyticsLimiter: RegisterRateLimiter;
  /** card S2-04 — what `POST /api/web/rooms` needs and nothing else has; one
   *  grouped field, both arguments in ./bootstrap-web-room-deps.ts. */
  webRoom: WebRoomWiring;
  passwordLimiter: RegisterRateLimiter;
  /** RL-3 — the console connection TEST's per-account brake (`makeAuthRateLimiters().byokTest`). */
  byokTestLimiter: RegisterRateLimiter;
  qrGrants: QrGrantStore;
  registry: Registry;
  store: RoomStore<Socket>;
  injectPending: InjectPendingRegistry;
  releaseSuppression: ReleaseSuppression;
  mail: PasswordResetMailer;
  /** VERIFY-1 — the verification-code channel (sibling of `mail`; see
   *  mail/email-verification-mailer.ts). Required for the same book 13 §7 F1 ②
   *  reason `mail` is: an optional mailer here would let a bootstrap missing one
   *  line mount a send route that stores a code and delivers nothing. */
  verificationMail: EmailVerificationMailer;
  /** 0.3.25 B2 — the subscription-confirmation channel (third sibling of `mail`
   *  and `verificationMail`, required for the same reason both of those are: an
   *  optional mailer here would let a bootstrap missing one line mount a cancel
   *  route that cancels a subscription and tells nobody). */
  subscriptionMail: SubscriptionMailer;
  /** gs-3 — the setup service's channel. REQUIRED, no `?`: bootstrap always
   *  resolves one (real or loudly failing), and an optional field here would let
   *  a wiring that forgot the line still compile and quietly never notify a
   *  buyer that their setup was done. */
  serviceMail: ServiceMailer;
  /** 0.3.25 B2 — the ONE outbound Paddle writer this process has.
   *
   *  🔴 A SINGLE INSTANCE, built in bootstrap beside the limiters and for the
   *  same reason they are: it holds the write switch and the API key, and a
   *  second one constructed somewhere convenient is a second place those two can
   *  be wrong — including a place where `writeEnabled` is accidentally `true`. */
  paddleClient: PaddleClient;
  /** VERIFY-1 — the per-account send budget (≤3 / 15 min). ONE instance per
   *  server, constructed in bootstrap beside the other limiters — a fresh
   *  instance here would be a limiter that never limits (the ReleaseSuppression
   *  trap). */
  verificationSendLimiter: VerificationSendLimiter;
  /** NR-2a — per-IP bucket for the anonymous `confirm-link` route. */
  verificationLinkLimiter: RegisterRateLimiter;
  /** NR-2a item 3 (i) — per-IP DAILY cap on real account mints (24 h /
   *  REGISTER_MAX_PER_DAY; the number is owner-ruled and lives with the
   *  constant, never copied into a second place that can drift). */
  accountMintLimiter: RegisterRateLimiter;
  /** NR-1 — the ONE Google ID-token verifier this process has, constructed in
   *  bootstrap beside the mail channels. Required, and never nullable: an
   *  unconfigured deployment gets the LOUD unconfigured implementation, because
   *  on this surface a permissive DI default is an authentication bypass
   *  (auth/google-id-token.ts's header). A SINGLE instance for the same reason
   *  the limiters are single instances — it owns the JWKS cache, and a
   *  per-request one would re-fetch Google's keys on every sign-in. */
  googleVerifier: GoogleIdTokenVerifier;
  /** The late-binding thunk over bootstrap's `lanTlsFingerprint` let — see the
   *  original comment at the field below. */
  lanTlsFingerprint: () => string | null;
  /** The WP-W1b ioRef fan-out lambda — the body lives at bootstrap's call site
   *  beside the `ioRef` it closes over. */
  broadcastSettingsUpdated: (userId: string, payload: { key: string; value: unknown }) => void;
  /** W-5a (REQ-13-03) — the status probe store's read side. A THUNK over
   *  bootstrap's runner, for the same reason `lanTlsFingerprint` is one: the http
   *  handler is built once, and the answer changes on every probe tick. The
   *  runner itself stays owned by bootstrap because it has to be STOPPED (the
   *  shutdown sequence), and a route module is not where a timer's lifetime
   *  belongs. */
  statusSnapshot: () => ProbedTargets;
  /** bootstrap's `overrides.now`, threaded through unchanged. */
  now?: () => number;
  /**
   * F6 (2026-09-02 audit) — the writer's at-least-once ledger for
   * POST /api/node/forward (node/forward-ledger.ts). Constructed in
   * bootstrap.ts, NOT here, so the SAME instance can also be handed to a
   * periodic prune sweep (bootstrap-sweeps.ts) — this route used to build its
   * own private instance with `prune()` never called by anyone but that
   * method's own unit test, so `node_forward_seen` grew without bound
   * (~17k rows/PC/day on this route's own traffic estimate).
   *
   * Absent on a replica and on every single-node deployment (there is no
   * writer-only receive side to gate there at all).
   */
  forwardLedger?: ForwardLedger;
}
