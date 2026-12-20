use std::sync::mpsc;

use crate::socket::{self, Channel};

/// Upper safety bound for stub relay waits on loaded CI runners; live-state
/// checks return immediately when the expected fact lands or the client closes.
const WAIT_LIMIT: std::time::Duration = std::time::Duration::from_secs(30);

/// Shared WebSocket stub relay for channel_session / R7 / R8 tests.
pub(in crate::shell) struct StubAckRelay {
    pub(in crate::shell) url: String,
    pub(in crate::shell) outbound: mpsc::Sender<String>,
    pub(in crate::shell) sent: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    acks_sent: std::sync::Arc<std::sync::Mutex<usize>>,
    handshake_seen: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ack_open: std::sync::Arc<std::sync::atomic::AtomicBool>,
    conns_ever: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    conns_live: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    stop: Option<mpsc::Sender<()>>,
    nonce_seq: u64,
}

impl StubAckRelay {
    pub(in crate::shell) fn start(mobiles_json: &'static str) -> Self {
        Self::start_with_mode(Some(mobiles_json), false, None)
    }

    pub(in crate::shell) fn start_without_roster() -> Self {
        Self::start_with_mode(None, false, None)
    }

    pub(in crate::shell) fn start_delayed_empty_ack() -> Self {
        Self::start_with_mode(Some("[]"), true, None)
    }

    pub(in crate::shell) fn start_with_register_error(err: &'static str) -> Self {
        Self::start_with_mode(None, false, Some(err))
    }

    fn start_with_mode(
        mobiles_json: Option<&'static str>,
        defer_ack: bool,
        register_error: Option<&'static str>,
    ) -> Self {
        use std::net::TcpListener;
        use std::sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex};
        use std::time::Duration;
        use tungstenite::Message;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let (out_tx, out_rx) = mpsc::channel::<String>();
        let sent = Arc::new(Mutex::new(Vec::new()));
        let sent_c = sent.clone();
        let acks_sent = Arc::new(Mutex::new(0usize));
        let acks_c = acks_sent.clone();
        let handshake_seen = Arc::new(AtomicBool::new(false));
        let hs_c = handshake_seen.clone();
        let ack_open = Arc::new(AtomicBool::new(!defer_ack));
        let open_c = ack_open.clone();
        let conns_ever = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ever_c = conns_ever.clone();
        let conns_live = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let live_c = conns_live.clone();
        std::thread::spawn(move || {
            let _ = listener.set_nonblocking(true);
            let mut conns: Vec<(tungstenite::WebSocket<std::net::TcpStream>, Option<String>)> = Vec::new();
            while stop_rx.try_recv().is_err() {
                if let Ok((stream, _)) = listener.accept() {
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    if let Ok(mut ws) = tungstenite::accept(stream) {
                        let _ = ws.get_mut().set_read_timeout(Some(Duration::from_millis(20)));
                        let _ = ws.send(Message::text(
                            r#"0{"sid":"stub","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}"#,
                        ));
                        conns.push((ws, None));
                        ever_c.fetch_add(1, Ordering::SeqCst);
                        live_c.store(conns.len(), Ordering::SeqCst);
                    }
                }
                while let Ok(frame) = out_rx.try_recv() {
                    for (ws, _) in &mut conns {
                        let _ = ws.send(Message::text(frame.clone()));
                    }
                }
                conns.retain_mut(|(ws, pending_ack)| {
                    if open_c.load(Ordering::SeqCst) {
                        if let Some(ack_id) = pending_ack.take() {
                            let body = match register_error {
                                Some(err) => format!(r#"43{ack_id}[{{"error":"{err}"}}]"#),
                                None => match mobiles_json {
                                    Some(m) => format!(
                                        r#"43{ack_id}[{{"token":"tok","pc_id":"pc1","room_uuid":"rm1","connectedMobiles":{m}}}]"#
                                    ),
                                    None => format!(r#"43{ack_id}[{{"token":"tok","pc_id":"pc1","room_uuid":"rm1"}}]"#),
                                },
                            };
                            let _ = ws.send(Message::text(body));
                            *acks_c.lock().unwrap() += 1;
                        }
                    }
                    loop {
                        match ws.read() {
                            Ok(Message::Text(txt)) => {
                                let s = txt.to_string();
                                if s.starts_with("40") {
                                    let _ = ws.send(Message::text(r#"40{"sid":"stub-ns"}"#));
                                } else if let Some(rest) = s.strip_prefix("42") {
                                    if s.contains("pc:register") || s.contains("pc:reconnect") {
                                        hs_c.store(true, Ordering::SeqCst);
                                        if let Some(br) = rest.find('[') {
                                            let ack_id = rest[..br].to_string();
                                            if open_c.load(Ordering::SeqCst) {
                                                let body = match register_error {
                                                    Some(err) => format!(r#"43{ack_id}[{{"error":"{err}"}}]"#),
                                                    None => match mobiles_json {
                                                        Some(m) => format!(
                                                            r#"43{ack_id}[{{"token":"tok","pc_id":"pc1","room_uuid":"rm1","connectedMobiles":{m}}}]"#
                                                        ),
                                                        None => format!(r#"43{ack_id}[{{"token":"tok","pc_id":"pc1","room_uuid":"rm1"}}]"#),
                                                    },
                                                };
                                                let _ = ws.send(Message::text(body));
                                                *acks_c.lock().unwrap() += 1;
                                            } else {
                                                *pending_ack = Some(ack_id);
                                            }
                                        }
                                    }
                                    sent_c.lock().unwrap().push(s);
                                }
                            }
                            Ok(Message::Close(_)) => return false,
                            Ok(_) => {}
                            Err(tungstenite::Error::Io(ref e))
                                if matches!(
                                    e.kind(),
                                    std::io::ErrorKind::WouldBlock
                                        | std::io::ErrorKind::TimedOut
                                        | std::io::ErrorKind::Interrupted
                                ) =>
                            {
                                return true;
                            }
                            Err(_) => return false,
                        }
                    }
                });
                live_c.store(conns.len(), Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(5));
            }
        });
        Self {
            url,
            outbound: out_tx,
            sent,
            acks_sent,
            handshake_seen,
            ack_open,
            conns_ever,
            conns_live,
            stop: Some(stop_tx),
            nonce_seq: 0,
        }
    }

    fn client_disconnected(&self) -> bool {
        use std::sync::atomic::Ordering;
        self.conns_ever.load(Ordering::SeqCst) > 0 && self.conns_live.load(Ordering::SeqCst) == 0
    }

    pub(in crate::shell) fn wait_handshake_seen(&self) {
        use std::time::{Duration, Instant};
        let dl = Instant::now() + WAIT_LIMIT;
        while Instant::now() < dl && !self.handshake_seen.load(std::sync::atomic::Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(self.handshake_seen.load(std::sync::atomic::Ordering::SeqCst));
    }

    pub(in crate::shell) fn release_ack(&self) {
        self.ack_open.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    pub(in crate::shell) fn wait_acks(&self, count: usize) {
        use std::time::{Duration, Instant};
        let dl = Instant::now() + WAIT_LIMIT;
        while Instant::now() < dl && *self.acks_sent.lock().unwrap() < count {
            assert!(
                !self.client_disconnected(),
                "stub relay client disconnected before {count} handshake ack(s)"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            *self.acks_sent.lock().unwrap() >= count,
            "timed out waiting for {count} handshake ack(s)"
        );
    }

    /// Wait until the stub sent the handshake ack AND the client finished processing it
    /// (saving creds, updating presence roster, and marking `handshake_acked`).
    pub(in crate::shell) fn wait_registered(&self, dialed: &socket::Dialed) {
        use std::time::{Duration, Instant};
        self.wait_acks(1);
        let dl = Instant::now() + WAIT_LIMIT;
        while Instant::now() < dl && !dialed.is_registered() {
            assert!(!dialed.is_ended(), "dialed session ended before registration completed");
            assert!(
                !self.client_disconnected(),
                "stub relay client disconnected before client finished registration"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(dialed.is_registered(), "timed out waiting for client registration fact");
    }

    pub(in crate::shell) fn push_and_sync(&mut self, frames: &[String]) {
        use std::time::{Duration, Instant};
        for f in frames {
            self.outbound.send(f.clone()).unwrap();
        }
        self.nonce_seq += 1;
        let nonce = format!("r7-fence-{}", self.nonce_seq);
        self.outbound
            .send(format!(r#"42["sys:ping",{{"nonce":"{nonce}"}}]"#))
            .unwrap();
        let dl = Instant::now() + WAIT_LIMIT;
        while Instant::now() < dl {
            if self
                .sent
                .lock()
                .unwrap()
                .iter()
                .any(|f| f.contains("sys:pong") && f.contains(&nonce))
            {
                return;
            }
            assert!(
                !self.client_disconnected(),
                "stub relay client disconnected before sys:pong barrier {nonce}; sent={:?}",
                *self.sent.lock().unwrap()
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!(
            "timed out waiting for sys:pong barrier {nonce}; sent={:?}",
            *self.sent.lock().unwrap()
        );
    }

    pub(in crate::shell) fn wait_sent_contains(&self, needle: &str, min_matches: usize) -> Vec<String> {
        use std::time::{Duration, Instant};
        let dl = Instant::now() + WAIT_LIMIT;
        while Instant::now() < dl {
            let matches: Vec<String> = self
                .sent
                .lock()
                .unwrap()
                .iter()
                .filter(|f| f.contains(needle))
                .cloned()
                .collect();
            if matches.len() >= min_matches {
                return matches;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!(
            "timed out waiting for {min_matches} frame(s) containing {needle:?}; sent={:?}",
            *self.sent.lock().unwrap()
        );
    }

    pub(in crate::shell) fn count_sent(&self, needle: &str) -> usize {
        self.sent.lock().unwrap().iter().filter(|f| f.contains(needle)).count()
    }
}

impl Drop for StubAckRelay {
    fn drop(&mut self) {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
    }
}

pub(in crate::shell) fn test_socket_config(url: &str, channel: Channel, adm: std::sync::Arc<socket::Admission>) -> socket::SocketConfig {
    use std::sync::atomic::{AtomicU64, Ordering};
    static DIR_SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = DIR_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("flowmic-b1-{}-{seq}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    socket::SocketConfig {
        url: url.to_string(),
        device_name: "FlowMic B1 test".into(),
        credentials_path: dir.join(format!("creds-{}.bin", channel.tag())),
        deduper: Some(std::sync::Arc::new(std::sync::Mutex::new(
            socket::InjectDeduper::load_spec_default(dir.join("ledger.bin")),
        ))),
        jwt: None,
        auth_failure: None,
        inject_foreground_allowlist: Some(Vec::new()),
        bridge: None,
        channel,
        admission: Some(adm),
        on_dead_transport: None,
        on_ui_dirty: None,
        generations: None,
    }
}

#[test]
fn stub_relay_test_socket_config_paths_are_distinct() {
    use std::collections::HashSet;
    let adm = std::sync::Arc::new(socket::Admission::new(Channel::Lan));
    let paths: HashSet<_> = (0..100)
        .map(|_| test_socket_config("http://127.0.0.1:1", Channel::Cloud, adm.clone()).credentials_path)
        .collect();
    assert_eq!(paths.len(), 100, "each test_socket_config call must isolate credentials_path");
}

#[test]
fn stub_relay_push_and_sync_fails_fast_when_client_closes() {
    use std::time::{Duration, Instant};

    let mut relay = StubAckRelay::start("[]");
    let adm = std::sync::Arc::new(socket::Admission::new(Channel::Lan));
    let dialed = socket::dial(test_socket_config(&relay.url, Channel::Cloud, adm), None).unwrap();
    relay.wait_acks(1);
    let dl = Instant::now() + Duration::from_secs(5);
    while Instant::now() < dl && !dialed.has_roster_fact() {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(dialed.has_roster_fact());
    dialed.begin_closing();
    drop(dialed);

    let t0 = Instant::now();
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        relay.push_and_sync(&[]);
    }));
    let elapsed = t0.elapsed();
    assert!(res.is_err(), "push_and_sync on closed client must panic");
    assert!(
        elapsed < Duration::from_secs(5),
        "push_and_sync must detect closed client immediately rather than polling fixed timeout (took {elapsed:?})"
    );
}
