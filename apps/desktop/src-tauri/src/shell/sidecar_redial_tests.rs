use super::{lan_dial_step, lan_redial_wanted, LanDialStep};
use crate::sidecar::{FailReason, Phase};
use crate::socket::channel::Channel;

#[test]
fn lan_redial_stays_wanted_when_healthy_and_stops_when_sidecar_failed() {
    assert!(lan_redial_wanted(&Phase::Healthy {
        endpoint: "http://127.0.0.1:41879".into()
    }));
    assert!(lan_redial_wanted(&Phase::AdoptedExternal {
        endpoint: "http://127.0.0.1:41879".into()
    }));
    assert!(!lan_redial_wanted(&Phase::Failed {
        reason: FailReason::HealthFailed
    }));
}

#[test]
fn lan_redial_step_never_restarts_sidecar_or_calls_ensure_dialed_or_emits_state() {
    assert_eq!(
        lan_dial_step(&Phase::Healthy {
            endpoint: "http://127.0.0.1:41879".into()
        }),
        LanDialStep::Dial("http://127.0.0.1:41879".into())
    );
    assert_eq!(
        lan_dial_step(&Phase::AdoptedExternal {
            endpoint: "http://127.0.0.1:41879".into()
        }),
        LanDialStep::Dial("http://127.0.0.1:41879".into())
    );
    for bring_up in [
        Phase::Resolving,
        Phase::Spawning,
        Phase::AwaitingHandshake,
        Phase::AwaitingHealth { port: 41879 },
        Phase::Probing,
        Phase::Clearing,
    ] {
        assert_eq!(
            lan_dial_step(&bring_up),
            LanDialStep::WaitBringUp,
            "bring-up phase {bring_up:?} must wait without calling start()"
        );
    }
    assert_eq!(
        lan_dial_step(&Phase::Failed {
            reason: FailReason::SupervisorGaveUp {
                restarts: 3,
                last_stderr: None,
            },
        }),
        LanDialStep::Stop,
        "Failed phase must end instead of calling start() and resetting restarts"
    );

    let src = include_str!("sidecar_redial.rs");
    let prod = src.split("#[cfg(test)]").next().unwrap_or(src);
    assert!(
        !prod.contains("ensure_dialed"),
        "redial loop must not call ensure_dialed (which falls into start() and Cloud)"
    );
    assert!(
        !prod.contains("emit_state"),
        "redial loop must not re-emit SIDECAR_STATE on every attempt"
    );
}

#[test]
fn reconcile_converges_cloud_and_lan_across_sign_in_refusal_sign_out_and_failed_races() {
    use super::{plan_cloud_reconcile, plan_lan_reconcile, CloudSlotSnapshot, ReconcileStep};
    use crate::socket::channel::CloudConfig;

    let mut cfg = CloudConfig::default();
    // B3 Path B: stale not-ready connect_cloud raced store_verified_key -> live config IS Ready
    // and slot holds matching session S2 -> Keep (never drops S2!).
    cfg.set_key("jwt-2", "https://relay-b.example");
    let s2 = CloudSlotSnapshot {
        present: true,
        usable: true,
        jwt: Some("jwt-2".into()),
        endpoint: Some("https://relay-b.example".into()),
        owns_capsule: false,
    };
    assert_eq!(plan_cloud_reconcile(&cfg, 100, false, false, &s2), ReconcileStep::Keep);

    // A5 Path A: refused S1 cleared by clear_cloud_if_tag while key was re-saved Ready -> EnsureRedial!
    let empty = CloudSlotSnapshot::default();
    assert_eq!(plan_cloud_reconcile(&cfg, 100, false, false, &empty), ReconcileStep::EnsureRedial);

    // A5 Path B / A7: S1 connected to relay-a, user switched to relay-b -> DropSlot { drop_owner: true }!
    let s1_old_ep = CloudSlotSnapshot {
        present: true,
        usable: true,
        jwt: Some("jwt-2".into()),
        endpoint: Some("https://relay-a.example".into()),
        owns_capsule: true,
    };
    assert_eq!(
        plan_cloud_reconcile(&cfg, 100, false, false, &s1_old_ep),
        ReconcileStep::DropSlot { drop_owner: true }
    );

    // B3 Path C: user signed out -> clears slot with drop_owner=true;
    // if sign-in won AFTER clear_key updated CloudConfig, clear_key's reconcile sees Ready+S2 -> Keep!
    cfg.clear_key(None);
    assert_eq!(
        plan_cloud_reconcile(&cfg, 100, false, false, &s2),
        ReconcileStep::DropSlot { drop_owner: true }
    );

    // LAN reconcile: Healthy + empty slot (after failed or stale dial) -> EnsureRedial;
    // Failed bring-up racing healthy retry -> Healthy+usable Keeps, Failed+stale drops with drop_owner=true!
    let healthy = Phase::Healthy { endpoint: "http://127.0.0.1:41879".into() };
    assert_eq!(plan_lan_reconcile(&healthy, false, false, false, false, false), ReconcileStep::EnsureRedial);
    assert_eq!(plan_lan_reconcile(&healthy, false, false, true, true, false), ReconcileStep::Keep);
    assert_eq!(
        plan_lan_reconcile(&Phase::Failed { reason: FailReason::HealthFailed }, false, false, true, true, false),
        ReconcileStep::DropSlot { drop_owner: true }
    );
    assert_eq!(
        plan_lan_reconcile(&Phase::Failed { reason: FailReason::HealthFailed }, false, false, false, false, true),
        ReconcileStep::DropSlot { drop_owner: true }
    );
}

fn connect_stub_ws(
    channel: Channel,
    relays: &std::sync::Mutex<Vec<super::super::super::channel_session::drop_off_main_tests::StubAckRelay>>,
) -> crate::socket::DesktopSocket {
    use super::super::super::channel_session::drop_off_main_tests::{test_socket_config, StubAckRelay};
    let relay = StubAckRelay::start_without_roster();
    let sock = crate::socket::connect(test_socket_config(
        &relay.url,
        channel,
        std::sync::Arc::new(crate::socket::Admission::new(Channel::Lan)),
    ))
    .unwrap();
    relay.wait_acks(1);
    relays.lock().unwrap().push(relay);
    sock
}

#[test]
fn a2_b2_reconcile_atomic_decide_and_clear_never_drops_concurrent_replacement_or_strands_channel() {
    use super::super::super::channel_session::{
        clear_slot_locked, cloud_slot_in_sessions, install_in_sessions, lan_slot_in_sessions,
    };
    use super::super::super::Sessions;
    use super::{plan_cloud_reconcile, plan_lan_reconcile, reconcile_channel_core};
    use crate::socket::channel::CloudConfig;
    use crate::socket::dial_slot::SlotMode;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    let key_a = "header.eyJzdWIiOiJhIn0.sig";
    let key_b = "header.eyJzdWIiOiJiIn0.sig";

    for (name, paused_has_key, replace_slot) in [
        ("seq_a_account_switch_during_dial", true, true),
        ("seq_b_signout_racing_signin", false, true),
        ("seq_wanted_changed_same_slot_tag", false, false),
    ] {
        let relays = Arc::new(Mutex::new(Vec::new()));
        let sessions = Arc::new(Mutex::new(Sessions::new(Channel::Lan)));
        let mut cfg_init = CloudConfig::default();
        if paused_has_key {
            cfg_init.set_key(key_b, "https://relay.example");
        }
        let cfg_state = Arc::new(Mutex::new(cfg_init));
        let busy = Arc::new(AtomicBool::new(paused_has_key));
        let redials = Arc::new(AtomicUsize::new(0));

        {
            let mut g = sessions.lock().unwrap();
            let s1 = connect_stub_ws(Channel::Cloud, &relays);
            let (ok, _) = install_in_sessions(
                &mut g,
                Channel::Cloud,
                s1,
                1,
                Some(key_a.into()),
                Some("https://relay.example".into()),
                SlotMode::OnlyIfEmpty,
            );
            assert!(ok);
        }

        let sessions_r = sessions.clone();
        let cfg_r = cfg_state.clone();
        let busy_r = busy.clone();
        let relays_r = relays.clone();
        reconcile_channel_core(
            Channel::Cloud,
            &sessions,
            || (cfg_r.lock().unwrap().clone(), false),
            || busy_r.load(Ordering::SeqCst),
            cloud_slot_in_sessions,
            |c, off, b, s| plan_cloud_reconcile(c, 100, off, b, s),
            drop,
            || {},
            || {
                redials.fetch_add(1, Ordering::SeqCst);
            },
            || {
                busy_r.store(false, Ordering::SeqCst);
                if replace_slot {
                    let mut c = cfg_r.lock().unwrap();
                    c.set_key(key_b, "https://relay.example");
                    drop(c);
                    let s2 = connect_stub_ws(Channel::Cloud, &relays_r);
                    let mut g = sessions_r.lock().unwrap();
                    let prev_old = clear_slot_locked(&mut g, Channel::Cloud, false, false);
                    let (ok, prev) = install_in_sessions(
                        &mut g,
                        Channel::Cloud,
                        s2,
                        2,
                        Some(key_b.into()),
                        Some("https://relay.example".into()),
                        SlotMode::OnlyIfEmpty,
                    );
                    assert!(ok);
                    drop(g);
                    drop(prev_old);
                    drop(prev);
                } else {
                    cfg_r.lock().unwrap().set_key(key_a, "https://relay.example");
                }
            },
        );
        let g = sessions.lock().unwrap();
        let expected_tag = if replace_slot { 2 } else { 1 };
        assert_eq!(
            g.cloud_tag, expected_tag,
            "{name}: stale reconcile must restart instead of dropping live session"
        );
        assert!(
            g.cloud.as_ref().is_some_and(crate::socket::DesktopSocket::is_usable),
            "{name}: live healthy session must remain usable"
        );
    }

    // Post-clear redial decision must use fresh facts, not pre-clear `dial_in_progress`.
    {
        let relays = Arc::new(Mutex::new(Vec::new()));
        let sessions = Arc::new(Mutex::new(Sessions::new(Channel::Lan)));
        let mut cfg_init = CloudConfig::default();
        cfg_init.set_key(key_b, "https://relay.example");
        let cfg_state = Arc::new(Mutex::new(cfg_init));
        let busy = Arc::new(AtomicBool::new(true));
        let redials = Arc::new(AtomicUsize::new(0));
        {
            let mut g = sessions.lock().unwrap();
            let s1 = connect_stub_ws(Channel::Cloud, &relays);
            let (ok, _) = install_in_sessions(
                &mut g,
                Channel::Cloud,
                s1,
                1,
                Some(key_a.into()),
                Some("https://relay.example".into()),
                SlotMode::OnlyIfEmpty,
            );
            assert!(ok);
        }
        let busy_drop = busy.clone();
        reconcile_channel_core(
            Channel::Cloud,
            &sessions,
            || (cfg_state.lock().unwrap().clone(), false),
            || busy.load(Ordering::SeqCst),
            cloud_slot_in_sessions,
            |c, off, b, s| plan_cloud_reconcile(c, 100, off, b, s),
            move |prev| {
                busy_drop.store(false, Ordering::SeqCst);
                drop(prev);
            },
            || {},
            || {
                redials.fetch_add(1, Ordering::SeqCst);
            },
            || {},
        );
        assert_eq!(
            redials.load(Ordering::SeqCst),
            1,
            "post-clear decision must use fresh facts and start redial instead of trusting stale then_redial=false"
        );
    }

    // Sequence C (LAN): BringUpGuard::drop vs sidecar_retry -> keeps S2.
    {
        let relays = Arc::new(Mutex::new(Vec::new()));
        let sessions = Arc::new(Mutex::new(Sessions::new(Channel::Lan)));
        let phase = Arc::new(Mutex::new(Phase::Failed { reason: FailReason::HealthFailed }));
        {
            let mut g = sessions.lock().unwrap();
            let s1 = connect_stub_ws(Channel::Lan, &relays);
            let (ok, _) = install_in_sessions(&mut g, Channel::Lan, s1, 1, None, None, SlotMode::OnlyIfEmpty);
            assert!(ok);
        }
        let sessions_r = sessions.clone();
        let phase_r = phase.clone();
        let relays_r = relays.clone();
        reconcile_channel_core(
            Channel::Lan,
            &sessions,
            || (phase_r.lock().unwrap().clone(), false),
            || false,
            lan_slot_in_sessions,
            |ph, off, b, (p, u, owns)| plan_lan_reconcile(ph, off, b, *p, *u, *owns),
            drop,
            || {},
            || {},
            || {
                *phase_r.lock().unwrap() = Phase::Healthy { endpoint: "http://127.0.0.1:41879".into() };
                let s2 = connect_stub_ws(Channel::Lan, &relays_r);
                let mut g = sessions_r.lock().unwrap();
                let prev_old = clear_slot_locked(&mut g, Channel::Lan, false, false);
                let (ok, prev) =
                    install_in_sessions(&mut g, Channel::Lan, s2, 2, None, None, SlotMode::OnlyIfEmpty);
                assert!(ok);
                drop(g);
                drop(prev_old);
                drop(prev);
            },
        );
        let g = sessions.lock().unwrap();
        assert_eq!(g.lan_tag, 2, "Sequence C: stale LAN reconcile must not drop Healthy retry session S2");
        assert!(g.lan.as_ref().is_some_and(crate::socket::DesktopSocket::is_usable));
    }
}

#[test]
fn a7_b4_account_switch_and_supervisor_give_up_drop_owner_immediately() {
    use super::super::super::channel_session::{
        clear_slot_locked, cloud_slot_in_sessions, install_in_sessions, lan_slot_in_sessions,
    };
    use super::super::super::Sessions;
    use super::{plan_cloud_reconcile, plan_lan_reconcile, reconcile_channel_core};
    use crate::socket::admission::Verdict;
    use crate::socket::channel::CloudConfig;
    use crate::socket::dial_slot::SlotMode;
    use std::sync::{Arc, Mutex};

    let key_a = "header.eyJzdWIiOiJhIn0.sig";
    let key_b = "header.eyJzdWIiOiJiIn0.sig";

    // Part A: Account A phone `mob-A` holds capsule; user switches to Account B -> reconcile drops
    // S1 with drop_owner = true so Account B's phone / LAN phone can join immediately (not blocked 30s).
    let relays = Mutex::new(Vec::new());
    let sessions = Arc::new(Mutex::new(Sessions::new(Channel::Lan)));
    {
        let mut g = sessions.lock().unwrap();
        assert_eq!(g.admission.join(Channel::Cloud, "mob-A"), Verdict::Granted);
        let s1 = connect_stub_ws(Channel::Cloud, &relays);
        let (ok, _) = install_in_sessions(
            &mut g,
            Channel::Cloud,
            s1,
            1,
            Some(key_a.into()),
            Some("https://relay.example".into()),
            SlotMode::OnlyIfEmpty,
        );
        assert!(ok);
    }
    let mut cfg_b = CloudConfig::default();
    cfg_b.set_key(key_b, "https://relay.example");
    reconcile_channel_core(
        Channel::Cloud,
        &sessions,
        || (cfg_b.clone(), false),
        || false,
        cloud_slot_in_sessions,
        |c, off, b, s| plan_cloud_reconcile(c, 100, off, b, s),
        drop,
        || {},
        || {},
        || {},
    );
    {
        let g = sessions.lock().unwrap();
        assert_eq!(
            g.admission.join(Channel::Lan, "mob-B"),
            Verdict::Granted,
            "A7/B4 Part A: switching account/endpoint must drop old account's capsule owner at once"
        );
        g.admission.clear_channel(Channel::Lan, true);
    }

    // Same-account dead slot (`matches_cfg == true && !slot.usable`) MUST still keep OWNER_GRACE!
    {
        let mut g = sessions.lock().unwrap();
        assert_eq!(g.admission.join(Channel::Cloud, "mob-same"), Verdict::Granted);
        let s2 = connect_stub_ws(Channel::Cloud, &relays);
        let (ok, _) = install_in_sessions(
            &mut g,
            Channel::Cloud,
            s2,
            2,
            Some(key_b.into()),
            Some("https://relay.example".into()),
            SlotMode::OnlyIfEmpty,
        );
        assert!(ok);
        g.cloud.as_ref().unwrap().begin_closing(); // !usable
    }
    reconcile_channel_core(
        Channel::Cloud,
        &sessions,
        || (cfg_b.clone(), false),
        || false,
        cloud_slot_in_sessions,
        |c, off, b, s| plan_cloud_reconcile(c, 100, off, b, s),
        drop,
        || {},
        || {},
        || {},
    );
    {
        let g = sessions.lock().unwrap();
        assert!(
            matches!(g.admission.join(Channel::Lan, "intruder"), Verdict::Refused { .. }),
            "same-account transient rebuild must retain OWNER_GRACE"
        );
    }

    // Part B: Health supervisor enters Phase::Failed { SupervisorGaveUp } AFTER heartbeat death
    // already emptied LAN slot with `drop_owner = false` (`slot_present == false`, `owner = Lan`).
    // Reconcile LAN must still drop the stale LAN owner immediately!
    let lan_relays = Mutex::new(Vec::new());
    let lan_sessions = Arc::new(Mutex::new(Sessions::new(Channel::Lan)));
    {
        let mut g = lan_sessions.lock().unwrap();
        assert_eq!(g.admission.join(Channel::Lan, "mob-lan"), Verdict::Granted);
        let s = connect_stub_ws(Channel::Lan, &lan_relays);
        let (ok, _) = install_in_sessions(&mut g, Channel::Lan, s, 1, None, None, SlotMode::OnlyIfEmpty);
        assert!(ok);
        // Transient heartbeat rebuild emptied the slot (`drop_owner = false`) leaving `mob-lan` pinned.
        let prev = clear_slot_locked(&mut g, Channel::Lan, false, true);
        drop(prev);
        assert!(g.admission.owner().is_some());
    }
    let gave_up = Phase::Failed {
        reason: FailReason::SupervisorGaveUp { restarts: 3, last_stderr: None },
    };
    reconcile_channel_core(
        Channel::Lan,
        &lan_sessions,
        || (gave_up.clone(), false),
        || false,
        lan_slot_in_sessions,
        |ph, off, b, (p, u, owns)| plan_lan_reconcile(ph, off, b, *p, *u, *owns),
        drop,
        || {},
        || {},
        || {},
    );
    assert_eq!(
        lan_sessions.lock().unwrap().admission.owner(),
        None,
        "A7/B4 Part B: Phase::Failed (SupervisorGaveUp) must drop pinned LAN owner even when slot already emptied"
    );
}

#[test]
fn r6_empty_slot_account_switch_drops_stale_cloud_owner_immediately() {
    use super::super::super::channel_session::{clear_slot_locked, install_in_sessions};
    use super::super::super::Sessions;
    use super::{clear_cloud_on_identity_change_in, plan_cloud_reconcile, reconcile_channel_core};
    use super::super::super::channel_session::cloud_slot_in_sessions;
    use crate::socket::admission::Verdict;
    use crate::socket::channel::CloudConfig;
    use crate::socket::dial_slot::SlotMode;
    use std::sync::{Arc, Mutex};

    let key_a = "header.eyJzdWIiOiJhIn0.sig";
    let key_b = "header.eyJzdWIiOiJiIn0.sig";
    let relays = Mutex::new(Vec::new());
    let sessions = Arc::new(Mutex::new(Sessions::new(Channel::Lan)));
    {
        let mut g = sessions.lock().unwrap();
        let s1 = connect_stub_ws(Channel::Cloud, &relays);
        assert!(install_in_sessions(
            &mut g,
            Channel::Cloud,
            s1,
            1,
            Some(key_a.into()),
            Some("https://relay.example".into()),
            SlotMode::OnlyIfEmpty,
        ).0);
        assert_eq!(g.admission.join(Channel::Cloud, "mob-A"), Verdict::Granted);
        // Transient rebuild empties Cloud slot (`drop_owner = false`), keeping `mob-A` under OWNER_GRACE.
        let prev = clear_slot_locked(&mut g, Channel::Cloud, false, true);
        drop(prev);
        assert!(g.cloud.is_none());
    }

    let mut cfg_b = CloudConfig::default();
    cfg_b.set_key(key_b, "https://relay.example");
    let prev = clear_cloud_on_identity_change_in(&sessions, || cfg_b.clone());
    drop(prev);
    reconcile_channel_core(
        Channel::Cloud,
        &sessions,
        || (cfg_b.clone(), false),
        || true, // dial in progress for Account B
        cloud_slot_in_sessions,
        |c, off, b, s| plan_cloud_reconcile(c, 100, off, b, s),
        drop,
        || {},
        || {},
        || {},
    );
    assert_eq!(
        sessions.lock().unwrap().admission.join(Channel::Lan, "mob-B"),
        Verdict::Granted,
        "R6-A4/B3: switching account while Cloud slot is transiently empty must drop Account A owner immediately"
    );

    // Concurrent Account B install (`S_B` already matches `cfg_b`): `clear_cloud_on_identity_change_in` preserves it!
    {
        let mut g = sessions.lock().unwrap();
        g.admission.clear_channel(Channel::Lan, true);
        let s_b = connect_stub_ws(Channel::Cloud, &relays);
        assert!(install_in_sessions(
            &mut g,
            Channel::Cloud,
            s_b,
            2,
            Some(key_b.into()),
            Some("https://relay.example".into()),
            SlotMode::OnlyIfEmpty,
        ).0);
        assert_eq!(g.admission.join(Channel::Cloud, "mob-B"), Verdict::Granted);
    }
    let untouched = clear_cloud_on_identity_change_in(&sessions, || cfg_b.clone());
    assert!(untouched.is_none());
    assert!(sessions.lock().unwrap().cloud.is_some());
    assert_eq!(
        sessions.lock().unwrap().admission.owner().map(|o| o.mobile_id),
        Some("mob-B".to_string())
    );
}
