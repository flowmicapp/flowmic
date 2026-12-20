//! Bounded probe worker pool shared by MSAA (`msaa_focus`) and UIA (`field_check`).

/// Maximum unfinished probe workers allowed simultaneously for one foreground `HWND`.
pub(crate) const MAX_WORKERS_PER_WINDOW: usize = 2;

/// Maximum unfinished probe workers allowed simultaneously across all windows (per pool).
pub(crate) const MAX_WORKERS_TOTAL: usize = 8;

/// Why [`run_bounded_worker`] refused to launch a probe worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WorkerBusyReason {
    PerWindowLimit,
    TotalLimit,
    SpawnFailed,
}

impl WorkerBusyReason {
    pub(crate) fn as_note(self) -> &'static str {
        match self {
            Self::PerWindowLimit => "per-window worker limit reached",
            Self::TotalLimit => "total worker limit reached",
            Self::SpawnFailed => "worker thread spawn failed",
        }
    }
}

/// Outcome constructors for [`run_bounded_worker`] / [`run_bounded_worker_with`]
/// when the worker cannot run, times out, or panics.
pub(crate) struct WorkerOutcomes<R, T, P> {
    pub(crate) on_refused: R,
    pub(crate) on_timeout: T,
    pub(crate) on_panic: P,
}

/// Tracks unfinished COM probe workers per foreground `HWND` and in total.
///
/// Keying by `fg_hwnd` means a hung window uses at most [`MAX_WORKERS_PER_WINDOW`]
/// slots and leaves healthy windows (`Y != X`) able to use the remaining
/// capacity up to [`MAX_WORKERS_TOTAL`].
///
/// HWND reuse: while a hung window still exists, Windows does not assign its
/// `HWND` value to another window; once it closes or its process exits, any
/// blocked COM/USER call unblocks and the worker's [`SlotGuard`] releases its
/// slot. Even in the narrow window where an `HWND` value were recycled before
/// an exiting worker finished unwinding, only that handle could be throttled
/// momentarily while healthy windows proceed normally.
#[derive(Default)]
pub(crate) struct WorkerSlots {
    state: std::sync::Mutex<SlotState>,
}

#[derive(Default)]
struct SlotState {
    total: usize,
    per_window: Vec<(u64, usize)>,
}

impl WorkerSlots {
    fn try_acquire(
        slots: &std::sync::Arc<Self>,
        fg_hwnd: u64,
    ) -> Result<SlotGuard, WorkerBusyReason> {
        let mut s = slots.state.lock().unwrap_or_else(|e| e.into_inner());
        let win_count = s
            .per_window
            .iter()
            .find(|(h, _)| *h == fg_hwnd)
            .map(|(_, c)| *c)
            .unwrap_or(0);
        if win_count >= MAX_WORKERS_PER_WINDOW {
            return Err(WorkerBusyReason::PerWindowLimit);
        }
        if s.total >= MAX_WORKERS_TOTAL {
            return Err(WorkerBusyReason::TotalLimit);
        }
        s.total += 1;
        if let Some((_, c)) = s.per_window.iter_mut().find(|(h, _)| *h == fg_hwnd) {
            *c += 1;
        } else {
            s.per_window.push((fg_hwnd, 1));
        }
        Ok(SlotGuard {
            slots: std::sync::Arc::clone(slots),
            fg_hwnd,
        })
    }

    #[cfg(test)]
    pub(crate) fn snapshot(&self, fg_hwnd: u64) -> (usize, usize) {
        let s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let win = s
            .per_window
            .iter()
            .find(|(h, _)| *h == fg_hwnd)
            .map(|(_, c)| *c)
            .unwrap_or(0);
        (win, s.total)
    }

    #[cfg(test)]
    pub(crate) fn await_total_zero(&self, budget: std::time::Duration) -> bool {
        Self::await_total_zero_with(budget, || self.snapshot(0).1)
    }

    #[cfg(test)]
    pub(crate) fn await_total_zero_with(
        budget: std::time::Duration,
        mut total_now: impl FnMut() -> usize,
    ) -> bool {
        let deadline = std::time::Instant::now() + budget;
        loop {
            if total_now() == 0 {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
    }
}

struct SlotGuard {
    slots: std::sync::Arc<WorkerSlots>,
    fg_hwnd: u64,
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        let mut s = self.slots.state.lock().unwrap_or_else(|e| e.into_inner());
        s.total = s.total.saturating_sub(1);
        if let Some(pos) = s.per_window.iter().position(|(h, _)| *h == self.fg_hwnd) {
            if s.per_window[pos].1 <= 1 {
                s.per_window.swap_remove(pos);
            } else {
                s.per_window[pos].1 -= 1;
            }
        }
    }
}

pub(crate) fn run_bounded_worker_with<T: Send + 'static>(
    slots: &std::sync::Arc<WorkerSlots>,
    fg_hwnd: u64,
    budget: std::time::Duration,
    spawn: impl FnOnce(Box<dyn FnOnce() + Send>) -> Result<(), ()>,
    work: impl FnOnce() -> T + Send + 'static,
    outcomes: WorkerOutcomes<
        impl FnOnce(WorkerBusyReason) -> T,
        impl FnOnce() -> T,
        impl FnOnce() -> T + Send + 'static,
    >,
) -> T {
    use std::sync::mpsc;

    let WorkerOutcomes {
        on_refused,
        on_timeout,
        on_panic,
    } = outcomes;
    let guard = match WorkerSlots::try_acquire(slots, fg_hwnd) {
        Ok(g) => g,
        Err(reason) => return on_refused(reason),
    };

    let (tx, rx) = mpsc::channel();
    let job: Box<dyn FnOnce() + Send> = Box::new(move || {
        let _guard = guard;
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
            .unwrap_or_else(|_| on_panic());
        // Release the slot before waking the caller so an immediate follow-up
        // call does not observe a finished worker as still occupying a slot.
        drop(_guard);
        let _ = tx.send(r);
    });
    if spawn(job).is_err() {
        return on_refused(WorkerBusyReason::SpawnFailed);
    }

    match rx.recv_timeout(budget) {
        Ok(r) => r,
        Err(_) => on_timeout(),
    }
}

/// Run `work` on a bounded worker thread scoped to `slots` and `fg_hwnd`.
/// Refuses without spawning when the per-window or total limit is reached.
pub(crate) fn run_bounded_worker<T: Send + 'static>(
    slots: &std::sync::Arc<WorkerSlots>,
    fg_hwnd: u64,
    budget: std::time::Duration,
    work: impl FnOnce() -> T + Send + 'static,
    outcomes: WorkerOutcomes<
        impl FnOnce(WorkerBusyReason) -> T,
        impl FnOnce() -> T,
        impl FnOnce() -> T + Send + 'static,
    >,
) -> T {
    run_bounded_worker_with(
        slots,
        fg_hwnd,
        budget,
        |job| std::thread::Builder::new().spawn(job).map(|_| ()).map_err(|_| ()),
        work,
        outcomes,
    )
}
