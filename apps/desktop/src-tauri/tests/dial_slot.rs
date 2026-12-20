// DN-3 ② — the dial funnel against the real library (an integration test so it owns
// its process: the forensic sink, the session generations and the focus hook are
// process-wide; same reason as tests/session_stop.rs).
//
// 1. A relay address that accepts the TCP connection and never answers: the library's
//    connect has no limit of ours and waits; `DialSlots::launch` must give up at its
//    limit anyway, and the late result must be closed.
// 2. A dial that is no longer wanted when its `open` runs must not register.

use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use flowmic_desktop_lib::socket::dial_slot::{self, DialRequest, DialSlots, Fail, Launch, SlotMode};
use flowmic_desktop_lib::socket::{self, Channel, InjectDeduper, SocketConfig};
use tungstenite::Message;

fn one_at_a_time() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

fn scratch_dir() -> &'static PathBuf {
    static DIR: OnceLock<PathBuf> = OnceLock::new();
    DIR.get_or_init(|| {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("flowmic-dial-slot-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        // BEFORE the first dial: it initialises the forensic sink.
        std::env::set_var("FLOWMIC_FORENSIC_PATH", dir.join("forensics.log"));
        dir
    })
}

fn config(url: &str, label: &str) -> SocketConfig {
    let dir = scratch_dir();
    SocketConfig {
        url: url.to_string(),
        device_name: "FlowMic dial-slot test".to_string(),
        credentials_path: dir.join(format!("creds-{label}.bin")),
        deduper: Some(Arc::new(Mutex::new(InjectDeduper::load_spec_default(
            dir.join(format!("ledger-{label}.bin")),
        )))),
        jwt: None,
        auth_failure: None,
        inject_foreground_allowlist: Some(Vec::new()),
        bridge: None,
        channel: Channel::Lan,
        admission: None,
        on_dead_transport: None,
        on_ui_dirty: None,
    }
}

/// Accepts every TCP connection and never says a word.
struct Silent {
    url: String,
    held: Arc<Mutex<Vec<TcpStream>>>,
}

impl Silent {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let held = Arc::new(Mutex::new(Vec::new()));
        let h = held.clone();
        std::thread::spawn(move || {
            for s in listener.incoming().flatten() {
                h.lock().unwrap().push(s);
            }
        });
        Self { url, held }
    }

    fn hang_up(&self) {
        for s in self.held.lock().unwrap().drain(..) {
            let _ = s.shutdown(std::net::Shutdown::Both);
        }
    }
}

#[test]
fn a_relay_that_accepts_and_never_answers_is_given_up_at_the_limit() {
    let _g = one_at_a_time();
    let relay = Silent::start();
    let slots = DialSlots::new();
    let limit = Duration::from_millis(1500);
    let (tx, rx) = mpsc::channel();
    let url = relay.url.clone();
    let t0 = Instant::now();
    let launched = slots.launch(
        Channel::Lan,
        DialRequest { url: url.clone(), jwt: None, endpoint: None, mode: SlotMode::OnlyIfEmpty },
        limit,
        move |_a| {
            dial_slot::reachable(&url, dial_slot::REACH_LIMIT)?;
            socket::dial(config(&url, "silent"), None).map_err(|e| e.to_string())
        },
        move |landing, outcome| {
            let timed_out = matches!(outcome, Err(Fail::TimedOut));
            let current = landing.attempt().is_current();
            landing.settle(false);
            let _ = tx.send((timed_out, current, t0.elapsed()));
        },
    );
    assert_eq!(launched, Launch::Started);
    let (timed_out, current, after) = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("no outcome within 5 s for a 1.5 s limit");
    assert!(timed_out, "the silent relay did not time out");
    assert!(!current, "a timed-out attempt is still current, so a late open would register");
    assert!(after < Duration::from_secs(5), "gave up after {after:?}");
    assert!(!slots.in_flight(Channel::Lan));
    assert_eq!(slots.running(Channel::Lan), 1, "the library's connect is still blocked");
    // The relay goes away: the library's connect returns and the late result is closed.
    relay.hang_up();
    let deadline = Instant::now() + Duration::from_secs(10);
    while slots.running(Channel::Lan) != 0 {
        assert!(Instant::now() < deadline, "the connect thread never ended");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Engine.IO v4 / Socket.IO v5, just enough for a session to open (as in
/// tests/session_stop.rs). Counts connections that sent `pc:register`.
#[derive(Default)]
struct Seen {
    open_now: AtomicUsize,
    registers: AtomicUsize,
}

fn stub_relay() -> (String, Arc<Seen>) {
    stub_relay_with(false)
}

fn stub_relay_with(flood: bool) -> (String, Arc<Seen>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Seen::default());
    let s = seen.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let seen = s.clone();
            std::thread::spawn(move || serve(stream, seen, flood));
        }
    });
    (url, seen)
}

fn serve(stream: TcpStream, seen: Arc<Seen>, flood: bool) {
    let mine = stream.try_clone().unwrap();
    let Ok(mut ws) = tungstenite::accept(stream) else { return };
    seen.open_now.fetch_add(1, Ordering::SeqCst);
    let open = r#"0{"sid":"stub","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}"#;
    let _ = ws.send(Message::text(open));
    let mut registered = false;
    while let Ok(msg) = ws.read() {
        let Message::Text(text) = msg else { continue };
        if text.starts_with("40") {
            let _ = ws.send(Message::text(r#"40{"sid":"stub-ns"}"#));
        } else if text.contains("pc:register") || text.contains("pc:reconnect") {
            if !registered {
                registered = true;
                seen.registers.fetch_add(1, Ordering::SeqCst);
                if flood {
                    let big = "x".repeat(256 * 1024);
                    let frame = format!(r#"42["flood","{big}"]"#);
                    while ws.send(Message::text(frame.clone())).is_ok() {}
                    break;
                }
            }
        } else if text == "1" {
            let _ = ws.close(None);
        }
    }
    let _ = mine.shutdown(std::net::Shutdown::Both);
    seen.open_now.fetch_sub(1, Ordering::SeqCst);
}

fn wait(what: &str, cond: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !cond() {
        assert!(Instant::now() < deadline, "timed out waiting until {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_dial_that_is_no_longer_wanted_when_it_opens_does_not_register() {
    let _g = one_at_a_time();
    // Positive control: the same dial, wanted, registers.
    let (url, seen) = stub_relay();
    let wanted = socket::dial(config(&url, "wanted"), Some(Arc::new(|| true))).expect("dial");
    wait("the wanted dial registers", || seen.registers.load(Ordering::SeqCst) == 1);
    drop(wanted);
    wait("the wanted dial closes", || seen.open_now.load(Ordering::SeqCst) == 0);

    let (url, seen) = stub_relay();
    let stale = socket::dial(config(&url, "stale"), Some(Arc::new(|| false))).expect("dial");
    wait("the stale dial's transport is up", || seen.open_now.load(Ordering::SeqCst) == 1);
    // Room for `open` to run and send its handshake, as the wanted one did.
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(seen.registers.load(Ordering::SeqCst), 0, "a dial no longer wanted registered");
    // Never finished: dropping it closes the transport.
    drop(stale);
    wait("the stale dial closes", || seen.open_now.load(Ordering::SeqCst) == 0);
}

#[test]
fn an_ended_dialed_session_is_not_installed_and_lets_an_equal_waiting_request_run() {
    let _g = one_at_a_time();
    let (url, seen) = stub_relay();
    let slots = Arc::new(DialSlots::new());
    let req = DialRequest { url: url.clone(), jwt: None, endpoint: None, mode: SlotMode::OnlyIfEmpty };
    let online = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let admit_checked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (ready_tx, ready_rx) = mpsc::channel();
    let (queued_tx, queued_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();

    let (slots_c, online_c, online_l, checked_c) =
        (slots.clone(), online.clone(), online.clone(), admit_checked.clone());
    let (url_c, ready_tx_c, done_tx_c) = (url.clone(), ready_tx, done_tx.clone());
    let launched = slots.launch(
        Channel::Lan,
        req.clone(),
        Duration::from_secs(5),
        move |_attempt| {
            let admit: socket::dial_slot::Admit = Arc::new(move || {
                checked_c.store(true, Ordering::SeqCst);
                online_c.load(Ordering::SeqCst)
            });
            let dialed = socket::dial(config(&url_c, "ended-first"), Some(admit)).map_err(|e| e.to_string())?;
            let _ = ready_tx_c.send(());
            queued_rx.recv().unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            while !dialed.is_ended() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            Ok(dialed)
        },
        move |landing, outcome| {
            let dialed = outcome.expect("first dial transport opened");
            assert!(dialed.is_ended(), "session rejected in open must report is_ended()");
            let ended = dialed.is_ended();
            drop(dialed);
            // Installing a dead session would pass `true` to settle() and discard the
            // equal waiting request; settling `false` keeps it alive to redial.
            let next = landing.settle(!ended);
            assert!(next.is_some(), "equal waiting request must not be thrown away");
            if let Some(r) = next {
                let (slots2, online2, done2) = (slots_c.clone(), online_l.clone(), done_tx_c.clone());
                let launched2 = slots2.launch(
                    Channel::Lan,
                    r,
                    Duration::from_secs(5),
                    move |_| {
                        let admit2: socket::dial_slot::Admit =
                            Arc::new(move || online2.load(Ordering::SeqCst));
                        socket::dial(config(&url, "ended-second"), Some(admit2)).map_err(|e| e.to_string())
                    },
                    move |landing2, outcome2| {
                        let d2 = outcome2.expect("second dial succeeded");
                        assert!(!d2.is_ended(), "replacement session must be live");
                        let _next2 = landing2.settle(true);
                        let _ = done2.send(d2);
                    },
                );
                assert_eq!(launched2, Launch::Started);
            }
        },
    );
    assert_eq!(launched, Launch::Started);
    ready_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    wait("first dial's open callback checked admit", || admit_checked.load(Ordering::SeqCst));
    // Switched back online while dial 1 is still in flight: equal request queues.
    online.store(true, Ordering::SeqCst);
    assert_eq!(
        slots.launch(
            Channel::Lan,
            req,
            Duration::from_secs(5),
            |_| Err::<socket::Dialed, String>("replaced in waiting".into()),
            |l, _| {
                l.settle(false);
            },
        ),
        Launch::Queued
    );
    queued_tx.send(()).unwrap();

    let live = done_rx.recv_timeout(Duration::from_secs(10)).expect("waiting dial finished");
    wait("only the replacement dial registered", || seen.registers.load(Ordering::SeqCst) == 1);
    drop(live);
    wait("all stub connections closed", || seen.open_now.load(Ordering::SeqCst) == 0);
}

#[test]
fn a_first_lan_dial_dropped_while_handling_packets_ends_its_polling_thread() {
    let _g = one_at_a_time();
    let (url, seen) = stub_relay_with(true);
    let dialed = socket::dial(config(&url, "first-lan-drop"), None).expect("dial");
    wait("the flooded dial registered", || seen.registers.load(Ordering::SeqCst) == 1);
    // Flood is active: the polling thread is inside packet handling when drop() runs.
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(seen.open_now.load(Ordering::SeqCst), 1);

    drop(dialed);
    // Because mark_constructed() never ran (`my_generation == 0 == latest_generation`),
    // closing_is_final must be true so the polling thread unwinds instead of spinning.
    wait("dropped Dialed closes", || seen.open_now.load(Ordering::SeqCst) == 0);
}

#[test]
fn after_worker_limit_on_silent_relay_cooldown_probes_one_at_a_time_and_resets_on_working_relay() {
    let _g = one_at_a_time();
    let silent = Silent::start();
    let slots = DialSlots::with_slow_intervals([
        Duration::from_secs(2),
        Duration::from_secs(4),
        Duration::from_secs(6),
        Duration::from_secs(8),
        Duration::from_secs(10),
    ]);
    for _ in 0..dial_slot::MAX_RUNNING {
        let url = silent.url.clone();
        let (tx, rx) = mpsc::channel();
        let launched = slots.launch(
            Channel::Lan,
            DialRequest { url: url.clone(), jwt: None, endpoint: None, mode: SlotMode::OnlyIfEmpty },
            Duration::from_millis(200),
            move |_| {
                dial_slot::reachable(&url, dial_slot::REACH_LIMIT)?;
                socket::dial(config(&url, "hung-silent"), None).map_err(|e| e.to_string())
            },
            move |landing, outcome| {
                let timed_out = matches!(outcome, Err(Fail::TimedOut));
                landing.settle(false);
                let _ = tx.send(timed_out);
            },
        );
        assert_eq!(launched, Launch::Started);
        assert!(rx.recv_timeout(Duration::from_secs(5)).unwrap());
    }
    assert_eq!(slots.running(Channel::Lan), dial_slot::MAX_RUNNING);

    // Hit cap while the 4 workers are still silently stuck in the library read.
    let capped = slots.launch(
        Channel::Lan,
        DialRequest { url: silent.url.clone(), jwt: None, endpoint: None, mode: SlotMode::OnlyIfEmpty },
        Duration::from_millis(200),
        |_| Err::<socket::Dialed, String>("must not run".into()),
        |l, _| {
            l.settle(false);
        },
    );
    assert_eq!(capped, Launch::WorkerLimit);

    // Swap in a healthy relay (the silent one still has NOT hung up). Once the
    // first cooldown elapses, the channel must dial, register, and reset back to normal.
    let (good_url, seen) = stub_relay();
    std::thread::sleep(Duration::from_millis(2200));
    let (ok_tx, ok_rx) = mpsc::channel();
    let recovered = slots.launch(
        Channel::Lan,
        DialRequest { url: good_url.clone(), jwt: None, endpoint: None, mode: SlotMode::OnlyIfEmpty },
        Duration::from_secs(5),
        move |_| {
            dial_slot::reachable(&good_url, dial_slot::REACH_LIMIT)?;
            socket::dial(config(&good_url, "recovered-good"), None).map_err(|e| e.to_string())
        },
        move |landing, outcome| {
            let ok = outcome.is_ok();
            landing.settle(ok);
            let _ = ok_tx.send(outcome);
        },
    );
    assert_eq!(recovered, Launch::Started, "channel stayed permanently undialable after worker limit");
    let dialed = ok_rx
        .recv_timeout(Duration::from_secs(10))
        .unwrap()
        .expect("working relay should connect");
    wait("recovered dial registers", || seen.registers.load(Ordering::SeqCst) == 1);
    drop(dialed);
    wait("working stub closes", || seen.open_now.load(Ordering::SeqCst) == 0);

    // While the 4 silent workers remain stuck (running == 4), cooldown STILL gates extra dials;
    // allowing one probe on network/endpoint change starts ONE immediate dial, and releasing the
    // 4 silent workers below MAX_RUNNING resets the cooldown completely.
    wait("recovered worker exited back to 4", || slots.running(Channel::Lan) == dial_slot::MAX_RUNNING);
    let gated = slots.launch(
        Channel::Lan,
        DialRequest { url: silent.url.clone(), jwt: None, endpoint: None, mode: SlotMode::OnlyIfEmpty },
        Duration::from_millis(200),
        |_| Err::<socket::Dialed, String>("still gated at 4 blocked workers".into()),
        |l, _| {
            l.settle(false);
        },
    );
    assert_eq!(gated, Launch::WorkerLimit);

    slots.allow_probe_now(Channel::Lan, "test probe override");
    let (good2_url, seen2) = stub_relay();
    let (ok2_tx, ok2_rx) = mpsc::channel();
    let second = slots.launch(
        Channel::Lan,
        DialRequest { url: good2_url.clone(), jwt: None, endpoint: None, mode: SlotMode::OnlyIfEmpty },
        Duration::from_secs(5),
        move |_| {
            dial_slot::reachable(&good2_url, dial_slot::REACH_LIMIT)?;
            socket::dial(config(&good2_url, "recovered-again"), None).map_err(|e| e.to_string())
        },
        move |landing, outcome| {
            let ok = outcome.is_ok();
            landing.settle(ok);
            let _ = ok2_tx.send(outcome);
        },
    );
    assert_eq!(second, Launch::Started, "override must allow one immediate probe at worker limit");
    let d2 = ok2_rx.recv_timeout(Duration::from_secs(10)).unwrap().expect("second connect succeeds");
    wait("second dial registers", || seen2.registers.load(Ordering::SeqCst) == 1);
    drop(d2);
    wait("second stub closes", || seen2.open_now.load(Ordering::SeqCst) == 0);
    silent.hang_up();
    wait("all silent workers exit below limit", || slots.running(Channel::Lan) < dial_slot::MAX_RUNNING);
}

#[test]
fn a_closing_session_never_emits_to_ui_or_tray_after_begin_closing() {
    let _g = one_at_a_time();
    let (url, seen) = stub_relay();
    socket::pump::tray_showing_reset();

    let events: Arc<Mutex<Vec<(String, serde_json::Value)>>> = Arc::new(Mutex::new(Vec::new()));
    let (conn_tx, conn_rx) = mpsc::channel::<()>();
    let paused = Arc::new(std::sync::atomic::AtomicBool::new(false));

    let ev = events.clone();
    let p_flag = paused.clone();
    let mut cfg = config(&url, "closing-speaks");
    cfg.bridge = Some(Arc::new(move |ch: &str, val: serde_json::Value| {
        if ch == socket::bridge_channel::CONNECTION && !p_flag.swap(true, Ordering::SeqCst) {
            ev.lock().unwrap().push((ch.to_string(), val));
            let _ = conn_tx.send(());
            // Keep pump inside this turn between CONNECTION and TRAY_STATE while begin_closing runs.
            std::thread::sleep(Duration::from_millis(80));
            return;
        }
        ev.lock().unwrap().push((ch.to_string(), val));
    }));

    let dialed = socket::dial(cfg, None).expect("dial");
    wait("session registered", || seen.registers.load(Ordering::SeqCst) == 1);
    let mut sock = dialed.finish();

    conn_rx.recv_timeout(Duration::from_secs(5)).expect("first CONNECTION emitted");
    sock.begin_closing();
    socket::pump::tray_showing_reset();
    events.lock().unwrap().push(("COMPENSATION".to_string(), serde_json::json!({"state": "disconnected"})));

    std::thread::sleep(Duration::from_millis(180));
    sock.disconnect();

    let recorded = events.lock().unwrap().clone();
    let comp_pos = recorded
        .iter()
        .position(|(ch, _)| ch == "COMPENSATION")
        .expect("compensation recorded");
    assert_eq!(
        &recorded[comp_pos + 1..],
        &[],
        "a closing session emitted after begin_closing returned: {recorded:?}"
    );
    assert_eq!(socket::pump::tray_showing_snapshot(), None);
}

#[test]
fn zombie_session_closed_after_dial_finish_is_not_usable() {
    let _g = one_at_a_time();
    // Relay holds 40{sid} briefly so `Dialed::finish()` runs BEFORE `wire_open`'s admit check.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen_connect = Arc::new(AtomicUsize::new(0));
    let sc = seen_connect.clone();
    std::thread::spawn(move || {
        if let Ok((stream, _)) = listener.accept() {
            let _ = stream.set_nonblocking(false);
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let Ok(mut ws) = tungstenite::accept(stream) else {
                return;
            };
            let _ = ws.get_mut().set_read_timeout(Some(Duration::from_millis(50)));
            let _ = ws.send(Message::text(
                r#"0{"sid":"stub","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}"#,
            ));
            while let Ok(Message::Text(txt)) = ws.read() {
                if txt.starts_with("40") {
                    sc.fetch_add(1, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(180));
                    let _ = ws.send(Message::text(r#"40{"sid":"stub-ns"}"#));
                    std::thread::sleep(Duration::from_millis(300));
                    break;
                }
            }
        }
    });

    let online = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let o_admit = online.clone();
    let dialed = socket::dial(config(&url, "zombie-usable"), Some(Arc::new(move || o_admit.load(Ordering::SeqCst))))
        .expect("dial returns before 40{sid}");
    // Quick offline toggle before wire_open runs on polling thread, followed by installing Dialed.
    online.store(false, Ordering::SeqCst);
    let sock = dialed.finish();
    assert!(seen_connect.load(Ordering::SeqCst) <= 1);
    wait("wire_open denies admit and ends polling thread", || !sock.is_usable());
}

mod dial_slot_admit;
