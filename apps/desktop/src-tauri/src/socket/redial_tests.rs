use super::*;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::SystemTime;

/// The loop's registry is per channel and process-wide: drills that touch it take turns.
pub(super) fn one_loop_at_a_time() -> std::sync::MutexGuard<'static, ()> {
    registry_test_guard()
}

/// Virtual time for [`run_in`]: sleeping and dialing advance it, nothing waits.
pub(super) struct FakeEnv {
    pub(super) base: Instant,
    pub(super) wall0: SystemTime,
    pub(super) t: Mutex<Duration>,
    /// Extra wall-clock time, as a sleep adds it (monotonic time does not move).
    pub(super) slept: Mutex<Duration>,
    pub(super) route: Mutex<Option<IpAddr>>,
    pub(super) look_delay: Mutex<Duration>,
    pub(super) jitter: Mutex<f64>,
}

impl FakeEnv {
    pub(super) fn new() -> Arc<Self> {
        Arc::new(Self {
            base: Instant::now(),
            wall0: SystemTime::now(),
            t: Mutex::new(Duration::ZERO),
            slept: Mutex::new(Duration::ZERO),
            route: Mutex::new(Some("10.0.0.2".parse().unwrap())),
            look_delay: Mutex::new(Duration::ZERO),
            jitter: Mutex::new(0.5),
        })
    }
    pub(super) fn advance(&self, d: Duration) {
        *self.t.lock().unwrap() += d;
    }
    pub(super) fn elapsed(&self) -> Duration {
        *self.t.lock().unwrap()
    }
}

impl LoopEnv for Arc<FakeEnv> {
    fn now(&self) -> Instant {
        self.base + self.elapsed()
    }
    fn sleep(&self, d: Duration) {
        self.advance(d);
    }
    fn look(&self, _url: Option<String>, _cached: &mut Option<SocketAddr>) -> NetSample {
        let d = *self.look_delay.lock().unwrap();
        if !d.is_zero() {
            self.advance(d);
        }
        let route = *self.route.lock().unwrap();
        NetSample {
            route_src: route,
            addrs: Some(route.into_iter().collect()),
            wall: self.wall0 + self.elapsed() + *self.slept.lock().unwrap(),
            mono: self.now(),
        }
    }
    fn jitter(&self) -> f64 {
        *self.jitter.lock().unwrap()
    }
}

/// Run the loop with dials that each take `dial` and fail; `during(env, n)` runs
/// inside dial `n` (from 1). Returns the wait before each dial after the first:
/// the time from the end of one dial to the start of the next, in whole seconds.
pub(super) fn waits_between_failed_dials(dial: Duration, dials: u32, during: impl Fn(&FakeEnv, u32) + Send + 'static) -> Vec<u64> {
    let env = FakeEnv::new();
    let marks = Arc::new(Mutex::new(Vec::<(Duration, Duration)>::new()));
    let count = Arc::new(AtomicU32::new(0));
    let ops = RedialOps {
        wanted: Box::new({
            let c = count.clone();
            move || c.load(Ordering::SeqCst) < dials
        }),
        filled: Box::new(|| false),
        url: Box::new(|| Some("http://10.0.0.1:9".into())),
        dial: Box::new({
            let (env, marks, c) = (env.clone(), marks.clone(), count.clone());
            move || {
                let n = c.fetch_add(1, Ordering::SeqCst) + 1;
                let start = env.elapsed();
                during(&env, n);
                env.advance(dial);
                marks.lock().unwrap().push((start, env.elapsed()));
                false
            }
        }),
    };
    run_in(Channel::Lan, &ops, &env);
    let m = marks.lock().unwrap();
    m.windows(2).map(|w| w[1].0.saturating_sub(w[0].1).as_secs()).collect()
}

#[test]
fn a_dial_slower_than_the_stall_limit_keeps_the_back_off() {
    let _g = one_loop_at_a_time();
    assert_eq!(waits_between_failed_dials(S(10), 6, |_, _| {}), [1, 2, 4, 8, 16]);
    reset_for_test(Channel::Lan);
    assert_eq!(
        waits_between_failed_dials(S(14), 6, |_, _| {}),
        [1, 2, 4, 8, 16],
        "time inside our own dial counted as a stall and reset the wait"
    );
}

#[test]
fn an_address_change_during_a_dial_still_resets_the_wait() {
    let _g = one_loop_at_a_time();
    let waits = waits_between_failed_dials(S(14), 6, |env, n| {
        if n == 4 {
            *env.route.lock().unwrap() = Some("10.0.9.9".parse().unwrap());
        }
    });
    assert_eq!(waits, [1, 2, 4, 0, 1], "the change during dial 4 dials again at once");
}

#[test]
fn a_sleep_during_a_dial_still_resets_the_wait() {
    let _g = one_loop_at_a_time();
    let waits = waits_between_failed_dials(S(14), 6, |env, n| {
        if n == 4 {
            *env.slept.lock().unwrap() += S(600);
        }
    });
    assert_eq!(waits, [1, 2, 4, 0, 1], "a wake during dial 4 dials again at once");
}

pub(super) const S: fn(u64) -> Duration = Duration::from_secs;

#[test]
fn the_wait_doubles_from_one_to_thirty_seconds() {
    let t0 = Instant::now();
    let mut p = RedialPolicy::default();
    assert!(p.due(t0), "the first dial goes at once");
    let mut waits = Vec::new();
    let mut now = t0;
    for _ in 0..7 {
        p.on_dial(now);
        waits.push(p.on_failure(now, S(2)).as_secs());
        now = p.due_at(now);
    }
    assert_eq!(waits, [1, 2, 4, 8, 16, 30, 30]);
}

#[test]
fn two_dials_are_three_seconds_apart_unless_the_first_failed_at_once() {
    let t0 = Instant::now();
    let mut p = RedialPolicy::default();
    p.on_dial(t0);
    let _ = p.on_failure(t0 + S(2), S(2));
    assert!(!p.due(t0 + Duration::from_millis(2_900)));
    assert!(p.due(t0 + S(3)));

    let mut q = RedialPolicy::default();
    q.on_dial(t0);
    let _ = q.on_failure(t0, Duration::from_millis(20));
    assert!(q.due(t0 + S(1)), "no route / refused at once: the 1 s wait is the only spacing");
}

#[test]
fn a_network_change_resets_the_wait_and_close_changes_count_once() {
    let t0 = Instant::now();
    let mut p = RedialPolicy::default();
    for i in 0..5 {
        p.on_dial(t0 + S(i));
        let _ = p.on_failure(t0 + S(i), Duration::from_millis(10));
    }
    assert!(!p.due(t0 + S(6)), "deep in the back-off");
    assert!(p.on_change(t0 + S(6)));
    assert!(p.due(t0 + S(6)), "the change dials at once");
    assert!(!p.on_change(t0 + Duration::from_millis(7_500)), "within 2 s: the same change");
    assert!(p.on_change(t0 + S(9)));
    p.on_dial(t0 + S(9));
    assert_eq!(p.on_failure(t0 + S(9), Duration::from_millis(10)), S(1), "back to the first rung");
}

#[test]
fn a_failed_dial_is_tried_again_until_one_fills_the_slot() {
    let _g = one_loop_at_a_time();
    // The dead end this module removes: today's funnel dialed once and stopped.
    let dials = Arc::new(AtomicU32::new(0));
    let filled = Arc::new(AtomicU32::new(0));
    let ops = RedialOps {
        wanted: Box::new(|| true),
        filled: Box::new({
            let f = filled.clone();
            move || f.load(Ordering::SeqCst) == 1
        }),
        url: Box::new(|| Some("http://127.0.0.1:9".into())),
        dial: Box::new({
            let (d, f) = (dials.clone(), filled.clone());
            move || {
                let n = d.fetch_add(1, Ordering::SeqCst) + 1;
                if n == 3 {
                    f.store(1, Ordering::SeqCst);
                }
                n == 3
            }
        }),
    };
    let t0 = Instant::now();
    run(Channel::Lan, &ops);
    assert_eq!(dials.load(Ordering::SeqCst), 3, "two failures, then the dial that worked");
    assert!(t0.elapsed() < S(8));
}

#[test]
fn an_unwanted_channel_is_not_dialed() {
    let _g = one_loop_at_a_time();
    let dials = Arc::new(AtomicU32::new(0));
    let ops = RedialOps {
        wanted: Box::new(|| false),
        filled: Box::new(|| false),
        url: Box::new(|| None),
        dial: Box::new({
            let d = dials.clone();
            move || {
                d.fetch_add(1, Ordering::SeqCst);
                false
            }
        }),
    };
    run(Channel::Cloud, &ops);
    assert_eq!(dials.load(Ordering::SeqCst), 0);
}

#[test]
fn the_rejoin_clock_keeps_the_first_loss() {
    let _g = one_loop_at_a_time();
    note_lost(Channel::Cloud, "first");
    note_lost(Channel::Cloud, "second");
    let (_, why) = take_lost(Channel::Cloud).expect("recorded");
    assert_eq!(why, "first");
    assert!(take_lost(Channel::Cloud).is_none());
}

/// DN-3 ③ — a new loss reported in the instant a loop decides to end (here: from
/// inside its own `filled` check) must still be dialed. Before, it joined the
/// ending loop and nothing dialed for it.
#[test]
fn a_loss_reported_while_the_loop_is_ending_is_still_dialed() {
    use std::sync::atomic::AtomicBool;
    let _g = one_loop_at_a_time();
    let env = FakeEnv::new();
    let dials = Arc::new(AtomicU32::new(0));
    let slot = Arc::new(AtomicBool::new(false));
    let lost_once = Arc::new(AtomicBool::new(false));
    let ops = RedialOps {
        wanted: Box::new(|| true),
        filled: Box::new({
            let (slot, lost_once) = (slot.clone(), lost_once.clone());
            move || {
                let held = slot.load(Ordering::SeqCst);
                if held && !lost_once.swap(true, Ordering::SeqCst) {
                    // The new session is lost and its rebuild asks for the loop.
                    slot.store(false, Ordering::SeqCst);
                    request(Channel::Lan, "drill: lost again", true, || -> RedialOps {
                        panic!("the running loop must take this request")
                    });
                }
                held
            }
        }),
        url: Box::new(|| Some("http://10.0.0.1:9".into())),
        dial: Box::new({
            let (d, slot) = (dials.clone(), slot.clone());
            move || {
                d.fetch_add(1, Ordering::SeqCst);
                slot.store(true, Ordering::SeqCst);
                true
            }
        }),
    };
    assert!(begin(Channel::Lan, false, env.now()), "no loop is running yet");
    run_in(Channel::Lan, &ops, &env);
    assert_eq!(dials.load(Ordering::SeqCst), 2, "the loss reported while the loop was ending was never dialed");
    assert!(slot.load(Ordering::SeqCst));
    assert!(begin(Channel::Lan, false, env.now()), "the loop that ended still counts as running");
}

/// DN-3 ④ — a panic in the loop thread (here: in the third dial) must not leave the
/// channel claimed by a loop that no longer exists; the loop starts over and the
/// back-off is kept (1, 2, then 4 and 8, not back to 1).
#[test]
fn a_panic_in_the_loop_restarts_it_with_the_back_off_kept() {
    use std::sync::atomic::AtomicBool;
    let _g = one_loop_at_a_time();
    let env = FakeEnv::new();
    let marks = Arc::new(Mutex::new(Vec::<(Duration, Duration)>::new()));
    let count = Arc::new(AtomicU32::new(0));
    let slot = Arc::new(AtomicBool::new(false));
    let ops = RedialOps {
        wanted: Box::new(|| true),
        filled: Box::new({
            let slot = slot.clone();
            move || slot.load(Ordering::SeqCst)
        }),
        url: Box::new(|| Some("http://10.0.0.1:9".into())),
        dial: Box::new({
            let (env, marks, c, slot) = (env.clone(), marks.clone(), count.clone(), slot.clone());
            move || {
                let n = c.fetch_add(1, Ordering::SeqCst) + 1;
                let start = env.elapsed();
                env.advance(S(2));
                marks.lock().unwrap().push((start, env.elapsed()));
                if n == 3 {
                    panic!("drill: a dial that panics");
                }
                if n == 5 {
                    slot.store(true, Ordering::SeqCst);
                }
                n == 5
            }
        }),
    };
    assert!(begin(Channel::Lan, false, env.now()));
    let loop_env = env.clone();
    let thread = std::thread::spawn(move || supervise(Channel::Lan, &ops, &loop_env));
    let ended = thread.join();
    assert!(begin(Channel::Lan, false, env.now()), "the channel is still claimed by a loop that died");
    assert!(ended.is_ok(), "the loop thread died of the panic");
    let m = marks.lock().unwrap();
    let waits: Vec<u64> = m.windows(2).map(|w| w[1].0.saturating_sub(w[0].1).as_secs()).collect();
    assert_eq!(waits, [1, 2, 4, 8], "the back-off was not kept across the panic");
}

/// DN-3 ⑤ — a relay that accepts, registers the PC and drops it a second later.
/// Each dial "succeeds", so the wait used to reset every time: one dial every 3 s
/// forever. Now the wait grows like after a failure; a session that stays up for
/// `STABLE_FOR` resets it.
#[test]
fn a_relay_that_accepts_and_drops_gets_the_back_off_not_a_dial_every_3_s() {
    use std::sync::atomic::AtomicBool;
    let _g = one_loop_at_a_time();
    let env = FakeEnv::new();
    let starts = Arc::new(Mutex::new(Vec::<Duration>::new()));
    let slot = Arc::new(AtomicBool::new(false));
    let ops = RedialOps {
        wanted: Box::new(|| true),
        filled: Box::new({
            let slot = slot.clone();
            move || slot.load(Ordering::SeqCst)
        }),
        url: Box::new(|| Some("http://10.0.0.1:9".into())),
        dial: Box::new({
            let (env, starts, slot) = (env.clone(), starts.clone(), slot.clone());
            move || {
                starts.lock().unwrap().push(env.elapsed());
                slot.store(true, Ordering::SeqCst);
                true
            }
        }),
    };
    let mut lost_at = Vec::new();
    for lives in [S(1), S(1), S(1), S(1), S(1), S(1), S(1), S(61), S(1)] {
        assert!(begin_with(Channel::Lan, false, env.now(), 0.5));
        run_in(Channel::Lan, &ops, &env);
        note_registered_at(Channel::Lan, env.now());
        env.advance(lives);
        slot.store(false, Ordering::SeqCst);
        lost_at.push(env.elapsed());
    }
    let s = starts.lock().unwrap();
    let after_loss: Vec<u64> = s.iter().skip(1).zip(&lost_at).map(|(start, lost)| start.saturating_sub(*lost).as_secs()).collect();
    assert_eq!(
        after_loss,
        [2, 2, 3, 7, 15, 29, 29, 1],
        "wait from each loss to the next dial (the 8th session lived 61 s, then ~1 s + jitter)"
    );
}

#[test]
fn a_stable_session_loss_waits_about_one_second_on_first_redial() {
    let _g = one_loop_at_a_time();
    for (unit, lo_ms, hi_ms) in [(0.0, 790, 810), (0.5, 990, 1010), (1.0, 1190, 1210)] {
        reset_for_test(Channel::Lan);
        let env = FakeEnv::new();
        *env.jitter.lock().unwrap() = unit;
        let starts = Arc::new(Mutex::new(Vec::<Duration>::new()));
        let slot = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ops = RedialOps {
            wanted: Box::new(|| true),
            filled: Box::new({
                let slot = slot.clone();
                move || slot.load(Ordering::SeqCst)
            }),
            url: Box::new(|| Some("http://10.0.0.1:9".into())),
            dial: Box::new({
                let (env, starts, slot) = (env.clone(), starts.clone(), slot.clone());
                move || {
                    starts.lock().unwrap().push(env.elapsed());
                    slot.store(true, Ordering::SeqCst);
                    true
                }
            }),
        };
        assert!(begin_with(Channel::Lan, false, env.now(), unit));
        run_in(Channel::Lan, &ops, &env);
        note_registered_at(Channel::Lan, env.now());
        env.advance(S(61));
        slot.store(false, Ordering::SeqCst);
        let lost_at = env.elapsed();

        assert!(begin_with(Channel::Lan, false, env.now(), unit));
        run_in(Channel::Lan, &ops, &env);

        let first_redial_wait = starts.lock().unwrap()[1].saturating_sub(lost_at);
        assert!(
            first_redial_wait >= Duration::from_millis(lo_ms)
                && first_redial_wait <= Duration::from_millis(hi_ms),
            "unit={unit}: first redial after a stable session waited {first_redial_wait:?}"
        );
    }
}

#[test]
fn a_stable_loss_joining_an_ending_loop_still_resets_to_first_rung() {
    use std::sync::atomic::AtomicBool;
    let _g = one_loop_at_a_time();
    let env = FakeEnv::new();
    let slot = Arc::new(AtomicBool::new(false));
    let dial_count = Arc::new(AtomicU32::new(0));
    let lost_once = Arc::new(AtomicBool::new(false));
    let ops = RedialOps {
        wanted: Box::new(|| true),
        filled: Box::new({
            let (env, slot, lost_once) = (env.clone(), slot.clone(), lost_once.clone());
            move || {
                let held = slot.load(Ordering::SeqCst);
                if held && !lost_once.swap(true, Ordering::SeqCst) {
                    // Loss arrives while `s.running` is still true after >= STABLE_FOR in dial 1.
                    slot.store(false, Ordering::SeqCst);
                    assert!(!begin(Channel::Lan, false, env.now()), "joins the ending loop");
                }
                held
            }
        }),
        url: Box::new(|| Some("http://10.0.0.1:9".into())),
        dial: Box::new({
            let (env, d, slot) = (env.clone(), dial_count.clone(), slot.clone());
            move || {
                let n = d.fetch_add(1, Ordering::SeqCst) + 1;
                if n == 1 {
                    // Advance inside dial so `past_the_dial` keeps `net_watch` out of Stall.
                    note_registered_at(Channel::Lan, env.now());
                    env.advance(S(61));
                }
                slot.store(true, Ordering::SeqCst);
                true
            }
        }),
    };
    // Pre-build a 16s backoff, then start a loop where dial 1 proves stable and loses transport
    // before the loop clears `running`.
    with(Channel::Lan, |s| {
        for i in 0..4 {
            let t = env.now() + S(i);
            s.policy.on_dial(t);
            let _ = s.policy.on_failure(t, Duration::from_millis(10));
        }
    });
    assert!(begin_with(Channel::Lan, false, env.now(), 0.5));
    run_in(Channel::Lan, &ops, &env);
    let next_wait = with(Channel::Lan, |s| s.policy.on_failure(env.now(), Duration::from_millis(10)));
    assert!(
        next_wait <= Duration::from_secs(4),
        "backoff did not reset on stable loss joining an ending loop: next_wait={next_wait:?}"
    );
}

#[test]
fn unstable_loss_with_kick_false_keeps_on_filled_backoff_and_jitter_varies_waits() {
    let _g = one_loop_at_a_time();
    let env = FakeEnv::new();
    let slot = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let dial_count = Arc::new(AtomicU32::new(0));
    let ops = RedialOps {
        wanted: Box::new(|| true),
        filled: Box::new({
            let (env, slot, dial_count) = (env.clone(), slot.clone(), dial_count.clone());
            move || {
                let held = slot.load(Ordering::SeqCst);
                if held && dial_count.load(Ordering::SeqCst) < 3 {
                    // Simulate unstable drop right after filled while loop is still running:
                    // `kick = false` must NOT call `on_change`.
                    slot.store(false, Ordering::SeqCst);
                    assert!(!begin_with(Channel::Lan, false, env.now(), 0.5));
                }
                held
            }
        }),
        url: Box::new(|| Some("http://10.0.0.1:9".into())),
        dial: Box::new({
            let (d, slot) = (dial_count.clone(), slot.clone());
            move || {
                d.fetch_add(1, Ordering::SeqCst);
                slot.store(true, Ordering::SeqCst);
                true
            }
        }),
    };
    assert!(begin_with(Channel::Lan, false, env.now(), 0.5));
    run_in(Channel::Lan, &ops, &env);
    // 3 `on_filled` cycles occurred (`delay`: 1 -> 2 -> 4 -> 8), so next failure waits 8s.
    let next_wait = with(Channel::Lan, |s| s.policy.on_failure(env.now(), Duration::from_millis(10)));
    assert_eq!(next_wait, S(8), "kick=false wiped on_filled backoff");

    // Injected jitter spreads failed dial waits by +/-20% in `run_in`, and RealEnv produces [0, 1].
    let measure = |unit: f64| -> Vec<u128> {
        reset_for_test(Channel::Lan);
        let env = FakeEnv::new();
        *env.jitter.lock().unwrap() = unit;
        let marks = Arc::new(Mutex::new(Vec::<Duration>::new()));
        let count = Arc::new(AtomicU32::new(0));
        let ops = RedialOps {
            wanted: Box::new({
                let c = count.clone();
                move || c.load(Ordering::SeqCst) < 4
            }),
            filled: Box::new(|| false),
            url: Box::new(|| Some("http://10.0.0.1:9".into())),
            dial: Box::new({
                let (env, marks, c) = (env.clone(), marks.clone(), count.clone());
                move || {
                    c.fetch_add(1, Ordering::SeqCst);
                    marks.lock().unwrap().push(env.elapsed());
                    false
                }
            }),
        };
        run_in(Channel::Lan, &ops, &env);
        let m = marks.lock().unwrap();
        m.windows(2).map(|w| w[1].saturating_sub(w[0]).as_millis()).collect::<Vec<_>>()
    };
    assert_eq!(measure(0.0), [800, 1600, 3200]);
    assert_eq!(measure(1.0), [1200, 2400, 4800]);
    let samples: Vec<f64> = (0..8).map(|_| RealEnv.jitter()).collect();
    assert!(samples.iter().all(|&x| (0.0..1.0).contains(&x)));
    assert!(samples.windows(2).any(|w| (w[0] - w[1]).abs() > f64::EPSILON));
}
