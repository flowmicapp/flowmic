// Some model packs do not work on a Mac (06 §3.1 ⑪), so what a suite about models
// expects depends on the system. It says which one it means instead of taking the
// one it happens to run on.

import { afterEach, beforeEach } from 'vitest';

const REAL = Object.getOwnPropertyDescriptor(process, 'platform')!;

export function onPlatform(platform: NodeJS.Platform): void {
  beforeEach(() => { Object.defineProperty(process, 'platform', { ...REAL, value: platform }); });
  afterEach(() => { Object.defineProperty(process, 'platform', REAL); });
}
