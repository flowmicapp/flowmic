// DN-1 harness: the real socket session against a real server-core, while a script
// outside this process changes the network under it (tests/net_change_rig.sh).
// Ignored: it needs that server and that script. It prints every change of the
// session's state with a wall-clock stamp, so the rig can compute "change →
// registered again" from two logs on one clock.

use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use flowmic_desktop_lib::socket::dial_slot::{self, DialRequest, DialSlots, Fail, Launch, SlotMode};
use flowmic_desktop_lib::socket::{self, Channel, DesktopSocket, InjectDeduper, SocketConfig};

fn wall_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis()
}

type Slot = Arc<Mutex<Option<DesktopSocket>>>;

fn config(url: &str, dir: &Path, hook: Option<socket::hb_death::DeadTransportHook>) -> SocketConfig {
    SocketConfig {
        url: url.to_string(),
        device_name: "FlowMic net-change rig".to_string(),
        credentials_path: dir.join("creds.bin"),
        deduper: Some(Arc::new(Mutex::new(InjectDeduper::load_spec_default(dir.join("ledger.bin"))))),
        jwt: None,
        auth_failure: None,
        inject_foreground_allowlist: Some(Vec::new()),
        bridge: None,
        channel: Channel::Lan,
        admission: None,
        on_dead_transport: hook,
        on_ui_dirty: None,
    }
}

/// The shell funnel, minus Tauri: `sidecar_ctl::rebuild_after_heartbeat_death`
/// (mark transient, empty the slot, start the redial loop) and
/// `channel_session::connect_socket` (one dial; `Err` leaves the slot empty and,
/// for the relay, asks the loop to try again).
fn hook(url: Arc<String>, dir: Arc<PathBuf>, slot: Slot) -> socket::hb_death::DeadTransportHook {
    Arc::new(move || {
        let (url, dir, slot) = (url.clone(), dir.clone(), slot.clone());
        std::thread::spawn(move || {
            println!("T={} rig: rebuild requested", wall_ms());
            let old = slot.lock().unwrap().take();
            if let Some(s) = &old {
                s.mark_transient_close();
            }
            drop(old);
            redial(url, dir, slot, false);
        });
    })
}

fn redial(url: Arc<String>, dir: Arc<PathBuf>, slot: Slot, kick: bool) {
    socket::redial::request(Channel::Lan, "rig", kick, move || socket::redial::RedialOps {
        wanted: Box::new(|| true),
        filled: Box::new({
            let slot = slot.clone();
            move || slot.lock().unwrap().is_some()
        }),
        url: Box::new({
            let url = url.clone();
            move || Some(url.to_string())
        }),
        dial: Box::new(move || dial_once(&url, &dir, &slot)),
    });
}

/// DN-3: the app's "main thread". `channel_session` posts only `Dialed::finish` and
/// the slot write there; the test's own thread plays it and records how long it
/// ever went without answering (`observe_session_across_network_changes`).
type Job = Box<dyn FnOnce() + Send>;

fn main_queue() -> &'static Mutex<Option<mpsc::Sender<Job>>> {
    static Q: OnceLock<Mutex<Option<mpsc::Sender<Job>>>> = OnceLock::new();
    Q.get_or_init(|| Mutex::new(None))
}

fn post_to_main(job: Job) -> bool {
    main_queue().lock().unwrap().as_ref().is_some_and(|q| q.send(job).is_ok())
}

/// One dial through the same funnel as `channel_session::connect_on_main`: the
/// connect on a worker with our limit, the install posted to the main thread.
fn dial_once(url: &Arc<String>, dir: &Arc<PathBuf>, slot: &Slot) -> bool {
    let (done_tx, done_rx) = mpsc::channel::<bool>();
    let (u, d, sl) = (url.clone(), dir.clone(), slot.clone());
    let launched = DialSlots::global().launch(
        Channel::Lan,
        DialRequest { url: url.to_string(), jwt: None, endpoint: None, mode: SlotMode::OnlyIfEmpty },
        dial_slot::CONNECT_LIMIT,
        move |attempt| {
            println!("T={} rig: connect start", wall_ms());
            dial_slot::reachable(&u, dial_slot::REACH_LIMIT)?;
            let a = attempt.clone();
            let admit: dial_slot::Admit = Arc::new(move || a.is_current());
            socket::dial(config(&u, &d, Some(hook(u.clone(), d.clone(), sl.clone()))), Some(admit)).map_err(|e| e.to_string())
        },
        {
            let slot = slot.clone();
            move |landing: dial_slot::Landing, outcome: Result<socket::Dialed, Fail>| match outcome {
                Ok(dialed) => {
                    let done = done_tx.clone();
                    let posted = post_to_main(Box::new(move || {
                        let ok = landing.attempt().is_current();
                        if ok {
                            *slot.lock().unwrap() = Some(dialed.finish());
                            println!("T={} rig: dial ok", wall_ms());
                        } else {
                            drop(dialed);
                            println!("T={} rig: dial came back stale, closed", wall_ms());
                        }
                        landing.settle(ok);
                        let _ = done.send(ok);
                    }));
                    if !posted {
                        let _ = done_tx.send(false);
                    }
                }
                Err(e) => {
                    let why = match e {
                        Fail::Refused(e) => e,
                        Fail::TimedOut => "no answer within the limit".to_string(),
                    };
                    println!("T={} rig: dial FAILED: {why}", wall_ms());
                    landing.settle(false);
                    let _ = done_tx.send(false);
                }
            }
        },
    );
    if launched != Launch::Started {
        println!("T={} rig: dial not started ({launched:?})", wall_ms());
        return false;
    }
    done_rx.recv_timeout(Duration::from_secs(60)).unwrap_or(false)
}

#[test]
#[ignore = "needs a server-core and tests/net_change_rig.sh"]
fn observe_session_across_network_changes() {
    let url = Arc::new(std::env::var("FLOWMIC_NETCHANGE_URL").expect("FLOWMIC_NETCHANGE_URL"));
    let secs: u64 = std::env::var("FLOWMIC_NETCHANGE_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(60);
    let dir = Arc::new(PathBuf::from(std::env::var("FLOWMIC_NETCHANGE_DIR").expect("FLOWMIC_NETCHANGE_DIR")));
    std::fs::create_dir_all(&*dir).unwrap();
    std::env::set_var("FLOWMIC_FORENSIC_PATH", dir.join("forensics.log"));

    let (main_tx, main_rx) = mpsc::channel::<Job>();
    *main_queue().lock().unwrap() = Some(main_tx);
    let slot: Slot = Arc::new(Mutex::new(None));
    {
        let (url, dir, slot) = (url.clone(), dir.clone(), slot.clone());
        std::thread::spawn(move || {
            if !dial_once(&url, &dir, &slot) {
                redial(url, dir, slot, false);
            }
        });
    }

    let end = Instant::now() + Duration::from_secs(secs);
    let mut last = None;
    let mut last_turn = Instant::now();
    let mut longest = Duration::ZERO;
    let mut running = 0;
    while Instant::now() < end {
        // The main thread's turn: run what was posted, then measure the gap.
        while let Ok(job) = main_rx.try_recv() {
            job();
        }
        let gap = last_turn.elapsed();
        last_turn = Instant::now();
        if gap > longest {
            longest = gap;
            println!("T={} main longest_gap_ms={}", wall_ms(), longest.as_millis());
        }
        let r = DialSlots::global().running(Channel::Lan);
        if r != running {
            println!("T={} connects_running={r}", wall_ms());
            running = r;
        }
        let now = {
            let g = slot.lock().unwrap();
            g.as_ref().map(|s| (s.is_connected(), s.is_registered()))
        };
        if last != Some(now) {
            match now {
                Some((c, r)) => println!("T={} state slot=1 connected={c} registered={r}", wall_ms()),
                None => println!("T={} state slot=0", wall_ms()),
            }
            last = Some(now);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    println!("T={} rig: done", wall_ms());
    let s = slot.lock().unwrap().take();
    drop(s);
}
