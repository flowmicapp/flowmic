const PAUSE_MS = 250;

/**
 * Run `run` up to `tries` times, stopping at the first elapsed time under
 * `budgetMs` and pausing 250 ms between tries otherwise; returns the minimum.
 */
export async function fastestOf(
  budgetMs: number,
  run: (tryIndex: number) => number | Promise<number>,
  tries = 12,
): Promise<number> {
  let min = Infinity;
  for (let i = 0; i < tries; i++) {
    const ms = await run(i);
    if (ms < min) min = ms;
    if (ms < budgetMs) return min;
    if (i + 1 < tries) await new Promise((r) => setTimeout(r, PAUSE_MS));
  }
  return min;
}

/**
 * Processor time this process has used, in ms: for work that never waits. Time
 * in which the machine runs something else does not count, so the same work
 * reads the same beside a full check (12 tries of the polish cost on a machine
 * with twice as many tasks as cores, 2026-12-28: 17.5 to 99.4 ms on the clock,
 * 17.9 to 44.0 of processor time). It never reads less than the work took.
 */
export function cpuMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}
