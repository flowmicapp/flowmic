// F-2343 LAN-IP poll, split out of sidecar_ctl.rs (2026-09-02, file-size cap).
// A CHILD module of sidecar_ctl (not a sibling registered in shell/mod.rs) so
// `use super::*` below reaches SidecarState's private accessors exactly as
// this function always could — VERBATIM move, no visibility widened.

use super::*;
use crate::socket::net_watch;
use std::collections::BTreeSet;
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};

/// P2 (2026-09-02 audit): "spawn_lan_poll reads lan_resolved once → a DHCP IP
/// change goes stale". True before this: once the fast loop below found a
/// primary IP, it wrote it ONCE and returned — nothing ever looked again for
/// the rest of the process's life, so a DHCP lease renewal that moved this
/// machine to a new address left `pairing_endpoint()` answering an IP the QR
/// code would carry into a dead connection.
///
/// A generation counter, not a re-entrancy `Mutex`: `bring_up_and_connect` can
/// call `spawn_lan_poll` again on a fresh bring-up (reconnect, dev-mode
/// bypass), and that new call's poll is the one that should own the endpoint
/// slot from then on — an OLD watch thread still sleeping from a previous
/// bring-up must stop touching state it no longer speaks for. Each spawn
/// captures the generation it was born with; every write checks it is still
/// current first. Cheaper than a "cancel the old thread" mechanism (there is
/// no such primitive for a thread blocked in `sleep`/a blocking HTTP call) and
/// sufficient: a stale generation's write is simply skipped, never applied.
static POLL_GENERATION: AtomicU64 = AtomicU64::new(0);

/// F-2343 LAN-IP poll: once the endpoint is up, poll /api/network every 3 s until a
/// non-loopback LAN IPv4 appears (DHCP may be late — a loopback-only result is
/// "还没好" ("not ready yet"), not terminal). Stops once resolved. A ~10 min ceiling then gives up
/// (the pairing modal keeps the loopback endpoint → QR suppressed, F-2346).
///
/// P2 (2026-09-02): resolving no longer ends the story. Once found, the poll
/// switches to a slow WATCH cadence (`LAN_WATCH_INTERVAL`) that keeps
/// re-reading the primary IP for as long as this generation is current, and
/// updates the shared slot (with a named forensic line) whenever it differs
/// from what is already published — the fix for the DHCP-change gap above.
pub(super) fn spawn_lan_poll(app: &AppHandle) {
    let state: State<SidecarState> = app.state();
    let generation = POLL_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    if state.lan_resolved() {
        // Already known from an EARLIER generation's fast loop. Still worth a
        // watcher of our own so a DHCP change is caught even when this call
        // is the "already resolved, nothing to do" common case — the old
        // early `return` here is exactly the line this fix replaces.
        spawn_watch_only(app, generation);
        return;
    }
    let lan = state.lan_handle();
    let cands = state.lan_candidates_handle();
    let tls_fp = state.lan_tls_fp_handle();
    let host = state.host.clone();
    let port = state.port;
    std::thread::spawn(move || {
        let mut warned_malformed = false;
        for _ in 0..200 {
            // GA-21: record the WHOLE candidate list on every read, not only on
            // the resolving one — the picker needs the alternatives even when the
            // heuristic already produced a usable primary.
            let all = io::fetch_lan_candidates(&host, port);
            if !all.is_empty() {
                if let Ok(mut g) = cands.lock() {
                    *g = all;
                }
            }
            // D2LAN-B2b — read the fingerprint HERE, ABOVE the primary check,
            // because that check RETURNS. On a normal machine the loop exits on its
            // first iteration, so a read placed after it would run zero times on
            // exactly the machines this feature is for. One read suffices (the TLS
            // front exists before the server listens), hence the `is_none` guard.
            // Rationale for dropping-vs-carrying is at `io::is_carryable_fingerprint`.
            if tls_fp.lock().map(|g| g.is_none()).unwrap_or(false) {
                match io::fetch_lan_tls_fingerprint(&host, port) {
                    Some(raw) if io::is_carryable_fingerprint(&raw) => {
                        if let Ok(mut g) = tls_fp.lock() {
                            *g = Some(raw.clone());
                        }
                        forensic::record("sidecar", &format!("LAN TLS fingerprint read: {raw}"));
                    }
                    // 🔴 Out loud, once, with the LENGTH rather than the value:
                    // truncation is the likely corruption and 「多长」("how long") identifies it.
                    Some(raw) if !warned_malformed => {
                        warned_malformed = true;
                        forensic::record(
                            "sidecar",
                            &format!(
                                "REFUSED a malformed LAN TLS fingerprint from /api/network ({} chars) — the pairing QR carries no fp=",
                                raw.len()
                            ),
                        );
                    }
                    // A malformed value we have already reported, or none at all:
                    // both leave the slot empty, which is the same QR either way.
                    _ => {}
                }
            }
            if let Some(ip) = io::fetch_lan_primary(&host, port) {
                let ep = format!("http://{ip}:{port}");
                if let Ok(mut g) = lan.lock() {
                    *g = Some(ep.clone());
                }
                forensic::record("sidecar", &format!("LAN pairing endpoint resolved: {ep}"));
                // P2 fix: resolving used to be the exit condition. Keep this
                // same thread alive as the generation's long-lived watcher
                // instead of a bare `return` — a second, brand-new thread for
                // the same job would be pure waste.
                watch_for_lan_ip_changes(generation, &lan, &cands, &host, port);
                return;
            }
            std::thread::sleep(Duration::from_secs(3));
        }
        forensic::record("sidecar", "LAN-IP poll gave up (no non-loopback IPv4 in ~10min)");
        // DN-2: keep watching; a network that arrives later is still published.
        watch_for_lan_ip_changes(generation, &lan, &cands, &host, port);
    });
}

/// How often the long-lived watch (after resolution, or a call that found the
/// endpoint already resolved by an earlier generation) re-checks the primary
/// IP when this machine's addresses did not change (DN-2: a change is seen within
/// `net_watch::SAMPLE_EVERY` and re-read at once). Slow relative to the discovery loop's 3s: nothing here is time-critical
/// once an endpoint exists (a DHCP lease is measured in hours), and a live
/// pairing session should not see a flurry of extra requests to its own
/// sidecar's `/api/network` for a check that almost always finds no change.
const LAN_WATCH_INTERVAL: Duration = Duration::from_secs(60);

/// The watch-only entry point used when `spawn_lan_poll` finds the endpoint
/// already resolved (an earlier generation's discovery already ran) — there is
/// no discovery left to do, only continued watching, and ownership of that
/// watching now belongs to `generation`.
fn spawn_watch_only(app: &AppHandle, generation: u64) {
    let state: State<SidecarState> = app.state();
    let lan = state.lan_handle();
    let cands = state.lan_candidates_handle();
    let host = state.host.clone();
    let port = state.port;
    std::thread::spawn(move || watch_for_lan_ip_changes(generation, &lan, &cands, &host, port));
}

/// Re-reads the primary LAN IP and the candidate list, and republishes them ONLY
/// when they differ from what is already there. A silent IP change is exactly what
/// "the QR now carries a dead address" looks like from a user's side. Exits the
/// moment a NEWER generation exists (see [`POLL_GENERATION`]'s doc comment for why a
/// generation check rather than a stop flag).
///
/// DN-2: this machine's own addresses are sampled every `net_watch::SAMPLE_EVERY`
/// (local, no request); a change triggers the re-read at once, otherwise it runs every
/// [`LAN_WATCH_INTERVAL`]. What is published is checked against those addresses, so
/// an address this machine no longer has is never offered ([`next_lan_state`]).
fn watch_for_lan_ip_changes(
    generation: u64,
    lan: &Arc<Mutex<Option<String>>>,
    cands: &Arc<Mutex<Vec<String>>>,
    host: &str,
    port: u16,
) {
    let mut here = net_watch::interface_addrs();
    let mut last_read = Instant::now();
    loop {
        std::thread::sleep(net_watch::SAMPLE_EVERY);
        if POLL_GENERATION.load(Ordering::SeqCst) != generation {
            return;
        }
        let now_here = net_watch::interface_addrs();
        let changed = now_here.is_some() && now_here != here;
        if !changed && last_read.elapsed() < LAN_WATCH_INTERVAL {
            continue;
        }
        if now_here.is_some() {
            here = now_here;
        }
        last_read = Instant::now();
        let fetched_primary = io::fetch_lan_primary(host, port);
        let fetched_cands = io::fetch_lan_candidates(host, port);
        let current = lan.lock().ok().and_then(|g| g.clone());
        let current_cands = cands.lock().map(|g| g.clone()).unwrap_or_default();
        let (ep, cs) = next_lan_state(
            current.as_deref(),
            &current_cands,
            fetched_primary.as_deref(),
            &fetched_cands,
            here.as_ref(),
            port,
        );
        if ep != current {
            if let Ok(mut g) = lan.lock() {
                *g = ep.clone();
            }
            let why = if changed { "this machine's addresses changed" } else { "periodic re-read" };
            match &ep {
                Some(ep) => forensic::record("sidecar", &format!("LAN pairing endpoint CHANGED ({why}): now {ep}")),
                None => forensic::record(
                    "sidecar",
                    &format!("LAN pairing endpoint WITHDRAWN ({why}): this machine no longer has {current:?}"),
                ),
            }
        }
        if cs != current_cands {
            forensic::record("sidecar", &format!("LAN candidates now {cs:?} (were {current_cands:?})"));
            if let Ok(mut g) = cands.lock() {
                *g = cs;
            }
        }
    }
}

/// DN-2 — what the watch publishes after one read. `fetched_*`: the sidecar's answer
/// (an empty or `None` answer also when it could not be reached). `here`: this
/// machine's addresses now, `None` when the OS would not say (then nothing is removed).
/// Rules: never publish an address not in `here`; a sidecar that answers nothing keeps
/// what is still true rather than clearing it.
fn next_lan_state(
    current: Option<&str>,
    current_cands: &[String],
    fetched_primary: Option<&str>,
    fetched_cands: &[String],
    here: Option<&BTreeSet<IpAddr>>,
    port: u16,
) -> (Option<String>, Vec<String>) {
    let has = |ip: &str| match (here, ip.parse::<IpAddr>()) {
        (Some(set), Ok(addr)) => set.contains(&addr),
        (Some(_), Err(_)) => false,
        (None, _) => true,
    };
    let endpoint = match fetched_primary.filter(|ip| has(ip)) {
        Some(ip) => lan_endpoint_if_changed(current, ip, port).or_else(|| current.map(str::to_string)),
        None => current.filter(|ep| endpoint_host(ep).is_some_and(has)).map(str::to_string),
    };
    let base = if fetched_cands.is_empty() { current_cands } else { fetched_cands };
    let cands = base.iter().filter(|c| has(c)).cloned().collect();
    (endpoint, cands)
}

/// The host of an `http://<ip>:<port>` endpoint this module published.
fn endpoint_host(ep: &str) -> Option<&str> {
    let rest = ep.strip_prefix("http://")?;
    rest.rsplit_once(':').map(|(host, _)| host)
}

/// The pure decision `watch_for_lan_ip_changes` acts on: given what is
/// published now and what a fresh read just returned, is there a NEW endpoint
/// to publish? `None` covers both "unchanged" and "read produced nothing" —
/// pulled out of the thread/lock/forensic plumbing above so the one part worth
/// getting right (comparing, not blindly overwriting) is a unit-testable fact
/// rather than something only observable by watching a real sidecar for an
/// hour.
fn lan_endpoint_if_changed(current: Option<&str>, fetched_ip: &str, port: u16) -> Option<String> {
    let candidate = format!("http://{fetched_ip}:{port}");
    if current == Some(candidate.as_str()) {
        return None;
    }
    Some(candidate)
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── P2 (2026-09-02): DHCP change must be seen, not just first resolution ──

    #[test]
    fn an_unchanged_ip_reports_nothing_to_publish() {
        assert_eq!(lan_endpoint_if_changed(Some("http://192.168.1.5:8420"), "192.168.1.5", 8420), None);
    }

    #[test]
    fn reverse_control_a_genuinely_different_ip_is_reported() {
        // NEGATIVE CONTROL for the test above: without it, a version of
        // `lan_endpoint_if_changed` that always returned `None` (i.e. the
        // pre-fix "never look again" behaviour) would still pass it.
        assert_eq!(
            lan_endpoint_if_changed(Some("http://192.168.1.5:8420"), "192.168.1.9", 8420),
            Some("http://192.168.1.9:8420".to_string()),
            "a DHCP-issued new address must be recognised as a change"
        );
    }

    #[test]
    fn no_prior_endpoint_is_always_a_change() {
        assert_eq!(
            lan_endpoint_if_changed(None, "192.168.1.5", 8420),
            Some("http://192.168.1.5:8420".to_string())
        );
    }

    #[test]
    fn a_port_change_alone_counts_as_a_change() {
        assert_eq!(
            lan_endpoint_if_changed(Some("http://192.168.1.5:8420"), "192.168.1.5", 8421),
            Some("http://192.168.1.5:8421".to_string())
        );
    }

    // ── DN-2: never offer an address this machine no longer has ──

    fn set(ips: &[&str]) -> BTreeSet<IpAddr> {
        ips.iter().map(|ip| ip.parse().unwrap()).collect()
    }

    #[test]
    fn a_vanished_address_is_withdrawn_when_the_sidecar_has_no_other() {
        let here = set(&[]);
        let (ep, cands) = next_lan_state(
            Some("http://192.168.1.5:8420"),
            &["192.168.1.5".into(), "10.0.0.7".into()],
            None,
            &[],
            Some(&here),
            8420,
        );
        assert_eq!(ep, None, "the old address stayed on offer");
        assert!(cands.is_empty(), "{cands:?}");
    }

    #[test]
    fn a_sidecar_that_answers_nothing_does_not_clear_what_is_still_true() {
        let here = set(&["192.168.1.5"]);
        let (ep, cands) = next_lan_state(Some("http://192.168.1.5:8420"), &["192.168.1.5".into()], None, &[], Some(&here), 8420);
        assert_eq!(ep.as_deref(), Some("http://192.168.1.5:8420"));
        assert_eq!(cands, vec!["192.168.1.5".to_string()]);
    }

    #[test]
    fn a_new_network_replaces_both_the_endpoint_and_the_candidates() {
        let here = set(&["10.0.0.7"]);
        let (ep, cands) = next_lan_state(
            Some("http://192.168.1.5:8420"),
            &["192.168.1.5".into()],
            Some("10.0.0.7"),
            &["10.0.0.7".into()],
            Some(&here),
            8420,
        );
        assert_eq!(ep.as_deref(), Some("http://10.0.0.7:8420"));
        assert_eq!(cands, vec!["10.0.0.7".to_string()]);
    }

    #[test]
    fn unknown_local_addresses_remove_nothing() {
        let (ep, cands) = next_lan_state(Some("http://192.168.1.5:8420"), &["192.168.1.5".into()], None, &[], None, 8420);
        assert_eq!(ep.as_deref(), Some("http://192.168.1.5:8420"));
        assert_eq!(cands.len(), 1);
    }
}
