use super::*;

const S: fn(u64) -> Duration = Duration::from_secs;

#[test]
fn a_calm_link_is_probed_once_per_cadence_and_not_in_between() {
    let t0 = Instant::now();
    let mut p = LinkProbe::default();
    assert_eq!(p.tick(t0, None), ProbeStep::Send { attempt: 1 }, "a new session is asked once");
    let answered = t0 + Duration::from_millis(40);
    assert_eq!(p.tick(t0 + S(1), Some(answered)), ProbeStep::Answered { after: Duration::from_millis(40) });
    for s in 2..25 {
        assert_eq!(p.tick(t0 + S(s), Some(answered)), ProbeStep::Idle, "no probe {s} s in");
    }
    assert_eq!(p.tick(t0 + S(26), Some(answered)), ProbeStep::Send { attempt: 1 });
}

#[test]
fn any_frame_from_the_relay_postpones_the_calm_probe() {
    let t0 = Instant::now();
    let mut p = LinkProbe::default();
    let _ = p.tick(t0, None);
    let _ = p.tick(t0 + S(1), Some(t0 + S(1)));
    // An event arrives at 20 s: the link is evidently alive, the next probe waits.
    assert_eq!(p.tick(t0 + S(27), Some(t0 + S(20))), ProbeStep::Idle);
    assert_eq!(p.tick(t0 + S(45), Some(t0 + S(20))), ProbeStep::Send { attempt: 1 });
}

#[test]
fn no_answer_is_asked_again_once_then_a_verdict() {
    let t0 = Instant::now();
    let mut p = LinkProbe::default();
    let old = Some(t0 - S(1));
    assert_eq!(p.tick(t0, None), ProbeStep::Send { attempt: 1 });
    assert_eq!(p.tick(t0 + Duration::from_millis(4_500), old), ProbeStep::Idle, "an answer may take up to 5 s");
    assert_eq!(p.tick(t0 + S(5), old), ProbeStep::Send { attempt: 2 });
    assert_eq!(p.tick(t0 + S(9), old), ProbeStep::Idle);
    assert_eq!(p.tick(t0 + S(10), old), ProbeStep::Verdict { waited: S(10) });
}

#[test]
fn an_answer_to_the_second_probe_clears_it() {
    let t0 = Instant::now();
    let mut p = LinkProbe::default();
    let _ = p.tick(t0, None);
    let _ = p.tick(t0 + S(5), None);
    assert_eq!(p.tick(t0 + S(6), Some(t0 + S(6))), ProbeStep::Answered { after: S(1) });
    assert_eq!(p.tick(t0 + S(11), Some(t0 + S(6))), ProbeStep::Idle);
}

#[test]
fn a_network_change_probes_at_once_and_a_reset_forgets_the_probe() {
    let t0 = Instant::now();
    let mut p = LinkProbe::default();
    let _ = p.tick(t0, None);
    let _ = p.tick(t0 + S(1), Some(t0 + S(1)));
    p.request_now();
    assert_eq!(p.tick(t0 + S(3), Some(t0 + S(1))), ProbeStep::Send { attempt: 1 });
    p.reset();
    assert_eq!(p.tick(t0 + S(20), Some(t0 + S(1))), ProbeStep::Idle, "no verdict for a probe the reset dropped");
}

#[test]
fn reactions_to_a_network_change() {
    let gone = NetChange::SourceGone { dialed_from: "10.0.0.2".parse().unwrap() };
    let moved = NetChange::SourceMoved { from: None, to: "10.0.1.2".parse().unwrap() };
    assert_eq!(react(&NetChange::Unchanged, true, true, true), Reaction::Nothing);
    assert_eq!(react(&NetChange::RouteLost, true, true, true), Reaction::Probe, "nothing to dial; the probe decides");
    assert_eq!(react(&NetChange::RouteLost, false, false, true), Reaction::Nothing);
    assert!(matches!(react(&gone, true, true, true), Reaction::Rebuild(_)), "no need to ask a dead address");
    assert_eq!(react(&moved, true, true, true), Reaction::Probe);
    assert_eq!(react(&NetChange::InterfacesChanged, true, true, true), Reaction::Probe);
    assert_eq!(react(&NetChange::ClockJump { gap_ms: 60_000 }, true, true, true), Reaction::Probe);
    assert!(
        matches!(react(&NetChange::RouteBack, false, false, true), Reaction::Rebuild(_)),
        "a disconnected session: start over now"
    );
    assert_eq!(
        react(&moved, true, false, false),
        Reaction::Nothing,
        "a session still registering belongs to the register watchdog"
    );
}

#[test]
fn only_a_close_we_did_not_ask_for_is_a_dropped_transport() {
    assert!(transport_dropped(true, false), "the transport closed under a live session");
    assert!(!transport_dropped(true, true), "our own teardown is not a drop");
    assert!(!transport_dropped(false, false));
    let lost = TransportLost::default();
    let seen_by_the_pump = lost.clone();
    lost.note();
    assert!(seen_by_the_pump.get(), "latched: a tick after the close still sees it");
}

struct NoopProbeClient;
impl ProbeClient for NoopProbeClient {
    fn emit_probe(&self, _answer: RelayAnswer) -> bool {
        true
    }
    fn emit_heartbeat(&self) -> bool {
        true
    }
}

fn test_pairing(channel: Channel) -> Arc<Pairing> {
    use crate::socket::credentials::Credentials;
    use crate::socket::session_gen::SessionGenerations;
    Pairing::new(
        Arc::new(Mutex::new(Credentials::fresh("Test PC"))),
        Arc::new(std::env::temp_dir().join(format!(
            "flowmic-lp-test-{}.bin",
            uuid::Uuid::new_v4()
        ))),
        Arc::new(Mutex::new(None)),
        None,
        channel,
        None,
        SessionGenerations::new(),
    )
}

#[test]
fn unaccepted_session_is_judged_dead_after_20s_regardless_of_flags() {
    let _g = crate::socket::redial::registry_test_guard();
    for (set_closing, set_ended, set_lost, init_conn) in [
        (false, false, false, false),
        (true, true, false, true),
        (true, false, true, false),
    ] {
        let t0 = Instant::now();
        let pairing = test_pairing(Channel::Cloud);
        let lost = TransportLost::default();
        if set_closing {
            pairing.begin_closing();
        }
        if set_ended {
            pairing.mark_polling_ended();
        }
        if set_lost {
            lost.note();
        }
        let connected = AtomicBool::new(init_conn);
        let mut link = LinkLife::with_installed_at(
            Channel::Cloud,
            "http://127.0.0.1:9",
            RelayAnswer::default(),
            lost,
            t0,
        );

        link.tick_at(t0 + S(19), &NoopProbeClient, &pairing, &connected, false);
        assert!(
            !link.take_rebuild(),
            "must still wait for ack under 20 s (closing={set_closing}, ended={set_ended})"
        );

        link.tick_at(t0 + REGISTER_ACCEPT_LIMIT, &NoopProbeClient, &pairing, &connected, false);
        assert!(
            link.take_rebuild(),
            "unaccepted session at 20 s must request rebuild even with closing={set_closing}, ended={set_ended}, lost={set_lost}, conn={init_conn}"
        );
        assert!(!connected.load(Ordering::SeqCst));
    }
}
