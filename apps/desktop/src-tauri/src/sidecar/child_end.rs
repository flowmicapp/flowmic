// SPEC-REF: docs/rebuild/07-DESKTOP-SPEC.md §5 ("one second start")
//
// Ending a service we started, and KNOWING that it has ended. A second start may
// only happen when nothing of the first is left: two services on one port or on
// one database are worse than none.

use std::process::Child;
use std::time::{Duration, Instant};

/// A process that is stuck in a read from a slow disk goes only when that read
/// returns, so "killed" and "gone" can be seconds apart.
pub(crate) const GONE_WITHIN: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_millis(20);

/// Child-exit watchdog poll cadence (07 §5: 1.5 s detection).
pub(crate) const EXIT_POLL: Duration = Duration::from_millis(250);

/// Block up to `timeout` for the child to exit on its own, polling until
/// `timeout` elapses. `Some(code)` = it exited (with this code) within the window;
/// `None` = still alive.
pub fn wait_child_exit(child: &mut Child, timeout: Duration) -> Option<Option<i32>> {
    wait_polling(child, timeout, EXIT_POLL)
}

fn wait_polling(child: &mut Child, timeout: Duration, poll: Duration) -> Option<Option<i32>> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status.code()),
            Ok(None) => {}
            Err(_) => return None,
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(poll);
    }
}

/// End the service and everything it started. `true` only when that is certain.
/// On Windows its children are in the same job. On Linux and macOS it has none
/// before it listens; later its preview process ends by itself when the service
/// is gone, and holds neither the port nor the database.
pub(crate) fn end_child(child: &mut Child, within: Duration) -> bool {
    let _ = child.kill();
    let gone = wait_polling(child, within, POLL).is_some() && super::job::end_all(within);
    #[cfg(test)]
    let gone = gone && !NOT_CERTAIN.get();
    gone
}

#[cfg(test)]
thread_local! {
    /// A process that cannot be ended is nothing a test can make. With this set,
    /// `end_child` on this thread says so of one that did end.
    pub(crate) static NOT_CERTAIN: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
