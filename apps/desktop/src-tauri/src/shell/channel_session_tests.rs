use super::*;
use std::sync::mpsc;

struct DropProbe {
    tx: mpsc::Sender<(std::thread::ThreadId, Option<String>)>,
}

impl Drop for DropProbe {
    fn drop(&mut self) {
        let cur = std::thread::current();
        let _ = self.tx.send((cur.id(), cur.name().map(str::to_string)));
    }
}

#[test]
fn drop_off_main_drops_on_named_thread_and_falls_back_on_spawn_error() {
    let caller = std::thread::current().id();
    let (tx, rx) = mpsc::channel();
    drop_off_main("socket-drop", DropProbe { tx });
    let (drop_tid, drop_name) = rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("drop thread ran");
    assert_ne!(drop_tid, caller, "Drop must run off caller thread");
    assert_eq!(drop_name.as_deref(), Some("flowmic-socket-drop"));

    // When thread creation fails, the closure (and value) must still drop inline.
    let (tx2, rx2) = mpsc::channel();
    drop_off_main_with("socket-drop", DropProbe { tx: tx2 }, |_name, _job| {
        Err(std::io::Error::other("simulated spawn failure"))
    });
    let (fallback_tid, _) = rx2
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("fallback drop must still run when thread cannot start");
    assert_eq!(fallback_tid, caller);
}

fn live_facts(mobiles: usize, recording: bool) -> socket::ChannelFacts {
    socket::ChannelFacts {
        usable: true,
        connected: true,
        registered: true,
        has_token: true,
        room_uuid: Some("room-1".into()),
        mobiles,
        presence_epoch: 1,
        join_epoch: 1,
        recording,
    }
}

#[test]
fn primary_cloud_drop_while_lan_usable_immediately_promotes_lan_across_ui_and_tray() {
    use crate::ui_i18n::UiLocale;

    // A1 / B5: both LAN and Cloud connected; Cloud becomes primary via roster or phone join.
    let adm = socket::Admission::new(Channel::Lan);
    adm.observe_roster(Channel::Cloud, &["mob-1".to_string()]);
    let lan = live_facts(0, false);
    let cloud = live_facts(1, true);
    let mut pub_ui = UiPublisher::new(UiLocale::En);

    let batch1 = pub_ui.plan(
        &[lan.clone(), cloud],
        adm.primary_for([lan.usable, true]),
        false,
        UiLocale::En,
    );
    assert_eq!(batch1.connections[0], (Channel::Cloud, true, true));
    assert_eq!(batch1.tray_state, Some("recording"));

    // Cloud stops holding a usable session -> Admission forgets roster immediately AND
    // usable LAN takes primary even on transient rebuild (`drop_owner = false`)!
    adm.clear_channel(Channel::Cloud, false);
    let empty = socket::ChannelFacts::disconnected();
    let batch2 = pub_ui.plan(
        &[lan.clone(), empty.clone()],
        adm.primary_for([lan.usable, empty.usable]),
        false,
        UiLocale::En,
    );
    // Primary channel (Lan, primary=true) is queued first; Cloud updates to disconnected.
    assert_eq!(batch2.connections, vec![(Channel::Lan, true, true), (Channel::Cloud, false, false)]);
    assert_eq!(
        batch2.tray_state,
        Some("connected-idle"),
        "tray must leave Cloud recording and reflect live LAN idle immediately"
    );
}

#[test]
fn failed_lan_dial_enters_redial_loop_when_slot_is_empty() {
    use super::super::sidecar_ctl::{plan_lan_reconcile, ReconcileStep};
    let healthy = crate::sidecar::Phase::Healthy { endpoint: "http://127.0.0.1:41879".into() };
    assert_eq!(plan_lan_reconcile(&healthy, false, false, false, false, false), ReconcileStep::EnsureRedial);
    assert_eq!(plan_lan_reconcile(&healthy, false, true, false, false, false), ReconcileStep::Keep);
    assert_eq!(plan_lan_reconcile(&healthy, false, false, true, true, false), ReconcileStep::Keep);
}

#[test]
fn stale_dial_dropped_while_online_enters_redial_loop_when_slot_empty() {
    use super::super::sidecar_ctl::{plan_cloud_reconcile, CloudSlotSnapshot, ReconcileStep};
    let mut cfg = chan::CloudConfig::default();
    cfg.set_key("jwt-B", "https://relay.example");
    let empty = CloudSlotSnapshot::default();
    assert_eq!(plan_cloud_reconcile(&cfg, 100, false, false, &empty), ReconcileStep::EnsureRedial);
    assert_eq!(plan_cloud_reconcile(&cfg, 100, true, false, &empty), ReconcileStep::Keep);
    assert_eq!(plan_cloud_reconcile(&cfg, 100, false, true, &empty), ReconcileStep::Keep);
    assert_eq!(
        plan_cloud_reconcile(&cfg, 100, false, false, &CloudSlotSnapshot { present: true, usable: true, jwt: Some("jwt-B".into()), endpoint: Some("https://relay.example".into()), owns_capsule: false }),
        ReconcileStep::Keep
    );
}

#[test]
fn empty_slot_dial_never_evicts_usable_session_that_arrived_meanwhile() {
    // Racing empty-slot dial (ensure_dialed / connect_cloud / redial): even if a healthy
    // session S2 (tag=2) arrived between has_usable_socket and launch/install:
    // (1) failing dial must NOT pass S2's tag to clear_socket_if_tag;
    assert_eq!(fail_clear_tag(SlotMode::OnlyIfEmpty), 0);
    // (2) late-succeeding dial must NOT evict S2 on install;
    assert!(!should_install_in_slot(SlotMode::OnlyIfEmpty, 2, true));
    // (3) empty or dead/unusable slot CAN be filled;
    assert!(should_install_in_slot(SlotMode::OnlyIfEmpty, 0, false));
    assert!(should_install_in_slot(SlotMode::OnlyIfEmpty, 2, false));

    // Only a caller that intentionally replaces a prior session (sidecar bring-up)
    // targets that specific tag and ignores unrelated newer sessions.
    assert_eq!(fail_clear_tag(SlotMode::Replace(1)), 1);
    assert!(should_install_in_slot(SlotMode::Replace(1), 1, true));
    assert!(!should_install_in_slot(SlotMode::Replace(1), 2, true));
    assert!(should_install_in_slot(SlotMode::Replace(1), 0, false));

    // A1/R6: `dial_off_main` admit routes through `dial_slot::attempt_admitted`, which lets an
    // already-installed own attempt stay admitted by slot + wantedness without `is_current()`/exact jwt.
    let dial_body = prod_fn_body("dial_off_main");
    assert!(
        dial_body.contains("dial_slot::attempt_admitted(")
            && dial_body.contains("installed_attempt_wanted(&app, &attempt)"),
        "dial_off_main admit must go through dial_slot::attempt_admitted with installed_attempt_wanted"
    );
    assert!(slot_mode_accepts_attempt(SlotMode::OnlyIfEmpty, 5, 5, true));
    assert!(slot_mode_accepts_attempt(SlotMode::Replace(0), 5, 5, true));
    assert!(slot_mode_accepts_attempt(SlotMode::Replace(4), 5, 5, true));
    assert!(!slot_mode_accepts_attempt(SlotMode::OnlyIfEmpty, 5, 6, true));
    assert!(!slot_mode_accepts_attempt(SlotMode::Replace(0), 5, 6, true));
    assert!(!slot_mode_accepts_attempt(SlotMode::Replace(4), 5, 6, true));
}

#[test]
fn publisher_is_silent_on_boot_preserves_fact_order_and_never_emits_unused_cloud_primary() {
    use crate::ui_i18n::{text, Msg, UiLocale};

    let empty = socket::ChannelFacts::disconnected();
    let mut pub_ui = UiPublisher::new(UiLocale::En);

    // Cold boot: clearing empty slots emits nothing.
    let boot = pub_ui.plan(&[empty.clone(), empty.clone()], Channel::Lan, false, UiLocale::En);
    assert_eq!(boot, PublishPlan::default());

    // B8d: LAN connects as primary, Cloud never used; when LAN drops, ONLY Lan (primary: true)
    // is emitted (no Cloud primary:true flip that would wipe capsule recent strip!).
    let lan = live_facts(1, false);
    let p1 = pub_ui.plan(&[lan, empty.clone()], Channel::Lan, false, UiLocale::En);
    assert_eq!(p1.connections, vec![(Channel::Lan, true, true)]);
    let p2 = pub_ui.plan(&[empty.clone(), empty.clone()], Channel::Lan, false, UiLocale::En);
    assert_eq!(p2.connections, vec![(Channel::Lan, true, false)]);
    assert_eq!(p2.tray_state, Some("disconnected"));

    // Repeating with unchanged state emits nothing.
    assert_eq!(
        pub_ui.plan(&[empty.clone(), empty.clone()], Channel::Lan, false, UiLocale::En),
        PublishPlan::default()
    );

    // A3 / B2 & A4 / B1: Cloud connects, then Cloud clears while LAN concurrently installs:
    // publishing today's truth emits Cloud(disconnected, primary=false) and Lan(connected, primary=true),
    // and any late re-publish of the same truth emits nothing instead of clobbering LAN.
    let cloud = live_facts(1, false);
    let _ = pub_ui.plan(&[empty.clone(), cloud], Channel::Cloud, false, UiLocale::En);
    let lan2 = live_facts(0, false);
    let cross = pub_ui.plan(&[lan2.clone(), empty.clone()], Channel::Lan, false, UiLocale::En);
    assert_eq!(cross.connections, vec![(Channel::Lan, true, true), (Channel::Cloud, false, false)]);
    assert_eq!(
        pub_ui.plan(&[lan2, empty.clone()], Channel::Lan, false, UiLocale::En),
        PublishPlan::default()
    );

    // Manual offline updates tray to Offline tooltip; locale change re-emits localized tray.
    let _ = pub_ui.plan(&[empty.clone(), empty.clone()], Channel::Lan, false, UiLocale::En);
    let off = pub_ui.plan(&[empty.clone(), empty.clone()], Channel::Lan, true, UiLocale::En);
    assert_eq!(off.tray_tooltip.as_deref(), Some(text(UiLocale::En, Msg::TrayTooltipOffline)));
    let loc = pub_ui.plan(&[empty.clone(), empty], Channel::Lan, true, UiLocale::ZhCn);
    assert_eq!(loc.tray_tooltip.as_deref(), Some(text(UiLocale::ZhCn, Msg::TrayTooltipOffline)));
    assert!(loc.connections.is_empty());
}

pub(super) fn prod_fn_body(name: &str) -> &'static str {
    let src = include_str!("channel_session.rs");
    let prod = src.split("mod drop_off_main_tests").next().unwrap_or(src);
    let sig = format!("fn {name}(");
    let start = prod.find(&sig).expect("function exists in channel_session.rs");
    let end = prod[start..].find("\n}\n").map(|i| start + i + 2).unwrap_or(prod.len());
    &prod[start..end]
}

#[test]
fn b4_a6_waiter_woken_only_after_dial_slot_settled_and_relaunched() {
    let settle_body = prod_fn_body("settle_and_notify");
    let s_pos = settle_body.find("landing.settle(").expect("landing.settle in settle_and_notify");
    let r_pos = settle_body.find("relaunch_fn(").expect("relaunch_fn in settle_and_notify");
    let n_pos = settle_body.find("note_outcome(").expect("note_outcome in settle_and_notify");
    assert!(
        s_pos < r_pos && r_pos < n_pos,
        "settle_and_notify must settle slot and relaunch BEFORE note_outcome"
    );

    for fn_name in ["land", "install"] {
        let body = prod_fn_body(fn_name);
        let err_or_ok = if fn_name == "land" {
            // In `land`, the `posted.is_err()` branch is the ONLY exception before `Err` arm settles;
            // every exit in `Err` (and every exit in `install`) must settle & relaunch BEFORE `note_outcome`.
            body.split("Err(fail) =>").nth(1).expect("Err(fail) arm in land")
        } else {
            body
        };
        assert!(
            !err_or_ok.contains("note_outcome(channel);\n")
                || err_or_ok.find("landing.settle(").is_none_or(|s| {
                    let note = err_or_ok.find("note_outcome(").unwrap();
                    s < note
                }),
            "{fn_name}: note_outcome called BEFORE landing.settle — wakes wait_outcome while Slot::in_flight is still busy!"
        );
        // Must have NO `note_outcome` before the final `relaunch(...)`.
        if let Some(rel) = err_or_ok.rfind("relaunch(") {
            let before_rel = &err_or_ok[..rel];
            assert!(
                !before_rel.contains("note_outcome("),
                "{fn_name}: note_outcome appeared BEFORE relaunch — wait_outcome can race settle->relaunch or stall 1 s!"
            );
        }
    }
}

#[test]
fn b7_a7_replaced_session_marked_closing_before_relay_announce_and_relaunch_keeps_mode() {
    let dial_body = prod_fn_body("dial_off_main");
    let wire_call = dial_body.find("socket::dial(").expect("socket::dial call in dial_off_main");
    let prep_call = dial_body.find("prepare_slot_before_dial(").expect(
        "dial_off_main must pre-check slot_accepts_install and mark any replaced session closing BEFORE socket::dial"
    );
    assert!(
        prep_call < wire_call,
        "replaced session MUST be marked closing before socket::dial can announce to the relay"
    );

    let relaunch_body = prod_fn_body("relaunch");
    assert!(
        !relaunch_body.contains("SlotMode::OnlyIfEmpty"),
        "relaunch must preserve the queued DialRequest's SlotMode instead of downgrading Replace to OnlyIfEmpty"
    );
}

#[test]
fn settle_and_notify_resolves_wait_outcome_without_poll_stall_and_preserves_replace_mode() {
    use std::time::{Duration, Instant};
    let _g = crate::socket::redial::registry_test_guard();

    // 1. Hardened B4 check: launch FIRST so `is_busy()` is true while `wait_outcome` parks on Condvar;
    //    `relaunch` sleeps 80 ms so if `note_outcome` fires BEFORE `landing.settle` / `relaunch`,
    //    `wait_outcome` wakes while `s.in_flight` is still occupied (`Pending`) and stalls ~1000 ms!
    let slots = crate::socket::dial_slot::DialSlots::new();
    let gen = crate::socket::redial::outcome_gen(Channel::Lan);
    let (start_tx, start_rx) = mpsc::channel::<()>();
    let (rel_tx, rel_rx) = mpsc::channel::<()>();
    let slots_w = slots.clone();
    let req = crate::socket::dial_slot::DialRequest {
        url: "http://127.0.0.1:9".into(),
        jwt: None,
        endpoint: None,
        mode: SlotMode::OnlyIfEmpty,
    };
    let (done_tx, done_rx) = mpsc::channel();
    let slots_r = slots.clone();
    assert_eq!(
        slots.launch(
            Channel::Lan,
            req.clone(),
            Duration::from_secs(5),
            move |_| {
                let _ = start_tx.send(());
                let _ = rel_rx.recv();
                Err::<(), String>("refused".into())
            },
            move |landing, _| {
                settle_and_notify(landing, false, Channel::Lan, |_| {
                    assert!(
                        !slots_r.is_busy(Channel::Lan),
                        "slot must be settled before relaunch_fn or note_outcome runs"
                    );
                    assert_eq!(
                        crate::socket::redial::outcome_gen(Channel::Lan),
                        gen,
                        "note_outcome must NOT fire before landing.settle and relaunch_fn finish"
                    );
                    std::thread::sleep(Duration::from_millis(80));
                });
                let _ = done_tx.send(());
            },
        ),
        Launch::Started
    );
    start_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let seen_pending = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen_p2 = seen_pending.clone();
    let wait_thread = std::thread::spawn(move || {
        let t0 = Instant::now();
        let res = crate::socket::redial::wait_outcome(
            Channel::Lan,
            gen,
            Duration::from_secs(10),
            Duration::from_secs(6),
            move || {
                if slots_w.is_busy(Channel::Lan) {
                    seen_p2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    crate::socket::redial::WaitVerdict::Pending
                } else {
                    crate::socket::redial::WaitVerdict::Failed
                }
            },
        );
        (res, t0.elapsed())
    });
    while seen_pending.load(std::sync::atomic::Ordering::SeqCst) == 0 {
        std::thread::sleep(Duration::from_millis(5));
    }
    let _ = rel_tx.send(());
    done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let (ok, elapsed) = wait_thread.join().unwrap();
    assert!(!ok);
    assert!(
        elapsed < Duration::from_secs(5),
        "wait_outcome stalled {elapsed:?} instead of waking immediately after settle!"
    );
    assert_eq!(
        seen_pending.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "wait_outcome must not wake while Slot::in_flight is still busy"
    );

    // 2. Runtime proof of B7 queued Replace preservation: an `OnlyIfEmpty` attempt skipped because
    //    slot was occupied still hands back a queued `Replace(tag)` request (`next.is_some()`).
    let (rel_tx, rel_rx) = mpsc::channel::<()>();
    let (got_next_tx, got_next_rx) = mpsc::channel();
    assert_eq!(
        slots.launch(
            Channel::Lan,
            req,
            Duration::from_secs(5),
            move |_| {
                let _ = rel_rx.recv();
                Ok(())
            },
            move |landing, _| {
                let next = landing.settle(true);
                let _ = got_next_tx.send(next);
            },
        ),
        Launch::Started
    );
    let replace_req = crate::socket::dial_slot::DialRequest {
        url: "http://127.0.0.1:9".into(),
        jwt: None,
        endpoint: None,
        mode: SlotMode::Replace(42),
    };
    assert_eq!(
        slots.launch(
            Channel::Lan,
            replace_req.clone(),
            Duration::from_secs(5),
            |_| Ok(()),
            |l, _| {
                let _ = l.settle(false);
            },
        ),
        Launch::Queued
    );
    let _ = rel_tx.send(());
    let next = got_next_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(next, Some(replace_req), "queued Replace request must not be dropped as equal to OnlyIfEmpty");
}

#[path = "stub_ack_relay.rs"]
mod stub_ack_relay;
pub(in crate::shell) use stub_ack_relay::{test_socket_config, StubAckRelay};

#[test]
fn b1_installing_session_preserves_own_roster_across_ack_orders_and_late_clear() {
    use std::time::{Duration, Instant};

    let relay = StubAckRelay::start(r#"["mob-1"]"#);
    let mut sessions = super::super::Sessions::new(Channel::Lan);
    let adm = sessions.admission.clone();

    // Order A (B1 failure sequence): dial -> handshake ack arrives BEFORE install -> install into empty slot.
    // Uninstalled Dialed MUST NOT pollute Admission until installed; once installed, its ack roster applies!
    let dialed = socket::dial(test_socket_config(&relay.url, Channel::Cloud, adm.clone()), None).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline && !dialed.has_roster_fact() {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(dialed.has_roster_fact(), "precondition: ack roster arrived before install");
    assert_eq!(adm.primary_for([true, true]), Channel::Lan, "uninstalled Dialed must not affect Admission");
    let sock1 = dialed.finish();
    let sid1 = sock1.session_id();
    let (ok, prev) = install_in_sessions(&mut sessions, Channel::Cloud, sock1, 10, None, None, SlotMode::OnlyIfEmpty);
    assert!(ok && prev.is_empty());
    assert_eq!(
        adm.primary_for([true, true]),
        Channel::Cloud,
        "installing Cloud session MUST NOT erase the roster recorded by its own handshake"
    );

    // Order B (Replace dead/evicted old session after NEW session's ack arrived, plus dropping old).
    let (old_sid, new_sid) = {
        sessions.cloud.as_ref().unwrap().begin_closing();
        let dialed2 = socket::dial(test_socket_config(&relay.url, Channel::Cloud, adm.clone()), None).unwrap();
        let sock2 = dialed2.finish();
        let s2 = sock2.session_id();
        let dl2 = Instant::now() + Duration::from_secs(10);
        while Instant::now() < dl2 && !(sock2.is_registered() && sock2.has_roster_fact()) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(sock2.is_registered() && sock2.has_roster_fact());
        let (ok2, prev2) = install_in_sessions(&mut sessions, Channel::Cloud, sock2, 11, None, None, SlotMode::OnlyIfEmpty);
        assert!(ok2 && !prev2.is_empty());
        drop(prev2);
        (sid1, s2)
    };
    assert_ne!(old_sid, new_sid);
    assert_eq!(
        adm.primary_for([true, true]),
        Channel::Cloud,
        "replacing dead session S1 must preserve S2's already-recorded Cloud roster"
    );
    // Actual removal of S2 clears it cleanly.
    let old2 = clear_slot_locked(&mut sessions, Channel::Cloud, false, false);
    assert!(old2.is_some());
    drop(old2);
    assert_eq!(adm.primary_for([true, true]), Channel::Lan);

    // Order C: install FIRST into empty slot, THEN handshake ack arrives with connectedMobiles.
    let relay_after = StubAckRelay::start(r#"["mob-after"]"#);
    let sock3 = socket::connect(test_socket_config(&relay_after.url, Channel::Cloud, adm.clone())).unwrap();
    let (ok3, prev3) = install_in_sessions(&mut sessions, Channel::Cloud, sock3, 12, None, None, SlotMode::OnlyIfEmpty);
    assert!(ok3 && prev3.is_empty());
    let dl3 = Instant::now() + Duration::from_secs(5);
    while Instant::now() < dl3 && adm.primary_for([true, true]) != Channel::Cloud {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(adm.primary_for([true, true]), Channel::Cloud);
}

#[test]
fn b1_step8_primary_gate_agrees_with_published_primary_when_peer_unusable() {
    let relay = StubAckRelay::start("[]");
    let mut sessions = super::super::Sessions::new(Channel::Lan);
    let adm = sessions.admission.clone();

    let sock = socket::connect(test_socket_config(&relay.url, Channel::Cloud, adm.clone())).unwrap();
    let (ok, _) = install_in_sessions(&mut sessions, Channel::Cloud, sock, 20, None, None, SlotMode::OnlyIfEmpty);
    assert!(ok);
    assert_eq!(adm.primary_for([false, true]), Channel::Cloud);
    assert_eq!(sessions.admission.primary(), Channel::Cloud);
    assert!(
        adm.is_primary(Channel::Cloud),
        "PrimaryGate/Admission::is_primary must match primary_for([false, true]) when LAN slot has no usable session"
    );
}

#[test]
fn a2_b2_uninstalled_rejected_session_never_leaks_roster_and_signout_promotes_lan() {
    use std::time::{Duration, Instant};

    // Part A: Cloud Dialed acks with ["mob-A"] BEFORE install, then is rejected (unwanted/dropped).
    let relay_a = StubAckRelay::start(r#"["mob-A"]"#);
    let mut sessions = super::super::Sessions::new(Channel::Lan);
    let adm = sessions.admission.clone();

    let dialed_a = socket::dial(test_socket_config(&relay_a.url, Channel::Cloud, adm.clone()), None).unwrap();
    let dl = Instant::now() + Duration::from_secs(5);
    while Instant::now() < dl && !dialed_a.has_roster_fact() {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(dialed_a.has_roster_fact(), "handshake ack roster recorded on dialed_a");
    dialed_a.begin_closing();
    drop(dialed_a);

    assert_eq!(
        adm.primary_for([false, false]),
        Channel::Lan,
        "A2/B2 Part A: rejected uninstalled Cloud Dialed must NEVER leak inferred_channel=Cloud"
    );

    // Part A continued: now install live LAN ([]) + empty Cloud Account B ([]) -> LAN stays primary!
    let relay_empty = StubAckRelay::start("[]");
    let sock_lan = socket::connect(test_socket_config(&relay_empty.url, Channel::Lan, adm.clone())).unwrap();
    assert!(install_in_sessions(&mut sessions, Channel::Lan, sock_lan, 1, None, None, SlotMode::OnlyIfEmpty).0);
    let sock_b = socket::connect(test_socket_config(&relay_empty.url, Channel::Cloud, adm.clone())).unwrap();
    assert!(install_in_sessions(&mut sessions, Channel::Cloud, sock_b, 2, None, None, SlotMode::OnlyIfEmpty).0);
    assert_eq!(
        adm.primary_for([true, true]),
        Channel::Lan,
        "A2/B2 Part A: empty Cloud Account B must not steal primary from LAN via leaked roster"
    );
    assert!(adm.is_primary(Channel::Lan));

    // Part B: Sign out while Cloud held a live session with ["mob-A"] and LAN holds [] -> LAN becomes primary & accepts inject!
    let sock_a_live = socket::connect(test_socket_config(&relay_a.url, Channel::Cloud, adm.clone())).unwrap();
    let dl2 = Instant::now() + Duration::from_secs(10);
    while Instant::now() < dl2 && !sock_a_live.is_registered() {
        std::thread::sleep(Duration::from_millis(10));
    }
    let old_b = install_in_sessions(&mut sessions, Channel::Cloud, sock_a_live, 3, None, None, SlotMode::Replace(2)).1;
    drop(old_b);
    assert_eq!(adm.primary(), Channel::Cloud);

    // Sign out Cloud -> LAN must immediately be primary and `is_primary` / inject gate accepts LAN!
    let dropped = clear_slot_locked(&mut sessions, Channel::Cloud, true, false);
    drop(dropped);
    assert_eq!(adm.primary(), Channel::Lan, "A2/B2 Part B: after Cloud sign-out with LAN connected, LAN must be primary");
    assert!(
        adm.is_primary(Channel::Lan),
        "A2/B2 Part B: LAN inject gate must accept requests immediately after Cloud sign-out"
    );
}

#[test]
fn r8_stub_relay_survives_delayed_ws_handshake_and_slow_accept() {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::{Duration, Instant};

    let relay = StubAckRelay::start(r#"["mob-1"]"#);
    let addr = relay.url.strip_prefix("http://").unwrap();

    // Simulate a slow client / Windows scheduling stall between TCP connect and WebSocket HTTP upgrade (> 30 ms).
    let raw = TcpStream::connect(addr).unwrap();
    std::thread::sleep(Duration::from_millis(80));
    drop(raw);

    // Stub relay thread must still be alive and accept the next dial (not dead on tungstenite::accept unwrap).
    let adm = std::sync::Arc::new(socket::Admission::new(Channel::Lan));
    let dialed = socket::dial(test_socket_config(&relay.url, Channel::Cloud, adm), None)
        .expect("stub relay must survive slow/aborted handshake and still serve socket::dial");
    let sock = dialed.finish();
    let dl = Instant::now() + Duration::from_secs(5);
    while Instant::now() < dl && !sock.is_registered() {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(sock.is_registered());

    // Also verify a valid client whose HTTP upgrade arrives 80ms after connect still succeeds cleanly.
    let mut delayed_ws = TcpStream::connect(addr).unwrap();
    let _ = delayed_ws.set_read_timeout(Some(Duration::from_secs(5)));
    std::thread::sleep(Duration::from_millis(80));
    let req = format!(
        "GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\n\
         Host: {addr}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         Sec-WebSocket-Version: 13\r\n\r\n"
    );
    delayed_ws.write_all(req.as_bytes()).unwrap();
    let mut buf = [0u8; 256];
    let n = delayed_ws.read(&mut buf).expect("delayed HTTP upgrade should get 101 Switching Protocols");
    let reply = String::from_utf8_lossy(&buf[..n]);
    assert!(reply.contains("101 Switching Protocols"), "unexpected WS upgrade reply: {reply}");
}

#[path = "r7_presence_tests.rs"]
mod r7_presence_tests;

#[path = "r8_presence_tests.rs"]
mod r8_presence_tests;

#[path = "r9_tests.rs"]
mod r9_tests;

#[path = "r10_tests.rs"]
mod r10_tests;

#[cfg(windows)]
#[path = "delivery_queue_tests.rs"]
mod delivery_queue_tests;
