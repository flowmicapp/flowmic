// A memo for pure functions whose keys are pieces of what somebody SAID.
//
// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §5, the POLISH-NO-STORE block;
//   docs/legal/privacy-policy.md ("we retain neither the input nor the output").
//
// The meaning check asks the same question about the same stretch of a sentence
// many times inside ONE synchronous run, which is what makes remembering worth
// it. Kept past that run, the keys are a process-wide list of fragments of
// people's speech, shared by every account. So the memo empties itself in the
// microtask after the run that first wrote to it: every repeat inside the run
// still hits, and nothing is left for the next one. The functions are pure, so
// emptying it can never change an answer.

export class TurnMemo<V> {
  private readonly entries = new Map<string, V>();

  /** `max` bounds one run; past it the memo starts over. */
  constructor(private readonly max: number) {}

  get(key: string): V | undefined { return this.entries.get(key); }

  set(key: string, value: V): void {
    if (this.entries.size === 0) queueMicrotask(() => this.entries.clear());
    else if (this.entries.size >= this.max) this.entries.clear();
    this.entries.set(key, value);
  }
}
