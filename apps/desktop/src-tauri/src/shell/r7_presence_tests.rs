use std::time::{Duration, Instant};

use crate::socket::dial_slot::SlotMode;
use crate::socket::{self, Channel, Verdict};

use crate::shell::{Sessions, SocketState};

use super::{test_socket_config, StubAckRelay};
use super::super::{
    clear_slot_locked, install_in_slot_state, install_in_slot_state_checked,
    install_in_slot_state_with_hook, should_drop_owner_on_take, InstallOutcome,
};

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
fn r7_presence_join_leave_and_inject_both_orders_around_install() {
    for before_install in [true, false] {
        // 1) join while capsule is free -> owns capsule, injects accepted (not INJECT_NOT_PRIMARY).
        let mut cloud_relay = StubAckRelay::start("[]");
        let sessions = SocketState::new(Sessions::new(Channel::Lan));
        let adm = sessions.lock().unwrap().admission.clone();

        let dialed = socket::dial(test_socket_config(&cloud_relay.url, Channel::Cloud, adm.clone()), None).unwrap();
        cloud_relay.wait_acks(1);

        if before_install {
            cloud_relay.push_and_sync(&[join_frame("mob-cloud")]);
            assert_eq!(adm.owner(), None, "uninstalled session must not claim capsule yet");
            let sock = dialed.finish();
            assert!(install_in_slot_state(&sessions, Channel::Cloud, sock, 1, None, None, SlotMode::OnlyIfEmpty));
        } else {
            let sock = dialed.finish();
            assert!(install_in_slot_state(&sessions, Channel::Cloud, sock, 1, None, None, SlotMode::OnlyIfEmpty));
            cloud_relay.push_and_sync(&[join_frame("mob-cloud")]);
        }

        assert_eq!(
            adm.owner().map(|o| (o.channel, o.mobile_id)),
            Some((Channel::Cloud, "mob-cloud".into())),
            "after install join must grant capsule (before_install={before_install})"
        );
        assert_eq!(adm.primary(), Channel::Cloud);
        cloud_relay.push_and_sync(&[inject_frame("req-free")]);
        let res = cloud_relay.wait_sent_contains("inject:result", 1);
        assert!(
            res.iter().all(|r| !r.contains("INJECT_NOT_PRIMARY")),
            "primary cloud channel must accept inject: {res:?}"
        );

        // 2) leave of capsule owner releases capsule cleanly (live session).
        cloud_relay.push_and_sync(&[left_frame("mob-cloud")]);
        assert_eq!(adm.owner(), None, "leave must release capsule");

        // 3) join then leave (on fresh session in both orders) keeps capsule free.
        let prev = clear_slot_locked(&mut sessions.lock().unwrap(), Channel::Cloud, true, false);
        drop(prev);
        let mut relay2 = StubAckRelay::start("[]");
        let d2 = socket::dial(test_socket_config(&relay2.url, Channel::Cloud, adm.clone()), None).unwrap();
        relay2.wait_acks(1);
        if before_install {
            relay2.push_and_sync(&[join_frame("mob-jtl"), left_frame("mob-jtl")]);
            assert_eq!(adm.owner(), None);
            let s2 = d2.finish();
            assert!(install_in_slot_state(&sessions, Channel::Cloud, s2, 2, None, None, SlotMode::OnlyIfEmpty));
        } else {
            let s2 = d2.finish();
            assert!(install_in_slot_state(&sessions, Channel::Cloud, s2, 2, None, None, SlotMode::OnlyIfEmpty));
            relay2.push_and_sync(&[join_frame("mob-jtl"), left_frame("mob-jtl")]);
        }
        assert_eq!(adm.owner(), None, "join then leave must leave capsule free");
    }
}

#[test]
fn r7_presence_leave_before_install_and_after_rebuild_and_busy_peer_and_signout() {
    for before_install in [true, false] {
        // A) Rebuild preserves capsule owner briefly (drop_owner=false), then owner leaves on new session.
        let mut cloud_relay1 = StubAckRelay::start("[]");
        let sessions = SocketState::new(Sessions::new(Channel::Lan));
        let adm = sessions.lock().unwrap().admission.clone();

        let d1 = socket::dial(test_socket_config(&cloud_relay1.url, Channel::Cloud, adm.clone()), None).unwrap();
        cloud_relay1.wait_acks(1);
        let s1 = d1.finish();
        assert!(install_in_slot_state(&sessions, Channel::Cloud, s1, 1, None, None, SlotMode::OnlyIfEmpty));
        cloud_relay1.push_and_sync(&[join_frame("mob-A")]);
        assert_eq!(adm.owner().map(|o| o.mobile_id), Some("mob-A".into()));

        // Transient rebuild clears slot with drop_owner = false -> mob-A still pinned.
        let old1 = clear_slot_locked(&mut sessions.lock().unwrap(), Channel::Cloud, false, true);
        drop(old1);
        assert_eq!(adm.owner().map(|o| o.mobile_id), Some("mob-A".into()));

        let mut cloud_relay2 = StubAckRelay::start(r#"["mob-A"]"#);
        let d2 = socket::dial(test_socket_config(&cloud_relay2.url, Channel::Cloud, adm.clone()), None).unwrap();
        cloud_relay2.wait_acks(1);
        if before_install {
            cloud_relay2.push_and_sync(&[left_frame("mob-A")]);
            assert_eq!(adm.owner().map(|o| o.mobile_id), Some("mob-A".into()), "uninstalled session must wait for install");
            let s2 = d2.finish();
            assert!(install_in_slot_state(&sessions, Channel::Cloud, s2, 2, None, None, SlotMode::OnlyIfEmpty));
        } else {
            let s2 = d2.finish();
            assert!(install_in_slot_state(&sessions, Channel::Cloud, s2, 2, None, None, SlotMode::OnlyIfEmpty));
            cloud_relay2.push_and_sync(&[left_frame("mob-A")]);
        }
        assert_eq!(adm.owner(), None, "owner leave across rebuild must release capsule (before_install={before_install})");

        // B) LAN phone holds capsule -> Cloud phone joins -> busy refusal sent on Cloud, LAN keeps capsule.
        let mut lan_relay = StubAckRelay::start("[]");
        let d_lan = socket::dial(test_socket_config(&lan_relay.url, Channel::Lan, adm.clone()), None).unwrap();
        lan_relay.wait_acks(1);
        let s_lan = d_lan.finish();
        assert!(install_in_slot_state(&sessions, Channel::Lan, s_lan, 10, None, None, SlotMode::OnlyIfEmpty));
        lan_relay.push_and_sync(&[join_frame("mob-lan")]);
        assert_eq!(adm.owner().map(|o| (o.channel, o.mobile_id)), Some((Channel::Lan, "mob-lan".into())));

        let mut busy_cloud = StubAckRelay::start("[]");
        let d_busy = socket::dial(test_socket_config(&busy_cloud.url, Channel::Cloud, adm.clone()), None).unwrap();
        busy_cloud.wait_acks(1);
        if before_install {
            busy_cloud.push_and_sync(&[join_frame("mob-intruder")]);
            let s_busy = d_busy.finish();
            assert!(install_in_slot_state(&sessions, Channel::Cloud, s_busy, 3, None, None, SlotMode::Replace(2)));
        } else {
            let s_busy = d_busy.finish();
            assert!(install_in_slot_state(&sessions, Channel::Cloud, s_busy, 3, None, None, SlotMode::Replace(2)));
            busy_cloud.push_and_sync(&[join_frame("mob-intruder")]);
        }
        assert_eq!(
            adm.owner().map(|o| (o.channel, o.mobile_id)),
            Some((Channel::Lan, "mob-lan".into())),
            "second phone must not steal capsule from LAN owner"
        );
        let releases = busy_cloud.wait_sent_contains("pc:release-mobile", 1);
        assert!(
            releases.iter().any(|r| r.contains("mob-intruder") && r.contains("busy")),
            "second phone must be told busy release (before_install={before_install}): {releases:?}"
        );
        // A2) Rebuild where new session gets confirmed empty ack `[]` (no pc:mobile-left) releases owner in both orders.
        let prev_lan = clear_slot_locked(&mut sessions.lock().unwrap(), Channel::Lan, true, false);
        drop(prev_lan);
        let mut r_pin = StubAckRelay::start("[]");
        let dp = socket::dial(test_socket_config(&r_pin.url, Channel::Cloud, adm.clone()), None).unwrap();
        r_pin.wait_acks(1);
        assert!(install_in_slot_state(&sessions, Channel::Cloud, dp.finish(), 4, None, None, SlotMode::Replace(3)));
        r_pin.push_and_sync(&[join_frame("mob-pin")]);
        assert_eq!(adm.owner().map(|o| o.mobile_id), Some("mob-pin".into()));
        let old_p = clear_slot_locked(&mut sessions.lock().unwrap(), Channel::Cloud, false, true);
        drop(old_p);
        let r_empty_rebuild = StubAckRelay::start("[]");
        let dr = socket::dial(test_socket_config(&r_empty_rebuild.url, Channel::Cloud, adm.clone()), None).unwrap();
        if before_install {
            let dl_r = Instant::now() + Duration::from_secs(5);
            while Instant::now() < dl_r && !dr.has_roster_fact() {
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(dr.has_roster_fact());
            assert_eq!(adm.owner().map(|o| o.mobile_id), Some("mob-pin".into()));
            assert!(install_in_slot_state(&sessions, Channel::Cloud, dr.finish(), 5, None, None, SlotMode::OnlyIfEmpty));
        } else {
            assert!(install_in_slot_state(&sessions, Channel::Cloud, dr.finish(), 5, None, None, SlotMode::OnlyIfEmpty));
            let dl_r = Instant::now() + Duration::from_secs(5);
            while Instant::now() < dl_r && adm.owner().is_some() {
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        assert_eq!(adm.owner(), None, "empty ack after rebuild must release capsule (before_install={before_install})");
    }

    // C) Sign-out before install: Dialed joins while uninstalled, user signs out (closing/dropped) -> Admission untouched.
    let mut so_relay = StubAckRelay::start(r#"["mob-so"]"#);
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    assert_eq!(adm.join(Channel::Lan, "mob-lan-keep"), Verdict::Granted);
    let d_so = socket::dial(test_socket_config(&so_relay.url, Channel::Cloud, adm.clone()), None).unwrap();
    so_relay.wait_acks(1);
    so_relay.push_and_sync(&[join_frame("mob-so")]);
    d_so.begin_closing();
    so_relay.outbound.send(join_frame("mob-after-close")).unwrap();
    std::thread::sleep(Duration::from_millis(80));
    assert!(d_so.is_ended());
    drop(d_so);
    assert_eq!(so_relay.count_sent("pc:release-mobile"), 0, "uninstalled closing session must not emit busy release");
    assert_eq!(adm.owner().map(|o| (o.channel, o.mobile_id)), Some((Channel::Lan, "mob-lan-keep".into())));
    assert_eq!(adm.primary(), Channel::Lan);

    // Also when capsule was free: sign-out before install drops recorded state with no Admission leak.
    adm.clear_channel(Channel::Lan, true);
    let mut so_relay2 = StubAckRelay::start(r#"["mob-so2"]"#);
    let d_so2 = socket::dial(test_socket_config(&so_relay2.url, Channel::Cloud, adm.clone()), None).unwrap();
    so_relay2.wait_acks(1);
    so_relay2.push_and_sync(&[join_frame("mob-so2")]);
    drop(d_so2);
    assert_eq!(adm.owner(), None);
    assert_eq!(adm.primary(), Channel::Lan);
}

#[test]
fn r7_uninstalled_and_closing_dialed_ack_cannot_evict_resident_owner() {
    let mut live_relay = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();

    let d_live = socket::dial(test_socket_config(&live_relay.url, Channel::Cloud, adm.clone()), None).unwrap();
    live_relay.wait_acks(1);
    assert!(install_in_slot_state(
        &sessions,
        Channel::Cloud,
        d_live.finish(),
        10,
        None,
        None,
        SlotMode::OnlyIfEmpty
    ));
    live_relay.push_and_sync(&[join_frame("mob-B")]);
    assert_eq!(
        adm.owner().map(|o| (o.channel, o.mobile_id)),
        Some((Channel::Cloud, "mob-B".into()))
    );

    // 1) Uninstalled Dialed acking `[]` must NEVER evict resident session S_B's mob-B owner.
    let stray_relay = StubAckRelay::start("[]");
    let d_stray = socket::dial(test_socket_config(&stray_relay.url, Channel::Cloud, adm.clone()), None).unwrap();
    stray_relay.wait_acks(1);
    let dl = Instant::now() + Duration::from_secs(5);
    while Instant::now() < dl && !d_stray.has_roster_fact() {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(d_stray.has_roster_fact());
    assert_eq!(
        adm.owner().map(|o| (o.channel, o.mobile_id)),
        Some((Channel::Cloud, "mob-B".into())),
        "uninstalled Dialed ack [] must not evict live S_B owner"
    );

    // 2) Closing Dialed must also leave S_B's owner intact.
    d_stray.begin_closing();
    drop(d_stray);
    assert_eq!(
        adm.owner().map(|o| (o.channel, o.mobile_id)),
        Some((Channel::Cloud, "mob-B".into()))
    );
}

#[test]
fn r7_a4_installing_different_cloud_account_over_live_or_transient_gap_clears_old_owner() {
    let key_a = "header.eyJzdWIiOiJhIn0.sig";
    let key_a2 = "header.eyJzdWIiOiJhIn0.sig2";
    let key_b = "header.eyJzdWIiOiJiIn0.sig";
    let ep_a = "https://a.example";
    let ep_b = "https://b.example";

    // Case 1: Account A owns mob-A -> direct slot replace by Account B clears mob-A immediately
    // even when S_B's ack carries no connectedMobiles field at all.
    let mut relay_a = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let d_a = socket::dial(test_socket_config(&relay_a.url, Channel::Cloud, adm.clone()), None).unwrap();
    relay_a.wait_acks(1);
    assert!(install_in_slot_state(
        &sessions,
        Channel::Cloud,
        d_a.finish(),
        1,
        Some(key_a.into()),
        Some(ep_a.into()),
        SlotMode::OnlyIfEmpty
    ));
    relay_a.push_and_sync(&[join_frame("mob-A")]);
    assert_eq!(adm.owner().map(|o| o.mobile_id), Some("mob-A".into()));

    let relay_b = StubAckRelay::start(r#"["mob-A"]"#);
    let d_b = socket::dial(test_socket_config(&relay_b.url, Channel::Cloud, adm.clone()), None).unwrap();
    relay_b.wait_acks(1);
    assert!(install_in_slot_state(
        &sessions,
        Channel::Cloud,
        d_b.finish(),
        2,
        Some(key_b.into()),
        Some(ep_b.into()),
        SlotMode::Replace(1)
    ));
    assert_eq!(
        adm.owner(),
        None,
        "Account B replacing Account A must immediately clear Account A's capsule owner"
    );

    // Case 2: Transient rebuild gap (`drop_owner=false`) followed by Account B install must also clear mob-A.
    let mut relay_a2 = StubAckRelay::start("[]");
    let d_a2 = socket::dial(test_socket_config(&relay_a2.url, Channel::Cloud, adm.clone()), None).unwrap();
    relay_a2.wait_acks(1);
    assert!(install_in_slot_state(
        &sessions,
        Channel::Cloud,
        d_a2.finish(),
        3,
        Some(key_a.into()),
        Some(ep_a.into()),
        SlotMode::Replace(2)
    ));
    relay_a2.push_and_sync(&[join_frame("mob-A")]);
    let old = clear_slot_locked(&mut sessions.lock().unwrap(), Channel::Cloud, false, true);
    drop(old);
    assert_eq!(adm.owner().map(|o| o.mobile_id), Some("mob-A".into()));

    let relay_b2 = StubAckRelay::start(r#"["mob-A"]"#);
    let d_b2 = socket::dial(test_socket_config(&relay_b2.url, Channel::Cloud, adm.clone()), None).unwrap();
    relay_b2.wait_acks(1);
    assert!(install_in_slot_state(
        &sessions,
        Channel::Cloud,
        d_b2.finish(),
        4,
        Some(key_b.into()),
        Some(ep_b.into()),
        SlotMode::OnlyIfEmpty
    ));
    assert_eq!(
        adm.owner(),
        None,
        "Account B installing after A's transient drop must immediately clear A's owner"
    );

    // Case 3: Reverse control — same account A token renewal (`key_a2`, same `ep_a`) across transient gap preserves mob-A.
    let mut relay_a3 = StubAckRelay::start("[]");
    let d_a3 = socket::dial(test_socket_config(&relay_a3.url, Channel::Cloud, adm.clone()), None).unwrap();
    relay_a3.wait_acks(1);
    assert!(install_in_slot_state(
        &sessions,
        Channel::Cloud,
        d_a3.finish(),
        5,
        Some(key_a.into()),
        Some(ep_a.into()),
        SlotMode::Replace(4)
    ));
    relay_a3.push_and_sync(&[join_frame("mob-A")]);
    let old3 = clear_slot_locked(&mut sessions.lock().unwrap(), Channel::Cloud, false, true);
    drop(old3);
    let relay_a_renew = StubAckRelay::start(r#"["mob-A"]"#);
    let d_renew = socket::dial(test_socket_config(&relay_a_renew.url, Channel::Cloud, adm.clone()), None).unwrap();
    relay_a_renew.wait_acks(1);
    assert!(install_in_slot_state(
        &sessions,
        Channel::Cloud,
        d_renew.finish(),
        6,
        Some(key_a2.into()),
        Some(ep_a.into()),
        SlotMode::OnlyIfEmpty
    ));
    assert_eq!(
        adm.owner().map(|o| o.mobile_id),
        Some("mob-A".into()),
        "same-account token renewal across transient gap must preserve owner"
    );
}

#[test]
fn r8_a1_ended_slot_session_cannot_acquire_owner() {
    let mut relay = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();

    let dialed = socket::dial(test_socket_config(&relay.url, Channel::Cloud, adm.clone()), None).unwrap();
    relay.wait_acks(1);
    let sock = dialed.finish();
    let sid = sock.session_id();
    assert!(install_in_slot_state(
        &sessions,
        Channel::Cloud,
        sock,
        1,
        None,
        None,
        SlotMode::OnlyIfEmpty
    ));

    // Simulate wire_close / wire_error / pre-clear begin_closing marking this session unusable
    // in Admission while it is still sitting in SocketState.cloud before clear_slot_locked runs.
    adm.mark_session_ended(Channel::Cloud, sid);
    relay.push_and_sync(&[join_frame("mob-ghost")]);
    assert_eq!(
        adm.owner(),
        None,
        "R8-A #1: unusable session still sitting in slot must not acquire Admission.owner"
    );

    // Concurrent barrier: clear_slot_locked (leave_slot) racing apply_room must never leave ghost owner.
    {
        let r2 = StubAckRelay::start("[]");
        let sessions2 = SocketState::new(Sessions::new(Channel::Lan));
        let adm2 = sessions2.lock().unwrap().admission.clone();
        let d2 = socket::dial(test_socket_config(&r2.url, Channel::Cloud, adm2.clone()), None).unwrap();
        r2.wait_acks(1);
        let sock2 = d2.finish();
        let sid2 = sock2.session_id();
        assert!(install_in_slot_state(&sessions2, Channel::Cloud, sock2, 2, None, None, SlotMode::OnlyIfEmpty));

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let b_join = barrier.clone();
        let adm_join = adm2.clone();
        let h_join = std::thread::spawn(move || {
            let mut snap = crate::socket::reconcile::RoomSnapshot::default();
            snap.ids.insert("mob-ghost".into());
            snap.joined.push("mob-ghost".into());
            b_join.wait();
            adm_join.apply_room(Channel::Cloud, Some(sid2), &snap, crate::socket::admission::RoomTrigger::Joined("mob-ghost"));
        });
        let dropped = {
            let mut guard = sessions2.lock().unwrap();
            barrier.wait();
            clear_slot_locked(&mut guard, Channel::Cloud, true, false)
        };
        h_join.join().unwrap();
        drop(dropped);
        assert_eq!(adm2.owner(), None, "R8-A #1: clear_slot_locked racing join must never leave ghost owner");
    }
    for iter in 1..=200u64 {
        let adm2 = std::sync::Arc::new(crate::socket::Admission::new(Channel::Lan));
        adm2.sync_slots([(None, false), (Some(iter), true)]);
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let b_join = barrier.clone();
        let adm_j = adm2.clone();
        let h_j = std::thread::spawn(move || {
            let mut snap = crate::socket::reconcile::RoomSnapshot::default();
            snap.ids.insert("mob-ghost".into());
            snap.joined.push("mob-ghost".into());
            b_join.wait();
            adm_j.apply_room(Channel::Cloud, Some(iter), &snap, crate::socket::admission::RoomTrigger::Joined("mob-ghost"));
        });
        barrier.wait();
        adm2.leave_slot(Channel::Cloud, [(None, false), (None, false)], true);
        h_j.join().unwrap();
        assert_eq!(adm2.owner(), None, "R8-A #1: leave_slot racing apply_room iter {iter}");
    }
}

#[test]
fn r8_a2_install_and_evaluate_recorded_room_is_atomic() {
    // Part 1 (R8-A #2 / R8-B #1a): mob-A owned Cloud, Cloud rebuilt transiently (drop_owner=false),
    // S2 received pc:mobile-left("mob-A") before install, and pc:mobile-joined("mob-B") arrives
    // at the earliest instant S2 is exposed (after_slot_hook). Because slot entry + Install evaluation
    // is ONE step under Admission, mob-A is already evicted before mob-B's join is judged -> ZERO busy!
    let mut r1 = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let d1 = socket::dial(test_socket_config(&r1.url, Channel::Cloud, adm.clone()), None).unwrap();
    r1.wait_acks(1);
    assert!(install_in_slot_state(&sessions, Channel::Cloud, d1.finish(), 1, None, None, SlotMode::OnlyIfEmpty));
    r1.push_and_sync(&[join_frame("mob-A")]);
    assert_eq!(adm.owner().map(|o| o.mobile_id), Some("mob-A".into()));
    drop(clear_slot_locked(&mut sessions.lock().unwrap(), Channel::Cloud, false, true));

    let mut r2 = StubAckRelay::start(r#"["mob-A"]"#);
    let d2 = socket::dial(test_socket_config(&r2.url, Channel::Cloud, adm.clone()), None).unwrap();
    r2.wait_acks(1);
    r2.push_and_sync(&[left_frame("mob-A")]);
    let ok = install_in_slot_state_with_hook(
        &sessions,
        Channel::Cloud,
        d2.finish(),
        2,
        None,
        None,
        SlotMode::OnlyIfEmpty,
        || {
            r2.push_and_sync(&[join_frame("mob-B")]);
        },
    );
    assert!(ok);
    assert_eq!(
        r2.count_sent("pc:release-mobile"),
        0,
        "mob-B must NOT receive busy refusal against already-departed mob-A during install"
    );
    assert_eq!(
        adm.owner().map(|o| (o.channel, o.mobile_id)),
        Some((Channel::Cloud, "mob-B".into()))
    );

    // Part 2 (R8-A #2b / deduplicated busy): LAN owns capsule; mob-dup joined twice before install.
    // Install sends busy refusal at most once for mob-dup and only after the atomic step.
    drop(clear_slot_locked(&mut sessions.lock().unwrap(), Channel::Cloud, true, false));
    let mut r_lan = StubAckRelay::start("[]");
    let d_lan = socket::dial(test_socket_config(&r_lan.url, Channel::Lan, adm.clone()), None).unwrap();
    r_lan.wait_acks(1);
    assert!(install_in_slot_state(&sessions, Channel::Lan, d_lan.finish(), 10, None, None, SlotMode::OnlyIfEmpty));
    r_lan.push_and_sync(&[join_frame("mob-lan")]);
    assert_eq!(
        adm.owner().map(|o| (o.channel, o.mobile_id)),
        Some((Channel::Lan, "mob-lan".into()))
    );

    let mut r3 = StubAckRelay::start("[]");
    let d3 = socket::dial(test_socket_config(&r3.url, Channel::Cloud, adm.clone()), None).unwrap();
    r3.wait_acks(1);
    r3.push_and_sync(&[join_frame("mob-dup"), join_frame("mob-dup")]);
    let saw_before_finish = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let saw_flag = saw_before_finish.clone();
    let count_ref = r3.sent.clone();
    let s3 = d3.finish();
    let ops_before = adm.lock_ops();
    assert!(install_in_slot_state_with_hook(
        &sessions,
        Channel::Cloud,
        s3,
        3,
        None,
        None,
        SlotMode::OnlyIfEmpty,
        move || {
            if count_ref.lock().unwrap().iter().any(|f| f.contains("pc:release-mobile")) {
                saw_flag.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        },
    ));
    assert_eq!(adm.lock_ops() - ops_before, 1, "install must acquire Admission lock once (atomic slot + room evaluation)");
    assert!(!saw_before_finish.load(std::sync::atomic::Ordering::SeqCst), "busy release must only be emitted after install step");
    let busy = r3.wait_sent_contains("pc:release-mobile", 1);
    assert_eq!(busy.len(), 1, "busy refusal must be sent at most once per phone: {busy:?}");
}

#[test]
fn r8_a3_dead_session_during_install_never_installs_or_makes_owner() {
    let mut r = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();

    let d = socket::dial(test_socket_config(&r.url, Channel::Cloud, adm.clone()), None).unwrap();
    r.wait_acks(1);
    r.push_and_sync(&[join_frame("mob-dead")]);

    let sock = d.finish();
    // Transport dies while `finish()` / `install()` is running.
    sock.force_transport_lost();
    let accepted = install_in_slot_state(&sessions, Channel::Cloud, sock, 1, None, None, SlotMode::OnlyIfEmpty);
    assert!(!accepted, "dead session during install must NOT be accepted into slot");
    assert!(sessions.lock().unwrap().cloud.is_none(), "dead session must NOT remain in slot");
    assert_eq!(adm.owner(), None, "dead session during install must never create owner");
}

#[test]
fn r8_a3_removed_slot_drops_owner_by_removed_account_not_other_dialable_account() {
    use crate::socket::channel::CloudConfig;

    let key_a = "header.eyJzdWIiOiJhIn0.sig";
    let key_a2 = "header.eyJzdWIiOiJhIn0.sig2";
    let key_b = "header.eyJzdWIiOiJiIn0.sig";
    let mut cfg_b = CloudConfig::default();
    cfg_b.set_key(key_b, "https://b.example");
    let far_future_exp = crate::socket::channel::now_secs();

    // Account A slot removed while dialable Account B sits in CloudState -> MUST drop owner.
    assert!(should_drop_owner_on_take(
        Channel::Cloud,
        "evicted",
        false,
        (Some(key_a), Some("https://a.example")),
        &cfg_b,
        far_future_exp,
        false,
    ));
    // Auth refusal on active slot -> MUST drop owner.
    assert!(should_drop_owner_on_take(
        Channel::Cloud,
        "auth-refused",
        false,
        (Some(key_b), Some("https://b.example")),
        &cfg_b,
        far_future_exp,
        false,
    ));
    // Same account renewal on same endpoint -> keeps owner grace during transient retry.
    let mut cfg_a_renew = CloudConfig::default();
    cfg_a_renew.set_key(key_a, "https://a.example");
    assert!(!should_drop_owner_on_take(
        Channel::Cloud,
        "dial-failed",
        false,
        (Some(key_a2), Some("https://a.example")),
        &cfg_a_renew,
        far_future_exp,
        false,
    ));

    // Concurrent account switch to B during Account A install: checked under SocketState -> rejected, no owner!
    let mut r_a = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let d_a = socket::dial(test_socket_config(&r_a.url, Channel::Cloud, adm.clone()), None).unwrap();
    r_a.wait_acks(1);
    r_a.push_and_sync(&[join_frame("mob-A")]);
    let res = install_in_slot_state_checked(
        &sessions,
        Channel::Cloud,
        d_a.finish(),
        1,
        Some(key_a.into()),
        Some("https://a.example".into()),
        SlotMode::OnlyIfEmpty,
        || Some("the key or endpoint it started with is no longer held"),
    );
    assert!(matches!(res, InstallOutcome::Rejected(_)));
    assert!(sessions.lock().unwrap().cloud.is_none());
    assert_eq!(adm.owner(), None, "switched-away Account A dial must never create owner during install");
}
