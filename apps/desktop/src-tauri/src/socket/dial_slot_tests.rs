// DN-3 ② — the attempt registry, with a connect that the test controls. The real
// library against a relay that never answers is in tests/dial_slot.rs.

use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Receiver;
use std::time::Instant;

fn req(url: &str) -> DialRequest {
    DialRequest { url: url.to_string(), jwt: None, endpoint: None, mode: SlotMode::OnlyIfEmpty }
}

/// A session stand-in that says when it is dropped (= closed).
struct Session(Arc<AtomicBool>);

impl Drop for Session {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

type Landed = (Landing, Result<Session, Fail>);

/// Launch a connect that blocks until `release` is sent, then succeeds.
fn launch_blocked(
    slots: &Arc<DialSlots>,
    url: &str,
    limit: Duration,
    closed: Arc<AtomicBool>,
) -> (Launch, mpsc::Sender<()>, Receiver<Landed>, Receiver<std::thread::ThreadId>) {
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let (landed_tx, landed_rx) = mpsc::channel();
    let (thread_tx, thread_rx) = mpsc::channel();
    let launched = slots.launch(
        Channel::Cloud,
        req(url),
        limit,
        move |_a| {
            let _ = thread_tx.send(std::thread::current().id());
            let _ = release_rx.recv();
            Ok(Session(closed))
        },
        move |landing, outcome| {
            let _ = landed_tx.send((landing, outcome));
        },
    );
    (launched, release_tx, landed_rx, thread_rx)
}

fn wait_until(what: &str, cond: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !cond() {
        assert!(Instant::now() < deadline, "timed out waiting until {what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn the_connect_runs_on_another_thread_and_the_caller_returns_at_once() {
    let slots = DialSlots::new();
    let t0 = Instant::now();
    let (launched, release, landed, thread) =
        launch_blocked(&slots, "u", Duration::from_secs(30), Arc::new(AtomicBool::new(false)));
    assert_eq!(launched, Launch::Started);
    assert!(t0.elapsed() < Duration::from_secs(5), "launch waited {:?}", t0.elapsed());
    let on = thread.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_ne!(on, std::thread::current().id(), "the connect ran on the caller's thread");
    assert!(slots.in_flight(Channel::Cloud));
    release.send(()).unwrap();
    let (landing, outcome) = landed.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(outcome.is_ok());
    assert!(landing.attempt().is_current());
    assert_eq!(landing.settle(true), None);
    assert!(!slots.in_flight(Channel::Cloud));
}

#[test]
fn a_connect_that_never_answers_is_given_up_at_the_limit_and_closed_when_it_returns() {
    let slots = DialSlots::new();
    let closed = Arc::new(AtomicBool::new(false));
    let t0 = Instant::now();
    let (_, release, landed, _) =
        launch_blocked(&slots, "u", Duration::from_millis(300), closed.clone());
    let (landing, outcome) = landed
        .recv_timeout(Duration::from_secs(5))
        .expect("no outcome within 5 s for a 300 ms limit");
    let waited = t0.elapsed();
    assert!(matches!(outcome, Err(Fail::TimedOut)), "got {:?}", outcome.as_ref().err());
    assert!(waited < Duration::from_secs(5), "gave up after {waited:?}");
    // A late `open` must not register: the attempt is no longer current.
    assert!(!landing.attempt().is_current());
    assert_eq!(slots.running(Channel::Cloud), 1, "the blocked connect thread is still counted");
    assert_eq!(landing.settle(false), None);
    // Free again for a new attempt while the old thread is still blocked.
    assert!(!slots.in_flight(Channel::Cloud));
    // The late session is closed, never handed to anyone.
    release.send(()).unwrap();
    wait_until("the late session is closed", || closed.load(Ordering::SeqCst));
    wait_until("the connect thread ends", || slots.running(Channel::Cloud) == 0);
    assert!(landed.try_recv().is_err(), "the late session reached land");
}

#[test]
fn one_attempt_at_a_time_and_the_newest_waiting_request_runs_next() {
    let slots = DialSlots::new();
    let (first, release, landed, _) =
        launch_blocked(&slots, "a", Duration::from_secs(30), Arc::new(AtomicBool::new(false)));
    assert_eq!(first, Launch::Started);
    let never = |_: &Attempt| -> Result<Session, String> { panic!("a queued request must not connect") };
    let ignore = |_: Landing, _: Result<Session, Fail>| {};
    assert_eq!(slots.launch(Channel::Cloud, req("b"), Duration::from_secs(1), never, ignore), Launch::Queued);
    assert_eq!(slots.launch(Channel::Cloud, req("c"), Duration::from_secs(1), never, ignore), Launch::Queued);
    // The other channel is independent.
    let (lan_tx, lan_rx) = mpsc::channel();
    assert_eq!(
        slots.launch(
            Channel::Lan,
            req("lan"),
            Duration::from_secs(5),
            |_| Ok(Session(Arc::new(AtomicBool::new(false)))),
            move |l, o| {
                let _ = lan_tx.send(o.is_ok());
                drop(l);
            },
        ),
        Launch::Started
    );
    assert!(lan_rx.recv_timeout(Duration::from_secs(5)).unwrap());
    assert_eq!(slots.running(Channel::Cloud), 1);
    release.send(()).unwrap();
    let (landing, _) = landed.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(landing.settle(true), Some(req("c")));
}

#[test]
fn a_waiting_request_for_what_was_just_installed_does_not_run_again() {
    let slots = DialSlots::new();
    let (_, release, landed, _) =
        launch_blocked(&slots, "a", Duration::from_secs(30), Arc::new(AtomicBool::new(false)));
    let never = |_: &Attempt| -> Result<Session, String> { unreachable!() };
    assert_eq!(slots.launch(Channel::Cloud, req("a"), Duration::from_secs(1), never, |_, _| {}), Launch::Queued);
    release.send(()).unwrap();
    let (landing, _) = landed.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(landing.settle(true), None);
}

#[test]
fn a_landing_that_is_dropped_unsettled_frees_the_channel() {
    let slots = DialSlots::new();
    let (_, release, landed, _) =
        launch_blocked(&slots, "a", Duration::from_secs(30), Arc::new(AtomicBool::new(false)));
    release.send(()).unwrap();
    let (landing, outcome) = landed.recv_timeout(Duration::from_secs(5)).unwrap();
    drop(outcome);
    drop(landing);
    assert!(!slots.in_flight(Channel::Cloud));
}

#[test]
fn a_newer_attempt_makes_the_older_one_stale() {
    let slots = DialSlots::new();
    let (_, release, landed, _) =
        launch_blocked(&slots, "a", Duration::from_secs(30), Arc::new(AtomicBool::new(false)));
    release.send(()).unwrap();
    let (first, _) = landed.recv_timeout(Duration::from_secs(5)).unwrap();
    let older = first.attempt().clone();
    assert_ne!(older.id(), 0);
    first.settle(true);
    let (_, release2, landed2, _) =
        launch_blocked(&slots, "b", Duration::from_secs(30), Arc::new(AtomicBool::new(false)));
    assert!(!older.is_current());
    release2.send(()).unwrap();
    let (second, _) = landed2.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(second.attempt().is_current());
    assert!(second.attempt().id() > older.id());
}

/// Windows answers a refused connect only after its own SYN retries (about 2 s on
/// win11-build, 2026-12-16), so the bound is the limit, not "at once".
#[test]
fn reachable_answers_for_a_listener_and_fails_within_its_limit_for_a_closed_port() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    assert!(reachable(&url, Duration::from_secs(5)).is_ok());
    drop(listener);
    // Other tests in this process start children. A child holds a copy of the listener
    // from fork until exec, so on a loaded machine the port can go on answering for a
    // moment after the drop. Ask again until it is refused; the time bound stays on the
    // one call that was refused.
    let give_up = Instant::now() + Duration::from_secs(10);
    let took = loop {
        let t0 = Instant::now();
        if reachable(&url, Duration::from_secs(5)).is_err() {
            break t0.elapsed();
        }
        assert!(Instant::now() < give_up, "the closed port still answers after 10 s");
        std::thread::sleep(Duration::from_millis(20));
    };
    assert!(took < Duration::from_secs(8), "took {took:?}");
}

#[test]
fn running_workers_are_capped_per_channel_and_recover_when_one_finishes() {
    let slots = DialSlots::new();
    let mut releases = Vec::new();
    for i in 0..4 {
        let (_, release, landed, _) = launch_blocked(
            &slots,
            &format!("http://127.0.0.{}:9", i + 1),
            Duration::from_millis(10),
            Arc::new(AtomicBool::new(false)),
        );
        let (landing, outcome) = landed.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(matches!(outcome, Err(Fail::TimedOut)));
        landing.settle(false);
        releases.push(release);
    }
    assert_eq!(slots.running(Channel::Cloud), 4);

    // A 5th attempt on the same channel must be refused while 4 workers remain stuck.
    let fifth = slots.launch(
        Channel::Cloud,
        DialRequest { url: "http://127.0.0.5:9".into(), jwt: None, endpoint: None, mode: SlotMode::OnlyIfEmpty },
        Duration::from_millis(50),
        |_| Ok(()),
        |landing, _| {
            landing.settle(false);
        },
    );
    assert!(
        slots.running(Channel::Cloud) <= 4,
        "running worker threads exceeded cap: {}",
        slots.running(Channel::Cloud)
    );
    assert_eq!(fifth, Launch::WorkerLimit, "5th dial should hit WorkerLimit");
    let sixth = slots.launch(
        Channel::Cloud,
        DialRequest { url: "http://127.0.0.5:9".into(), jwt: None, endpoint: None, mode: SlotMode::OnlyIfEmpty },
        Duration::from_millis(50),
        |_| Ok(()),
        |landing, _| {
            landing.settle(false);
        },
    );
    assert_eq!(sixth, Launch::WorkerLimit);

    // The other channel keeps its own quota and is unaffected.
    let (lan_tx, lan_rx) = mpsc::channel();
    assert_eq!(
        slots.launch(
            Channel::Lan,
            DialRequest { url: "http://127.0.0.9:9".into(), jwt: None, endpoint: None, mode: SlotMode::OnlyIfEmpty },
            Duration::from_secs(5),
            |_| Ok(()),
            move |landing, outcome| {
                landing.settle(outcome.is_ok());
                let _ = lan_tx.send(outcome.is_ok());
            },
        ),
        Launch::Started
    );
    assert!(lan_rx.recv_timeout(Duration::from_secs(5)).unwrap());

    // Once one stuck worker unblocks, the channel can dial again.
    let _ = releases.remove(0).send(());
    let deadline = Instant::now() + Duration::from_secs(5);
    while slots.running(Channel::Cloud) > 3 {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
    let (tx, rx) = mpsc::channel();
    assert_eq!(
        slots.launch(
            Channel::Cloud,
            DialRequest { url: "http://127.0.0.6:9".into(), jwt: None, endpoint: None, mode: SlotMode::OnlyIfEmpty },
            Duration::from_secs(5),
            |_| Ok(()),
            move |landing, outcome| {
                landing.settle(outcome.is_ok());
                let _ = tx.send(outcome.is_ok());
            },
        ),
        Launch::Started
    );
    assert!(rx.recv_timeout(Duration::from_secs(5)).unwrap());
    for r in releases {
        let _ = r.send(());
    }
}

#[test]
fn blocked_workers_throttle_at_growing_distances_cap_at_12_and_reset_on_success_or_net_change() {
    let base = Instant::now();
    let elapsed = Arc::new(Mutex::new(Duration::ZERO));
    let clock_t = elapsed.clone();
    let slots = DialSlots::with_slow_clock(
        COOLDOWN_STEPS,
        Arc::new(move || base + *clock_t.lock().unwrap()),
    );

    let mut releases = Vec::new();
    let launch_hung = |s: &Arc<DialSlots>, url: &str| {
        let (_, rel, landed, _) = launch_blocked(
            s,
            url,
            Duration::from_millis(10),
            Arc::new(AtomicBool::new(false)),
        );
        let (landing, outcome) = landed.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(matches!(outcome, Err(Fail::TimedOut)));
        landing.settle(false);
        rel
    };
    let launch_refused_limit = |s: &Arc<DialSlots>, url: &str| {
        assert_eq!(
            s.launch(
                Channel::Cloud,
                req(url),
                Duration::from_millis(20),
                |_| Ok(Session(Arc::new(AtomicBool::new(false)))),
                |l, _| {
                    l.settle(false);
                },
            ),
            Launch::WorkerLimit
        );
    };

    // 1. Up to 4 blocked workers run immediately as before.
    for i in 1..=4 {
        releases.push(launch_hung(&slots, &format!("http://127.0.0.{i}:9")));
    }
    assert_eq!(slots.running(Channel::Cloud), 4);
    // Hitting 4 triggers 3 min cooldown before the 5th worker may start.
    launch_refused_limit(&slots, "http://127.0.0.5:9");

    // 2. Beyond 4: one worker at a time at 3, 6, 12, 24, then 30 min up to total 12.
    let expected_waits_mins = [3u64, 6, 12, 24, 30, 30, 30, 30];
    let mut now = Duration::ZERO;
    for (idx, &wait_min) in expected_waits_mins.iter().enumerate() {
        let step_dur = Duration::from_secs(wait_min * 60);
        // 1 s short of the cooldown distance MUST still refuse.
        *elapsed.lock().unwrap() = now + step_dur - Duration::from_secs(1);
        launch_refused_limit(&slots, &format!("http://127.0.1.{idx}:9"));

        // At cooldown elapsed: ONE new worker starts, then another immediate call refuses.
        now += step_dur;
        *elapsed.lock().unwrap() = now;
        releases.push(launch_hung(&slots, &format!("http://127.0.2.{idx}:9")));
        assert_eq!(slots.running(Channel::Cloud), 5 + idx);
        launch_refused_limit(&slots, &format!("http://127.0.3.{idx}:9"));
    }
    assert_eq!(slots.running(Channel::Cloud), MAX_TOTAL_WORKERS);

    // 3. At 12 blocked workers: even after 30+ min AND even after a network change,
    // a 13th worker must NOT start until an old worker ends!
    now += Duration::from_secs(45 * 60);
    *elapsed.lock().unwrap() = now;
    launch_refused_limit(&slots, "http://127.0.4.1:9");

    // First release all 12 from this phase cleanly to verify Err-workers + net change + Ok reset.
    for rel in releases.drain(..) {
        let _ = rel.send(());
    }
    wait_until("all 12 blocked workers ended", || slots.running(Channel::Cloud) == 0);

    // 4. Separate test of: (a) 12 hard cap with pure Err workers (no success reset),
    // waiting until 1 Err worker ends then allowing 1 more at 30 min; and (b) net change + Ok reset.
    let mut err_releases = Vec::new();
    let base2 = Instant::now();
    let elapsed2 = Arc::new(Mutex::new(Duration::ZERO));
    let clock2 = elapsed2.clone();
    let slots2 = DialSlots::with_slow_clock(
        COOLDOWN_STEPS,
        Arc::new(move || base2 + *clock2.lock().unwrap()),
    );
    let launch_hung_err = |s: &Arc<DialSlots>, url: &str| {
        let (rel_tx, rel_rx) = mpsc::channel::<()>();
        let (landed_tx, landed_rx) = mpsc::channel();
        let launched = s.launch(
            Channel::Cloud,
            req(url),
            Duration::from_millis(10),
            move |_| {
                let _ = rel_rx.recv();
                Err::<Session, String>("hung socket closed".into())
            },
            move |l, out| {
                let _ = landed_tx.send((l, out));
            },
        );
        assert_eq!(launched, Launch::Started);
        let (l, out) = landed_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(matches!(out, Err(Fail::TimedOut)));
        l.settle(false);
        rel_tx
    };
    let mut t2 = Duration::ZERO;
    for i in 1..=4 {
        err_releases.push(launch_hung_err(&slots2, &format!("http://127.0.5.{i}:9")));
    }
    launch_refused_limit(&slots2, "http://127.0.5.99:9");
    for (idx, &wait_min) in expected_waits_mins.iter().enumerate() {
        t2 += Duration::from_secs(wait_min * 60);
        *elapsed2.lock().unwrap() = t2;
        err_releases.push(launch_hung_err(&slots2, &format!("http://127.0.6.{idx}:9")));
    }
    assert_eq!(slots2.running(Channel::Cloud), MAX_TOTAL_WORKERS);
    t2 += Duration::from_secs(30 * 60);
    *elapsed2.lock().unwrap() = t2;
    launch_refused_limit(&slots2, "http://127.0.7.1:9");

    // End ONE blocked worker with Err while at 12: 30 min elapsed, so ONE probe becomes possible,
    // advancing 11 -> 12 and refusing a subsequent call until another worker ends + 30 min!
    let _ = err_releases.remove(0).send(());
    wait_until("12 -> 11 after old worker ends", || slots2.running(Channel::Cloud) == 11);
    err_releases.push(launch_hung_err(&slots2, "http://127.0.7.2:9"));
    assert_eq!(slots2.running(Channel::Cloud), 12);
    t2 += Duration::from_secs(30 * 60);
    *elapsed2.lock().unwrap() = t2;
    launch_refused_limit(&slots2, "http://127.0.7.3:9");

    // Network change while < 12 allows ONE immediate probe now without lifting the limit
    // into a multi-worker burst and never bypasses the 12-worker hard cap.
    let _ = err_releases.remove(0).send(());
    let _ = err_releases.remove(0).send(());
    wait_until("workers drop to 10", || slots2.running(Channel::Cloud) == 10);
    slots2.on_network_change(Channel::Cloud);
    err_releases.push(launch_hung_err(&slots2, "http://127.0.8.1:9"));
    assert_eq!(slots2.running(Channel::Cloud), 11);
    // Second immediate dial without waiting the scheduled deadline refuses cleanly!
    launch_refused_limit(&slots2, "http://127.0.8.2:9");

    // Ending enough blocked workers to fall below MAX_RUNNING (< 4) resets cooldown cleanly
    // so subsequent dials run normally without waiting 30 minutes.
    for _ in 0..8 {
        let _ = err_releases.remove(0).send(());
    }
    wait_until("workers drop to 3 (< MAX_RUNNING)", || slots2.running(Channel::Cloud) == 3);
    err_releases.push(launch_hung_err(&slots2, "http://127.0.9.1:9"));
    assert_eq!(slots2.running(Channel::Cloud), 4);
    for rel in err_releases {
        let _ = rel.send(());
    }
    wait_until("all err_releases ended", || slots2.running(Channel::Cloud) == 0);
}

#[test]
fn b6_allow_probe_now_for_new_endpoint_runs_one_probe_without_moving_next_probe_later() {
    let base = Instant::now();
    let elapsed = Arc::new(Mutex::new(Duration::ZERO));
    let clock = elapsed.clone();
    let slots = DialSlots::with_slow_clock(
        COOLDOWN_STEPS,
        Arc::new(move || base + *clock.lock().unwrap()),
    );
    let mut releases = Vec::new();
    let launch_hung = |s: &Arc<DialSlots>, url: &str| {
        let (rel_tx, rel_rx) = mpsc::channel::<()>();
        let (tx, rx) = mpsc::channel();
        assert_eq!(
            s.launch(
                Channel::Cloud,
                req(url),
                Duration::from_millis(10),
                move |_| {
                    let _ = rel_rx.recv();
                    Err::<Session, String>("hung".into())
                },
                move |l, out| {
                    l.settle(false);
                    let _ = tx.send(out);
                },
            ),
            Launch::Started
        );
        assert!(matches!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), Err(Fail::TimedOut)));
        rel_tx
    };
    for i in 1..=4 {
        releases.push(launch_hung(&slots, &format!("http://127.0.30.{i}:9")));
    }
    assert_eq!(
        slots.launch(Channel::Cloud, req("http://127.0.30.99:9"), Duration::from_millis(10), |_| Err::<Session, String>("".into()), |l, _| { l.settle(false); }),
        Launch::WorkerLimit
    );
    // Advance through 3 min -> arm 6 min (`next_probe_at = t0 + 9m`).
    *elapsed.lock().unwrap() = Duration::from_secs(3 * 60);
    releases.push(launch_hung(&slots, "http://127.0.30.5:9"));
    assert_eq!(slots.running(Channel::Cloud), 5);
    assert_eq!(
        slots.launch(Channel::Cloud, req("http://127.0.30.98:9"), Duration::from_millis(10), |_| Err::<Session, String>("".into()), |l, _| { l.settle(false); }),
        Launch::WorkerLimit
    );

    // At t = 4m (5 min before t = 9m deadline), endpoint changes: allows ONE probe now.
    *elapsed.lock().unwrap() = Duration::from_secs(4 * 60);
    slots.allow_probe_now(Channel::Cloud, "endpoint or key change");
    releases.push(launch_hung(&slots, "http://127.0.30.6:9"));
    assert_eq!(slots.running(Channel::Cloud), 6);
    // A second dial right after refuses cleanly, and STILL cannot fire before t = 9m!
    assert_eq!(
        slots.launch(Channel::Cloud, req("http://127.0.30.97:9"), Duration::from_millis(10), |_| Err::<Session, String>("".into()), |l, _| { l.settle(false); }),
        Launch::WorkerLimit
    );
    *elapsed.lock().unwrap() = Duration::from_secs(8 * 60 + 59);
    assert_eq!(
        slots.launch(Channel::Cloud, req("http://127.0.30.96:9"), Duration::from_millis(10), |_| Err::<Session, String>("".into()), |l, _| { l.settle(false); }),
        Launch::WorkerLimit
    );
    // Original t = 9m deadline was NOT pushed later to t = 4m + 12m!
    *elapsed.lock().unwrap() = Duration::from_secs(9 * 60);
    releases.push(launch_hung(&slots, "http://127.0.30.7:9"));
    assert_eq!(slots.running(Channel::Cloud), 7);
    for rel in releases {
        let _ = rel.send(());
    }
    wait_until("all exited", || slots.running(Channel::Cloud) == 0);
}

#[test]
fn a2_part_a_err_exits_below_limit_clear_cooldown_so_zero_workers_never_blocks() {
    let base = Instant::now();
    let elapsed = Arc::new(Mutex::new(Duration::ZERO));
    let clock = elapsed.clone();
    let slots = DialSlots::with_slow_clock(
        COOLDOWN_STEPS,
        Arc::new(move || base + *clock.lock().unwrap()),
    );
    let mut releases = Vec::new();
    for i in 1..=4 {
        let (rel_tx, rel_rx) = mpsc::channel::<()>();
        let (tx, rx) = mpsc::channel();
        assert_eq!(
            slots.launch(
                Channel::Cloud,
                req(&format!("http://127.0.20.{i}:9")),
                Duration::from_millis(10),
                move |_| {
                    let _ = rel_rx.recv();
                    Err::<Session, String>("tcp reset".into())
                },
                move |l, out| {
                    l.settle(false);
                    let _ = tx.send(out);
                },
            ),
            Launch::Started
        );
        assert!(matches!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), Err(Fail::TimedOut)));
        releases.push(rel_tx);
    }
    // 5th launch arms 3 min cooldown while 4 workers are hung.
    assert_eq!(
        slots.launch(
            Channel::Cloud,
            req("http://127.0.20.5:9"),
            Duration::from_millis(10),
            |_| Err::<Session, String>("not run".into()),
            |l, _| {
                l.settle(false);
            },
        ),
        Launch::WorkerLimit
    );

    // Relay recovers / OS closes the hung sockets with Err -> 0 workers remain alive!
    for rel in releases {
        let _ = rel.send(());
    }
    wait_until("all Err workers exited", || slots.running(Channel::Cloud) == 0);

    // With < MAX_RUNNING (0) live blocked workers, dial MUST be allowed immediately!
    let (ok_tx, ok_rx) = mpsc::channel();
    let launched = slots.launch(
        Channel::Cloud,
        req("http://127.0.20.6:9"),
        Duration::from_secs(5),
        |_| Ok(Session(Arc::new(AtomicBool::new(false)))),
        move |l, out| {
            l.settle(out.is_ok());
            let _ = ok_tx.send(out.is_ok());
        },
    );
    assert_eq!(launched, Launch::Started, "0 blocked workers alive must never stay stuck in WorkerLimit");
    assert!(ok_rx.recv_timeout(Duration::from_secs(5)).unwrap());
    wait_until("final worker finished", || slots.running(Channel::Cloud) == 0);
}

#[test]
fn a2_part_b_probe_now_at_cap_never_extends_next_probe_deadline() {
    let launch_hung = |s: &Arc<DialSlots>, url: &str| {
        let (rel_tx, rel_rx) = mpsc::channel::<()>();
        let (tx, rx) = mpsc::channel();
        assert_eq!(
            s.launch(
                Channel::Cloud,
                req(url),
                Duration::from_millis(10),
                move |_| {
                    let _ = rel_rx.recv();
                    Err::<Session, String>("hung closed".into())
                },
                move |l, out| {
                    l.settle(false);
                    let _ = tx.send(out);
                },
            ),
            Launch::Started
        );
        assert!(matches!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), Err(Fail::TimedOut)));
        rel_tx
    };
    // Case 1 (`workers < MAX_TOTAL_WORKERS`): at 5 workers (`cooldown_step = 1`, `next = 6 min`),
    // `on_network_change` at t + 1m allows ONE immediate probe AND consumes `probe_now`;
    // the scheduled probe MUST still fire at t + 6m (not pushed later to t + 1m + 12m).
    let base1 = Instant::now();
    let elapsed1 = Arc::new(Mutex::new(Duration::ZERO));
    let clock1 = elapsed1.clone();
    let slots1 = DialSlots::with_slow_clock(
        COOLDOWN_STEPS,
        Arc::new(move || base1 + *clock1.lock().unwrap()),
    );
    let mut rel1 = Vec::new();
    for i in 1..=4 {
        rel1.push(launch_hung(&slots1, &format!("http://127.0.24.{i}:9")));
    }
    assert_eq!(
        slots1.launch(Channel::Cloud, req("http://127.0.24.99:9"), Duration::from_millis(10), |_| Err::<Session, String>("".into()), |l, _| { l.settle(false); }),
        Launch::WorkerLimit
    );
    *elapsed1.lock().unwrap() = Duration::from_secs(3 * 60);
    rel1.push(launch_hung(&slots1, "http://127.0.24.5:9")); // 5 workers, next_probe_at = 3m + 6m = 9m
    *elapsed1.lock().unwrap() = Duration::from_secs(4 * 60);
    slots1.on_network_change(Channel::Cloud);
    rel1.push(launch_hung(&slots1, "http://127.0.24.6:9")); // consumes probe_now cleanly -> 6 workers
    assert!(
        !slots1.lock()[idx(Channel::Cloud)].probe_now,
        "probe_now must be consumed immediately when launched below cap"
    );
    *elapsed1.lock().unwrap() = Duration::from_secs(9 * 60);
    // Original t = 9m deadline MUST allow a probe now (without a second on_network_change)!
    rel1.push(launch_hung(&slots1, "http://127.0.24.7:9"));
    for r in rel1 {
        let _ = r.send(());
    }
    wait_until("case 1 all exited", || slots1.running(Channel::Cloud) == 0);

    // Case 2 (`workers == MAX_TOTAL_WORKERS` hard cap): `on_network_change` at t + 29m sets
    // `probe_now` while capped (`WorkerLimit`). Release 1 worker at t + 29m30s so that `probe_now`
    // is consumed BEFORE t + 30m (leaving `probe_now == false`), then release a 2nd worker at
    // t + 30m01s and verify the scheduled t + 30m probe launches WITHOUT `probe_now`!
    let base = Instant::now();
    let elapsed = Arc::new(Mutex::new(Duration::ZERO));
    let clock = elapsed.clone();
    let slots = DialSlots::with_slow_clock(
        COOLDOWN_STEPS,
        Arc::new(move || base + *clock.lock().unwrap()),
    );
    let mut releases = Vec::new();
    for i in 1..=4 {
        releases.push(launch_hung(&slots, &format!("http://127.0.21.{i}:9")));
    }
    assert_eq!(
        slots.launch(Channel::Cloud, req("http://127.0.21.99:9"), Duration::from_millis(10), |_| Err::<Session, String>("".into()), |l, _| { l.settle(false); }),
        Launch::WorkerLimit
    );
    let mut t = Duration::ZERO;
    for (idx, &wait_min) in [3u64, 6, 12, 24, 30, 30, 30, 30].iter().enumerate() {
        t += Duration::from_secs(wait_min * 60);
        *elapsed.lock().unwrap() = t;
        releases.push(launch_hung(&slots, &format!("http://127.0.22.{idx}:9")));
    }
    assert_eq!(slots.running(Channel::Cloud), MAX_TOTAL_WORKERS);
    // Scheduled next_probe_at is t + 30 min. At t + 29m, network change arrives while capped.
    *elapsed.lock().unwrap() = t + Duration::from_secs(29 * 60);
    slots.on_network_change(Channel::Cloud);
    assert_eq!(
        slots.launch(Channel::Cloud, req("http://127.0.23.1:9"), Duration::from_millis(10), |_| Err::<Session, String>("".into()), |l, _| { l.settle(false); }),
        Launch::WorkerLimit
    );
    // At t + 29m30s one worker exits -> `probe_now` is consumed cleanly (leaving `probe_now == false`),
    // returning total back to 12.
    *elapsed.lock().unwrap() = t + Duration::from_secs(29 * 60 + 30);
    let _ = releases.remove(0).send(());
    wait_until("12 -> 11", || slots.running(Channel::Cloud) == 11);
    releases.push(launch_hung(&slots, "http://127.0.23.2:9"));
    assert_eq!(slots.running(Channel::Cloud), 12);
    assert!(!slots.lock()[idx(Channel::Cloud)].probe_now);

    // At t + 30m01s (past original t + 30m deadline, with `probe_now == false`), another old worker
    // exits -> scheduled probe MUST fire now (not pushed out to t + 29m + 30m = 59m)!
    *elapsed.lock().unwrap() = t + Duration::from_secs(30 * 60 + 1);
    let _ = releases.remove(0).send(());
    wait_until("12 -> 11 again", || slots.running(Channel::Cloud) == 11);
    releases.push(launch_hung(&slots, "http://127.0.23.3:9"));
    assert_eq!(slots.running(Channel::Cloud), 12);
    for rel in releases {
        let _ = rel.send(());
    }
    wait_until("all exited", || slots.running(Channel::Cloud) == 0);
}

#[test]
fn a6_b8_unsettled_landing_drop_clears_pending_so_is_busy_never_wedges() {
    let slots = DialSlots::new();
    // 1. Simulate marshal failure (`run_on_main_thread` Err) while a second request is queued in `s.pending`:
    //    attempt 1 returns Ok(Session) -> `land` drops `Landing` unsettled without calling `settle`.
    let (gate_tx, gate_rx) = mpsc::channel::<()>();
    let (dropped_tx, dropped_rx) = mpsc::channel();
    assert_eq!(
        slots.launch(
            Channel::Cloud,
            req("http://127.0.0.1:9"),
            Duration::from_secs(5),
            move |_| {
                let _ = gate_rx.recv();
                Ok(Session(Arc::new(AtomicBool::new(false))))
            },
            move |landing, _outcome| {
                // Unsettled drop (e.g. `run_on_main_thread` returned Err or `install` panicked).
                drop(landing);
                let _ = dropped_tx.send(());
            },
        ),
        Launch::Started
    );
    assert_eq!(
        slots.launch(
            Channel::Cloud,
            req("http://127.0.0.2:9"),
            Duration::from_secs(5),
            |_| Err::<Session, String>("unused".into()),
            |l, _| {
                l.settle(false);
            },
        ),
        Launch::Queued
    );
    assert!(slots.is_busy(Channel::Cloud));
    let _ = gate_tx.send(());
    dropped_rx.recv_timeout(Duration::from_secs(5)).unwrap();

    assert!(
        !slots.is_busy(Channel::Cloud),
        "A6/B8: dropping Landing unsettled must clear both in_flight and pending so is_busy never wedges"
    );

    // Next launch MUST start cleanly instead of queueing onto an abandoned slot.
    let (ok_tx, ok_rx) = mpsc::channel();
    assert_eq!(
        slots.launch(
            Channel::Cloud,
            req("http://127.0.0.3:9"),
            Duration::from_secs(5),
            |_| Ok(Session(Arc::new(AtomicBool::new(false)))),
            move |l, out| {
                l.settle(out.is_ok());
                let _ = ok_tx.send(out.is_ok());
            },
        ),
        Launch::Started
    );
    assert!(ok_rx.recv_timeout(Duration::from_secs(5)).unwrap());
}
