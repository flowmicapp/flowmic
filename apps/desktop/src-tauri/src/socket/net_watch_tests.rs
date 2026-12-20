use super::*;

fn ip(s: &str) -> IpAddr {
    s.parse().unwrap()
}

fn at(route: Option<&str>, addrs: &[&str], wall: SystemTime, mono: Instant) -> NetSample {
    NetSample {
        route_src: route.map(ip),
        addrs: Some(addrs.iter().map(|a| ip(a)).collect()),
        wall,
        mono,
    }
}

fn pair(prev_route: Option<&str>, prev_addrs: &[&str], cur_route: Option<&str>, cur_addrs: &[&str]) -> (NetSample, NetSample) {
    let (w, m) = (SystemTime::now(), Instant::now());
    let d = Duration::from_secs(3);
    (at(prev_route, prev_addrs, w, m), at(cur_route, cur_addrs, w + d, m + d))
}

#[test]
fn nothing_changed_is_unchanged() {
    let (a, b) = pair(Some("10.0.0.2"), &["10.0.0.2"], Some("10.0.0.2"), &["10.0.0.2"]);
    assert_eq!(judge(&a, &b, Some(ip("10.0.0.2"))), NetChange::Unchanged);
}

#[test]
fn the_dialed_source_leaving_the_machine_is_source_gone() {
    let (a, b) = pair(Some("10.0.0.2"), &["10.0.0.2"], Some("10.0.1.2"), &["10.0.1.2"]);
    assert_eq!(
        judge(&a, &b, Some(ip("10.0.0.2"))),
        NetChange::SourceGone { dialed_from: ip("10.0.0.2") }
    );
}

#[test]
fn a_new_route_while_the_old_address_stays_is_source_moved() {
    // VPN on: the relay is now reached through the tunnel, the Wi-Fi address stays.
    let (a, b) = pair(Some("10.0.0.2"), &["10.0.0.2"], Some("100.64.0.5"), &["10.0.0.2", "100.64.0.5"]);
    assert_eq!(
        judge(&a, &b, Some(ip("10.0.0.2"))),
        NetChange::SourceMoved { from: Some(ip("10.0.0.2")), to: ip("100.64.0.5") }
    );
}

#[test]
fn an_extra_interface_address_is_interfaces_changed() {
    // Cable plugged in while Wi-Fi keeps the route.
    let (a, b) = pair(Some("10.0.0.2"), &["10.0.0.2"], Some("10.0.0.2"), &["10.0.0.2", "192.168.5.9"]);
    assert_eq!(judge(&a, &b, Some(ip("10.0.0.2"))), NetChange::InterfacesChanged);
}

#[test]
fn losing_and_regaining_the_route() {
    let (a, b) = pair(Some("10.0.0.2"), &["10.0.0.2"], None, &[]);
    assert_eq!(judge(&a, &b, Some(ip("10.0.0.2"))), NetChange::RouteLost);
    let (a, b) = pair(None, &[], None, &[]);
    assert_eq!(judge(&a, &b, None), NetChange::Unchanged, "still no route is not a change");
    let (a, b) = pair(None, &[], Some("10.0.3.2"), &["10.0.3.2"]);
    assert_eq!(judge(&a, &b, Some(ip("10.0.0.2"))), NetChange::RouteBack);
}

#[test]
fn an_enumeration_failure_is_not_every_address_gone() {
    let (a, mut b) = pair(Some("10.0.0.2"), &["10.0.0.2"], Some("10.0.0.2"), &[]);
    b.addrs = None;
    assert_eq!(judge(&a, &b, Some(ip("10.0.0.2"))), NetChange::Unchanged);
}

#[test]
fn wall_clock_running_ahead_of_monotonic_is_a_sleep() {
    // macOS and Linux stop the monotonic clock in sleep: 3 s monotonic, 10 min wall.
    let (w, m) = (SystemTime::now(), Instant::now());
    let a = at(Some("10.0.0.2"), &["10.0.0.2"], w, m);
    let b = at(Some("10.0.0.2"), &["10.0.0.2"], w + Duration::from_secs(600), m + Duration::from_secs(3));
    assert!(matches!(judge(&a, &b, None), NetChange::ClockJump { .. }));
    // Windows keeps both running across sleep; the sampler itself stalled.
    let c = at(Some("10.0.0.2"), &["10.0.0.2"], w + Duration::from_secs(600), m + Duration::from_secs(600));
    assert!(matches!(judge(&a, &c, None), NetChange::ClockJump { .. }));
    // An ordinary tick with a little jitter is not.
    let d = at(Some("10.0.0.2"), &["10.0.0.2"], w + Duration::from_millis(3_400), m + Duration::from_secs(3));
    assert_eq!(judge(&a, &d, None), NetChange::Unchanged);
}

#[test]
fn resolve_target_reads_host_and_port() {
    assert_eq!(resolve_target("http://127.0.0.1:41879"), Some("127.0.0.1:41879".parse().unwrap()));
    assert_eq!(resolve_target("https://127.0.0.1/socket.io/?x=1"), Some("127.0.0.1:443".parse().unwrap()));
    assert_eq!(resolve_target("ws://[::1]:9/"), Some("[::1]:9".parse().unwrap()));
    assert_eq!(resolve_target("http://:80"), None);
}

#[test]
fn route_source_and_interfaces_read_this_machine() {
    assert_eq!(route_source("127.0.0.1:9".parse().unwrap()), Some(ip("127.0.0.1")));
    let addrs = interface_addrs().expect("the OS lists its interfaces");
    assert!(addrs.iter().all(|a| !a.is_loopback()));
}
