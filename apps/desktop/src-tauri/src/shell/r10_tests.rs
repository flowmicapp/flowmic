use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    mpsc, Arc, Mutex,
};
use std::time::{Duration, Instant};

use crate::shell::{Sessions, SocketState};
use crate::socket::channel::CloudConfig;
use crate::socket::dial_slot::SlotMode;
use crate::socket::refusal::RefusalAuthority;
use crate::socket::{self, Channel};

use super::super::{
    install_in_slot_state_checked, install_in_slot_state_checked_with_hook, unwanted_reason_with,
    withdrawn_in, InstallOutcome,
};
use super::{test_socket_config, StubAckRelay};

#[test]
fn r10_b1_same_account_renewal_rejects_uninstalled_and_auth_refused_stale_key_paths() {
    let key_a1 = "header.eyJzdWIiOiJhIn0.sig1";
    let key_a2 = "header.eyJzdWIiOiJhIn0.sig2";
    let ep_a = "https://relay-a.example/";

    // Path B (pre-dial / pre-connect / pre-install): CloudConfig renewed from key_a1 to key_a2
    // for the SAME account while stale key_a1 is not yet installed -> MUST be withdrawn.
    let mut cfg_a2 = CloudConfig::default();
    cfg_a2.set_key(key_a2, ep_a);
    assert!(
        withdrawn_in(&cfg_a2, Channel::Cloud, Some(key_a1), Some(ep_a)),
        "Path B: stale pre-install key_a1 must be withdrawn after same-account renewal to key_a2"
    );
    assert!(
        unwanted_reason_with(false, || cfg_a2.clone(), Channel::Cloud, Some(key_a1), Some(ep_a)).is_some(),
        "Path B: connect_on_main and dial_off_main must reject stale key_a1 before launching/dialing"
    );

    // Path A: dial with key_a1 receives auth:expired before install while user renews to key_a2.
    let relay = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let cfg_state = Arc::new(Mutex::new({
        let mut c = CloudConfig::default();
        c.set_key(key_a1, ep_a);
        c
    }));
    let refusal_fired = Arc::new(AtomicBool::new(false));
    let rf = refusal_fired.clone();

    let mut sock_cfg = test_socket_config(&relay.url, Channel::Cloud, adm);
    sock_cfg.auth_failure = Some(Arc::new(move |code, authority| {
        if code == "auth:expired" && authority == RefusalAuthority::IdentityHandshake {
            rf.store(true, Ordering::SeqCst);
        }
    }));

    let dialed = socket::dial(sock_cfg, None).unwrap();
    relay.wait_acks(1);
    relay.outbound.send(r#"42["auth:expired",{}]"#.into()).unwrap();
    let dl = Instant::now() + Duration::from_secs(10);
    while Instant::now() < dl && !refusal_fired.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(refusal_fired.load(Ordering::SeqCst), "relay auth:expired refusal must reach hook");

    // User renews same account to key_a2 before install() runs on the main thread.
    cfg_state.lock().unwrap().set_key(key_a2, ep_a);

    assert!(
        dialed.is_ended(),
        "Path A: Cloud session refused at identity handshake must be unusable immediately"
    );
    let cfg_r = cfg_state.clone();
    let outcome = install_in_slot_state_checked(
        &sessions,
        Channel::Cloud,
        dialed.finish(),
        1,
        Some(key_a1.into()),
        Some(ep_a.into()),
        SlotMode::OnlyIfEmpty,
        move || {
            let snap = cfg_r.lock().unwrap().clone();
            unwanted_reason_with(false, || snap, Channel::Cloud, Some(key_a1), Some(ep_a))
        },
    );
    assert!(
        matches!(outcome, InstallOutcome::Rejected(_)),
        "Path A: refused stale key_a1 dial must never install over renewed key_a2: got {outcome:?}"
    );
    assert!(sessions.lock().unwrap().cloud.is_none());
}

#[test]
fn r10_b2_rejected_install_never_exposes_primary_during_cloud_state_save() {
    let key_a = "header.eyJzdWIiOiJhIn0.sig1";
    let ep_a = "https://relay-a.example/";

    let mut relay = StubAckRelay::start("[]");
    let sessions = Arc::new(SocketState::new(Sessions::new(Channel::Lan)));
    let adm = sessions.lock().unwrap().admission.clone();

    let dialed = socket::dial(test_socket_config(&relay.url, Channel::Cloud, adm), None).unwrap();
    relay.wait_registered(&dialed);
    relay.push_and_sync(&[r#"42["pc:mobile-joined",{"mobile_id":"mob-a"}]"#.into()]);

    // Simulate CloudState::cfg held across slow DPAPI g.save() after sign-out starts mid-install.
    let calls = Arc::new(AtomicUsize::new(0));
    let signout_started = Arc::new(AtomicBool::new(false));
    let (blocked_tx, blocked_rx) = mpsc::channel::<()>();
    let release_save = Arc::new(Mutex::new(()));
    let save_guard_main = release_save.lock().unwrap();

    let calls_w = calls.clone();
    let signout_w = signout_started.clone();
    let blocked_tx_w = blocked_tx;
    let release_w = release_save.clone();

    let signout_hook = signout_started.clone();
    let sessions_t = sessions.clone();
    let sock = dialed.finish();
    let handle = std::thread::spawn(move || {
        install_in_slot_state_checked_with_hook(
            &sessions_t,
            Channel::Cloud,
            sock,
            1,
            Some(key_a.into()),
            Some(ep_a.into()),
            SlotMode::OnlyIfEmpty,
            move || {
                calls_w.fetch_add(1, Ordering::SeqCst);
                if signout_w.load(Ordering::SeqCst) {
                    let _ = blocked_tx_w.send(());
                    let _g = release_w.lock().unwrap();
                    Some("the key or endpoint it started with is no longer held")
                } else {
                    None
                }
            },
            move |_| {
                // Concurrent sign-out begins holding CloudState::cfg while install proceeds.
                signout_hook.store(true, Ordering::SeqCst);
            },
        )
    });

    // Unmodified code reaches post_unwanted (still_wanted call #2) AFTER putting sock into Admission.
    if blocked_rx.recv_timeout(Duration::from_secs(5)).is_ok() {
        relay
            .outbound
            .send(r#"42["inject:request",{"text":"from-signed-out","source":"stt","request_id":"req-r10-b2"}]"#.into())
            .unwrap();
        let res = relay.wait_sent_contains("inject:result", 1);
        drop(save_guard_main);
        let _ = handle.join().unwrap();
        assert!(
            res[0].contains("INJECT_NOT_PRIMARY"),
            "rejected install must NEVER allow inject:request while still_wanted waits on CloudState::cfg: {res:?}"
        );
    } else {
        drop(save_guard_main);
        let _ = handle.join().unwrap();
    }
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "still_wanted() must only run BEFORE install_in_admission, never after exposing sock in Admission"
    );

    // Part B: concurrent withdraw_cloud_sessions() + slow DPAPI g.save() starting mid-install
    // (after still_wanted() pre-check passed) must immediately close PrimaryGate and roll back slot/owner.
    let mut relay2 = StubAckRelay::start("[]");
    let sessions2 = Arc::new(SocketState::new(Sessions::new(Channel::Lan)));
    let adm2 = sessions2.lock().unwrap().admission.clone();
    let gens = crate::socket::session_gen::SessionGenerations::new();
    let mut sock_cfg2 = test_socket_config(&relay2.url, Channel::Cloud, adm2.clone());
    sock_cfg2.generations = Some(gens.clone());
    let d2 = socket::dial(sock_cfg2, None).unwrap();
    relay2.wait_registered(&d2);
    relay2.push_and_sync(&[r#"42["pc:mobile-joined",{"mobile_id":"mob-b"}]"#.into()]);

    let gens_hook = gens.clone();
    let (hook_entered_tx, hook_entered_rx) = mpsc::channel::<()>();
    let release_save2 = Arc::new(Mutex::new(()));
    let save2_guard = release_save2.lock().unwrap();
    let release_hook2 = release_save2.clone();
    let sessions2_t = sessions2.clone();
    let s2 = d2.finish();
    let handle2 = std::thread::spawn(move || {
        install_in_slot_state_checked_with_hook(
            &sessions2_t,
            Channel::Cloud,
            s2,
            1,
            Some(key_a.into()),
            Some(ep_a.into()),
            SlotMode::OnlyIfEmpty,
            || None,
            move |_| {
                gens_hook.withdraw(Channel::Cloud);
                let _ = hook_entered_tx.send(());
                let _g = release_hook2.lock().unwrap();
            },
        )
    });

    hook_entered_rx.recv_timeout(Duration::from_secs(5)).expect("install reached mid-install point");
    relay2
        .outbound
        .send(r#"42["inject:request",{"text":"withdrawn","source":"stt","request_id":"req-r10-wd"}]"#.into())
        .unwrap();
    let res2 = relay2.wait_sent_contains("inject:result", 1);
    drop(save2_guard);
    let outcome2 = handle2.join().unwrap();
    assert!(matches!(outcome2, InstallOutcome::Rejected(_)));
    assert!(
        res2[0].contains("INJECT_NOT_PRIMARY"),
        "withdrawn session mid-install must immediately refuse inject:request: {res2:?}"
    );
    assert!(sessions2.lock().unwrap().cloud.is_none());
    assert_eq!(adm2.owner(), None);
}

#[test]
fn r11_non_account_handshake_refusal_before_install_marks_dialed_ended_and_uninstalled() {
    let key_a1 = "header.eyJzdWIiOiJhIn0.sig1";
    let key_a2 = "header.eyJzdWIiOiJhIn0.sig2";
    let ep_a = "https://relay-a.example/";

    for code in ["PCS_LIMIT_EXCEEDED", "NODE_IS_REPLICA"] {
        let relay = StubAckRelay::start_with_register_error(code);
        let sessions = SocketState::new(Sessions::new(Channel::Lan));
        let adm = sessions.lock().unwrap().admission.clone();
        let cfg_state = Arc::new(Mutex::new({
            let mut c = CloudConfig::default();
            c.set_key(key_a1, ep_a);
            c
        }));
        let refusal_fired = Arc::new(AtomicBool::new(false));
        let rf = refusal_fired.clone();
        let mut sock_cfg = test_socket_config(&relay.url, Channel::Cloud, adm);
        sock_cfg.auth_failure = Some(Arc::new(move |got, authority| {
            if got == code && authority == RefusalAuthority::IdentityHandshake {
                rf.store(true, Ordering::SeqCst);
            }
        }));

        let dialed = socket::dial(sock_cfg, None).unwrap();
        let dl = Instant::now() + Duration::from_secs(10);
        while Instant::now() < dl && !refusal_fired.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(refusal_fired.load(Ordering::SeqCst), "relay {code} refusal must reach hook");

        assert!(
            dialed.is_ended(),
            "Cloud session refused with {code} at IdentityHandshake must be unusable immediately"
        );
        // Simulate same-account background renewal right as install runs (Sequence B in RV-DN-3-r10-neon).
        let cfg_r = cfg_state.clone();
        let outcome = install_in_slot_state_checked(
            &sessions,
            Channel::Cloud,
            dialed.finish(),
            1,
            Some(key_a1.into()),
            Some(ep_a.into()),
            SlotMode::OnlyIfEmpty,
            move || {
                let mut g = cfg_r.lock().unwrap();
                g.set_key(key_a2, ep_a);
                None
            },
        );
        assert!(
            matches!(outcome, InstallOutcome::Rejected(_)),
            "pre-install refused session ({code}) must never install: got {outcome:?}"
        );
        assert!(sessions.lock().unwrap().cloud.is_none());
    }
}
