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
