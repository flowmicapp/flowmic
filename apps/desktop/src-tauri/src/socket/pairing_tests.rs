// Unit tests for the register / reconnect ack decisions, kept in a sibling file so
// pairing.rs (the human-audited auth surface) stays under the 800-line source cap —
// the same move client.rs made when it crossed it (client_tests.rs).
//
// The subject is unchanged: the two ack verdicts, the handshake judgment (RV-34), the
// roster's two readers (RV-08 presence + RV-新C current channel) and the refusal hook.
use super::*;
use crate::socket::admission::Verdict;
use crate::socket::refusal::RefusalAuthority;
use crate::socket::session_gen::SessionGenerations;
use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};

/// A throwaway credential file: the ack paths under test really do persist, and
/// pointing them at the shared default path would make two tests fight over it.
fn temp_cred_path() -> PathBuf {
    std::env::temp_dir().join(format!("flowmic-pairing-{}.bin", uuid::Uuid::new_v4()))
}

/// `token = Some(..)` = "this machine has paired before", the precondition of the reconnect
/// leg AND the value that used to masquerade as "the server recognized me".
///
/// No capsule latch (`admission: None`) — the single-socket shape every test below
/// except the RV-新C ones needs; see [`fixture_on`].
fn fixture(token: Option<&str>) -> (Arc<Pairing>, Arc<Reconciler>, PathBuf) {
    let (p, rec, _adm, path) = build(token, Channel::Lan, None);
    (p, rec, path)
}

/// RV-新C — a fixture whose `Pairing` is wired to a REAL capsule latch on
/// `channel`, so the ack roster's SECOND reader can be asserted end to end.
/// The latch's no-evidence fallback is always the OTHER channel, which is what
/// makes "primary moved" a real observation rather than a coincidence.
fn fixture_on(
    token: Option<&str>,
    channel: Channel,
) -> (Arc<Pairing>, Arc<Reconciler>, Arc<Admission>, PathBuf) {
    let fallback = match channel {
        Channel::Lan => Channel::Cloud,
        Channel::Cloud => Channel::Lan,
    };
    let adm = Arc::new(Admission::new(fallback));
    let (p, rec, adm, path) = build(token, channel, Some(adm));
    let sid = Some(p.session_id());
    match channel {
        Channel::Lan => adm.sync_slots([(sid, true), (Some(0), true)]),
        Channel::Cloud => adm.sync_slots([(Some(0), true), (sid, true)]),
    }
    (p, rec, adm, path)
}

fn build(
    token: Option<&str>,
    channel: Channel,
    admission: Option<Arc<Admission>>,
) -> (Arc<Pairing>, Arc<Reconciler>, Arc<Admission>, PathBuf) {
    build_in(token, channel, admission, SessionGenerations::new())
}

/// W8-2 — same as [`build`] but sharing a caller-owned generation registry, so
/// the successor-vs-no-successor tests can put two sessions in ONE registry.
/// Every fixture gets its OWN registry (never `process_generations()`): tests run
/// in parallel, and racing them through the process-wide counter would make
/// "has anyone taken over for me" depend on which unrelated test ran last.
fn build_in(
    token: Option<&str>,
    channel: Channel,
    admission: Option<Arc<Admission>>,
    generations: Arc<SessionGenerations>,
) -> (Arc<Pairing>, Arc<Reconciler>, Arc<Admission>, PathBuf) {
    let mut creds = Credentials::fresh("Test PC");
    if let Some(t) = token {
        creds.accept_registration(t, Some("pc-old".into()), Some("room-old".into()));
    }
    let path = temp_cred_path();
    // Kept so the caller can assert against the very latch the Pairing holds; when
    // `admission` is None a throwaway one is returned and nothing writes it.
    let handle = admission.clone().unwrap_or_else(|| Arc::new(Admission::new(channel)));
    let pairing = Pairing::new(
        Arc::new(Mutex::new(creds)),
        Arc::new(path.clone()),
        Arc::new(Mutex::new(None)),
        None,
        channel,
        admission,
        generations,
    );
    let rec = Arc::new(Reconciler::new(Arc::new(AtomicUsize::new(0))));
    (pairing, rec, handle, path)
}

fn ids(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

// ── RV-34: two judgments, one question each ─────────────────────────────

#[test]
fn a_token_on_disk_is_never_a_handshake_claim() {
    // THE reverse assertion. This is the exact state the 0.2.19 forensic caught
    // reporting `registered=true`: a credential file exists, and nothing on this
    // connection has been confirmed by anybody.
    let (p, _rec, path) = fixture(Some("fm_tok"));
    assert!(p.creds.lock().unwrap().is_registered(), "\"this machine has a token\" is true");
    assert!(!p.handshake_acked(), "\"the server recognized me\" must still be false");

    // …and a landed handshake does not survive the connection it was granted on.
    p.mark_handshake_acked("test");
    assert!(p.handshake_acked());
    p.clear_handshake_ack("socket closed");
    assert!(!p.handshake_acked(), "a new connection starts with no claim");
    assert!(
        p.creds.lock().unwrap().is_registered(),
        "…while the token survives, which is the whole point of a token"
    );
    std::fs::remove_file(&path).ok();
}

#[test]
fn an_accepted_register_ack_is_what_flips_the_handshake_judgment() {
    let (p, rec, path) = fixture(None);
    let ack = json!({ "token": "fm_tok_new", "pc_id": "pc-9", "room_uuid": "room-9" });
    assert_eq!(on_register_ack(&ack, &p, &rec), RegisterAckVerdict::Accepted);
    assert!(p.handshake_acked(), "the server answered and accepted");
    let c = p.creds.lock().unwrap();
    assert_eq!(c.token.as_deref(), Some("fm_tok_new"));
    assert_eq!(c.room_uuid.as_deref(), Some("room-9"));
    drop(c);
    std::fs::remove_file(&path).ok();
}

#[test]
fn a_refused_register_ack_claims_nothing_and_persists_nothing() {
    let (p, rec, path) = fixture(None);
    let ack = json!({ "error": "PAIR_RATE_LIMITED" });
    assert_eq!(on_register_ack(&ack, &p, &rec), RegisterAckVerdict::Refused);
    assert!(!p.handshake_acked(), "a refusal is not a registration");
    assert!(!p.creds.lock().unwrap().is_registered(), "no token was invented");
    std::fs::remove_file(&path).ok();
}

#[test]
fn a_register_ack_with_neither_error_nor_token_is_not_a_registration() {
    // An ack that answers nothing must not be read as a yes — the watchdog has
    // to keep chasing it (this is the "you must not report success if you can't answer" red line).
    let (p, rec, path) = fixture(None);
    let ack = json!({ "short_code": "1234", "expires_in_ms": 300_000 });
    assert_eq!(on_register_ack(&ack, &p, &rec), RegisterAckVerdict::NoToken);
    assert!(!p.handshake_acked());
    // The code it DID carry is still captured — a partial ack is not a lost one.
    assert_eq!(p.short_code.lock().unwrap().as_ref().map(|s| s.code.clone()), Some("1234".into()));
    std::fs::remove_file(&path).ok();
}

#[test]
fn an_accepted_reconnect_ack_marks_the_handshake_too() {
    // RV-34's main win: the reconnect leg now produces the SAME signal, so the
    // pump's watchdog covers it. Before this, the reconnect ack closed a latch
    // that nothing local could observe.
    let (p, rec, path) = fixture(Some("fm_tok"));
    let ack = json!({ "pc_id": "pc-9", "room_uuid": "room-9", "connectedMobiles": [] });
    assert_eq!(on_reconnect_ack(&ack, &p, &rec), ReconnectAckVerdict::Accepted);
    assert!(p.handshake_acked());
    let c = p.creds.lock().unwrap();
    assert_eq!(c.pc_id.as_deref(), Some("pc-9"), "the ack's ids are adopted");
    assert_eq!(c.room_uuid.as_deref(), Some("room-9"));
    drop(c);
    std::fs::remove_file(&path).ok();
}

#[test]
fn a_dead_token_reconnect_ack_drops_both_the_token_and_the_claim() {
    let (p, rec, path) = fixture(Some("fm_tok_dead"));
    rec.on_join("m1");
    p.mark_handshake_acked("an earlier ack on this same socket");
    let ack = json!({ "error": "AUTH_TOKEN_INVALID" });
    assert_eq!(on_reconnect_ack(&ack, &p, &rec), ReconnectAckVerdict::DeadToken);
    assert!(!p.creds.lock().unwrap().is_registered(), "the dead token is gone");
    assert!(!p.handshake_acked(), "…and so is any claim that the server knows us");
    assert_eq!(rec.count(), 0, "the room association is gone with it");
    std::fs::remove_file(&path).ok();
}

// ── RV-08: the register leg reads the roster the server has been sending ──

#[test]
fn the_register_ack_roster_reaches_the_reconciler_like_the_reconnect_one_does() {
    // The defect: server-core grew `connectedMobiles` on the REGISTER ack in
    // 0.2.18 and this side never read it, so a desktop that came back through
    // register (credential file gone / reinstall) sat at mobile_count=0 with a
    // phone in the room — server_ready never opened, the tray said 0 phones.
    let (p, rec, path) = fixture(None);
    let ack = json!({ "token": "t", "connectedMobiles": ["m2", "m1"] });
    assert_eq!(on_register_ack(&ack, &p, &rec), RegisterAckVerdict::Accepted);
    assert_eq!(rec.count(), 2, "the roster was applied, not dropped on the floor");
    assert_eq!(rec.ids(), ids(&["m1", "m2"]));
    std::fs::remove_file(&path).ok();
}

#[test]
fn an_empty_register_roster_is_an_honest_zero_not_a_kept_old_value() {
    let (p, rec, path) = fixture(None);
    rec.reconcile(&ids(&["stale-1", "stale-2"])); // no join stamp → no suppress
    assert_eq!(rec.count(), 2);
    let ack = json!({ "token": "t", "connectedMobiles": [] });
    assert_eq!(on_register_ack(&ack, &p, &rec), RegisterAckVerdict::Accepted);
    assert_eq!(rec.count(), 0, "the server says the room is empty — say so");
    std::fs::remove_file(&path).ok();
}

#[test]
fn a_roster_the_server_never_sent_leaves_the_set_alone() {
    // ABSENT is not EMPTY: a server too old to send the field must not zero a
    // presence the join events already proved.
    let (p, rec, path) = fixture(None);
    rec.reconcile(&ids(&["m1"]));
    let ack = json!({ "token": "t" });
    assert_eq!(on_register_ack(&ack, &p, &rec), RegisterAckVerdict::Accepted);
    assert_eq!(rec.ids(), ids(&["m1"]), "silence changed nothing");
    std::fs::remove_file(&path).ok();
}

#[test]
fn the_register_leg_inherits_the_joined_suppress_protection_too() {
    // Shared implementation, shared guard (GA-26 / 07 §6): a phone that joined
    // DURING the handshake is not zeroed by the ack's stale-empty snapshot —
    // and that now holds on both legs, because there is only one copy of it.
    let (p, rec, path) = fixture(None);
    rec.on_join("m1");
    let ack = json!({ "token": "t", "connectedMobiles": [] });
    assert_eq!(on_register_ack(&ack, &p, &rec), RegisterAckVerdict::Accepted);
    assert_eq!(rec.count(), 1, "the fresh join survives the empty register ack");
    std::fs::remove_file(&path).ok();
}

#[test]
fn the_reconnect_leg_roster_behaves_exactly_as_it_did_before_the_extraction() {
    // Regression fence for the GA-26 behaviour that was moved, not changed.
    let (p, rec, path) = fixture(Some("fm_tok"));
    rec.on_join("residue-1");
    rec.on_join("residue-2");
    let ack = json!({ "connectedMobiles": ["phone-A"] });
    assert_eq!(on_reconnect_ack(&ack, &p, &rec), ReconnectAckVerdict::Accepted);
    assert_eq!(rec.ids(), ids(&["phone-A"]), "whole-set replace, never a merge");
    std::fs::remove_file(&path).ok();
}

// ── RV-新C: the same roster also tells the capsule latch WHICH channel ────

#[test]
fn a_register_ack_roster_makes_this_channel_current_after_a_restart() {
    // The user-visible regression: desktop restarts, the phone is already in the
    // CLOUD room, so no pc:mobile-joined will ever arrive. The latch's fallback
    // here is LAN, so a cloud primary can only come from this ack.
    let (p, rec, adm, path) = fixture_on(None, Channel::Cloud);
    assert_eq!(adm.primary(), Channel::Lan, "before the ack: the process default");
    let ack = json!({ "token": "t", "connectedMobiles": ["m1"] });
    assert_eq!(on_register_ack(&ack, &p, &rec), RegisterAckVerdict::Accepted);
    assert_eq!(adm.primary(), Channel::Cloud, "inject and the capsule follow the phone");
    assert_eq!(adm.owner(), None, "…and the roster still named no OWNER");
    std::fs::remove_file(&path).ok();
}

#[test]
fn the_reconnect_leg_feeds_the_latch_too() {
    // Both legs, one implementation — the copy nobody updates is always the one
    // running on the machine with the bug (the reason apply_connected_mobiles is
    // a function at all).
    let (p, rec, adm, path) = fixture_on(Some("fm_tok"), Channel::Cloud);
    let ack = json!({ "connectedMobiles": ["m1"] });
    assert_eq!(on_reconnect_ack(&ack, &p, &rec), ReconnectAckVerdict::Accepted);
    assert_eq!(adm.primary(), Channel::Cloud);
    std::fs::remove_file(&path).ok();
}

#[test]
fn an_empty_ack_roster_does_not_claim_this_channel() {
    // THE REVERSE ASSERTION: "the server sent back a roster" must not be read as
    // "this channel has a phone". An empty room is evidence AGAINST, and it leaves primary
    // on the process default.
    let (p, rec, adm, path) = fixture_on(None, Channel::Cloud);
    let ack = json!({ "token": "t", "connectedMobiles": [] });
    assert_eq!(on_register_ack(&ack, &p, &rec), RegisterAckVerdict::Accepted);
    assert_eq!(adm.primary(), Channel::Lan, "an empty room claims nothing");
    std::fs::remove_file(&path).ok();
}

#[test]
fn a_roster_the_server_never_sent_never_reaches_the_latch() {
    // ABSENT ≠ EMPTY, upheld once: `apply_connected_mobiles` returns before both
    // readers, so a pre-RV-08 server cannot retract channel evidence either.
    let (p, rec, adm, path) = fixture_on(None, Channel::Cloud);
    rec.on_join("m1");
    adm.observe_roster(Channel::Cloud, &["m1".to_string()]);
    assert_eq!(adm.primary(), Channel::Cloud);
    let ack = json!({ "token": "t" }); // no connectedMobiles at all
    assert_eq!(on_register_ack(&ack, &p, &rec), RegisterAckVerdict::Accepted);
    assert_eq!(adm.primary(), Channel::Cloud, "silence changed nothing, here too");
    std::fs::remove_file(&path).ok();
}

#[test]
fn a_suppressed_empty_roster_is_not_believed_by_the_latch_either() {
    // One snapshot, one verdict: JOINED_SUPPRESS judged this ack's empty roster
    // stale for PRESENCE, so it must not be trusted to retract the channel
    // evidence in the same breath.
    let (p, rec, adm, path) = fixture_on(None, Channel::Cloud);
    adm.observe_roster(Channel::Cloud, &["m1".to_string()]);
    rec.on_join("m1"); // arms JOINED_SUPPRESS
    let ack = json!({ "token": "t", "connectedMobiles": [] });
    assert_eq!(on_register_ack(&ack, &p, &rec), RegisterAckVerdict::Accepted);
    assert_eq!(rec.count(), 1, "the fresh join survived (pre-existing behaviour)");
    assert_eq!(adm.primary(), Channel::Cloud, "…and so did the channel it implies");
    std::fs::remove_file(&path).ok();
}

// ── B4: the same roster also settles "is the holder pinned to this channel still there" ────────

#[test]
fn an_applied_empty_ack_roster_releases_a_capsule_pinned_to_this_channel() {
    // 🔴 THE WIRE ASSERTION for iOS-2 §2-1. The Admission unit tests drive
    // `reconcile_holder` by hand; cut the call in `apply_connected_mobiles` and
    // every one of them stays green while the ghost capsule is back. This test
    // fails on exactly that cut (reverse control: seen red with the release
    // neutered — `Refused` where `Granted` is expected below).
    let (p, rec, adm, path) = fixture_on(Some("fm_tok"), Channel::Cloud);
    // The pc:mobile-joined that pinned the holder arrived HOURS ago; its
    // pc:mobile-left was lost on a socket flap. Deliberately not `rec.on_join`:
    // stamping the reconciler NOW would arm JOINED_SUPPRESS and exercise the
    // Suppressed arm, which is the NEXT test's subject.
    adm.join(Channel::Cloud, "698f5fe3");
    assert_eq!(adm.owner().unwrap().mobile_id, "698f5fe3", "precondition: pinned");
    // The cloud socket comes back and the server's confirmed roster says: empty.
    let ack = json!({ "connectedMobiles": [] });
    assert_eq!(on_reconnect_ack(&ack, &p, &rec), ReconnectAckVerdict::Accepted);
    assert_eq!(adm.owner(), None, "the ghost holder is reconciled away");
    // …and the door is open: the iPad on LAN is admitted as primary, where the
    // real device was told "another phone is occupying this PC" until an app restart.
    assert_eq!(adm.join(Channel::Lan, "6a18ecd2"), Verdict::Granted);
    assert_eq!(adm.primary(), Channel::Lan);
    std::fs::remove_file(&path).ok();
}

#[test]
fn a_suppressed_empty_roster_never_evicts_the_holder() {
    // The flap-shaped protection, as the desktop sees it: a stale-empty snapshot
    // racing the holder's fresh join was judged unusable for PRESENCE
    // (JOINED_SUPPRESS), so it must not be believed about the CAPSULE in the
    // same breath — same one-snapshot-one-verdict rule as the channel evidence.
    let (p, rec, adm, path) = fixture_on(Some("fm_tok"), Channel::Cloud);
    rec.on_join("m1"); // arms JOINED_SUPPRESS
    adm.join(Channel::Cloud, "m1");
    let ack = json!({ "connectedMobiles": [] });
    assert_eq!(on_reconnect_ack(&ack, &p, &rec), ReconnectAckVerdict::Accepted);
    assert_eq!(rec.count(), 1, "the fresh join survived (pre-existing behaviour)");
    assert_eq!(adm.owner().unwrap().mobile_id, "m1", "…and so did its capsule");
    std::fs::remove_file(&path).ok();
}

#[test]
fn an_applied_roster_naming_the_holder_keeps_it_across_the_wire_too() {
    // The server's grace worked: the flapping phone was back in time to answer
    // the liveness probe, so the confirmed roster names it — this side must not
    // second-guess that verdict.
    let (p, rec, adm, path) = fixture_on(Some("fm_tok"), Channel::Cloud);
    adm.join(Channel::Cloud, "m1");
    let ack = json!({ "connectedMobiles": ["m1"] });
    assert_eq!(on_reconnect_ack(&ack, &p, &rec), ReconnectAckVerdict::Accepted);
    assert_eq!(adm.owner().unwrap().mobile_id, "m1");
    std::fs::remove_file(&path).ok();
}

#[test]
fn a_session_with_no_latch_behaves_exactly_as_it_did_before() {
    // The headless / single-socket shape (the golden example, every other test in
    // this file): `admission: None` ⇒ the roster has ONE reader again and nothing
    // in the ack path can panic on the absent latch.
    let (p, rec, path) = fixture(None);
    let ack = json!({ "token": "t", "connectedMobiles": ["m1", "m2"] });
    assert_eq!(on_register_ack(&ack, &p, &rec), RegisterAckVerdict::Accepted);
    assert_eq!(rec.count(), 2);
    std::fs::remove_file(&path).ok();
}

#[test]
fn an_expired_account_reconnect_ack_keeps_the_pairing_and_fires_the_hook() {
    // #6 zombie-room gate: the server now refuses pc:reconnect with
    // AUTH_TOKEN_EXPIRED when the handshake jwt lapsed. That refusal is about
    // the ACCOUNT — wiping the device token here would force every paired
    // phone to re-pair over an account-key lapse, the exact cost shell/cloud.rs
    // deliberately avoids on live-socket auth:expired.
    let hits = Arc::new(AtomicUsize::new(0));
    let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let (h, s) = (hits.clone(), seen.clone());
    let mut creds = Credentials::fresh("PC");
    creds.accept_registration("fm_tok_alive", Some("pc-1".into()), Some("room-1".into()));
    let path = temp_cred_path();
    let p = Pairing::new(
        Arc::new(Mutex::new(creds)),
        Arc::new(path.clone()),
        Arc::new(Mutex::new(None)),
        Some(Arc::new(move |code: &str, _a: RefusalAuthority| {
            h.fetch_add(1, Ordering::SeqCst);
            s.lock().unwrap().push(code.to_string());
        })),
        Channel::Cloud,
        None,
        SessionGenerations::new(),
    );
    let rec = Arc::new(Reconciler::new(Arc::new(AtomicUsize::new(0))));
    p.mark_handshake_acked("an earlier ack on this same socket");

    let ack = json!({ "error": "AUTH_TOKEN_EXPIRED" });
    assert_eq!(on_reconnect_ack(&ack, &p, &rec), ReconnectAckVerdict::AccountRefused);
    assert!(
        p.creds.lock().unwrap().is_registered(),
        "the PAIRING credential survives an account refusal"
    );
    assert!(!p.handshake_acked(), "…while this connection is no longer confirmed");
    assert_eq!(hits.load(Ordering::SeqCst), 1, "the shell hook heard the refusal");
    assert_eq!(seen.lock().unwrap().as_slice(), ["AUTH_TOKEN_EXPIRED"]);
    std::fs::remove_file(&path).ok();
}

#[test]
fn an_unverifiable_reconnect_ack_keeps_the_token_and_never_fires_the_hook() {
    // A11/F2-a (WP-8, 2026-09-02) — a multi-node replica could not confirm
    // this token either way. Unlike AUTH_TOKEN_EXPIRED (an account verdict,
    // hook fires) this is evidence about NEITHER the account nor the device —
    // it is evidence about this node's ability to answer right now, so the
    // hook must stay silent (report_refusal's RefusalAuthority::
    // IdentityHandshake would otherwise let shell::cloud::auth_failure_hook
    // read it as a credential verdict worth tearing the session down over).
    let hits = Arc::new(AtomicUsize::new(0));
    let h = hits.clone();
    let mut creds = Credentials::fresh("PC");
    creds.accept_registration("fm_tok_alive", Some("pc-1".into()), Some("room-1".into()));
    let path = temp_cred_path();
    let p = Pairing::new(
        Arc::new(Mutex::new(creds)),
        Arc::new(path.clone()),
        Arc::new(Mutex::new(None)),
        Some(Arc::new(move |_code: &str, _a: RefusalAuthority| {
            h.fetch_add(1, Ordering::SeqCst);
        })),
        Channel::Cloud,
        None,
        SessionGenerations::new(),
    );
    let rec = Arc::new(Reconciler::new(Arc::new(AtomicUsize::new(0))));
    rec.on_join("m1");
    p.mark_handshake_acked("an earlier ack on this same socket");

    let ack = json!({ "error": "AUTH_TOKEN_UNVERIFIABLE" });
    assert_eq!(on_reconnect_ack(&ack, &p, &rec), ReconnectAckVerdict::Unverifiable);
    assert!(
        p.creds.lock().unwrap().is_registered(),
        "the pairing credential must survive — the server explicitly did not \
         claim it was bad"
    );
    assert!(
        !p.handshake_acked(),
        "…while this connection is marked unconfirmed, so the register/reconnect \
         watchdog will ask again"
    );
    assert_eq!(
        rec.count(),
        1,
        "the room association is untouched — unlike DeadToken, nothing here is a \
         verdict about the PAIRING"
    );
    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "no account refusal was invented; the hook must not fire"
    );
    std::fs::remove_file(&path).ok();
}

#[test]
fn an_invalid_token_reconnect_ack_still_takes_the_recovery_path_not_the_hook() {
    // The collision guard: AUTH_TOKEN_INVALID also answers a plain dead DEVICE
    // token (pinned server-side in pc-reconnect-account-auth.test.ts), so it
    // must keep meaning recovery — token cleared, register follows, hook silent.
    let hits = Arc::new(AtomicUsize::new(0));
    let h = hits.clone();
    let mut creds = Credentials::fresh("PC");
    creds.accept_registration("fm_tok_dead", None, None);
    let path = temp_cred_path();
    let p = Pairing::new(
        Arc::new(Mutex::new(creds)),
        Arc::new(path.clone()),
        Arc::new(Mutex::new(None)),
        Some(Arc::new(move |_code: &str, _a: RefusalAuthority| {
            h.fetch_add(1, Ordering::SeqCst);
        })),
        Channel::Cloud,
        None,
        SessionGenerations::new(),
    );
    let rec = Arc::new(Reconciler::new(Arc::new(AtomicUsize::new(0))));
    let ack = json!({ "error": "AUTH_TOKEN_INVALID" });
    assert_eq!(on_reconnect_ack(&ack, &p, &rec), ReconnectAckVerdict::DeadToken);
    assert!(!p.creds.lock().unwrap().is_registered(), "dead token cleared (recovery)");
    assert_eq!(hits.load(Ordering::SeqCst), 0, "no account refusal was invented");
    std::fs::remove_file(&path).ok();
}

// The refusal-vocabulary tests (`account_auth_failures_are_exactly_the_two_frozen_
// codes`, the two hook tests, and the RefusalAuthority pair) moved to
// `refusal_tests.rs` at this file's 800-line cap. They pin `socket::refusal`, so
// they now sit beside it.

#[test]
fn a_code_without_a_server_ttl_never_invents_a_deadline() {
    // GA-18: a pre-GA-18 sidecar sends no expires_in_ms. The desktop must NOT
    // fill in "5 minutes" itself — that constant belongs to the server's
    // governor, and a UI copy of it drifts the moment either side changes.
    let s = ShortCodeState::new("1234".into(), None);
    assert_eq!(s.code, "1234");
    assert!(s.expires_at.is_none());
    assert_eq!(s.remaining_ms(), None);
}

#[test]
fn a_ttl_becomes_a_deadline_and_saturates_at_zero_once_past() {
    let s = ShortCodeState::new("1234".into(), Some(300_000));
    let deadline = s.expires_at.expect("deadline captured");
    // Counted from the deadline, not re-derived from the duration.
    let left = s
        .remaining_ms_at(deadline - Duration::from_millis(1_000))
        .expect("some remaining");
    assert_eq!(left, 1_000);
    // Past the deadline: 0, never a negative or a wrapped u64.
    assert_eq!(s.remaining_ms_at(deadline), Some(0));
    assert_eq!(s.remaining_ms_at(deadline + Duration::from_secs(60)), Some(0));
}

#[test]
fn begin_closing_is_one_way_and_idempotent() {
    let (p, _rec, _path) = fixture(Some("fm_tok"));
    assert!(!p.is_closing(), "a fresh session is not closing");
    p.begin_closing();
    p.begin_closing(); // second call must not panic and must not un-set it
    assert!(p.is_closing(), "there is no path back: this session is over");
    // It is a DIFFERENT question from RV-34's handshake judgment, which is
    // per-connection and does move both ways. Conflating them would give one flag
    // two meanings — and `clear_handshake_ack` runs on every socket close, so a
    // shared flag would un-close a closing session on its way out.
    p.mark_handshake_acked("test");
    p.clear_handshake_ack("socket closed");
    assert!(p.is_closing(), "the teardown flag survives a handshake flap");
}

#[test]
fn r8_is_registered_never_precedes_roster_recorded() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    // 1. Register leg: while Reconciler::room lock is held, handshake_acked() must NOT flip true
    //    before apply_connected_mobiles records connectedMobiles.
    let (p_reg, rec_reg, adm_reg, path_reg) = fixture_on(None, Channel::Cloud);
    let early_reg = Arc::new(AtomicBool::new(false));
    let p_r2 = p_reg.clone();
    let rec_r2 = rec_reg.clone();
    let h_reg = rec_reg.with_snapshot(|_| {
        let h = std::thread::spawn(move || {
            on_register_ack(&json!({ "token": "t", "connectedMobiles": ["m1"] }), &p_r2, &rec_r2)
        });
        let dl = Instant::now() + Duration::from_millis(80);
        while Instant::now() < dl {
            if p_reg.handshake_acked() {
                early_reg.store(true, Ordering::SeqCst);
                break;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        h
    });
    assert_eq!(h_reg.join().unwrap(), RegisterAckVerdict::Accepted);
    assert!(
        !early_reg.load(Ordering::SeqCst),
        "pc:register set handshake_acked/is_registered BEFORE recording connectedMobiles"
    );
    assert_eq!(adm_reg.primary(), Channel::Cloud);
    std::fs::remove_file(&path_reg).ok();

    // 2. Reconnect leg: same ordering guarantee.
    let (p_rec, rec_rec, adm_rec, path_rec) = fixture_on(Some("fm_tok"), Channel::Cloud);
    let early_rec = Arc::new(AtomicBool::new(false));
    let p_c2 = p_rec.clone();
    let rec_c2 = rec_rec.clone();
    let h_rec = rec_rec.with_snapshot(|_| {
        let h = std::thread::spawn(move || {
            on_reconnect_ack(&json!({ "connectedMobiles": ["m1"] }), &p_c2, &rec_c2)
        });
        let dl = Instant::now() + Duration::from_millis(80);
        while Instant::now() < dl {
            if p_rec.handshake_acked() {
                early_rec.store(true, Ordering::SeqCst);
                break;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        h
    });
    assert_eq!(h_rec.join().unwrap(), ReconnectAckVerdict::Accepted);
    assert!(
        !early_rec.load(Ordering::SeqCst),
        "pc:reconnect set handshake_acked/is_registered BEFORE recording connectedMobiles"
    );
    assert_eq!(adm_rec.primary(), Channel::Cloud);
    std::fs::remove_file(&path_rec).ok();
}

#[test]
fn identity_handshake_refusal_marks_auth_refused_while_verb_refusal_does_not() {
    let cloud_fixture = || {
        let mut creds = Credentials::fresh("Test PC");
        creds.accept_registration("fm_tok", None, None);
        let path = temp_cred_path();
        let p = Pairing::new(
            Arc::new(Mutex::new(creds)),
            Arc::new(path.clone()),
            Arc::new(Mutex::new(None)),
            Some(Arc::new(|_, _| {})),
            Channel::Cloud,
            None,
            SessionGenerations::new(),
        );
        (p, path)
    };

    let (p_verb, path_v) = cloud_fixture();
    p_verb.report_verb_refusal("pc:list-mobiles", "PCS_LIMIT_EXCEEDED");
    assert!(!p_verb.is_auth_refused(), "device-page verb refusal must not invalidate Cloud session");

    let (p_hs, path_h) = cloud_fixture();
    p_hs.report_refusal("pc:register", "PCS_LIMIT_EXCEEDED");
    assert!(p_hs.is_auth_refused(), "IdentityHandshake refusal must invalidate Cloud session");
    std::fs::remove_file(&path_v).ok();
    std::fs::remove_file(&path_h).ok();
}

// 0.2.66 — the PCID cache, in its own file (this one is close to the source cap
// too). Declared HERE rather than from pairing.rs so it inherits `fixture` above
// instead of growing a second copy of it.
#[path = "pairing_pcid_tests.rs"]
mod pcid;

// F-3 Fix#1 / closing-gate family, in its own file (this one hit the source
// cap again) for the same reason: it inherits `fixture` / `build_in` /
// `ShortCodeState` from here instead of growing a second copy of them.
#[path = "pairing_closing_gate_tests.rs"]
mod closing_gate;
