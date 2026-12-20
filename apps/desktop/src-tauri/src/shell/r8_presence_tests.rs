use crate::shell::{Sessions, SocketState};
use crate::socket::dial_slot::SlotMode;
use crate::socket::dialed::set_deny_busy_on_caller_thread;
use crate::socket::{self, Channel};

use super::super::{
    clear_slot_locked, install_in_slot_state, install_in_slot_state_with_slot_hook,
};
use super::{test_socket_config, StubAckRelay};

fn join_frame(mobile_id: &str) -> String {
    format!(r#"42["pc:mobile-joined",{{"mobile_id":"{mobile_id}"}}]"#)
}

fn left_frame(mobile_id: &str) -> String {
    format!(r#"42["pc:mobile-left",{{"mobile_id":"{mobile_id}"}}]"#)
}

fn inject_frame(req_id: &str) -> String {
    format!(r#"42["inject:request",{{"text":"","source":"stt","request_id":"{req_id}"}}]"#)
}

#[test]
fn r8_b2_multi_phone_pre_install_join_and_partial_leave() {
    // A: LAN owns capsule; Cloud gets two distinct pre-install joiners -> BOTH receive busy.
    let mut lan_relay = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let d_lan = socket::dial(test_socket_config(&lan_relay.url, Channel::Lan, adm.clone()), None).unwrap();
    lan_relay.wait_acks(1);
    assert!(install_in_slot_state(&sessions, Channel::Lan, d_lan.finish(), 1, None, None, SlotMode::OnlyIfEmpty));
    lan_relay.push_and_sync(&[join_frame("mob-lan")]);

    let mut cloud_relay = StubAckRelay::start("[]");
    let d_cloud = socket::dial(test_socket_config(&cloud_relay.url, Channel::Cloud, adm.clone()), None).unwrap();
    cloud_relay.wait_acks(1);
    cloud_relay.push_and_sync(&[join_frame("mob-1"), join_frame("mob-2")]);
    assert!(install_in_slot_state(&sessions, Channel::Cloud, d_cloud.finish(), 2, None, None, SlotMode::OnlyIfEmpty));
    assert_eq!(adm.owner().map(|o| (o.channel, o.mobile_id)), Some((Channel::Lan, "mob-lan".into())));
    let busy = cloud_relay.wait_sent_contains("pc:release-mobile", 2);
    assert!(
        busy.iter().any(|f| f.contains("mob-1")) && busy.iter().any(|f| f.contains("mob-2")),
        "both pre-install phones must receive busy refusal: {busy:?}"
    );

    // B: Capsule free; Cloud gets mob-c1 then mob-c2 before install -> mob-c1 owns, mob-c2 refused.
    let mut sessions_b = SocketState::new(Sessions::new(Channel::Lan));
    let adm_b = sessions_b.lock().unwrap().admission.clone();
    let mut r_b = StubAckRelay::start("[]");
    let d_b = socket::dial(test_socket_config(&r_b.url, Channel::Cloud, adm_b.clone()), None).unwrap();
    r_b.wait_acks(1);
    r_b.push_and_sync(&[join_frame("mob-c1"), join_frame("mob-c2")]);
    assert!(install_in_slot_state(&mut sessions_b, Channel::Cloud, d_b.finish(), 1, None, None, SlotMode::OnlyIfEmpty));
    assert_eq!(
        adm_b.owner().map(|o| (o.channel, o.mobile_id)),
        Some((Channel::Cloud, "mob-c1".into())),
        "first pre-install phone must own the capsule"
    );
    let busy_b = r_b.wait_sent_contains("pc:release-mobile", 1);
    assert_eq!(busy_b.len(), 1);
    assert!(busy_b[0].contains("mob-c2"), "second pre-install phone must be told busy: {busy_b:?}");

    // C: Capsule free; mob-keep joins, mob-tmp joins & leaves before install -> mob-keep still owns & injects.
    let sessions_c = SocketState::new(Sessions::new(Channel::Lan));
    let adm_c = sessions_c.lock().unwrap().admission.clone();
    let mut r_c = StubAckRelay::start("[]");
    let d_c = socket::dial(test_socket_config(&r_c.url, Channel::Cloud, adm_c.clone()), None).unwrap();
    r_c.wait_acks(1);
    r_c.push_and_sync(&[join_frame("mob-keep"), join_frame("mob-tmp"), left_frame("mob-tmp")]);
    assert!(install_in_slot_state(&sessions_c, Channel::Cloud, d_c.finish(), 1, None, None, SlotMode::OnlyIfEmpty));
    assert_eq!(
        adm_c.owner().map(|o| (o.channel, o.mobile_id)),
        Some((Channel::Cloud, "mob-keep".into())),
        "remaining joiner must claim capsule when later joiner leaves pre-install"
    );
    r_c.push_and_sync(&[inject_frame("req-keep")]);
    let inj = r_c.wait_sent_contains("inject:result", 1);
    assert!(inj.iter().all(|f| !f.contains("INJECT_NOT_PRIMARY")));
}

#[test]
fn r8_a4_busy_release_never_runs_on_installer_thread() {
    let mut r_lan = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let d_lan = socket::dial(test_socket_config(&r_lan.url, Channel::Lan, adm.clone()), None).unwrap();
    r_lan.wait_acks(1);
    assert!(install_in_slot_state(&sessions, Channel::Lan, d_lan.finish(), 1, None, None, SlotMode::OnlyIfEmpty));
    r_lan.push_and_sync(&[join_frame("mob-holder")]);

    let mut r_cloud = StubAckRelay::start("[]");
    let d_cloud = socket::dial(test_socket_config(&r_cloud.url, Channel::Cloud, adm.clone()), None).unwrap();
    r_cloud.wait_acks(1);
    r_cloud.push_and_sync(&[join_frame("mob-busy")]);

    struct GuardReset;
    impl Drop for GuardReset {
        fn drop(&mut self) {
            set_deny_busy_on_caller_thread(false);
        }
    }
    set_deny_busy_on_caller_thread(true);
    let _reset = GuardReset;
    assert!(install_in_slot_state(&sessions, Channel::Cloud, d_cloud.finish(), 2, None, None, SlotMode::OnlyIfEmpty));
    let busy = r_cloud.wait_sent_contains("pc:release-mobile", 1);
    assert!(busy[0].contains("mob-busy"));
}

#[test]
fn r8_a5_empty_ack_after_join_then_leave_releases_departed_owner() {
    let mut r1 = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let d1 = socket::dial(test_socket_config(&r1.url, Channel::Cloud, adm.clone()), None).unwrap();
    r1.wait_acks(1);
    assert!(install_in_slot_state(&sessions, Channel::Cloud, d1.finish(), 1, None, None, SlotMode::OnlyIfEmpty));
    r1.push_and_sync(&[join_frame("mob-A")]);
    assert_eq!(adm.owner().map(|o| o.mobile_id), Some("mob-A".into()));

    // Transient rebuild clears Cloud with drop_owner = false; owner stays mob-A until roster disproves it.
    drop(clear_slot_locked(&mut sessions.lock().unwrap(), Channel::Cloud, false, true));

    // Reconnect opens, waits for delayed empty ack; meanwhile mob-B joins and leaves -> room is empty.
    let mut r2 = StubAckRelay::start_delayed_empty_ack();
    let d2 = socket::dial(test_socket_config(&r2.url, Channel::Cloud, adm.clone()), None).unwrap();
    r2.wait_handshake_seen();
    r2.push_and_sync(&[join_frame("mob-B"), left_frame("mob-B")]);
    r2.release_ack();
    r2.wait_acks(1);
    r2.push_and_sync(&[]);

    assert!(install_in_slot_state(&sessions, Channel::Cloud, d2.finish(), 2, None, None, SlotMode::OnlyIfEmpty));
    assert_eq!(
        adm.owner(),
        None,
        "empty ack after transient join+leave must confirm empty room and evict departed mob-A"
    );
}

#[test]
fn r8_session_dying_after_install_slot_never_leaks_owner() {
    let mut r = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let d = socket::dial(test_socket_config(&r.url, Channel::Cloud, adm.clone()), None).unwrap();
    r.wait_acks(1);
    r.push_and_sync(&[join_frame("mob-mid-die")]);

    let accepted = install_in_slot_state_with_slot_hook(
        &sessions,
        Channel::Cloud,
        d.finish(),
        1,
        None,
        None,
        SlotMode::OnlyIfEmpty,
        |slot| {
            if let Some(s) = slot {
                s.force_transport_lost();
            }
        },
    );
    assert!(!accepted, "session dying during install must be rejected");
    assert!(sessions.lock().unwrap().cloud.is_none());
    assert_eq!(adm.owner(), None, "session dying after install_slot must not leak an owner");
}

#[test]
fn r8_pre_ack_departed_without_connected_mobiles_releases_owner_on_install() {
    let mut r1 = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let d1 = socket::dial(test_socket_config(&r1.url, Channel::Cloud, adm.clone()), None).unwrap();
    r1.wait_acks(1);
    assert!(install_in_slot_state(&sessions, Channel::Cloud, d1.finish(), 1, None, None, SlotMode::OnlyIfEmpty));
    r1.push_and_sync(&[join_frame("mob-A")]);
    assert_eq!(adm.owner().map(|o| o.mobile_id), Some("mob-A".into()));

    drop(clear_slot_locked(&mut sessions.lock().unwrap(), Channel::Cloud, false, true));

    // Old relay omits `connectedMobiles` from ack; mob-A departs before install -> snap.departed releases it.
    let mut r2 = StubAckRelay::start_without_roster();
    let d2 = socket::dial(test_socket_config(&r2.url, Channel::Cloud, adm.clone()), None).unwrap();
    r2.wait_acks(1);
    r2.push_and_sync(&[left_frame("mob-A")]);
    assert!(!d2.has_roster_fact(), "ack without connectedMobiles must leave roster_confirmed false");
    let s2 = d2.finish();
    assert!(install_in_slot_state(&sessions, Channel::Cloud, s2, 2, None, None, SlotMode::OnlyIfEmpty));
    assert_eq!(adm.owner(), None, "pre-ack departure must release owner even without connectedMobiles");
}

#[test]
fn r8_closing_resident_session_neither_records_nor_counts() {
    let r1 = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let d1 = socket::dial(test_socket_config(&r1.url, Channel::Cloud, adm.clone()), None).unwrap();
    r1.wait_acks(1);
    assert!(install_in_slot_state(&sessions, Channel::Cloud, d1.finish(), 1, None, None, SlotMode::OnlyIfEmpty));

    // Mark the resident slot session closing while keeping it in slot_sessions/usable.
    {
        let g = sessions.lock().unwrap();
        g.cloud.as_ref().unwrap().begin_closing();
    }
    // Note: the first frame processed after begin_closing() triggers wire_any -> end_polling_thread_if_over,
    // so wait for is_polling_ended() to guarantee the PC_MOBILE_JOINED handler ran completely.
    r1.outbound.send(join_frame("mob-ghost")).unwrap();
    let dl = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while std::time::Instant::now() < dl && !sessions.lock().unwrap().cloud.as_ref().unwrap().is_polling_ended() {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert!(sessions.lock().unwrap().cloud.as_ref().unwrap().is_polling_ended());
    assert_eq!(
        sessions.lock().unwrap().cloud.as_ref().unwrap().connected_mobiles(),
        0,
        "closing resident session must not record incoming join"
    );
    assert_eq!(adm.owner(), None, "closing resident session must not claim capsule owner");

    // Also cover pc:mobile-left while resident and marked closing.
    let mut r2 = StubAckRelay::start("[]");
    let sessions2 = SocketState::new(Sessions::new(Channel::Lan));
    let adm2 = sessions2.lock().unwrap().admission.clone();
    let d2 = socket::dial(test_socket_config(&r2.url, Channel::Cloud, adm2.clone()), None).unwrap();
    r2.wait_acks(1);
    assert!(install_in_slot_state(&sessions2, Channel::Cloud, d2.finish(), 2, None, None, SlotMode::OnlyIfEmpty));
    r2.push_and_sync(&[join_frame("mob-keep")]);
    assert_eq!(adm2.owner().map(|o| o.mobile_id), Some("mob-keep".into()));

    sessions2.lock().unwrap().cloud.as_ref().unwrap().begin_closing();
    r2.outbound.send(left_frame("mob-keep")).unwrap();
    let dl2 = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while std::time::Instant::now() < dl2 && !sessions2.lock().unwrap().cloud.as_ref().unwrap().is_polling_ended() {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert!(sessions2.lock().unwrap().cloud.as_ref().unwrap().is_polling_ended());
    assert_eq!(sessions2.lock().unwrap().cloud.as_ref().unwrap().connected_mobiles(), 1);
    assert_eq!(adm2.owner().map(|o| o.mobile_id), Some("mob-keep".into()));
}

#[test]
fn r8_a4_busy_release_send_all_with_barrier_returns_immediately() {
    use std::sync::{Arc, Barrier, Mutex};
    use crate::socket::dialed::BusyRelease;

    let entered = Arc::new(Barrier::new(2));
    let release = Arc::new(Barrier::new(2));
    let caller_tid = std::thread::current().id();
    let recorded = Arc::new(Mutex::new(Vec::<(usize, std::thread::ThreadId, Option<String>)>::new()));

    let entered_w = entered.clone();
    let release_w = release.clone();
    let rec_w = recorded.clone();
    BusyRelease::send_all_with(
        vec![1usize, 2usize],
        |name, job| std::thread::Builder::new().name(name).spawn(job).map(|_| ()),
        move |item| {
            if item == 1 {
                entered_w.wait();
                release_w.wait();
            }
            let cur = std::thread::current();
            rec_w.lock().unwrap().push((item, cur.id(), cur.name().map(str::to_string)));
        },
    );

    // Caller returned before worker unblocked at `release` barrier.
    entered.wait();
    assert!(recorded.lock().unwrap().is_empty());
    release.wait();

    let dl = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < dl && recorded.lock().unwrap().len() < 2 {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let items = recorded.lock().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].0, 1);
    assert_eq!(items[1].0, 2);
    assert_ne!(items[0].1, caller_tid);
    assert_eq!(items[0].2.as_deref(), Some("flowmic-busy-release"));
}
