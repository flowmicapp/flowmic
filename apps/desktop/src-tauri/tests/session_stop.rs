// D-MKT-21 — a closed cloud session stops dialing, against the real library.
//
// An INTEGRATION test on purpose, for two reasons. The defect lives in what the real
// `rust_socketio` polling thread does after `disconnect`, so a fake client would
// replace the layer that is wrong (CLAUDE.md D-23). And the session generations, the
// lingering list, the forensic sink and the focus hook are all process-wide, so this
// must own its process (same reason as tests/panic_forensics.rs).
//
// The stub speaks just enough Engine.IO v4 / Socket.IO v5 over a real websocket: the
// open packet, the CONNECT answer, and it closes when the client says it is leaving.
// It records every connection and every CONNECT packet. It does not answer
// `pc:register`, so these sessions stay connected and unregistered, the same state
// the relay holds a closed session in.
//
// Why 3 s of silence is enough: before DN-2 the library's first reconnect rung was
// `reconnect_delay(1_000, …)` with its default ±50 % jitter, so at most 1.5 s. Since
// DN-2 the library never redials; `socket::redial` (not built here) owns that.

use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use flowmic_desktop_lib::socket::session_stop::withdraw_cloud_sessions;
use flowmic_desktop_lib::socket::{self, Channel, DesktopSocket, InjectDeduper, SocketConfig};
use tungstenite::protocol::{Role, WebSocket};
use tungstenite::Message;

const KEY: &str = "header.payload-under-test.signature";
const SILENCE: Duration = Duration::from_secs(3);
const DIAL_DEADLINE: Duration = Duration::from_secs(10);

/// The session generations are process-wide, so a test that needs "no successor" must
/// not run beside one that builds a session.
fn one_at_a_time() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

fn scratch_dir() -> &'static PathBuf {
    static DIR: OnceLock<PathBuf> = OnceLock::new();
    DIR.get_or_init(|| {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("flowmic-session-stop-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        // BEFORE the first connect: it initialises the forensic sink, which would
        // otherwise be this machine's real log.
        std::env::set_var("FLOWMIC_FORENSIC_PATH", dir.join("forensics.log"));
        dir
    })
}

#[derive(Default)]
struct Seen {
    connections: AtomicUsize,
    open_now: AtomicUsize,
    connect_packets: Mutex<Vec<String>>,
    /// Connections that sent `pc:register`: the `open` handler ran, so the session is
    /// fully up. Per connection, because the pump's RV-26 watchdog re-emits the frame.
    registers: AtomicUsize,
    streams: Mutex<Vec<TcpStream>>,
}

struct StubRelay {
    url: String,
    seen: Arc<Seen>,
}

/// After `pc:register` the stub stops reading and writes events with a large payload
/// until the client goes away, so the client's polling thread spends nearly all its
/// time handling a packet rather than waiting in a read.
const FLOOD_PAYLOAD: usize = 256 * 1024;

/// Heartbeat packets in one websocket message (Engine.IO joins them with 0x1e). The
/// client answers each with a pong and none of them reaches a handler of ours.
const PINGS_PER_MESSAGE: usize = 512;

/// What the stub does once a session has sent `pc:register`.
#[derive(Clone, Copy, PartialEq)]
enum Then {
    /// Stays quiet, and closes its side when the client says it is leaving.
    Listen,
    /// Writes events with a large payload and never reads again.
    FloodEvents,
    /// Writes heartbeat packets, reads the pongs, and never closes its side: the
    /// connection then ends only when the client lets go of its socket, i.e. when the
    /// polling thread is gone.
    FloodPings,
    /// Says Engine.IO `close` once and keeps the TCP connection open.
    SayClose,
}

impl StubRelay {
    fn start() -> Self {
        Self::start_with(Then::Listen)
    }

    fn start_with(then: Then) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Seen::default());
        let accepting = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let seen = accepting.clone();
                std::thread::spawn(move || serve(stream, seen, then));
            }
        });
        Self { url, seen }
    }

    fn connections(&self) -> usize {
        self.seen.connections.load(Ordering::SeqCst)
    }

    fn open_now(&self) -> usize {
        self.seen.open_now.load(Ordering::SeqCst)
    }

    fn connect_packets(&self) -> Vec<String> {
        self.seen.connect_packets.lock().unwrap().clone()
    }

    /// The transport breaks under a session, with no goodbye from either side.
    fn break_every_transport(&self) {
        for stream in self.seen.streams.lock().unwrap().drain(..) {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
    }

    /// A session is closed from this state in the product: `open` has run and the
    /// handshake went out. Closing one earlier tests a race, not the ladder.
    fn wait_until_fully_up(&self, registers: usize) {
        let deadline = Instant::now() + DIAL_DEADLINE;
        while self.seen.registers.load(Ordering::SeqCst) < registers {
            assert!(Instant::now() < deadline, "the session never sent pc:register");
            std::thread::sleep(Duration::from_millis(20));
        }
        settle();
    }

    fn wait_for_open_now(&self, want: usize) {
        let deadline = Instant::now() + DIAL_DEADLINE;
        while self.open_now() != want {
            assert!(
                Instant::now() < deadline,
                "the stub holds {} open connection(s), wanted {want}",
                self.open_now()
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// Let the polling thread get back into its blocking read. Without this, 1 of 32 runs
/// under load left the withdrawn session's connection open past the 10 s deadline, with
/// no further dial. The likely reason, from reading `rust_socketio` 0.6 `Iter::next` and
/// not reproduced on purpose: `disconnect` landing between two reads makes the next poll
/// answer `Ok(None)`, which reaches no callback and starts no reconnect.
/// (2026-11-10: reproduced on purpose and closed, see
/// `a_close_that_lands_while_a_packet_is_handled_still_ends_the_thread`; the pause
/// stays so the tests above still test the state they name.)
fn settle() {
    std::thread::sleep(Duration::from_millis(300));
}

fn serve(stream: TcpStream, seen: Arc<Seen>, then: Then) {
    let mine = stream.try_clone().unwrap();
    seen.streams.lock().unwrap().push(stream.try_clone().unwrap());
    let Ok(mut ws) = tungstenite::accept(stream) else { return };
    seen.connections.fetch_add(1, Ordering::SeqCst);
    seen.open_now.fetch_add(1, Ordering::SeqCst);
    let open = r#"0{"sid":"stub","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}"#;
    let _ = ws.send(Message::text(open));
    let mut registered = false;
    while let Ok(msg) = ws.read() {
        let Message::Text(text) = msg else { continue };
        if text.starts_with("40") {
            seen.connect_packets.lock().unwrap().push(text.to_string());
            let _ = ws.send(Message::text(r#"40{"sid":"stub-ns"}"#));
        } else if text.contains("pc:register") {
            if !registered {
                registered = true;
                seen.registers.fetch_add(1, Ordering::SeqCst);
                match then {
                    Then::Listen => {}
                    Then::FloodEvents => {
                        let big = "x".repeat(FLOOD_PAYLOAD);
                        let frame = format!(r#"42["flood","{big}"]"#);
                        // Ends when the client closes the connection, never otherwise.
                        while ws.send(Message::text(frame.clone())).is_ok() {}
                        break;
                    }
                    Then::FloodPings => {
                        // A second writer on the same connection, so the pongs are read
                        // meanwhile. Nothing else writes once this runs.
                        let raw = mine.try_clone().unwrap();
                        std::thread::spawn(move || {
                            let mut out = WebSocket::from_raw_socket(raw, Role::Server, None);
                            let frame = vec!["2"; PINGS_PER_MESSAGE].join("\u{1e}");
                            while out.send(Message::text(frame.clone())).is_ok() {}
                        });
                    }
                    Then::SayClose => {
                        let _ = ws.send(Message::text("1"));
                    }
                }
            }
        } else if text == "1" && then == Then::Listen {
            // Engine.IO close: the client is leaving. A real relay closes here too.
            let _ = ws.close(None);
        }
    }
    // The clones above keep the socket open past `ws`, and a client read then waits
    // for its ping timeout. A real relay's close is a real FIN.
    let _ = mine.shutdown(std::net::Shutdown::Both);
    seen.open_now.fetch_sub(1, Ordering::SeqCst);
}

fn open_session(relay: &StubRelay, label: &str) -> DesktopSocket {
    open_session_with(relay, label, None)
}

/// Counts the pump's rebuild requests (`SocketConfig::on_dead_transport`), which in
/// the product start `socket::redial`.
fn rebuild_counter() -> (Arc<AtomicUsize>, socket::hb_death::DeadTransportHook) {
    let n = Arc::new(AtomicUsize::new(0));
    let hook_n = n.clone();
    (n, Arc::new(move || {
        hook_n.fetch_add(1, Ordering::SeqCst);
    }))
}

fn wait_for_rebuild(n: &AtomicUsize) {
    let deadline = Instant::now() + DIAL_DEADLINE;
    while n.load(Ordering::SeqCst) == 0 {
        assert!(Instant::now() < deadline, "the lost transport never reached the rebuild hook");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn open_session_with(
    relay: &StubRelay,
    label: &str,
    on_dead_transport: Option<socket::hb_death::DeadTransportHook>,
) -> DesktopSocket {
    let dir = scratch_dir();
    let session = socket::connect(SocketConfig {
        url: relay.url.clone(),
        device_name: "FlowMic session-stop test".to_string(),
        credentials_path: dir.join(format!("creds-{label}.bin")),
        deduper: Some(Arc::new(Mutex::new(InjectDeduper::load_spec_default(
            dir.join(format!("ledger-{label}.bin")),
        )))),
        jwt: Some(KEY.to_string()),
        auth_failure: None,
        inject_foreground_allowlist: Some(Vec::new()),
        bridge: None,
        channel: Channel::Cloud,
        admission: None,
        on_dead_transport,
        on_ui_dirty: None,
    });
    session.unwrap_or_else(|e| panic!("connect to the stub failed: {e}"))
}

#[test]
fn a_session_closed_for_good_never_presents_the_key_again() {
    let _guard = one_at_a_time();
    let relay = StubRelay::start();
    let session = open_session(&relay, "final");
    relay.wait_until_fully_up(1);
    // The probe is not blind: this is where the key would show up on a later dial.
    assert!(relay.connect_packets()[0].contains(KEY), "{:?}", relay.connect_packets());

    drop(session);
    std::thread::sleep(SILENCE);

    assert_eq!(
        relay.connect_packets().len(),
        1,
        "a closed session dialed again and presented the key: {:?}",
        relay.connect_packets()
    );
    assert_eq!(relay.connections(), 1, "a closed session opened another connection");
}

/// DN-2, and the positive control for the test above (the hook firing shows the
/// stop did not swallow a session still in use): a session whose transport breaks
/// does not redial by itself. It is marked lost and handed to the rebuild hook, which
/// in the product starts `socket::redial`, the one owner of reconnecting.
#[test]
fn a_session_still_in_use_hands_a_lost_transport_to_the_redial_loop() {
    let _guard = one_at_a_time();
    let relay = StubRelay::start();
    let (rebuilds, hook) = rebuild_counter();
    let session = open_session_with(&relay, "live", Some(hook));
    relay.wait_until_fully_up(1);
    assert_eq!(rebuilds.load(Ordering::SeqCst), 0, "a healthy session asked for a rebuild");

    relay.break_every_transport();
    wait_for_rebuild(&rebuilds);
    std::thread::sleep(SILENCE);
    assert_eq!(relay.connections(), 1, "the library redialed on its own: {:?}", relay.connect_packets());
    assert_eq!(rebuilds.load(Ordering::SeqCst), 1, "one loss, one rebuild");
    drop(session);
}

/// The W8-2 path as it was: a heartbeat-death rebuild whose redial failed left this
/// closed session to come back on the library's ladder, in no slot. Since DN-2 the
/// redial loop keeps dialing a NEW session instead, so the closed one stays closed.
#[test]
fn a_transient_close_no_longer_comes_back_on_its_own() {
    let _guard = one_at_a_time();
    let relay = StubRelay::start();
    let session = open_session(&relay, "transient");
    relay.wait_until_fully_up(1);

    session.mark_transient_close();
    drop(session);
    relay.wait_for_open_now(0);
    std::thread::sleep(SILENCE);
    assert_eq!(
        relay.connect_packets().len(),
        1,
        "a closed session dialed again by itself: {:?}",
        relay.connect_packets()
    );
    // A sign-out after it still has nothing to reach and nothing to break.
    withdraw_cloud_sessions();
}

/// A sign-in after the sign-out is an ordinary new session: the withdrawal does not
/// reach forward.
#[test]
fn a_session_built_after_a_sign_out_is_a_normal_session() {
    let _guard = one_at_a_time();
    let relay = StubRelay::start();
    withdraw_cloud_sessions();

    let (rebuilds, hook) = rebuild_counter();
    let session = open_session_with(&relay, "after", Some(hook));
    relay.wait_until_fully_up(1);
    relay.break_every_transport();
    wait_for_rebuild(&rebuilds);
    drop(session);
}

/// One closed session must not stay reachable by another one being built: a successor
/// makes the close final at once.
#[test]
fn a_replaced_session_stops_once_its_successor_exists() {
    let _guard = one_at_a_time();
    let relay = StubRelay::start();
    let first = open_session(&relay, "replaced");
    relay.wait_until_fully_up(1);
    let second = open_session(&relay, "successor");
    relay.wait_until_fully_up(2);

    // The rebuild funnel marks the old one transient; the successor wins anyway.
    first.mark_transient_close();
    drop(first);
    std::thread::sleep(SILENCE);
    assert_eq!(relay.connect_packets().len(), 2, "{:?}", relay.connect_packets());
    drop(second);
}

/// The 1-of-32 residue (2026-11-10). A close that lands while the polling thread is
/// handling a packet, not waiting in a read, used to leave that thread spinning on
/// `Ok(None)` with the websocket still open (socket::session_stop, "THE SECOND WAY").
/// The flooding stub keeps the thread inside packet handling, so the close lands there.
#[test]
fn a_close_that_lands_while_a_packet_is_handled_still_ends_the_thread() {
    let _guard = one_at_a_time();
    let relay = StubRelay::start_with(Then::FloodEvents);
    let session = open_session(&relay, "flooded");
    let deadline = Instant::now() + DIAL_DEADLINE;
    while relay.seen.registers.load(Ordering::SeqCst) < 1 {
        assert!(Instant::now() < deadline, "the session never sent pc:register");
        std::thread::sleep(Duration::from_millis(20));
    }
    // The flood is running: the polling thread is now busy handling events.
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(relay.open_now(), 1, "positive control: the flooded connection is up");

    drop(session);
    // The thread ends, the last `Client` clone goes, the socket closes, and the stub's
    // write fails. A spinning thread keeps the socket open and this times out.
    relay.wait_for_open_now(0);
    std::thread::sleep(SILENCE);
    assert_eq!(relay.connect_packets().len(), 1, "{:?}", relay.connect_packets());
}

/// NR-442. The same close while the polling thread is answering heartbeats. No handler
/// of ours runs there, so no checkpoint of ours can end the thread; seen in the field as
/// one spinning core per closed session, and as a connection the client never closed.
/// Several rounds, because a close that lands between reading a ping and answering it
/// fails the answer and ends the thread anyway.
#[test]
fn a_close_that_lands_while_a_heartbeat_is_answered_still_ends_the_thread() {
    let _guard = one_at_a_time();
    let relay = StubRelay::start_with(Then::FloodPings);
    for round in 1..=8 {
        let session = open_session(&relay, &format!("heartbeat-{round}"));
        relay.wait_until_fully_up(round);
        assert_eq!(relay.open_now(), 1, "positive control: the connection of round {round} is up");
        drop(session);
        relay.wait_for_open_now(0);
    }
    assert_eq!(relay.connections(), 8, "a closed session dialed again");
}

/// NR-442, the other way into the same state: the service says Engine.IO `close` and
/// the client marks the connection closed by itself, on the polling thread, with no
/// `close` event for us. The session in use must reach the redial loop at once (not at
/// the next heartbeat) and must leave no thread behind.
#[test]
fn a_transport_closed_by_the_service_ends_the_thread_and_reaches_the_redial_loop() {
    let _guard = one_at_a_time();
    let relay = StubRelay::start_with(Then::SayClose);
    let (rebuilds, hook) = rebuild_counter();
    let session = open_session_with(&relay, "said-close", Some(hook));
    relay.wait_until_fully_up(1);
    let asked = Instant::now();
    wait_for_rebuild(&rebuilds);
    assert!(asked.elapsed() < SILENCE, "found by the heartbeat, not by the close: {:?}", asked.elapsed());
    drop(session);
    relay.wait_for_open_now(0);
    assert_eq!(rebuilds.load(Ordering::SeqCst), 1, "one loss, one rebuild");
    assert_eq!(relay.connections(), 1);
}
