// SidecarState::claim_bring_up / release_bring_up unit tests, split out of
// sidecar_ctl.rs at its 800-line source cap. Registered from there via
// `#[path = "bring_up_guard_tests.rs"] mod bring_up_guard_tests;` so
// `use super::*` still reaches SidecarState.
use super::*;

/// D8 (2026-09-02 audit §3-D): `SidecarState` needs no Tauri runtime to
/// construct (`new()` is plain atomics/mutexes), so the reentrancy guard's
/// core logic is testable directly — no fake `AppHandle` required. This is
/// the property that stops two overlapping `start()` calls from both
/// running `bring_up_and_connect`: the second claim must fail while the
/// first is still held, and must succeed again once released.
#[test]
fn only_one_bring_up_can_be_claimed_at_a_time() {
    let state = SidecarState::new();
    assert!(state.claim_bring_up(), "the first claim must succeed");
    assert!(!state.claim_bring_up(), "a second claim while the first is held must fail");
    assert!(!state.claim_bring_up(), "still held — repeated claims keep failing, not just once");
    state.release_bring_up();
    assert!(state.claim_bring_up(), "after release, a fresh claim must succeed again");
}

/// Reverse-control shape for the bug this guard fixes: without it (i.e. if
/// `claim_bring_up` always returned `true`), two "callers" of `start()`
/// would both believe they own the bring-up, which is exactly two
/// `node server.js` children racing each other. This test fails on its
/// SECOND assertion if `claim_bring_up` is changed to unconditionally
/// return `true` (the pre-D8 shape, since there was no flag at all).
#[test]
fn a_second_overlapping_start_must_be_told_no() {
    let state = SidecarState::new();
    let first_owns_it = state.claim_bring_up();
    let second_also_thinks_it_owns_it = state.claim_bring_up();
    assert!(first_owns_it);
    assert!(
        !second_also_thinks_it_owns_it,
        "two concurrent bring-ups must never both believe they are the only one"
    );
}

#[test]
fn overlapping_bring_up_preserves_in_flight_phase_and_restart_streak() {
    let state = SidecarState::new();
    assert!(state.claim_bring_up());
    state.set_phase(Phase::Spawning);
    let streak = state.note_restart_attempt();
    assert_eq!(streak, 1);

    assert!(!state.begin_bring_up(), "second bring-up while one is active must be rejected");
    assert!(
        matches!(state.phase_snapshot(), Phase::Spawning),
        "rejected bring-up must not reset in-flight phase back to Resolving"
    );
    assert_eq!(
        state.restart_attempts.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "rejected bring-up must not wipe the supervisor's crash-loop streak"
    );
}

/// 07 §5: quitting while the service is being started waits until that start has
/// let go, and no other one can begin.
#[test]
fn quitting_waits_for_a_start_that_is_running_and_allows_no_other() {
    use crate::exit_reason::{ExitPath, SidecarKillCause};
    let state = SidecarState::new();
    assert!(state.begin_bring_up());
    std::thread::scope(|s| {
        s.spawn(|| {
            let until = Instant::now() + Duration::from_secs(5);
            while !state.stopping() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(5));
            }
            std::thread::sleep(Duration::from_millis(100)); // ending the process takes a moment
            state.release_bring_up();
        });
        let asked = Instant::now();
        state.kill_child(SidecarKillCause::AppExit(ExitPath::TrayQuit));
        assert!(asked.elapsed() >= Duration::from_millis(100), "it did not wait");
        assert!(asked.elapsed() < Duration::from_secs(3));
    });
    assert!(!state.begin_bring_up(), "a service was started after quitting");
    assert!(!state.claim_bring_up());
}

/// A press on Retry ends the service too, and the next start is wanted.
#[test]
fn only_quitting_stops_starts() {
    let state = SidecarState::new();
    state.kill_child(crate::exit_reason::SidecarKillCause::DevicePageRetry);
    assert!(state.begin_bring_up());
}

/// The start runs on its own thread and only looks at what it was given. (That it
/// then ends its process and starts no other: sidecar/second_start_tests.rs.)
#[test]
fn quitting_reaches_a_start_that_is_running() {
    let state = SidecarState::new();
    let given = state.bring_up_options(Vec::new());
    assert!(!given.stop.load(std::sync::atomic::Ordering::SeqCst));
    state.kill_child(crate::exit_reason::SidecarKillCause::DevicePageRetry);
    assert!(!given.stop.load(std::sync::atomic::Ordering::SeqCst), "a retry is not quitting");
    state.kill_child(crate::exit_reason::SidecarKillCause::AppExit(crate::exit_reason::ExitPath::TrayQuit));
    assert!(given.stop.load(std::sync::atomic::Ordering::SeqCst), "the start was not told");
}
