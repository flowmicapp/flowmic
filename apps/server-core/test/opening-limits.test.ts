// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ⑧ (LANG-MATCH)
//
// With a second recognition route the first dial is given less time, and which
// route a recording is on is known only once its open has begun
// (`RecordingFailover.dialCapMs`). So the limit belongs to the moment after that.

import { describe, expect, it } from 'vitest';
import { OpeningLimits } from '../src/stt/opening-limits';
import { RecordingFailover, FAILOVER_OPEN_MS } from '../src/stt/recording-failover';

type Pool = ConstructorParameters<typeof RecordingFailover>[0];
const route = (id: string): { id: string; routing: null } => ({ id, routing: null });

function capOf(second: boolean): number[] {
  const asked: number[] = [];
  const failover = new RecordingFailover({
    stallMs: 4_000,
    pick: () => route('first'),
    other: () => (second ? route('second') : null),
  } as unknown as Pool, 'en');
  const limits = new OpeningLimits(
    { now: () => 0, _setTimeout: (_fn, ms) => asked.push(ms), _clearTimeout: () => undefined },
    () => failover.dialCapMs(5_000),
  );
  // As `start()` does it: the open begins (and picks its route), then it is raced.
  const open = (): Promise<void> => { failover.routeForLeg('en'); return new Promise(() => undefined); };
  void limits.race(open(), () => 'soniox');
  return asked;
}

describe('the limit of a cold open', () => {
  it('is the short one while there is a second route to go to', () => {
    expect(capOf(true)).toEqual([FAILOVER_OPEN_MS]);
  });
  it('is the usual one without a second route', () => {
    expect(capOf(false)).toEqual([5_000]);
  });
});
