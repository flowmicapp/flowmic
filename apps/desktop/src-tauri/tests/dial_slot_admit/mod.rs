use super::*;

struct RelayGuard(Option<mpsc::Sender<()>>);

impl Drop for RelayGuard {
    fn drop(&mut self) {
        if let Some(tx) = self.0.take() {
            let _ = tx.send(());
        }
    }
}

fn spawn_delayed_ns_relay(
    ns_delay: Duration,
    registers: Arc<AtomicUsize>,
    ns_sent: Arc<std::sync::atomic::AtomicBool>,
) -> (String, RelayGuard) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (stop_tx, stop_rx) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        let _ = listener.set_nonblocking(true);
        while stop_rx.try_recv().is_err() {
            if let Ok((stream, _)) = listener.accept() {
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let Ok(mut ws) = tungstenite::accept(stream) else {
                    continue;
                };
                let _ = ws.get_mut().set_read_timeout(Some(Duration::from_millis(50)));
                let _ = ws.send(Message::text(
                    r#"0{"sid":"stub","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}"#,
                ));
                while stop_rx.try_recv().is_err() {
                    match ws.read() {
                        Ok(Message::Text(txt)) => {
                            if txt.starts_with("40") && !ns_sent.load(Ordering::SeqCst) {
                                if !ns_delay.is_zero() {
                                    std::thread::sleep(ns_delay);
                                }
                                let _ = ws.send(Message::text(r#"40{"sid":"stub-ns"}"#));
                                ns_sent.store(true, Ordering::SeqCst);
                            } else if txt.contains("pc:register") || txt.contains("pc:reconnect") {
                                registers.fetch_add(1, Ordering::SeqCst);
                            }
                        }
                        Ok(Message::Close(_)) => break,
                        Ok(_) => {}
                        Err(tungstenite::Error::Io(ref e))
                            if matches!(
                                e.kind(),
                                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                            ) => {}
                        Err(_) => break,
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    });
    (url, RelayGuard(Some(stop_tx)))
}

fn run_order_mode_case(install_before_open: bool, mode: SlotMode, label: &str) {
    let ns_delay = if install_before_open { Duration::from_millis(120) } else { Duration::ZERO };
    let registers = Arc::new(AtomicUsize::new(0));
    let ns_sent = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (url, _relay) = spawn_delayed_ns_relay(ns_delay, registers.clone(), ns_sent.clone());

    let slot: Arc<Mutex<(u64, bool)>> = match mode {
        SlotMode::Replace(prev) if prev != 0 && !install_before_open => Arc::new(Mutex::new((prev, true))),
        _ => Arc::new(Mutex::new((0, false))),
    };
    let wanted = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let slots = DialSlots::new();
    let req = DialRequest { url: url.clone(), jwt: None, endpoint: None, mode };
    let (res_tx, res_rx) = mpsc::channel();
    let slot_admit = slot.clone();
    let wanted_admit = wanted.clone();
    let label_dial = label.to_string();
    let label_land = label.to_string();
    let registers_land = registers.clone();
    assert_eq!(
        slots.launch(
            Channel::Lan,
            req,
            Duration::from_secs(5),
            move |attempt| {
                let s_a = slot_admit.clone();
                let w_a = wanted_admit.clone();
                let att = attempt.clone();
                let admit = Arc::new(move || {
                    dial_slot::attempt_admitted(
                        || *s_a.lock().unwrap(),
                        att.request().mode,
                        att.id(),
                        || w_a.load(Ordering::SeqCst),
                        || att.is_current() && w_a.load(Ordering::SeqCst),
                    )
                });
                socket::dial(config(&attempt.request().url, &label_dial), Some(admit))
                    .map_err(|e| e.to_string())
            },
            move |landing, outcome| {
                let aid = landing.attempt().id();
                let dialed = outcome.expect("stub relay dial succeeded");
                if install_before_open {
                    assert!(
                        !ns_sent.load(Ordering::SeqCst),
                        "{label_land}: test expects install before delayed 40{{sid}}"
                    );
                    *slot.lock().unwrap() = (aid, true);
                } else {
                    wait("open before install waits for 40{sid} + register", || {
                        registers_land.load(Ordering::SeqCst) >= 1
                    });
                    *slot.lock().unwrap() = (aid, true);
                }
                let sock = dialed.finish();
                let _ = landing.settle(true);
                let _ = res_tx.send(sock);
            },
        ),
        Launch::Started
    );
    let sock = res_rx.recv_timeout(Duration::from_secs(5)).expect("dial landed");
    wait(&format!("{label}: relay received pc:register"), || registers.load(Ordering::SeqCst) >= 1);
    assert!(
        sock.is_usable(),
        "{label}: own installed attempt must stay usable after delayed open (mode={mode:?}, install_before_open={install_before_open})"
    );
}

#[test]
fn admit_accepts_own_attempt_in_both_orders_and_refuses_other_or_unwanted() {
    let _g = one_at_a_time();
    for install_before_open in [false, true] {
        for (tag, mode) in [
            ("only-if-empty", SlotMode::OnlyIfEmpty),
            ("replace-0", SlotMode::Replace(0)),
            ("replace-prev", SlotMode::Replace(41)),
        ] {
            let label = format!("{tag}-{}", if install_before_open { "install-first" } else { "open-first" });
            run_order_mode_case(install_before_open, mode, &label);
        }
    }

    for (tag, mode, other_in_slot, mark_unwanted) in [
        ("reject-other-only-if-empty", SlotMode::OnlyIfEmpty, true, false),
        ("reject-other-replace-0", SlotMode::Replace(0), true, false),
        ("reject-other-replace-prev", SlotMode::Replace(41), true, false),
        ("reject-unwanted", SlotMode::OnlyIfEmpty, false, true),
    ] {
        let registers = Arc::new(AtomicUsize::new(0));
        let ns_sent = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (url, _relay) = spawn_delayed_ns_relay(Duration::from_millis(80), registers.clone(), ns_sent);
        let slot = Arc::new(Mutex::new(if other_in_slot { (777_u64, true) } else { (0_u64, false) }));
        let wanted = Arc::new(std::sync::atomic::AtomicBool::new(!mark_unwanted));
        let slots = DialSlots::new();
        let (res_tx, res_rx) = mpsc::channel();
        assert_eq!(
            slots.launch(
                Channel::Lan,
                DialRequest { url: url.clone(), jwt: None, endpoint: None, mode },
                Duration::from_secs(5),
                move |attempt| {
                    let s_a = slot.clone();
                    let w_a = wanted.clone();
                    let att = attempt.clone();
                    let admit = Arc::new(move || {
                        dial_slot::attempt_admitted(
                            || *s_a.lock().unwrap(),
                            att.request().mode,
                            att.id(),
                            || w_a.load(Ordering::SeqCst),
                            || att.is_current() && w_a.load(Ordering::SeqCst),
                        )
                    });
                    socket::dial(config(&attempt.request().url, tag), Some(admit))
                        .map_err(|e| e.to_string())
                },
                move |landing, outcome| {
                    let sock = outcome.expect("dialed").finish();
                    let _ = landing.settle(false);
                    let _ = res_tx.send(sock);
                },
            ),
            Launch::Started
        );
        let sock = res_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        wait(&format!("{tag}: open rejected and polling thread ended"), || !sock.is_usable());
        assert_eq!(registers.load(Ordering::SeqCst), 0, "{tag}: rejected attempt must never send pc:register");
    }
}

#[test]
fn installed_attempt_survives_redundant_dial_and_token_renewal_in_admit() {
    use std::sync::atomic::AtomicBool;
    let _g = one_at_a_time();

    // Case 1 & 2: queued mode differs (`Replace(0)` vs `OnlyIfEmpty`), or same mode re-launched
    // after `settle`, raising `s.latest` BEFORE delayed `40{sid}` arrives.
    for (label, first_mode, second_mode) in [
        ("lan_replace0_then_queued_only_if_empty", SlotMode::Replace(0), SlotMode::OnlyIfEmpty),
        ("lan_only_if_empty_then_queued_replace0", SlotMode::OnlyIfEmpty, SlotMode::Replace(0)),
    ] {
        let registers = Arc::new(AtomicUsize::new(0));
        let ns_sent = Arc::new(AtomicBool::new(false));
        let (url, _relay) = spawn_delayed_ns_relay(Duration::from_millis(200), registers.clone(), ns_sent.clone());
        let slot: Arc<Mutex<(u64, bool)>> = Arc::new(Mutex::new((0, false)));
        let slots = DialSlots::new();
        let (res_tx, res_rx) = mpsc::channel();
        let (second_done_tx, second_done_rx) = mpsc::channel();

        fn launch_case(
            slots: &Arc<DialSlots>,
            slot: Arc<Mutex<(u64, bool)>>,
            url: &str,
            mode: SlotMode,
            label: &'static str,
            ns_sent: Arc<AtomicBool>,
            res_tx: mpsc::Sender<socket::DesktopSocket>,
            done_tx: mpsc::Sender<()>,
        ) -> Launch {
            let url_s = url.to_string();
            let req = DialRequest { url: url_s, jwt: None, endpoint: None, mode };
            let slots_r = slots.clone();
            let s_l = slot.clone();
            let ns_l = ns_sent.clone();
            slots.launch(
                Channel::Lan,
                req,
                Duration::from_secs(5),
                move |attempt| {
                    if *s_l.lock().unwrap() != (0, false) && mode == SlotMode::OnlyIfEmpty {
                        return Ok(None);
                    }
                    let s_a = s_l.clone();
                    let att = attempt.clone();
                    let admit = Arc::new(move || {
                        dial_slot::attempt_admitted(
                            || *s_a.lock().unwrap(),
                            att.request().mode,
                            att.id(),
                            || true,
                            || att.is_current(),
                        )
                    });
                    socket::dial(config(&attempt.request().url, label), Some(admit))
                        .map(Some)
                        .map_err(|e| e.to_string())
                },
                move |landing, outcome| {
                    let aid = landing.attempt().id();
                    match outcome {
                        Ok(Some(dialed)) => {
                            assert!(!ns_l.load(Ordering::SeqCst), "{label}: must install before 40{{sid}}");
                            *slot.lock().unwrap() = (aid, true);
                            let sock = dialed.finish();
                            if let Some(next_req) = landing.settle(true) {
                                let _ = launch_case(
                                    &slots_r,
                                    slot.clone(),
                                    &next_req.url,
                                    next_req.mode,
                                    label,
                                    ns_l,
                                    res_tx.clone(),
                                    done_tx.clone(),
                                );
                            }
                            let _ = res_tx.send(sock);
                        }
                        Ok(None) => {
                            let _ = landing.settle(true);
                            let _ = done_tx.send(());
                        }
                        Err(e) => panic!("{label}: unexpected err {e:?}"),
                    }
                },
            )
        }

        assert_eq!(
            launch_case(&slots, slot.clone(), &url, first_mode, label, ns_sent.clone(), res_tx.clone(), second_done_tx.clone()),
            Launch::Started
        );
        assert_eq!(
            launch_case(&slots, slot.clone(), &url, second_mode, label, ns_sent, res_tx, second_done_tx),
            Launch::Queued
        );
        let sock = res_rx.recv_timeout(Duration::from_secs(5)).expect("first installed");
        if second_mode == SlotMode::OnlyIfEmpty {
            second_done_rx.recv_timeout(Duration::from_secs(5)).expect("redundant second settled");
        }
        wait(&format!("{label}: first attempt still sends pc:register"), || {
            registers.load(Ordering::SeqCst) >= 1
        });
        assert!(sock.is_usable(), "{label}: installed session must survive redundant dial raising latest");
    }

    // Case 3: Cloud same-account token renewal (`jwt_1 -> jwt_2`, exact token mismatch + raised latest)
    // stays admitted once installed; Case 4: account switch / offline after install refuses open.
    for (label, matches_account_and_online, expect_registered) in [
        ("cloud_same_account_token_renewal", true, true),
        ("cloud_account_switched_after_install", false, false),
    ] {
        let registers = Arc::new(AtomicUsize::new(0));
        let ns_sent = Arc::new(AtomicBool::new(false));
        let (url, _relay) = spawn_delayed_ns_relay(Duration::from_millis(200), registers.clone(), ns_sent.clone());
        let slot: Arc<Mutex<(u64, bool)>> = Arc::new(Mutex::new((0, false)));
        let exact_token_ok = Arc::new(AtomicBool::new(true));
        let account_wanted = Arc::new(AtomicBool::new(true));
        let slots = DialSlots::new();
        let (tx, rx) = mpsc::channel();
        let s_d = slot.clone();
        let tok_d = exact_token_ok.clone();
        let acc_d = account_wanted.clone();
        assert_eq!(
            slots.launch(
                Channel::Cloud,
                DialRequest { url: url.clone(), jwt: Some("jwt-1".into()), endpoint: Some(url.clone()), mode: SlotMode::OnlyIfEmpty },
                Duration::from_secs(5),
                move |attempt| {
                    let s_a = s_d.clone();
                    let tok_a = tok_d.clone();
                    let acc_a = acc_d.clone();
                    let att = attempt.clone();
                    let admit = Arc::new(move || {
                        dial_slot::attempt_admitted(
                            || *s_a.lock().unwrap(),
                            att.request().mode,
                            att.id(),
                            || acc_a.load(Ordering::SeqCst),
                            || att.is_current() && tok_a.load(Ordering::SeqCst),
                        )
                    });
                    socket::dial(config(&attempt.request().url, label), Some(admit))
                        .map_err(|e| e.to_string())
                },
                move |landing, out| {
                    let aid = landing.attempt().id();
                    assert!(!ns_sent.load(Ordering::SeqCst));
                    *slot.lock().unwrap() = (aid, true);
                    let sock = out.expect("dialed").finish();
                    let _ = landing.settle(true);
                    let _ = tx.send(sock);
                },
            ),
            Launch::Started
        );
        let sock = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        // Token renewed (exact jwt changed -> exact_token_ok = false) & redundant dial bumps `latest`.
        exact_token_ok.store(false, Ordering::SeqCst);
        account_wanted.store(matches_account_and_online, Ordering::SeqCst);
        let _ = slots.launch(
            Channel::Cloud,
            DialRequest { url, jwt: Some("jwt-2".into()), endpoint: None, mode: SlotMode::OnlyIfEmpty },
            Duration::from_secs(5),
            |_| Ok(()),
            |l, _| { let _ = l.settle(false); },
        );
        if expect_registered {
            wait(&format!("{label}: renewed same-account session sends pc:register"), || {
                registers.load(Ordering::SeqCst) >= 1
            });
            assert!(sock.is_usable());
        } else {
            wait(&format!("{label}: switched-account session closes on wire_open"), || !sock.is_usable());
            assert_eq!(registers.load(Ordering::SeqCst), 0);
        }
    }
}

#[test]
fn r6_a3_closing_session_presence_never_mutates_admission_owner() {
    use flowmic_desktop_lib::socket::admission::Admission;
    let _g = one_at_a_time();

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (joined_tx, joined_rx) = mpsc::channel::<()>();
    let (sent_tx, sent_rx) = mpsc::channel::<()>();
    let (stop_tx, stop_rx) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        let _ = listener.set_nonblocking(true);
        let mut sent = false;
        while stop_rx.try_recv().is_err() {
            if let Ok((stream, _)) = listener.accept() {
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let Ok(mut ws) = tungstenite::accept(stream) else {
                    continue;
                };
                let _ = ws.get_mut().set_read_timeout(Some(Duration::from_millis(30)));
                let _ = ws.send(Message::text(
                    r#"0{"sid":"stub","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}"#,
                ));
                while stop_rx.try_recv().is_err() {
                    if !sent && joined_rx.try_recv().is_ok() {
                        let _ = ws.send(Message::text(r#"42["pc:mobile-joined",{"mobile_id":"mob-ghost"}]"#));
                        let _ = ws.send(Message::text(r#"42["pc:mobile-left",{"mobile_id":"mob-live"}]"#));
                        let _ = sent_tx.send(());
                        sent = true;
                    }
                    match ws.read() {
                        Ok(Message::Text(txt)) => {
                            if txt.starts_with("40") {
                                let _ = ws.send(Message::text(r#"40{"sid":"stub-ns"}"#));
                            } else if txt.contains("pc:register") {
                                let rest = txt.strip_prefix("42").unwrap_or("");
                                let id = rest.find('[').map_or("", |i| &rest[..i]);
                                let _ = ws.send(Message::text(format!(
                                    r#"43{id}[{{"token":"t","pc_id":"pc","room_uuid":"r"}}]"#
                                )));
                            }
                        }
                        Ok(Message::Close(_)) => break,
                        Ok(_) => {}
                        Err(tungstenite::Error::Io(ref e))
                            if matches!(
                                e.kind(),
                                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                            ) => {}
                        Err(_) => break,
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    });

    let adm = Arc::new(Admission::new(Channel::Lan));
    let mut cfg = config(&url, "r6-a3-presence");
    cfg.channel = Channel::Cloud;
    cfg.admission = Some(adm.clone());
    let sock = socket::connect(cfg).expect("connect stub");
    wait("session registered", || sock.is_registered());

    // Simulate `clear_slot_locked(..., drop_owner = true)` while `sock` has NOT finished disconnecting yet
    // (`drop_off_main` still draining in background): begin_closing + clear Cloud owner!
    sock.begin_closing();
    adm.clear_channel(Channel::Cloud, true);
    adm.sync_slots([(None, false), (None, false)]);
    assert_eq!(adm.owner(), None);

    // Server delivers `pc:mobile-joined` + `pc:mobile-left` on the closing socket before disconnect finishes.
    let _ = joined_tx.send(());
    sent_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    std::thread::sleep(Duration::from_millis(120));

    assert_eq!(
        adm.owner(),
        None,
        "R6-A Finding 3: closing Cloud session's pc:mobile-joined must NOT re-acquire Admission.owner"
    );
    let _ = stop_tx.send(());
}
