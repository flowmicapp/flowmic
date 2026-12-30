// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ⑤ (LANG-MATCH)
//
// The environment of a process that loads speech models.
//
// glibc keeps most of what a released model used and hands little of it back:
// after some language changes the local service held gigabytes nobody used. These
// three make it return large blocks at once. They are read when a process
// starts, so they cannot be set from inside it, and they belong only to
// processes that load models. The desktop sets the same three for the local
// service: `MODEL_MEMORY_ENV` in apps/desktop/src-tauri/src/sidecar/io.rs.

export const MODEL_MEMORY_ENV: Readonly<Record<string, string>> = {
  MALLOC_ARENA_MAX: '2',
  MALLOC_TRIM_THRESHOLD_: '131072',
  MALLOC_MMAP_THRESHOLD_: '131072',
};

/** A value somebody set by hand stays. */
export function modelProcessEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return platform === 'linux' ? { ...MODEL_MEMORY_ENV, ...env } : { ...env };
}
