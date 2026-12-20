use super::*;
use std::sync::Arc;

/// D-B2L (2026-09-02 audit, sidecar supervisor leftovers item 3): before
/// this plumbing existed, the post-handshake stderr reader thread kept
/// filling a buffer for the child's whole life, but nothing outside
/// io::bring_up() ever held a handle to it again once that function
/// returned — so a LATER death (the health supervisor's job to notice)
/// had no tail to report, only "it's gone". This proves the buffer
/// SidecarState now holds actually reaches the caller, formatted.
#[test]
fn take_child_stderr_tail_reads_the_buffered_lines() {
    let state = SidecarState::new();
    let buf: io::SharedStderrTail = Arc::new(Mutex::new(vec![
        "Error: listen EADDRINUSE".to_string(),
        "    at Server.setupListenHandle".to_string(),
    ]));
    state.set_child_stderr_tail(Some(buf));

    let tail = state.take_child_stderr_tail();
    assert_eq!(
        tail.as_deref(),
        Some("Error: listen EADDRINUSE | at Server.setupListenHandle"),
        "both lines must reach the caller, joined the same way the handshake-exit path formats them"
    );
}

/// Taking clears it — a stale tail from a PREVIOUS child must never be
/// attributed to the next one after a restart.
#[test]
fn take_child_stderr_tail_clears_after_reading() {
    let state = SidecarState::new();
    state.set_child_stderr_tail(Some(Arc::new(Mutex::new(vec!["boom".to_string()]))));
    assert!(state.take_child_stderr_tail().is_some());
    assert_eq!(
        state.take_child_stderr_tail(),
        None,
        "a second read after the first must not replay the previous child's words"
    );
}

/// Before any bring-up has completed a handshake, there is nothing to
/// read — this must say so honestly (None), not fabricate an empty tail.
#[test]
fn no_buffer_ever_set_reads_as_none() {
    let state = SidecarState::new();
    assert_eq!(state.take_child_stderr_tail(), None);
}
