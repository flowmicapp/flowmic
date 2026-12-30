// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §5 (LONG-WAIT, one: the limit covers reading the answer)
//
// A model call ends at its limit because every wait inside it listens to the limit
// itself. Passing the signal to `fetch` is not enough: with 60 answers arriving at
// once on Node 22.11.0, a limit that struck in the middle of them left up to 56 of
// the 60 reads waiting for good (measured 2026-12-29 against the real provider). Why
// Node does not hand the abort on is not known, so nothing here relies on it.

export function limitError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error('the time limit of this call was reached');
}

/**
 * `wait`, or a rejection the moment `signal` aborts, whichever comes first. The
 * listener lives as long as this one wait, so a signal that outlives the call keeps
 * nothing of it. What `wait` does afterwards is the caller's to clean up; a late
 * rejection is not reported as unhandled.
 */
export function withinLimit<T>(wait: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return wait;
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => {
      signal.removeEventListener('abort', stop);
      reject(limitError(signal));
    };
    const settled = (then: () => void): void => {
      signal.removeEventListener('abort', stop);
      then();
    };
    wait.then((v) => settled(() => resolve(v)), (e: unknown) => settled(() => reject(e)));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

/** The answer's head. One that arrives after the limit is closed unread, so that its
 *  connection is not kept open for nobody. */
export function headWithinLimit(head: Promise<Response>, signal: AbortSignal | undefined): Promise<Response> {
  if (signal !== undefined) {
    head.then((late) => { if (signal.aborted) release(late.body); }, () => { /* reported by the wait below, or nobody is waiting any more */ });
  }
  return withinLimit(head, signal);
}

function release(body: ReadableStream<Uint8Array> | null): void {
  if (body !== null && !body.locked) body.cancel().catch(() => { /* already gone */ });
}
