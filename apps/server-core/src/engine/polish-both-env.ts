// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §5 (LONG-WAIT, two: both questions at once)
//
// The operator's switch for asking the smooth and the strict question together.
// Read once when the session factory is built (engine/stt-factory.ts), so a press
// never changes its behaviour half way. Missing means off; a value nobody can read
// stops the relay, like the other switches of the polish (engine/polish-stages-env.ts).

import type { ServerMode } from '@flowmic/protocol';
import type { SelectedLlmConfig } from '../compose/llm-config';
import { log } from '../log';
import type { PolishStages } from './polish-stages-env';

export const POLISH_BOTH_ENV = 'FLOWMIC_POLISH_BOTH_AT_ONCE';

export function readPolishBothFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[POLISH_BOTH_ENV];
  if (raw === undefined || raw === '' || raw === 'off') return false;
  if (raw === 'on') return true;
  throw new Error(`${POLISH_BOTH_ENV}: expected "on" or "off", got ${JSON.stringify(raw)}`);
}

/**
 * Whether the switch is in force in this process. `on` is not enough: the desktop
 * program's local service answers with the user's own key or a model on his own
 * computer, and each of the two older ways to polish replaces the call this one would
 * double. What was asked for and what holds are both in the start log.
 */
export function bootPolishBoth(
  a: { mode: ServerMode; speculativeOn: boolean; stages: PolishStages },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const asked = readPolishBothFromEnv(env);
  const instead = !asked ? undefined
    : a.mode !== 'saas' ? 'FLOWMIC_MODE'
      : a.speculativeOn ? 'FLOWMIC_POLISH_SPECULATIVE'
        : a.stages !== 'legacy' ? 'FLOWMIC_POLISH_STAGES' : undefined;
  const inForce = asked && instead === undefined;
  log.info('stt.polish both-at-once switch', { [POLISH_BOTH_ENV]: asked ? 'on' : 'off', in_force: inForce, ...(instead !== undefined ? { not_in_force_because_of: instead } : {}) });
  return inForce;
}

/** Only our own model is ever asked twice: nobody else's bill, and no local model. */
export function polishBothFor(inForce: boolean, llm: Pick<SelectedLlmConfig, 'source'>): { bothAtOnce?: true } {
  return inForce && llm.source === 'managed-default' ? { bothAtOnce: true } : {};
}
