// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §6 (heartbeat; network change → rejoin)
//
// DN-1 — what tells this machine that its network changed under a live session.
// A half-open TCP connection keeps accepting sends, so nothing on the socket says
// so. Three cheap local readings, taken every few seconds, the same on all three
// systems:
//   (a) the source address the OS would use for the relay right now: a UDP socket
//       `connect` picks a route and sends nothing;
//   (b) the set of interface addresses;
//   (c) wall clock against monotonic clock, which drift apart across a sleep.
// This module samples and judges; the pump and the redial loop act on the verdict.

use std::collections::BTreeSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::time::{Duration, Instant, SystemTime};

/// How often the pump and the redial loop take a sample.
pub const SAMPLE_EVERY: Duration = Duration::from_secs(3);
/// Wall and monotonic time may disagree by this much between two samples before
/// it counts as a sleep (or a clock set by hand, which costs one probe).
const CLOCK_JUMP: Duration = Duration::from_secs(5);
/// A sampling thread that itself stalled this long was frozen (Windows keeps its
/// monotonic clock running across sleep, so (c) alone would miss it there).
const STALL: Duration = Duration::from_secs(13);

/// One reading of the machine's network.
#[derive(Debug, Clone)]
pub struct NetSample {
    /// Source address for the relay; `None` = no route at all.
    pub route_src: Option<IpAddr>,
    /// Interface addresses (loopback and link-local excluded); `None` = could not enumerate.
    pub addrs: Option<BTreeSet<IpAddr>>,
    pub wall: SystemTime,
    pub mono: Instant,
}

/// What changed between two samples, most consequential first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NetChange {
    Unchanged,
    /// The relay is unreachable from here: no route.
    RouteLost,
    /// A route exists again after there was none.
    RouteBack,
    /// The address the session was dialed from left the machine: that
    /// connection cannot carry another byte, no need to ask it.
    SourceGone { dialed_from: IpAddr },
    /// The relay is now reached from another local address.
    SourceMoved { from: Option<IpAddr>, to: IpAddr },
    /// An interface address appeared or went away.
    InterfacesChanged,
    /// Wall clock ran ahead of the monotonic clock (or the sampler stalled): a sleep.
    ClockJump { gap_ms: u64 },
}

impl NetChange {
    pub fn describe(&self) -> String {
        match self {
            NetChange::Unchanged => "unchanged".into(),
            NetChange::RouteLost => "no route to the relay".into(),
            NetChange::RouteBack => "a route to the relay is back".into(),
            NetChange::SourceGone { dialed_from } => {
                format!("the address this session was dialed from ({dialed_from}) left the machine")
            }
            NetChange::SourceMoved { from, to } => format!(
                "the relay is now reached from {to} (was {})",
                from.map_or_else(|| "none".to_string(), |a| a.to_string())
            ),
            NetChange::InterfacesChanged => "an interface address changed".into(),
            NetChange::ClockJump { gap_ms } => format!("the clock jumped {gap_ms} ms (sleep?)"),
        }
    }
}

/// The pure judgment. `dialed_from` is the source address the current session
/// was dialed from, when there is one.
pub fn judge(prev: &NetSample, cur: &NetSample, dialed_from: Option<IpAddr>) -> NetChange {
    match (prev.route_src, cur.route_src) {
        (Some(_), None) => return NetChange::RouteLost,
        (None, None) => return NetChange::Unchanged,
        (None, Some(_)) => return NetChange::RouteBack,
        (Some(_), Some(_)) => {}
    }
    if let (Some(d), Some(prev_addrs), Some(cur_addrs)) = (dialed_from, &prev.addrs, &cur.addrs) {
        if prev_addrs.contains(&d) && !cur_addrs.contains(&d) {
            return NetChange::SourceGone { dialed_from: d };
        }
    }
    if let Some(to) = cur.route_src {
        if prev.route_src != cur.route_src {
            return NetChange::SourceMoved { from: prev.route_src, to };
        }
    }
    if let (Some(p), Some(c)) = (&prev.addrs, &cur.addrs) {
        if p != c {
            return NetChange::InterfacesChanged;
        }
    }
    let mono = cur.mono.saturating_duration_since(prev.mono);
    let wall = cur.wall.duration_since(prev.wall).unwrap_or_default();
    let skew = wall.abs_diff(mono);
    if skew > CLOCK_JUMP || mono > STALL {
        return NetChange::ClockJump { gap_ms: skew.max(mono).as_millis() as u64 };
    }
    NetChange::Unchanged
}

/// The source address the OS would pick for `target` right now. Sends nothing.
pub fn route_source(target: SocketAddr) -> Option<IpAddr> {
    let bind: SocketAddr = match target {
        SocketAddr::V4(_) => (Ipv4Addr::UNSPECIFIED, 0).into(),
        SocketAddr::V6(_) => (Ipv6Addr::UNSPECIFIED, 0).into(),
    };
    let sock = UdpSocket::bind(bind).ok()?;
    sock.connect(target).ok()?;
    let ip = sock.local_addr().ok()?.ip();
    (!ip.is_unspecified()).then_some(ip)
}

/// The relay's address for the route check: the URL's host and port, resolved.
/// `None` when the URL has no host or the name does not resolve (no network).
pub fn resolve_target(url: &str) -> Option<SocketAddr> {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let authority = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let default_port = if url.starts_with("https") || url.starts_with("wss") { 443 } else { 80 };
    let (host, port) = if let Some(v6) = authority.strip_prefix('[') {
        let (h, tail) = v6.split_once(']')?;
        (h, tail.strip_prefix(':').and_then(|p| p.parse().ok()).unwrap_or(default_port))
    } else {
        match authority.rsplit_once(':') {
            Some((h, p)) => (h, p.parse().ok()?),
            None => (authority, default_port),
        }
    };
    if host.is_empty() {
        return None;
    }
    (host, port).to_socket_addrs().ok()?.next()
}

/// Take one sample against `target` (`None` target ⇒ no route).
pub fn sample(target: Option<SocketAddr>) -> NetSample {
    NetSample {
        route_src: target.and_then(route_source),
        addrs: interface_addrs(),
        wall: SystemTime::now(),
        mono: Instant::now(),
    }
}

/// A session's watcher: the relay address, the address it was dialed from, and
/// the previous sample. Owned by the pump (one per session).
pub struct NetWatch {
    target: Option<SocketAddr>,
    dialed_from: Option<IpAddr>,
    last: NetSample,
}

impl NetWatch {
    pub fn new(target: Option<SocketAddr>) -> Self {
        let last = sample(target);
        Self { target, dialed_from: last.route_src, last }
    }

    pub fn dialed_from(&self) -> Option<IpAddr> {
        self.dialed_from
    }

    /// Sample if one is due and judge it against the previous one.
    pub fn poll(&mut self, now: Instant) -> NetChange {
        if now.saturating_duration_since(self.last.mono) < SAMPLE_EVERY {
            return NetChange::Unchanged;
        }
        let cur = sample(self.target);
        let change = judge(&self.last, &cur, self.dialed_from);
        self.last = cur;
        change
    }
}

/// Loopback and link-local addresses never carry a relay connection, and
/// link-local ones come and go with every virtual adapter: not a network change.
fn reaches_beyond_the_link(a: &IpAddr) -> bool {
    match a {
        IpAddr::V4(v4) => !v4.is_loopback() && !v4.is_link_local(),
        IpAddr::V6(v6) => !v6.is_loopback() && !v6.is_unicast_link_local(),
    }
}

/// Interface addresses, loopback and link-local excluded. `None` when the OS would not say.
#[cfg(unix)]
pub fn interface_addrs() -> Option<BTreeSet<IpAddr>> {
    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills `head` with a list we free below with freeifaddrs.
    if unsafe { libc::getifaddrs(&mut head) } != 0 {
        return None;
    }
    let mut out = BTreeSet::new();
    let mut cur = head;
    while !cur.is_null() {
        // SAFETY: `cur` walks the list getifaddrs returned; each `ifa_addr` is
        // null or points at a sockaddr whose family says which struct it is.
        unsafe {
            let addr = (*cur).ifa_addr;
            if !addr.is_null() {
                match i32::from((*addr).sa_family) {
                    libc::AF_INET => {
                        let sin = &*(addr as *const libc::sockaddr_in);
                        out.insert(IpAddr::V4(Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr))));
                    }
                    libc::AF_INET6 => {
                        let sin6 = &*(addr as *const libc::sockaddr_in6);
                        out.insert(IpAddr::V6(Ipv6Addr::from(sin6.sin6_addr.s6_addr)));
                    }
                    _ => {}
                }
            }
            cur = (*cur).ifa_next;
        }
    }
    // SAFETY: `head` came from a successful getifaddrs.
    unsafe { libc::freeifaddrs(head) };
    out.retain(reaches_beyond_the_link);
    Some(out)
}

/// Interface addresses of adapters that are up, loopback and link-local excluded.
#[cfg(windows)]
pub fn interface_addrs() -> Option<BTreeSet<IpAddr>> {
    use windows::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST,
        IP_ADAPTER_ADDRESSES_LH,
    };
    use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    const ERROR_BUFFER_OVERFLOW: u32 = 111;
    const AF_UNSPEC: u32 = 0;
    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut size: u32 = 16 * 1024;
    let mut buf: Vec<u64> = Vec::new();
    let mut ret = ERROR_BUFFER_OVERFLOW;
    for _ in 0..3 {
        buf = vec![0u64; (size as usize).div_ceil(8)];
        // SAFETY: `buf` is `size` bytes, 8-aligned, as the API requires.
        ret = unsafe {
            GetAdaptersAddresses(AF_UNSPEC, flags, None, Some(buf.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>()), &mut size)
        };
        if ret != ERROR_BUFFER_OVERFLOW {
            break;
        }
    }
    if ret != 0 {
        return None;
    }
    let mut out = BTreeSet::new();
    let mut adapter = buf.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
    while !adapter.is_null() {
        // SAFETY: the list lives in `buf`, which outlives this walk; each
        // `lpSockaddr` points at `iSockaddrLength` bytes of a sockaddr.
        unsafe {
            if (*adapter).OperStatus == IfOperStatusUp {
                let mut ua = (*adapter).FirstUnicastAddress;
                while !ua.is_null() {
                    let sa = (*ua).Address;
                    let len = usize::try_from(sa.iSockaddrLength).unwrap_or(0);
                    if !sa.lpSockaddr.is_null() && len >= 8 {
                        let bytes = std::slice::from_raw_parts(sa.lpSockaddr.cast::<u8>(), len);
                        match u16::from_le_bytes([bytes[0], bytes[1]]) {
                            2 => {
                                out.insert(IpAddr::V4(Ipv4Addr::new(bytes[4], bytes[5], bytes[6], bytes[7])));
                            }
                            23 if len >= 24 => {
                                let mut o = [0u8; 16];
                                o.copy_from_slice(&bytes[8..24]);
                                out.insert(IpAddr::V6(Ipv6Addr::from(o)));
                            }
                            _ => {}
                        }
                    }
                    ua = (*ua).Next;
                }
            }
            adapter = (*adapter).Next;
        }
    }
    out.retain(reaches_beyond_the_link);
    Some(out)
}

#[cfg(test)]
#[path = "net_watch_tests.rs"]
mod tests;
