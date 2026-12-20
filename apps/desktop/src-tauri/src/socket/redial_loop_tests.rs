use super::tests::{one_loop_at_a_time, waits_between_failed_dials, FakeEnv, S};
use super::*;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::SystemTime;

#[test]
fn a_panic_before_the_dial_is_due_sleeps_the_back_off() {
    let _g = one_loop_at_a_time();
    let env = FakeEnv::new();
    let seen_at = Arc::new(Mutex::new(Vec::<Duration>::new()));
    let ops = RedialOps {
        wanted: Box::new({
            let (env, seen_at) = (env.clone(), seen_at.clone());
            move || {
                let n = {
                    let mut seen = seen_at.lock().unwrap();
                    seen.push(env.elapsed());
                    seen.len()
                };
                if n <= 2 {
                    panic!("drill: panic in wanted before dial ({n})");
                }
                false
            }
        }),
        filled: Box::new(|| false),
        url: Box::new(|| Some("http://10.0.0.1:9".into())),
        dial: Box::new(|| false),
    };
    assert!(begin(Channel::Lan, false, env.now()));
    supervise(Channel::Lan, &ops, &env);
    let times = seen_at.lock().unwrap();
    assert_eq!(times.len(), 3);
    assert_eq!(times[1].saturating_sub(times[0]), S(1), "panic 1 must sleep 1s backoff");
    assert_eq!(times[2].saturating_sub(times[1]), S(2), "panic 2 must sleep 2s backoff");
}

#[test]
fn a_thread_start_failure_or_ops_panic_unclaims_running() {
    let _g = one_loop_at_a_time();
    let dummy_ops = || RedialOps {
        wanted: Box::new(|| false),
        filled: Box::new(|| false),
        url: Box::new(|| None),
        dial: Box::new(|| false),
    };
    request_with(Channel::Lan, "spawn fail", false, dummy_ops, |_| {
        Err(std::io::Error::other("simulated EAGAIN"))
    });
    assert!(
        begin(Channel::Lan, false, Instant::now()),
        "running stayed true after thread spawn failure"
    );
    reset_for_test(Channel::Lan);

    let panicked = std::panic::catch_unwind(|| {
        request_with(
            Channel::Lan,
            "ops panic",
            false,
            || panic!("drill: ops builder panicked"),
            |_| Ok(()),
        );
    });
    assert!(panicked.is_err());
    assert!(
        begin(Channel::Lan, false, Instant::now()),
        "running stayed true after ops builder panicked"
    );
}

#[test]
fn a_slow_dns_lookup_inside_look_keeps_the_back_off() {
    let _g = one_loop_at_a_time();
    let waits = waits_between_failed_dials(S(2), 5, |env, n| {
        *env.look_delay.lock().unwrap() = if n == 3 { S(14) } else { Duration::ZERO };
    });
    // Dial 3 failed (4 s backoff next, ladder at 8 s). The 14 s DNS lookup in `look()`
    // before dial 4 must NOT reset the ladder: dial 4 failure must still wait 8 s before dial 5.
    assert_eq!(
        waits[3], 8,
        "a 14 s DNS lookup inside look() counted as a ClockJump and reset the back-off: {waits:?}"
    );
    assert_eq!(waits, [1, 2, 14, 8]);
}

#[test]
fn matching_outcome_overwritten_by_stale_notification_still_resolves_promptly() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let _g = one_loop_at_a_time();
    reset_for_test(Channel::Cloud);
    let gen = outcome_gen(Channel::Cloud);
    // Real state already reflects failure before stale notifications overwrite outcome_gen.
    note_outcome(Channel::Cloud);
    note_outcome(Channel::Cloud);

    let got = wait_outcome(
        Channel::Cloud,
        gen,
        Duration::from_secs(8),
        Duration::from_millis(50),
        || WaitVerdict::Failed,
    );
    assert!(!got, "failed state resolves immediately regardless of notification overwrites");

    // Wakes on periodic poll even if NO notification ever arrived (e.g. replaced in pending).
    reset_for_test(Channel::Cloud);
    let gen2 = outcome_gen(Channel::Cloud);
    let probes = Arc::new(AtomicUsize::new(0));
    let p2 = probes.clone();
    let t0 = Instant::now();
    let waiter = std::thread::spawn(move || {
        wait_outcome(
            Channel::Cloud,
            gen2,
            Duration::from_secs(8),
            Duration::from_millis(25),
            move || {
                if p2.fetch_add(1, Ordering::SeqCst) >= 2 {
                    WaitVerdict::Ready
                } else {
                    WaitVerdict::Pending
                }
            },
        )
    });
    assert!(waiter.join().unwrap(), "periodic poll detects Ready even with zero notifications");
    assert!(t0.elapsed() < Duration::from_secs(5), "resolved on poll interval instead of waiting 8 s");

    // Stop verdict (unwanted / key changed) ends immediately, and perpetual Pending honors timeout.
    let gen3 = outcome_gen(Channel::Cloud);
    let t1 = Instant::now();
    assert!(!wait_outcome(
        Channel::Cloud,
        gen3,
        Duration::from_secs(8),
        Duration::from_millis(50),
        || WaitVerdict::Stop,
    ));
    assert!(t1.elapsed() < Duration::from_secs(5));
    assert!(!wait_outcome(
        Channel::Cloud,
        gen3,
        Duration::from_millis(80),
        Duration::from_millis(20),
        || WaitVerdict::Pending,
    ));
}

#[test]
fn b8c_reset_for_new_key_during_wait_does_not_penalize_new_key_with_backoff() {
    let _g = one_loop_at_a_time();
    let env = FakeEnv::new();
    let marks = Arc::new(Mutex::new(Vec::<Duration>::new()));
    let n = Arc::new(AtomicU32::new(0));
    let ops = RedialOps {
        wanted: Box::new({
            let n = n.clone();
            move || n.load(Ordering::SeqCst) < 3
        }),
        filled: Box::new(|| false),
        url: Box::new(|| Some("http://10.0.0.1:9".into())),
        dial: Box::new({
            let (env, marks, n) = (env.clone(), marks.clone(), n.clone());
            move || {
                marks.lock().unwrap().push(env.elapsed());
                let idx = n.fetch_add(1, Ordering::SeqCst);
                if idx == 0 {
                    // Old key waited >= 1 s (FAILED_AT_ONCE), then a new key replaced it via
                    // reset_for_new_key and wait_outcome stopped cleanly (`false`).
                    env.advance(Duration::from_millis(1200));
                    reset_for_new_key(Channel::Cloud);
                    return false;
                }
                false
            }
        }),
    };
    assert!(begin(Channel::Cloud, false, env.now()));
    run_in(Channel::Cloud, &ops, &env);
    let m = marks.lock().unwrap();
    assert_eq!(m.len(), 3);
    assert_eq!(
        m[1].saturating_sub(m[0]),
        Duration::from_millis(1200),
        "new key must dial immediately after reset_for_new_key, never sleeping MIN_GAP (3 s)"
    );
    assert_eq!(
        m[2].saturating_sub(m[1]),
        S(1),
        "first failure of the new key must start at DELAY_MIN (1 s), not doubled 2 s"
    );
}

#[test]
fn b6_endpoint_change_clears_cached_target_so_unroutable_old_url_unblocks() {
    let _g = one_loop_at_a_time();
    struct SwitchingUrlEnv {
        base: Instant,
        wall0: SystemTime,
        t: Mutex<Duration>,
    }
    impl LoopEnv for Arc<SwitchingUrlEnv> {
        fn now(&self) -> Instant {
            self.base + *self.t.lock().unwrap()
        }
        fn sleep(&self, d: Duration) {
            *self.t.lock().unwrap() += d;
        }
        fn look(&self, url: Option<String>, cached: &mut Option<SocketAddr>) -> NetSample {
            // Same caching contract as RealEnv `look`: resolve ONLY when `cached.is_none()`.
            if cached.is_none() {
                *cached = url.as_deref().map(|u| {
                    if u.contains("bad-relay") {
                        "198.51.100.1:443".parse().unwrap()
                    } else {
                        "127.0.0.1:41879".parse().unwrap()
                    }
                });
            }
            let bad: IpAddr = "198.51.100.1".parse().unwrap();
            let route_src = cached.and_then(|a| (a.ip() != bad).then_some(a.ip()));
            let elapsed = *self.t.lock().unwrap();
            NetSample {
                route_src,
                addrs: Some(route_src.into_iter().collect()),
                wall: self.wall0 + elapsed,
                mono: self.base + elapsed,
            }
        }
        fn jitter(&self) -> f64 {
            0.5
        }
    }

    let env = Arc::new(SwitchingUrlEnv {
        base: Instant::now(),
        wall0: SystemTime::now(),
        t: Mutex::new(Duration::ZERO),
    });
    let endpoint = Arc::new(Mutex::new("https://bad-relay.example".to_string()));
    let ticks = Arc::new(AtomicU32::new(0));
    let dials = Arc::new(AtomicU32::new(0));

    let ep_url = endpoint.clone();
    let ticks_w = ticks.clone();
    let dials_w = dials.clone();
    let ops = RedialOps {
        wanted: Box::new(move || {
            let n = ticks_w.fetch_add(1, Ordering::SeqCst);
            if n == 3 {
                *ep_url.lock().unwrap() = "https://good-relay.example".into();
                reset_for_new_key(Channel::Cloud);
            }
            n < 15 && dials_w.load(Ordering::SeqCst) == 0
        }),
        filled: Box::new(|| false),
        url: Box::new({
            let ep = endpoint.clone();
            move || Some(ep.lock().unwrap().clone())
        }),
        dial: Box::new({
            let dials = dials.clone();
            move || {
                dials.fetch_add(1, Ordering::SeqCst);
                true
            }
        }),
    };
    run_in(Channel::Cloud, &ops, &env);
    assert_eq!(
        dials.load(Ordering::SeqCst),
        1,
        "B6: switching away from an unroutable relay URL must clear cached target and dial the new endpoint"
    );
}

#[test]
fn a5a_manual_online_resets_accumulated_backoff_immediately_on_restart_and_short_toggle() {
    let _g = one_loop_at_a_time();
    reset_for_test(Channel::Cloud);
    let env1 = FakeEnv::new();
    let fails1 = Arc::new(AtomicU32::new(0));
    let online = Arc::new(AtomicBool::new(true));
    let ops1 = RedialOps {
        wanted: Box::new({
            let (f, on) = (fails1.clone(), online.clone());
            move || on.load(Ordering::SeqCst) && f.load(Ordering::SeqCst) < 3
        }),
        filled: Box::new(|| false),
        url: Box::new(|| Some("http://10.0.0.1:9".into())),
        dial: Box::new({
            let (f, on, env) = (fails1.clone(), online.clone(), env1.clone());
            move || {
                let n = f.fetch_add(1, Ordering::SeqCst) + 1;
                env.advance(Duration::from_millis(1200));
                if n >= 3 {
                    on.store(false, Ordering::SeqCst);
                }
                false
            }
        }),
    };
    run_in(Channel::Cloud, &ops1, &env1);
    let t_before_online = env1.elapsed();
    env1.advance(S(1));
    crate::socket::redial::reset_on_online(Channel::Cloud);
    let redialed_at = Arc::new(Mutex::new(None::<Duration>));
    let dial_count = Arc::new(AtomicU32::new(0));
    let ops2 = RedialOps {
        wanted: Box::new({
            let d = dial_count.clone();
            move || d.load(Ordering::SeqCst) == 0
        }),
        filled: Box::new(|| false),
        url: Box::new(|| Some("http://10.0.0.1:9".into())),
        dial: Box::new({
            let (d, ra, env) = (dial_count.clone(), redialed_at.clone(), env1.clone());
            move || {
                *ra.lock().unwrap() = Some(env.elapsed());
                d.fetch_add(1, Ordering::SeqCst);
                true
            }
        }),
    };
    run_in(Channel::Cloud, &ops2, &env1);
    let wait_after_online = redialed_at.lock().unwrap().unwrap().saturating_sub(t_before_online + S(1));
    assert!(
        wait_after_online < S(1),
        "A5 Part A: fresh redial loop after manual online stalled {wait_after_online:?} instead of dialing immediately"
    );

    // Quick < 1 s offline->online toggle while loop stayed running: `reset_on_online` clears
    // accumulated delay & `next_at` inside the running loop so it dials without sleeping 8 s!
    reset_for_test(Channel::Cloud);
    let env2 = FakeEnv::new();
    let marks = Arc::new(Mutex::new(Vec::<Duration>::new()));
    let n = Arc::new(AtomicU32::new(0));
    let ops3 = RedialOps {
        wanted: Box::new({
            let n = n.clone();
            move || n.load(Ordering::SeqCst) < 4
        }),
        filled: Box::new(|| false),
        url: Box::new(|| Some("http://10.0.0.1:9".into())),
        dial: Box::new({
            let (env, marks, n) = (env2.clone(), marks.clone(), n.clone());
            move || {
                marks.lock().unwrap().push(env.elapsed());
                let idx = n.fetch_add(1, Ordering::SeqCst);
                env.advance(Duration::from_millis(1200));
                if idx == 2 {
                    reset_on_online(Channel::Cloud);
                }
                false
            }
        }),
    };
    assert!(begin(Channel::Cloud, false, env2.now()));
    run_in(Channel::Cloud, &ops3, &env2);
    let m = marks.lock().unwrap();
    let gap_after_toggle = m[3].saturating_sub(m[2] + Duration::from_millis(1200));
    assert_eq!(
        gap_after_toggle,
        Duration::ZERO,
        "quick toggle while loop is active must not sleep accumulated 4 s backoff: {m:?}"
    );
}
