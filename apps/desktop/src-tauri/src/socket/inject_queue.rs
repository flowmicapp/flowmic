// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §2 (one text at a time, in the order they came)
//   docs/strategy/2026-12-23-desktop-paste-hold-design.md §3
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// WHERE TEXTS, PICTURES AND KEYS WAIT FOR THEIR TURN (Windows, 0.5.11).
//
// rust_socketio calls every handler on the connection's one poll thread, which also answers the
// relay's ping (`dedup_claim.rs`, 「THE WAIT BUDGET」). A paste into a busy window is waited for
// up to 8 s now, and the next text waits for the one before; on the poll thread that would keep
// `sys:ping`, `audio:start` and the relay's own ping (it drops a link after 20 s) waiting as
// well. So the handlers only read the frame, look which window is in front, and leave the rest
// to this one thread.
//
// One thread for both connections (LAN and cloud): texts are typed in the order in which they
// arrived here, as before, when the inject gate let one after the other through.
//
// Only on Windows. macOS and Linux answer within their own holds (1.5 and 2.5 s) and keep
// running on the thread that called.

use std::sync::{mpsc, Mutex, OnceLock};
#[cfg(any(feature = "app", test))]
use std::thread::ThreadId;

use crate::forensic;

type Job = Box<dyn FnOnce() + Send>;

struct Queue {
    to: Mutex<mpsc::Sender<Job>>,
    #[cfg(any(feature = "app", test))]
    thread: ThreadId,
}

impl Queue {
    fn start() -> std::io::Result<Queue> {
        let (to, jobs) = mpsc::channel::<Job>();
        let thread = std::thread::Builder::new().name("flowmic-inject".into()).spawn(move || {
            for job in jobs {
                // A panic must not end the thread: every later text would wait for ever.
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(job)).is_err() {
                    forensic::record("inject", "a delivery ended in a panic (above); the next one goes on");
                }
            }
        })?;
        #[cfg(not(any(feature = "app", test)))]
        let _ = thread;
        Ok(Queue {
            to: Mutex::new(to),
            #[cfg(any(feature = "app", test))]
            thread: thread.thread().id(),
        })
    }

    fn submit(&self, job: Job) {
        let sent = self.to.lock().unwrap_or_else(|p| p.into_inner()).send(job);
        // Not possible while the thread runs, and it never ends.
        if sent.is_err() {
            forensic::record("inject", "the delivery thread is gone; a delivery was dropped");
        }
    }

    /// Only the app's own 「inject again」 waits for the outcome.
    #[cfg(any(feature = "app", test))]
    fn run<T: Send + 'static>(&self, job: impl FnOnce() -> T + Send + 'static) -> Option<T> {
        if std::thread::current().id() == self.thread {
            return Some(job());
        }
        let (tx, rx) = mpsc::channel();
        self.submit(Box::new(move || _ = tx.send(job())));
        rx.recv().ok()
    }
}

/// `None` = there is none on this platform, or it could not be started: on the caller's thread.
fn queue() -> Option<&'static Queue> {
    static QUEUE: OnceLock<Option<Queue>> = OnceLock::new();
    let started = || {
        cfg!(windows).then(Queue::start).and_then(|q| {
            q.map_err(|e| forensic::record("inject", &format!("no delivery thread, deliveries block the connection: {e}"))).ok()
        })
    };
    QUEUE.get_or_init(started).as_ref()
}

/// `job` when it is its turn. Returns at once.
pub(in crate::socket) fn submit(job: impl FnOnce() + Send + 'static) {
    match queue() {
        Some(q) => q.submit(Box::new(job)),
        None => job(),
    }
}

/// `job` when it is its turn, and wait for what it says. `None` = it died (the reason is in the
/// record).
#[cfg(feature = "app")]
pub(crate) fn run<T: Send + 'static>(job: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    match queue() {
        Some(q) => q.run(job),
        None => Some(job()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    /// What the poll thread needs: it is free while a text waits 300 ms for its window.
    #[test]
    fn submitting_does_not_wait_and_the_order_is_the_order_of_arrival() {
        let q = Queue::start().expect("thread");
        let done = Arc::new(Mutex::new(Vec::new()));
        let began = Instant::now();
        for n in 0..3 {
            let done = done.clone();
            q.submit(Box::new(move || {
                std::thread::sleep(Duration::from_millis(100));
                done.lock().unwrap().push(n);
            }));
        }
        assert!(began.elapsed() < Duration::from_millis(80), "{:?}", began.elapsed());
        assert_eq!(q.run(|| 7), Some(7), "waits for its turn and brings the answer");
        assert_eq!(*done.lock().unwrap(), [0, 1, 2]);
    }

    #[test]
    fn a_delivery_that_dies_does_not_take_the_next_one_with_it() {
        let q = Queue::start().expect("thread");
        assert_eq!(q.run(|| -> u8 { panic!("on purpose") }), None);
        assert_eq!(q.run(|| 1), Some(1));
    }

    /// A wait for itself would never end.
    #[test]
    fn a_delivery_that_asks_for_a_delivery_is_not_kept_waiting() {
        let q: &'static Queue = Box::leak(Box::new(Queue::start().expect("thread")));
        assert_eq!(q.run(move || q.run(|| 2)), Some(Some(2)));
    }
}
