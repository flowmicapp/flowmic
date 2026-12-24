// SPEC-REF:
//   settings/byok.ts (empty-on-register, enable switch, probe URL guard)
//   http/console-routes.ts (this file is the WP-W1b BYOK block, split out so
//     console-routes stays under the 800-line cap)
//   http/probe-routes.ts `probeStt` (the TEST reuses the desktop probe; it
//     persists nothing and bills nothing)
//   net/endpoint-dial.ts (NR-15: the dial check and the pinned dial)
//   *** HUMAN-AUDIT SENSITIVE (auth-adjacent: BYOK keys + server-side dial) ***
//
// GET/POST /api/cloud/stt-routings — console BYOK editor.
// POST /api/cloud/stt-routings/test — reachability probe from THIS server.
//
// ⚠️ THIS FILE IS IN `ROUTE_SOURCES` (test/console-admin-gate-coverage.test.ts).
// Adding it there is part of shipping it.

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SttEngineId } from '@flowmic/protocol';
import type { AuthService } from '../auth/auth-service';
import { restrictionRefusalBody, restrictionVerdict } from '../auth/account-restriction';
import { EMAIL_NOT_VERIFIED, isEmailVerified, type EmailVerifiedReader } from '../auth/email-verification';
import { accountFromBearer, type UserIdVerdict } from './account-auth';
import { readJsonBody, sendJson } from './console-http';
import type { SettingsRepo } from '../db/repos/settings.repo';
import { stampSettingProvenance } from '../settings/defaults';
import { authoredRoutings, BYOK_ENABLED_KEY, consoleByokEnabled } from '../settings/byok';
import { PinnedEndpoint, type DialCheckOptions } from '../net/endpoint-dial';
import { defaultEngineFactory, userDialTarget, withUserEndpointDial } from '../stt/engine-factory';
import { STT_ROUTINGS_KEY } from '../settings/provenance';
import { probeStt, type ProbeResult } from './probe-routes';
import type { RegisterRateLimiter } from '../auth/register-rate-limit';
import { answering } from './answer';

export interface ByokRoutesDeps {
  auth: AuthService;
  settings: SettingsRepo;
  verifiedEmail: EmailVerifiedReader;
  broadcastSettingsUpdated?: (userId: string, payload: { key: string; value: unknown }) => void;
  /** RL-3 — per-account brake on the TEST route (`makeAuthRateLimiters().byokTest`). */
  byokTestLimiter: RegisterRateLimiter;
  /** NR-15 test seam (fake DNS). The TEST always judges with the relay role. */
  endpointDial?: Omit<DialCheckOptions, 'role'>;
}

function authUser(req: IncomingMessage, deps: ByokRoutesDeps): UserIdVerdict {
  return accountFromBearer(req, deps.auth);
}

function refuseUnverified(res: ServerResponse, deps: ByokRoutesDeps, userId: string): boolean {
  if (isEmailVerified(deps.verifiedEmail.emailVerifiedAt(userId))) return false;
  sendJson(res, 403, { error: EMAIL_NOT_VERIFIED });
  return true;
}

function refuseRestricted(res: ServerResponse, deps: ByokRoutesDeps, userId: string): boolean {
  const verdict = restrictionVerdict(deps.auth, userId);
  if (verdict === null) return false;
  sendJson(res, 403, restrictionRefusalBody(verdict.reason));
  return true;
}

function editorPayload(deps: ByokRoutesDeps, userId: string, stored: unknown): { routings: unknown[]; enabled: boolean } {
  const routings = authoredRoutings(stored);
  return { routings, enabled: consoleByokEnabled(deps.settings, userId, routings) };
}

export function tryHandleByokRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ByokRoutesDeps,
): boolean {
  const url = (req.url ?? '/').split('?')[0] ?? '/';
  const method = req.method ?? 'GET';

  if (url === '/api/cloud/stt-routings' && method === 'GET') {
    const who = authUser(req, deps);
    if (!who.ok) {
      sendJson(res, 401, { error: who.error });
      return true;
    }
    if (refuseRestricted(res, deps, who.userId)) return true;
    if (refuseUnverified(res, deps, who.userId)) return true;
    const row = deps.settings.read(who.userId, STT_ROUTINGS_KEY);
    sendJson(res, 200, editorPayload(deps, who.userId, row?.value));
    return true;
  }

  if (url === '/api/cloud/stt-routings' && method === 'POST') {
    const who = authUser(req, deps);
    if (!who.ok) {
      sendJson(res, 401, { error: who.error });
      return true;
    }
    if (refuseRestricted(res, deps, who.userId)) return true;
    if (refuseUnverified(res, deps, who.userId)) return true;
    answering(res, async (): Promise<void> => {
      const body = await readJsonBody(req);
      const routings = body.routings;
      const wellFormed = Array.isArray(routings)
        && routings.length <= 64
        && routings.every((r) => r !== null && typeof r === 'object' && !Array.isArray(r));
      if (!wellFormed) {
        return sendJson(res, 400, { error: 'SETTINGS_SCHEMA_INVALID', message: 'routings must be an array of objects (≤64)' });
      }
      const stamped = stampSettingProvenance(STT_ROUTINGS_KEY, routings) as unknown[];
      deps.settings.write(who.userId, STT_ROUTINGS_KEY, stamped);
      deps.broadcastSettingsUpdated?.(who.userId, { key: STT_ROUTINGS_KEY, value: stamped });
      if (typeof body.enabled === 'boolean') {
        deps.settings.write(who.userId, BYOK_ENABLED_KEY, body.enabled);
      }
      sendJson(res, 200, { ok: true, ...editorPayload(deps, who.userId, stamped) });
    });
    return true;
  }

  if (url === '/api/cloud/stt-routings/test' && method === 'POST') {
    const who = authUser(req, deps);
    if (!who.ok) {
      sendJson(res, 401, { error: who.error });
      return true;
    }
    if (refuseRestricted(res, deps, who.userId)) return true;
    if (refuseUnverified(res, deps, who.userId)) return true;
    const brake = deps.byokTestLimiter.check(who.userId);
    if (!brake.allowed) {
      // No registered code says 「too many connection tests」 (RL-3 report).
      sendJson(res, 429, { message: 'too many connection tests from this account, try again shortly', retry_after_ms: brake.retryAfterMs });
      return true;
    }
    deps.byokTestLimiter.record(who.userId);
    answering(res, async (): Promise<void> => {
      const body = await readJsonBody(req);
      const routing = body.routing;
      if (routing === null || typeof routing !== 'object' || Array.isArray(routing)) {
        return sendJson(res, 400, { error: 'SETTINGS_SCHEMA_INVALID', message: 'routing object required' });
      }
      const stored = typeof (routing as { endpoint?: unknown }).endpoint === 'string'
        ? (routing as { endpoint: string }).endpoint
        : '';
      // RL-3: judge what the engine will dial (a fixed-host engine ignores `endpoint`).
      const engineId = (routing as { engine_id?: unknown }).engine_id;
      const endpoint = typeof engineId === 'string' ? userDialTarget(engineId as SttEngineId, stored) : stored;
      // NR-15: checked once; the probe below dials the addresses this verdict holds.
      const dialOpts: DialCheckOptions = { ...(deps.endpointDial ?? {}), role: 'relay' };
      const dial = new PinnedEndpoint(endpoint, dialOpts);
      const allowed = await dial.verdict();
      if (!allowed.ok) {
        const message = allowed.kind === 'unresolved' ? `endpoint host could not be resolved: ${allowed.reason}` : allowed.reason;
        return sendJson(res, 400, { error: 'SETTINGS_SCHEMA_INVALID', message });
      }
      // Reuses the desktop probe: nothing persisted, nothing billed. A dead
      // engine is a 200 with ok:false — an unreachable box is a reading, not
      // a server fault (probe-routes.ts header).
      let result: ProbeResult;
      try {
        result = await probeStt(
          { routing, language: (routing as { language?: string }).language },
          { engineFactory: withUserEndpointDial(defaultEngineFactory, dialOpts, dial) },
        );
      } catch (err) {
        result = {
          ok: false,
          code: 'STT_PROBE_FAIL',
          message: err instanceof Error ? err.message : String(err),
          latency_ms: 0,
        };
      }
      // Additive: a client that must tell "the address sends you elsewhere" from
      // any other failure reads this field, not the English `message`.
      const redirectTo = dial.refusedRedirectTo;
      sendJson(res, 200, !result.ok && redirectTo !== null ? { ...result, redirect_to: redirectTo } : result);
    });
    return true;
  }

  return false;
}
