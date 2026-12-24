// EMB-14: the hold and the meter have the same owner and settlement lifetime.
import type { AudioSession } from '../stt/audio/session';
import type { IntegratorSessionCaps } from '../billing/integrator-session-caps';
import type { SttAllowance, SttAllowancePool } from '../billing/stt-allowance-pool';
import type { SttCharCounts, SttEngineFailure, SttReceivedAudio } from './stt-session-deps';

export function reserveSessionAllowance(pool: SttAllowancePool, input: {
  userId: string; keyId?: string; roomId: string;
  payerMs(): number; keyMs(): number | undefined; planCapMs: number;
  visitors?: IntegratorSessionCaps;
  /** A website visitor's own remainder, held apart from the paying account's. */
  trial?: { id: string; ms(): number };
}) {
  const visitor = input.keyId === undefined ? undefined : input.visitors?.take(input.roomId, input.keyId);
  const capMs = Math.min(input.planCapMs, visitor?.capMs ?? Infinity);
  const trialNow = (): { id: string; ms: number } | undefined =>
    (input.trial === undefined ? undefined : { id: input.trial.id, ms: input.trial.ms() });
  const reserve = (): SttAllowance => {
    try {
      return pool.reserve(input.userId, input.payerMs(), capMs, input.keyId, input.keyMs(), trialNow());
    } catch (err) {
      visitor?.release(0); // a remainder could not be read: the place taken above goes back
      throw err;
    }
  };
  const hold = reserve();
  /** What the recording may use. `hold.ms` can become less when it stops. */
  const granted = hold.ms;
  let stopped = false;
  const started = Date.now();
  let ended: number | undefined;
  // Once it has stopped, the seconds given back may already be somebody's next press:
  // reading the pool then would end a recording that is only waiting for its text.
  const readBudget = (): number => (stopped ? granted : Math.min(granted < capMs ? granted : Infinity,
    pool.available(input.userId, input.payerMs(), input.keyId, input.keyMs(), hold, trialNow())));
  return {
    install(session: AudioSession): void {
      session.setQuotaBudgetMs(readBudget());
      session.setSessionCapMs(capMs);
      session.setQuotaRefresher(readBudget);
      session.on('state', (state) => {
        if (state === 'processing' || state === 'auto_stopped' || state === 'closed') ended ??= Date.now();
      });
    },
    /** The person let go and [receivedMs] of sound arrived. No more can come and no more
     *  than that is ever charged (stt-session.ts `settle`), so a website visitor gets the
     *  rest back now and can press again before his text is there. Only for him: everybody
     *  else keeps the whole hold until the charge is written, as before (NR-401). */
    noteStopped(receivedMs: number): void {
      if (input.trial === undefined) return;
      stopped = true;
      hold.ms = Math.min(hold.ms, Math.ceil(receivedMs));
    },
    settle(ms: number, commit: (billedMs: number) => void): void {
      // Clamp accelerated/replayed PCM too: wall timers alone cannot bound a
      // batch client's audio count. Never bill more than was reserved for it.
      let charged = false;
      try {
        commit(Math.min(ms, hold.ms));
        charged = true;
      } finally {
        // A charge that cannot be written gives the hold back too: nobody would ever ask
        // for it again, and everybody on this account would be refused until a restart.
        // Once only: a session settles once (stt-session.ts `billed`).
        pool.release(hold);
        try { visitor?.release((ended ?? Date.now()) - started); } catch (err) {
          if (charged) throw err; // else the failed charge is what the caller must hear of
        }
      }
    },
    abort(): void { pool.release(hold); visitor?.release(0); },
    /** NR-138 item 5 (book 22 §4.10) — the session ended on an engine failure with no usable transcript: the whole
     *  hold goes back and NOTHING is committed (the debit is prevented here, before settlement; there is no refund
     *  path). The visitor cap is released unused for the same reason. *** billing *** */
    settleUncharged(): void { pool.release(hold); visitor?.release(0); },
  };
}

export type SessionAllowance = ReturnType<typeof reserveSessionAllowance>;

/**
 * The factory's ONE settle step (`engine/stt-factory.ts`, the bridge's `onComplete`), lifted here so the hold and
 * the meter are settled by one function that a test can drive with a real pool.
 *
 * 🔴 NR-138 item 5 (owner ruling 2026-10-01, book 22 §4.10) — [failure] present ⇒ the hold is released WHOLE and
 * nothing is committed: the debit is prevented here, before settlement, and there is no refund path. The meter is
 * still called, with the failure, so it can say why it moved no counter (and take no claim). Absent ⇒ exactly the
 * pre-NR-138 behaviour: commit min(ms, hold), release. *** billing ***
 */
export function settleSessionUsage(
  allowance: SessionAllowance | undefined,
  ms: number, isByok: boolean, chars: SttCharCounts, failure: SttEngineFailure | undefined,
  meter: (billedMs: number, isByok: boolean, chars: SttCharCounts, failure?: SttEngineFailure, received?: SttReceivedAudio) => void,
  /** NR-224 — the session's measured received audio; passed on only when present (and never with a failure). */
  received?: SttReceivedAudio,
): void {
  if (failure !== undefined) {
    allowance?.settleUncharged();
    meter(ms, isByok, chars, failure);
    return;
  }
  const charge = (billedMs: number): void =>
    (received === undefined ? meter(billedMs, isByok, chars) : meter(billedMs, isByok, chars, undefined, received));
  if (allowance) allowance.settle(ms, charge);
  else charge(ms);
}