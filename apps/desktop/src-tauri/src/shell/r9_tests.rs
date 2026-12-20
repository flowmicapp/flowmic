use std::sync::{mpsc, Arc};
use std::time::Duration;

use crate::shell::{Sessions, SocketState};
use crate::socket::dial_slot::SlotMode;
use crate::socket::{self, Channel};

use super::super::{
    clear_slot_locked, clear_slots_in_sessions, install_in_slot_state,
    install_in_slot_state_checked_with_hook, install_in_slot_state_with_slot_hook,
    unwanted_reason_with, InstallOutcome,
};
use super::{test_socket_config, StubAckRelay};

#[test]
fn r9_install_never_drops_slot_socket_while_socket_state_locked() {
    let r1 = StubAckRelay::start("[]");
    let r2 = StubAckRelay::start("[]");
    let sessions = Arc::new(SocketState::new(Sessions::new(Channel::Lan)));
    let adm = sessions.lock().unwrap().admission.clone();
    let installer_tid = std::thread::current().id();
    // Serialize the test's own `try_lock()` probes across concurrent off-thread drops so one probe's
    // transient guard never makes the sibling thread report `WouldBlock`.
    let probe_lock = Arc::new(std::sync::Mutex::new(()));
    let (tx, rx) = mpsc::channel::<(&'static str, bool, std::thread::ThreadId)>();

    let d1 = socket::dial(test_socket_config(&r1.url, Channel::Cloud, adm.clone()), None).unwrap();
    r1.wait_acks(1);
    let mut s1 = d1.finish();
    s1.set_on_disconnect(Arc::new({
        let sessions = sessions.clone();
        let probe_lock = probe_lock.clone();
        let tx = tx.clone();
        move || {
            let _probe = probe_lock.lock().unwrap();
            let locked = sessions.try_lock().is_err();
            let _ = tx.send(("old", locked, std::thread::current().id()));
        }
    }));
    assert!(install_in_slot_state(&sessions, Channel::Cloud, s1, 1, None, None, SlotMode::OnlyIfEmpty));

    let d2 = socket::dial(test_socket_config(&r2.url, Channel::Cloud, adm), None).unwrap();
    r2.wait_acks(1);
    let mut s2 = d2.finish();
    s2.set_on_disconnect(Arc::new({
        let sessions = sessions.clone();
        let probe_lock = probe_lock.clone();
        let tx = tx.clone();
        move || {
            let _probe = probe_lock.lock().unwrap();
            let locked = sessions.try_lock().is_err();
            let _ = tx.send(("new-dead", locked, std::thread::current().id()));
        }
    }));

    // Replace resident tag 1 with s2, and force s2 dead during install so BOTH old and new leave the slot.
    let accepted = install_in_slot_state_with_slot_hook(
        &sessions,
        Channel::Cloud,
        s2,
        2,
        None,
        None,
        SlotMode::Replace(1),
        |slot| {
            if let Some(s) = slot {
                s.force_transport_lost();
            }
        },
    );
    assert!(!accepted);

    let first = rx.recv_timeout(Duration::from_secs(5)).expect("first socket dropped");
    let second = rx.recv_timeout(Duration::from_secs(5)).expect("second socket dropped");
    for (label, locked, tid) in [first, second] {
        assert!(!locked, "{label} socket must NOT be dropped while SocketState is locked");
        assert_ne!(tid, installer_tid, "{label} socket must drop off installer/main thread");
    }
}

#[test]
fn r9_same_account_token_renewal_during_install_preserves_session_and_owner() {
    use crate::socket::channel::CloudConfig;
    use std::sync::Mutex;

    let key_a1 = "header.eyJzdWIiOiJhIn0.sig1";
    let key_a2 = "header.eyJzdWIiOiJhIn0.sig2";
    let key_b = "header.eyJzdWIiOiJiIn0.sig1";
    let ep_a = "https://relay-a.example/";

    let mut r1 = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let d1 = socket::dial(test_socket_config(&r1.url, Channel::Cloud, adm.clone()), None).unwrap();
    r1.wait_acks(1);
    assert!(install_in_slot_state(
        &sessions,
        Channel::Cloud,
        d1.finish(),
        1,
        Some(key_a1.into()),
        Some(ep_a.into()),
        SlotMode::OnlyIfEmpty
    ));
    r1.push_and_sync(&[r#"42["pc:mobile-joined",{"mobile_id":"mob-A"}]"#.into()]);
    drop(clear_slot_locked(&mut sessions.lock().unwrap(), Channel::Cloud, false, true));
    assert_eq!(adm.owner().map(|o| o.mobile_id), Some("mob-A".into()));

    let mut cfg = CloudConfig::default();
    cfg.set_key(key_a1, "HTTPS://Relay-A.Example");
    let live_cfg = Arc::new(Mutex::new(cfg));

    let r2 = StubAckRelay::start_without_roster();
    let d2 = socket::dial(test_socket_config(&r2.url, Channel::Cloud, adm.clone()), None).unwrap();
    r2.wait_acks(1);

    let cfg_read = live_cfg.clone();
    let cfg_renew = live_cfg.clone();
    let outcome = install_in_slot_state_checked_with_hook(
        &sessions,
        Channel::Cloud,
        d2.finish(),
        2,
        Some(key_a1.into()),
        Some(ep_a.into()),
        SlotMode::OnlyIfEmpty,
        move || {
            let snap = cfg_read.lock().unwrap().clone();
            unwanted_reason_with(false, || snap, Channel::Cloud, Some(key_a1), Some(ep_a))
        },
        move |_| {
            // Same-account token renewal arrives between install_in_admission and post_unwanted.
            cfg_renew.lock().unwrap().set_key(key_a2, "https://relay-a.example/");
        },
    );
    assert_eq!(
        outcome,
        InstallOutcome::Installed,
        "same-account token renewal must NOT reject installing session"
    );
    assert!(sessions.lock().unwrap().cloud.is_some());
    assert_eq!(
        adm.owner().map(|o| o.mobile_id),
        Some("mob-A".into()),
        "same-account token renewal mid-install must preserve OWNER_GRACE"
    );

    // Control: switching to a different account or changing endpoint still rejects cleanly.
    let mut cfg_b = CloudConfig::default();
    cfg_b.set_key(key_b, ep_a);
    assert!(unwanted_reason_with(false, || cfg_b.clone(), Channel::Cloud, Some(key_a1), Some(ep_a)).is_some());
    let mut cfg_ep = CloudConfig::default();
    cfg_ep.set_key(key_a2, "https://relay-b.example");
    assert!(unwanted_reason_with(false, || cfg_ep.clone(), Channel::Cloud, Some(key_a1), Some(ep_a)).is_some());
}

#[test]
fn r9_dead_during_install_clears_only_own_owner_and_preserves_prior_grace() {
    use crate::socket::Verdict;

    let key_a = "header.eyJzdWIiOiJhIn0.sig";
    let key_b = "header.eyJzdWIiOiJiIn0.sig";
    let ep_a = "https://a.example";
    let ep_b = "https://b.example";

    // Path A: prior mob-A from S1 -> transient rebuild -> S2 arrives with [] + mob-B, then dies mid-install.
    // Owner made by rejected S2 (mob-B) MUST be cleared immediately.
    let mut r1 = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let d1 = socket::dial(test_socket_config(&r1.url, Channel::Cloud, adm.clone()), None).unwrap();
    r1.wait_acks(1);
    assert!(install_in_slot_state(
        &sessions,
        Channel::Cloud,
        d1.finish(),
        1,
        Some(key_a.into()),
        Some(ep_a.into()),
        SlotMode::OnlyIfEmpty
    ));
    r1.push_and_sync(&[r#"42["pc:mobile-joined",{"mobile_id":"mob-A"}]"#.into()]);
    assert_eq!(adm.owner().map(|o| o.mobile_id), Some("mob-A".into()));
    drop(clear_slot_locked(&mut sessions.lock().unwrap(), Channel::Cloud, false, true));

    let mut r2 = StubAckRelay::start("[]");
    let d2 = socket::dial(test_socket_config(&r2.url, Channel::Cloud, adm.clone()), None).unwrap();
    r2.wait_acks(1);
    r2.push_and_sync(&[r#"42["pc:mobile-joined",{"mobile_id":"mob-B"}]"#.into()]);
    let accepted2 = install_in_slot_state_with_slot_hook(
        &sessions,
        Channel::Cloud,
        d2.finish(),
        2,
        Some(key_a.into()),
        Some(ep_a.into()),
        SlotMode::OnlyIfEmpty,
        |slot| {
            if let Some(s) = slot {
                s.force_transport_lost();
            }
        },
    );
    assert!(!accepted2);
    assert_eq!(
        adm.owner(),
        None,
        "Path A: owner created by rejected S2 (mob-B) must be cleared on mid-install death"
    );
    assert_eq!(adm.join(Channel::Lan, "mob-lan"), Verdict::Granted);
    adm.clear_channel(Channel::Lan, true);

    // Path B: Account A mob-A over transient gap -> Account B S_B with mob-B dies mid-install.
    // Rejected S_B's mob-B MUST be cleared and cloud_owner_id MUST NOT become Account B.
    let mut r_a = StubAckRelay::start("[]");
    let sessions_b = SocketState::new(Sessions::new(Channel::Lan));
    let adm_b = sessions_b.lock().unwrap().admission.clone();
    let d_a = socket::dial(test_socket_config(&r_a.url, Channel::Cloud, adm_b.clone()), None).unwrap();
    r_a.wait_acks(1);
    assert!(install_in_slot_state(
        &sessions_b,
        Channel::Cloud,
        d_a.finish(),
        10,
        Some(key_a.into()),
        Some(ep_a.into()),
        SlotMode::OnlyIfEmpty
    ));
    r_a.push_and_sync(&[r#"42["pc:mobile-joined",{"mobile_id":"mob-A"}]"#.into()]);
    drop(clear_slot_locked(&mut sessions_b.lock().unwrap(), Channel::Cloud, false, true));

    let mut r_b = StubAckRelay::start("[]");
    let d_b = socket::dial(test_socket_config(&r_b.url, Channel::Cloud, adm_b.clone()), None).unwrap();
    r_b.wait_acks(1);
    r_b.push_and_sync(&[r#"42["pc:mobile-joined",{"mobile_id":"mob-B"}]"#.into()]);
    let accepted_b = install_in_slot_state_with_slot_hook(
        &sessions_b,
        Channel::Cloud,
        d_b.finish(),
        11,
        Some(key_b.into()),
        Some(ep_b.into()),
        SlotMode::OnlyIfEmpty,
        |slot| {
            if let Some(s) = slot {
                s.force_transport_lost();
            }
        },
    );
    assert!(!accepted_b);
    assert_eq!(adm_b.owner(), None, "Path B: rejected S_B must not leave mob-B as owner");
    assert_eq!(
        sessions_b.lock().unwrap().cloud_owner_id,
        None,
        "Path B: rejected S_B must not commit Account B into cloud_owner_id"
    );

    // Grace preservation: prior mob-keep exists from S1, S3 has no roster/new join and dies mid-install -> keeps mob-keep!
    let mut r_k1 = StubAckRelay::start("[]");
    let sessions_k = SocketState::new(Sessions::new(Channel::Lan));
    let adm_k = sessions_k.lock().unwrap().admission.clone();
    let d_k1 = socket::dial(test_socket_config(&r_k1.url, Channel::Cloud, adm_k.clone()), None).unwrap();
    r_k1.wait_acks(1);
    assert!(install_in_slot_state(
        &sessions_k,
        Channel::Cloud,
        d_k1.finish(),
        20,
        Some(key_a.into()),
        Some(ep_a.into()),
        SlotMode::OnlyIfEmpty
    ));
    r_k1.push_and_sync(&[r#"42["pc:mobile-joined",{"mobile_id":"mob-keep"}]"#.into()]);
    drop(clear_slot_locked(&mut sessions_k.lock().unwrap(), Channel::Cloud, false, true));

    let r_k3 = StubAckRelay::start_without_roster();
    let d_k3 = socket::dial(test_socket_config(&r_k3.url, Channel::Cloud, adm_k.clone()), None).unwrap();
    r_k3.wait_acks(1);
    let accepted_k3 = install_in_slot_state_with_slot_hook(
        &sessions_k,
        Channel::Cloud,
        d_k3.finish(),
        21,
        Some(key_a.into()),
        Some(ep_a.into()),
        SlotMode::OnlyIfEmpty,
        |slot| {
            if let Some(s) = slot {
                s.force_transport_lost();
            }
        },
    );
    assert!(!accepted_k3);
    assert_eq!(
        adm_k.owner().map(|o| (o.channel, o.mobile_id)),
        Some((Channel::Cloud, "mob-keep".into())),
        "pre-existing owner from prior session must retain its grace across failed rebuild"
    );

    // Same prior mob-keep also confirmed & rejoined on S4 which dies mid-install -> still keeps grace!
    let mut r_k4 = StubAckRelay::start(r#"["mob-keep"]"#);
    let d_k4 = socket::dial(test_socket_config(&r_k4.url, Channel::Cloud, adm_k.clone()), None).unwrap();
    r_k4.wait_acks(1);
    r_k4.push_and_sync(&[r#"42["pc:mobile-joined",{"mobile_id":"mob-keep"}]"#.into()]);
    let accepted_k4 = install_in_slot_state_with_slot_hook(
        &sessions_k,
        Channel::Cloud,
        d_k4.finish(),
        22,
        Some(key_a.into()),
        Some(ep_a.into()),
        SlotMode::OnlyIfEmpty,
        |slot| {
            if let Some(s) = slot {
                s.force_transport_lost();
            }
        },
    );
    assert!(!accepted_k4);
    assert_eq!(
        adm_k.owner().map(|o| (o.channel, o.mobile_id)),
        Some((Channel::Cloud, "mob-keep".into())),
        "rejoin by pre-existing owner during failed rebuild must keep prior grace"
    );
}

#[test]
fn r9_offline_closing_lan_session_refuses_inject_as_not_primary() {
    let mut lan_relay = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let d_lan = socket::dial(test_socket_config(&lan_relay.url, Channel::Lan, adm.clone()), None).unwrap();
    lan_relay.wait_acks(1);
    assert!(install_in_slot_state(&sessions, Channel::Lan, d_lan.finish(), 1, None, None, SlotMode::OnlyIfEmpty));
    lan_relay.push_and_sync(&[r#"42["pc:mobile-joined",{"mobile_id":"mob-lan"}]"#.into()]);
    lan_relay.push_and_sync(&[r#"42["inject:request",{"text":"","source":"stt","request_id":"req-online"}]"#.into()]);
    let res1 = lan_relay.wait_sent_contains("req-online", 1);
    assert!(res1.iter().all(|f| !f.contains("INJECT_NOT_PRIMARY")));

    // Switch manually offline: clear_slots empties both slots and marks closing while async drop hasn't run yet.
    let old_sockets = clear_slots_in_sessions(&mut sessions.lock().unwrap(), &[Channel::Lan, Channel::Cloud], true);
    assert_eq!(old_sockets.len(), 1);
    assert_eq!(adm.primary(), Channel::Lan, "fallback display default remains LAN");

    lan_relay
        .outbound
        .send(r#"42["inject:request",{"text":"should fail","source":"stt","request_id":"req-after-offline"}]"#.into())
        .unwrap();
    let res2 = lan_relay.wait_sent_contains("req-after-offline", 1);
    assert!(
        res2.iter().all(|f| f.contains("INJECT_NOT_PRIMARY") && f.contains("\"ok\":false")),
        "closing LAN session after offline clear must refuse inject:request as INJECT_NOT_PRIMARY: {res2:?}"
    );
    drop(old_sockets);

    // Case 2: uninstalled LAN Dialed while both slots are empty/unusable must also refuse inject:request!
    let r_uninst = StubAckRelay::start("[]");
    let d_uninst = socket::dial(test_socket_config(&r_uninst.url, Channel::Lan, adm.clone()), None).unwrap();
    r_uninst.wait_acks(1);
    r_uninst
        .outbound
        .send(r#"42["inject:request",{"text":"not installed","source":"stt","request_id":"req-uninstalled"}]"#.into())
        .unwrap();
    let res3 = r_uninst.wait_sent_contains("req-uninstalled", 1);
    assert!(
        res3.iter().all(|f| f.contains("INJECT_NOT_PRIMARY") && f.contains("\"ok\":false")),
        "uninstalled LAN Dialed must refuse inject:request while not resident in Admission: {res3:?}"
    );
    drop(d_uninst);
}
