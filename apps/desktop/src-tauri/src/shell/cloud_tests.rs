use super::{
    auth_failure_accepts_key, cloud_slot_matches, normalise_stored_endpoint,
    stale_handshake_clears_slot, RefusalAuthority,
};

fn fake_jwt(payload_json: &str) -> String {
    const TBL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let enc = |raw: &[u8]| -> String {
        let mut out = String::new();
        let mut i = 0;
        while i < raw.len() {
            let b0 = raw[i];
            let b1 = if i + 1 < raw.len() { raw[i + 1] } else { 0 };
            let b2 = if i + 2 < raw.len() { raw[i + 2] } else { 0 };
            out.push(TBL[(b0 >> 2) as usize] as char);
            out.push(TBL[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
            if i + 1 < raw.len() {
                out.push(TBL[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
            }
            if i + 2 < raw.len() {
                out.push(TBL[(b2 & 0x3f) as usize] as char);
            }
            i += 3;
        }
        out
    };
    format!("{}.{}.sig", enc(br#"{"alg":"HS256"}"#), enc(payload_json.as_bytes()))
}

#[test]
fn switching_cloud_account_or_endpoint_drops_existing_session() {
    assert!(
        !cloud_slot_matches(Some("jwt-A"), Some("https://relay.example"), Some("jwt-B"), "https://relay.example"),
        "switching to a different Cloud Key must mismatch the prior account slot"
    );
    assert!(
        !cloud_slot_matches(Some("jwt-A"), Some("https://relay-a.example"), Some("jwt-A"), "https://relay-b.example"),
        "changing the relay endpoint must mismatch the slot pointing at the old endpoint"
    );
    assert!(
        cloud_slot_matches(Some("jwt-A"), Some("https://relay.example"), Some("jwt-A"), "https://relay.example"),
        "re-saving the exact same key and endpoint keeps an existing live session"
    );
    assert!(
        !cloud_slot_matches(None, None, Some("jwt-A"), "https://relay.example"),
        "empty slot has no matching resident session"
    );
}

#[test]
fn renewed_token_same_account_and_normalised_endpoint_keeps_live_session() {
    let old_tok = fake_jwt(r#"{"sub":"user-42","exp":100}"#);
    let renewed_tok = fake_jwt(r#"{"sub":"user-42","exp":999}"#);
    let other_tok = fake_jwt(r#"{"sub":"user-99","exp":999}"#);
    let no_sub_1 = fake_jwt(r#"{"exp":100}"#);
    let no_sub_2 = fake_jwt(r#"{"exp":200}"#);

    assert_eq!(normalise_stored_endpoint(" HTTPS://Relay.Example/ "), "https://relay.example");
    assert!(
        cloud_slot_matches(
            Some(&old_tok),
            Some("https://relay.example/"),
            Some(&renewed_tok),
            "HTTPS://Relay.Example",
        ),
        "renewed token for same account and equivalent endpoint must preserve the live session"
    );
    assert!(
        !cloud_slot_matches(
            Some(&old_tok),
            Some("https://relay.example"),
            Some(&other_tok),
            "https://relay.example",
        ),
        "different account subject must mismatch and drop the old slot"
    );
    assert!(
        !cloud_slot_matches(
            Some(&no_sub_1),
            Some("https://relay.example"),
            Some(&no_sub_2),
            "https://relay.example",
        ),
        "tokens without readable subject claim must be treated as different accounts"
    );
    assert!(
        !cloud_slot_matches(
            Some(&old_tok),
            Some("https://relay-a.example/"),
            Some(&renewed_tok),
            "https://relay-b.example",
        ),
        "different endpoint must drop the old session even for the same account"
    );
}

#[test]
fn stale_auth_refusal_never_clears_or_drops_a_newer_key() {
    assert!(auth_failure_accepts_key(Some("jwt-A"), Some("jwt-A")));
    assert!(!auth_failure_accepts_key(Some("jwt-B"), Some("jwt-A")));
    assert!(!auth_failure_accepts_key(None, Some("jwt-A")));
}

#[test]
fn a8_b8b_normalise_stored_endpoint_preserves_path_case_and_same_account_compares_full_sub() {
    assert_eq!(
        normalise_stored_endpoint(" HTTPS://Corp.Example.com/FlowMic/ "),
        "https://corp.example.com/FlowMic",
        "path component case must be preserved while scheme and host are lowercased"
    );

    let prefix = "a".repeat(64);
    let acct1 = fake_jwt(&format!(r#"{{"sub":"{prefix}-1","exp":100}}"#));
    let acct2 = fake_jwt(&format!(r#"{{"sub":"{prefix}-2","exp":100}}"#));
    assert!(
        !cloud_slot_matches(
            Some(&acct1),
            Some("https://relay.example"),
            Some(&acct2),
            "https://relay.example",
        ),
        "accounts whose sub differs past 64 chars must NOT be treated as the same account"
    );
}

#[test]
fn a5_path_b_endpoint_change_after_same_account_renewal_must_drop_old_slot() {
    let tok_1 = fake_jwt(r#"{"sub":"user-42","exp":100}"#);
    let tok_2 = fake_jwt(r#"{"sub":"user-42","exp":999}"#);
    // Slot still holds S1 dialed at tok_1 @ relay-a; CloudConfig moved to tok_2 @ relay-a,
    // then user switches to tok_1 @ relay-b. Reconciler checks slot's OWN endpoint against relay-b!
    assert!(cloud_slot_matches(
        Some(&tok_1),
        Some("https://relay-a.example"),
        Some(&tok_2),
        "https://relay-a.example",
    ));
    assert!(
        !cloud_slot_matches(
            Some(&tok_1),
            Some("https://relay-a.example"),
            Some(&tok_1),
            "https://relay-b.example",
        ),
        "S1 on relay-a MUST mismatch when stored config switches to relay-b even with same token"
    );
}

#[test]
fn r6_a5_same_account_renewal_clears_refused_handshake_slot() {
    use super::super::channel_session::{
        clear_slot_locked, install_in_sessions, drop_off_main_tests::{test_socket_config, StubAckRelay},
    };
    use super::super::Sessions;
    use super::handle_auth_failure_in;
    use crate::socket::channel::{Channel, CloudConfig};
    use crate::socket::dial_slot::SlotMode;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    };
    use std::time::{Duration, Instant};

    // Keep predicate checks plus real DesktopSocket + handle_auth_failure_in wiring:
    assert!(!auth_failure_accepts_key(Some("jwt-2"), Some("jwt-1")));
    assert!(stale_handshake_clears_slot(RefusalAuthority::IdentityHandshake));
    assert!(!stale_handshake_clears_slot(RefusalAuthority::DevicePageVerb));

    // When `jwt_1 -> jwt_2` renewal leaves S1 (dialed with `jwt_1`) in Cloud slot and S1 receives
    // `auth:expired`, CloudConfig keeps `jwt_2` while S1 is immediately cleared and reconcile runs.
    let relay = StubAckRelay::start("[]");
    let cfg = Arc::new(Mutex::new(CloudConfig::default()));
    cfg.lock().unwrap().set_key("jwt-2", "https://relay.example");
    let sessions = Arc::new(Mutex::new(Sessions::new(Channel::Lan)));
    let reconciles = Arc::new(AtomicUsize::new(0));
    let emits = Arc::new(AtomicUsize::new(0));
    let withdraws = Arc::new(AtomicUsize::new(0));

    let mut sock_cfg = test_socket_config(
        &relay.url,
        Channel::Cloud,
        sessions.lock().unwrap().admission.clone(),
    );
    let (cfg_h, sess_h, rec_h, em_h, wd_h) = (
        cfg.clone(),
        sessions.clone(),
        reconciles.clone(),
        emits.clone(),
        withdraws.clone(),
    );
    sock_cfg.auth_failure = Some(Arc::new(move |code, authority| {
        let code = code.to_string();
        let (cfg_h, sess_h, rec_h, em_h, wd_h) = (
            cfg_h.clone(),
            sess_h.clone(),
            rec_h.clone(),
            em_h.clone(),
            wd_h.clone(),
        );
        std::thread::spawn(move || {
            handle_auth_failure_in(
                (&code, authority, Some("jwt-1"), false),
                |apply| apply(&mut cfg_h.lock().unwrap()),
                || {
                    wd_h.fetch_add(1, Ordering::SeqCst);
                },
                || {
                    let mut g = sess_h.lock().unwrap();
                    let prev = (g.cloud_tag == 1).then(|| clear_slot_locked(&mut g, Channel::Cloud, true, false)).flatten();
                    drop(g);
                    if let Some(p) = prev {
                        std::thread::spawn(move || drop(p));
                    }
                },
                || {
                    rec_h.fetch_add(1, Ordering::SeqCst);
                },
                || {
                    em_h.fetch_add(1, Ordering::SeqCst);
                },
            );
        });
    }));
    let s1 = crate::socket::connect(sock_cfg).unwrap();
    relay.wait_acks(1);
    {
        let mut g = sessions.lock().unwrap();
        let (ok, _) = install_in_sessions(
            &mut g,
            Channel::Cloud,
            s1,
            1,
            Some("jwt-1".into()),
            Some("https://relay.example".into()),
            SlotMode::OnlyIfEmpty,
        );
        assert!(ok);
    }

    // Wait for S1's auth:expired handshake refusal to invoke auth_failure_hook -> handle_auth_failure_in.
    relay.outbound.send(r#"42["auth:expired",{}]"#.into()).unwrap();
    let dl = Instant::now() + Duration::from_secs(10);
    while Instant::now() < dl {
        if sessions.lock().unwrap().cloud.is_none() && reconciles.load(Ordering::SeqCst) >= 1 {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }

    assert!(
        sessions.lock().unwrap().cloud.is_none(),
        "refused S1 (jwt-1) must be cleared from slot immediately even when renewed jwt-2 is stored"
    );
    assert_eq!(cfg.lock().unwrap().jwt.as_deref(), Some("jwt-2"), "renewed jwt-2 must remain intact");
    assert_eq!(withdraws.load(Ordering::SeqCst), 0, "stale key mismatch must not withdraw sessions");
    assert_eq!(reconciles.load(Ordering::SeqCst), 1, "reconcile must run to dial renewed jwt-2");
    assert_eq!(emits.load(Ordering::SeqCst), 0);

    // By contrast, a DevicePageVerb refusal on stale jwt-1 must NOT clear a newer session in the slot,
    // whereas matching active key + IdentityHandshake clears key, withdraws sessions, clears slot, reconciles & emits.
    let relay2 = StubAckRelay::start("[]");
    let s2 = crate::socket::connect(test_socket_config(
        &relay2.url,
        Channel::Cloud,
        sessions.lock().unwrap().admission.clone(),
    ))
    .unwrap();
    relay2.wait_acks(1);
    {
        let mut g = sessions.lock().unwrap();
        let (ok, _) = install_in_sessions(
            &mut g,
            Channel::Cloud,
            s2,
            2,
            Some("jwt-2".into()),
            Some("https://relay.example".into()),
            SlotMode::OnlyIfEmpty,
        );
        assert!(ok);
    }
    handle_auth_failure_in(
        ("AUTH_TOKEN_INVALID", RefusalAuthority::DevicePageVerb, Some("jwt-1"), false),
        |apply| apply(&mut cfg.lock().unwrap()),
        || {
            withdraws.fetch_add(1, Ordering::SeqCst);
        },
        || {
            let mut g = sessions.lock().unwrap();
            let prev = (g.cloud_tag == 2).then(|| clear_slot_locked(&mut g, Channel::Cloud, true, false)).flatten();
            drop(g);
            drop(prev);
        },
        || {
            reconciles.fetch_add(1, Ordering::SeqCst);
        },
        || {
            emits.fetch_add(1, Ordering::SeqCst);
        },
    );
    assert!(sessions.lock().unwrap().cloud.is_some(), "verb refusal on stale key must leave slot intact");

    handle_auth_failure_in(
        ("AUTH_TOKEN_EXPIRED", RefusalAuthority::IdentityHandshake, Some("jwt-2"), false),
        |apply| apply(&mut cfg.lock().unwrap()),
        || {
            withdraws.fetch_add(1, Ordering::SeqCst);
        },
        || {
            let mut g = sessions.lock().unwrap();
            let prev = (g.cloud_tag == 2).then(|| clear_slot_locked(&mut g, Channel::Cloud, true, false)).flatten();
            drop(g);
            drop(prev);
        },
        || {
            reconciles.fetch_add(1, Ordering::SeqCst);
        },
        || {
            emits.fetch_add(1, Ordering::SeqCst);
        },
    );
    assert!(cfg.lock().unwrap().jwt.is_none());
    assert!(sessions.lock().unwrap().cloud.is_none());
    assert_eq!(withdraws.load(Ordering::SeqCst), 1);
    assert_eq!(reconciles.load(Ordering::SeqCst), 2);
    assert_eq!(emits.load(Ordering::SeqCst), 1);
}

#[test]
fn r10_cloud_snapshot_never_blocks_on_slow_disk_save() {
    use super::CloudState;
    use std::sync::{mpsc, Arc};
    use std::time::Duration;

    let state = Arc::new(CloudState::from_path_for_test(std::env::temp_dir().join("r10-cloud-unused.bin")));
    let (in_save_tx, in_save_rx) = mpsc::channel::<()>();
    let (release_tx, release_rx) = mpsc::channel::<()>();

    let state_w = state.clone();
    let writer = std::thread::spawn(move || {
        state_w.update_with(
            |c| c.set_key("jwt-new", "https://relay.example"),
            |_cfg, _path| {
                let _ = in_save_tx.send(());
                let _ = release_rx.recv();
                Ok(())
            },
        )
    });

    in_save_rx.recv_timeout(Duration::from_secs(5)).expect("writer entered save");
    let state_r = state.clone();
    let (snap_tx, snap_rx) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        let _ = snap_tx.send(state_r.snapshot());
    });
    let snap = snap_rx.recv_timeout(Duration::from_secs(5));
    let _ = release_tx.send(());
    writer.join().unwrap();
    let _ = reader.join();

    let snap = snap.expect("CloudState::snapshot must not block on slow disk/DPAPI save");
    assert_eq!(snap.jwt.as_deref(), Some("jwt-new"));
}

#[test]
fn r11_cloud_migrate_endpoint_noop_never_blocks_on_slow_disk_save_and_migrates_legacy() {
    use super::CloudState;
    use std::sync::{mpsc, Arc};
    use std::time::Duration;

    let path = std::env::temp_dir().join(format!(
        "r11-cloud-migrate-{}.bin",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&path);
    let state = Arc::new(CloudState::from_path_for_test(path.clone()));
    let (in_save_tx, in_save_rx) = mpsc::channel::<()>();
    let (release_tx, release_rx) = mpsc::channel::<()>();

    // Store a non-legacy endpoint and hold `self.disk` in a slow DPAPI/disk save.
    let state_w = state.clone();
    let writer = std::thread::spawn(move || {
        state_w.update_with(
            |c| c.set_key("jwt-1", "https://relay.example"),
            |_cfg, _path| {
                let _ = in_save_tx.send(());
                let _ = release_rx.recv();
                Ok(())
            },
        )
    });

    in_save_rx.recv_timeout(Duration::from_secs(5)).expect("writer entered save");
    let state_r = state.clone();
    let (mig_tx, mig_rx) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        let _ = mig_tx.send(state_r.migrate_endpoint(
            "https://relay.example",
            &["https://retired.example".to_string()],
        ));
    });
    let got = mig_rx.recv_timeout(Duration::from_secs(5));
    let _ = release_tx.send(());
    writer.join().unwrap();
    let _ = reader.join();

    let got = got.expect("no-op migrate_endpoint must not block on slow disk/DPAPI save");
    assert!(got.is_none());

    // Now store a legacy endpoint and confirm real migration still updates and persists it,
    // then becomes a non-blocking no-op on subsequent calls.
    state.update_with(|c| c.set_key("jwt-1", "https://retired.example/"), |_c, _p| Ok(()));
    let migrated = state
        .migrate_endpoint(
            "https://relay.example",
            &["https://retired.example".to_string()],
        )
        .expect("legacy endpoint must migrate");
    assert_eq!(migrated.from, "https://retired.example/");
    assert_eq!(migrated.to, "https://relay.example");
    assert_eq!(state.snapshot().endpoint, "https://relay.example");
    assert!(path.exists(), "migration must persist config to disk");
    let _ = std::fs::remove_file(&path);
}

/// NR-377, on a real session: this PC still holds the device token of the account it was signed in
/// to before, and the nearest node only reads. Afterwards the next dial must be allowed, and it
/// must be one that goes to the node that registers.
#[test]
fn a_second_account_is_not_stopped_by_a_node_that_cannot_register() {
    use super::super::channel_session::drop_off_main_tests::{test_socket_config, StubAckRelay};
    use super::super::sidecar_ctl::{plan_cloud_reconcile, registration_due, CloudSlotSnapshot, ReconcileStep};
    use super::handle_auth_failure_in;
    use crate::socket::channel::{Channel, CloudConfig, CloudReadiness};
    use crate::socket::Credentials;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    let run = |token: Option<&str>| {
        let relay = StubAckRelay::start_with_register_error("NODE_IS_REPLICA");
        let adm = super::super::Sessions::new(Channel::Lan).admission.clone();
        let mut sock_cfg = test_socket_config(&relay.url, Channel::Cloud, adm);
        let creds_path = sock_cfg.credentials_path.clone();
        let mut creds = Credentials::fresh("two accounts");
        creds.token = token.map(str::to_string);
        creds.save(&creds_path).unwrap();
        let to_register = registration_due(&creds_path);
        assert_eq!(to_register, token.is_none());
        let cfg = Arc::new(Mutex::new(CloudConfig::default()));
        cfg.lock().unwrap().set_key("jwt-b", "https://relay.example");
        let (told, answers) = std::sync::mpsc::channel();
        let cfg_h = cfg.clone();
        sock_cfg.auth_failure = Some(Arc::new(move |code, authority| {
            let told = told.clone();
            handle_auth_failure_in(
                (code, authority, Some("jwt-b"), to_register),
                |apply| apply(&mut cfg_h.lock().unwrap()),
                || panic!("the account is good"),
                || (),
                || _ = told.send(()),
                || (),
            );
        }));
        let session = crate::socket::connect(sock_cfg).unwrap();
        answers.recv_timeout(Duration::from_secs(20)).expect("the slot is emptied and reconciled");
        drop(session);
        let cfg = cfg.lock().unwrap().clone();
        (cfg, registration_due(&creds_path))
    };

    let (cfg, next_registers) = run(Some("token of the other account"));
    assert!(next_registers, "the foreign token is gone, so the next dial goes to the node that registers");
    assert_eq!(cfg.readiness(0), CloudReadiness::Ready);
    assert_eq!(
        plan_cloud_reconcile(&cfg, 0, false, false, &CloudSlotSnapshot::default()),
        ReconcileStep::EnsureRedial
    );

    // The dial that already went there to register: said on the card as before, no endless dialing.
    let (cfg, _) = run(None);
    assert_eq!(cfg.readiness(0), CloudReadiness::Rejected("NODE_IS_REPLICA".into()));
    assert_eq!(plan_cloud_reconcile(&cfg, 0, false, false, &CloudSlotSnapshot::default()), ReconcileStep::Keep);
}

/// A PC that is stuck today must come back with the update; another refusal stays.
#[test]
fn a_stored_refusal_by_a_node_that_cannot_register_does_not_outlive_a_restart() {
    use crate::socket::channel::CloudConfig;
    let path = std::env::temp_dir().join(format!("nr377-cloud-{}.bin", std::process::id()));
    for (stored, read) in [("NODE_IS_REPLICA", None), ("PCS_LIMIT_EXCEEDED", Some("PCS_LIMIT_EXCEEDED"))] {
        let mut cfg = CloudConfig::default();
        cfg.set_key("jwt-b", "https://relay.example");
        cfg.auth_error = Some(stored.into());
        cfg.save(&path).unwrap();
        let loaded = CloudConfig::load(&path);
        assert_eq!(loaded.auth_error.as_deref(), read);
        assert_eq!(loaded.jwt.as_deref(), Some("jwt-b"));
    }
    let _ = std::fs::remove_file(&path);
}
