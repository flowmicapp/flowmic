// 06 §3.1 ⑧ (LANG-MATCH): a press released while a model loads waits for the
// model, and that wait ends whatever the session says about itself.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { armFinishWatchdog, MAX_OPENING_WAIT_MS } from '../src/socket/handlers/audio-stop-watchdog';
import { LOCAL_MODEL_CHECK_TIMEOUT_MS, LOCAL_MODEL_ENGINE_SPAWN_TIMEOUT_MS } from '../src/stt/orchestrator-types';

const BASE = 20_000;

describe('waiting for a model that loads', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('is longer than the longest load there can be, and not without end', () => {
    expect(MAX_OPENING_WAIT_MS).toBeGreaterThan(LOCAL_MODEL_CHECK_TIMEOUT_MS + LOCAL_MODEL_ENGINE_SPAWN_TIMEOUT_MS);
    const expired = vi.fn();
    armFinishWatchdog({ opening: true }, BASE, expired); // a session that never says otherwise
    vi.advanceTimersByTime(MAX_OPENING_WAIT_MS + BASE - 1_000);
    expect(expired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it('the window itself starts when the model is there, and is the usual one', () => {
    const expired = vi.fn();
    const session = { opening: true };
    armFinishWatchdog(session, BASE, expired);
    vi.advanceTimersByTime(45_000);
    session.opening = false;
    vi.advanceTimersByTime(BASE - 1_000);
    expect(expired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it('a session that finishes meanwhile is left alone', () => {
    const expired = vi.fn();
    const cancel = armFinishWatchdog({ opening: true }, BASE, expired);
    vi.advanceTimersByTime(10_000);
    cancel();
    vi.advanceTimersByTime(10 * MAX_OPENING_WAIT_MS);
    expect(expired).not.toHaveBeenCalled();
  });
});
