# rust_socketio 0.6.0 with a FlowMic patch

This folder is the crate `rust_socketio` 0.6.0 as published on crates.io (archive
SHA-256 `6a6a8672db895d567b3c0b8a4c0d3e98113ebb32badf6ce66004e743e5ee1e1e`, upstream
commit `3434b654c18580785c0d0171bc1acbc0378580c7`), plus:

- `flowmic.patch`, already applied. Every changed place is marked `FLOWMIC PATCH`.
- `LICENSE`, the MIT licence text of that upstream commit. The published archive has none.
- this file.

## Why

`Client::poll_callback` runs a loop on its own thread. Once the Engine.IO connection has
ended, `Iter::next` answers `Err(StoppedEngineIoSocket)` to every call without waiting,
and upstream's loop ignores that error: the thread spins on one core, and keeps the
websocket open, until the process ends. The patch ends the loop there, and on a poisoned
lock, which cannot recover either. Before it ends it runs the `error` callback once with
"Underlying Engine.IO connection has closed", because nothing else reports that end.

Upstream's `main` still had the fault on 2026-12-29.

## Moving to another release

1. Look at `poll_callback` in the new release. If its loop ends on
   `StoppedEngineIoSocket`, delete this folder, the `[patch.crates-io]` entry in
   `../../Cargo.toml`, `PATCHED_COPIES` in `scripts/notice-rust.mjs` and the `vendor/`
   line in `verify/lint/file-size.mjs`.
2. Otherwise replace the files with the new release, run
   `patch -p1 < flowmic.patch` in this folder, and update the numbers above.
3. Run `cargo test --test session_stop` in `apps/desktop/src-tauri`. The tests
   `a_close_that_lands_while_a_heartbeat_is_answered_still_ends_the_thread` and
   `a_transport_closed_by_the_service_ends_the_thread_and_reaches_the_redial_loop` fail
   when the patch is missing, also when a version change makes Cargo ignore this folder.

To see that nothing else differs: unpack the published archive and compare it with this
folder; the difference is `flowmic.patch`.
