// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §6 (connect layer — both channels resident)
//   docs/decisions/2026-07-26-dual-channel-spec-misref.md (GA-28 misref fix)
//   docs/rebuild/05-DATA-MODEL.md §7 (Cloud KEY = account JWT. ⚠️ 05 §7 says
//     "7-day TTL" — true until owner ruling 2026-08-27 §R1 made the default 100
//     years: docs/decisions/2026-08-27-owner-persistent-login-and-routing-order.md)
//   docs/ui-design/REDESIGN-PLAN.md §5.2 (device page dual channel cards: local LAN / cloud relay)
//   docs/archive/strategy/R6-BACKLOG-AND-PLAN.md T-2
//   *** HUMAN-AUDIT SENSITIVE (pairing/auth) ***
//
// The `app`-feature control layer for the CLOUD RELAY channel: the managed
// CloudConfig (endpoint + Cloud Key + which channel is active), the device-page
// commands, and the fail-loud teardown that runs when the relay refuses our key.
//
// TWO RULES THIS FILE EXISTS TO ENFORCE:
//   1. The Cloud Key never leaves the Rust side in the clear. `CloudStatusDto`
//      carries only `key_set` + a 6-char HEAD (the JWT's fixed algorithm-header
//      prefix) — never the key, and no forensic line ever prints more than that.
//   2. A refused / expired key is LOUD: the key is dropped, the channel stays
//      selected in a logged-out state, and the device page says 「云端登录已过期，
//      请重新粘贴 Cloud Key」 ("cloud login has expired, please paste the Cloud Key again"). It never silently reverts to the LAN channel and
//      pretends everything is fine.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use crate::socket::blocking::run_blocking;

use tauri::{AppHandle, Emitter, Manager, State};

use crate::cloud_account_outcome;
use crate::forensic;
use crate::socket::bridge;
use crate::socket::channel::{self, Channel, CloudConfig, KEY_MALFORMED};
use crate::socket::cloud_endpoint::{self, EndpointMigration};
use crate::socket::refusal::{is_account_auth_failure, next_dial_can_register, AuthFailureHook, RefusalAuthority};
use crate::socket::session_stop::withdraw_cloud_sessions;

use super::sidecar_ctl;

/// Managed cloud-channel state (one per desktop process).
pub struct CloudState {
    path: PathBuf,
    cfg: Mutex<CloudConfig>,
    disk: Mutex<()>,
}

impl Default for CloudState {
    fn default() -> Self {
        Self::load()
    }
}

impl CloudState {
    /// Read the persisted config (DPAPI). A missing / unreadable file loads as the
    /// default = LAN active, no key — never a crash, never a half state.
    pub fn load() -> Self {
        let path = channel::cloud_config_path();
        let cfg = CloudConfig::load(&path);
        Self { path, cfg: Mutex::new(cfg), disk: Mutex::new(()) }
    }

    #[cfg(test)]
    fn from_path_for_test(path: PathBuf) -> Self {
        Self { path, cfg: Mutex::new(CloudConfig::default()), disk: Mutex::new(()) }
    }

    pub fn snapshot(&self) -> CloudConfig {
        self.cfg.lock().map(|c| c.clone()).unwrap_or_default()
    }

    // RV-新B — `active_channel()` used to live here and it is GONE. It read
    // `CloudConfig.active`, a flag whose only writer (the device page's 「set as
    // primary channel」)
    // owner's 2026-07-30 ruling ② deleted, so it had become a constant `false` that every caller
    // was reading as 「which channel is current」. That question belongs to `socket::admission`
    // (「which phone was admitted」⇒「which channel carries runtime traffic」) and is now asked there — see
    // `shell::current_channel`. This file answers only 「can this cloud key be used」.

    fn update_with(
        &self,
        f: impl FnOnce(&mut CloudConfig),
        save: impl FnOnce(&CloudConfig, &std::path::Path) -> Result<(), String>,
    ) -> CloudConfig {
        let _disk = self.disk.lock().unwrap_or_else(|p| p.into_inner());
        let snap = {
            let mut g = self.cfg.lock().unwrap_or_else(|p| p.into_inner());
            f(&mut g);
            g.clone()
        };
        if let Err(e) = save(&snap, &self.path) {
            forensic::record("cloud", &format!("config save FAILED: {e}"));
        }
        snap
    }

    /// Mutate + persist under one lock, returning the new snapshot. A save failure
    /// is recorded (the in-memory state still moves — the user's action took
    /// effect for this session and the log says the disk write did not).
    fn update(&self, f: impl FnOnce(&mut CloudConfig)) -> CloudConfig {
        self.update_with(f, |g, p| g.save(p).map_err(|e| e.to_string()))
    }

    /// C7 — retire a stored relay address that this product no longer hands out.
    /// `Some(_)` = the config was rewritten and persisted; `None` = untouched,
    /// which is the answer on every read after the first (and on every read of an
    /// endpoint that is anything other than a listed retired value).
    ///
    /// Deliberately NOT written on top of `update`: that helper saves
    /// unconditionally, and `cloud_status` is called on every page mount. Decide
    /// and write under ONE lock so two windows reading at once cannot both migrate
    /// and log the same rewrite twice.
    fn migrate_endpoint(&self, canonical: &str, legacy: &[String]) -> Option<EndpointMigration> {
        // Pre-check under `cfg` alone (then drop it) so no-op page mounts never
        // contend on `disk` while still keeping strict `disk -> cfg` write order.
        {
            let g = self.cfg.lock().unwrap_or_else(|p| p.into_inner());
            cloud_endpoint::plan_migration(&g.endpoint, canonical, legacy)?;
        }
        let _disk = self.disk.lock().unwrap_or_else(|p| p.into_inner());
        let (migration, snap) = {
            let mut g = self.cfg.lock().unwrap_or_else(|p| p.into_inner());
            let migration = cloud_endpoint::migrate(&mut g, canonical, legacy)?;
            (migration, g.clone())
        };
        if let Err(e) = snap.save(&self.path) {
            // The value moved in memory for this session and the disk did not:
            // say so, exactly like `update` does. The next launch will simply see
            // the retired address again and re-run this.
            forensic::record("cloud", &format!("config save FAILED after endpoint migration: {e}"));
        }
        Some(migration)
    }
}

/// The device-page / capsule DTO. Field names are snake_case on the wire, the
/// same convention as `PairingInfo` / `SidecarStatusDto`.
#[derive(serde::Serialize, Clone)]
pub struct CloudStatusDto {
    // RV-新B — there used to be a `channel` here ("the active channel tag"), fed by
    // `CloudConfig.active`. It is gone, and deliberately NOT re-fed from admission:
    // this DTO is pushed only when the cloud CONFIG changes, while 「the current
    // channel」 moves
    // when a phone joins or leaves. Answering it from here would have been a value
    // that goes stale on the very edge it describes. The frontend reads the
    // CONNECTION frame's own `channel`/`primary` instead — the one payload that IS
    // pushed on that edge and can also be pulled (`connection_snapshot`).
    /// The configured relay endpoint (`""` until the user saves one — the DEFAULT
    /// lives in @flowmic/protocol on the frontend, never as a literal in Rust).
    pub endpoint: String,
    /// Whether a Cloud Key is stored. The key itself NEVER crosses this boundary.
    pub key_set: bool,
    /// First 6 chars of the key (its `{"alg":"HS256"…}` header prefix) — a
    /// presence marker, not key material.
    pub key_head: Option<String>,
    /// The plan the key asserts (display-only, unverified claim).
    pub plan: Option<String>,
    /// The account id the key asserts. NOT the email — the email only exists
    /// behind `/api/me`, which this build does not call, so the UI must not
    /// pretend to know it.
    pub subject: Option<String>,
    /// The key's `exp` claim (unix seconds), when it states one.
    pub expires_at: Option<i64>,
    /// Fail-loud verdict: `ready|rejected|no_endpoint|no_key|key_expired`.
    pub readiness: String,
    /// The rejection code behind a `rejected` verdict (server `AUTH_TOKEN_*`, or
    /// the local `KEY_MALFORMED`).
    pub auth_error: Option<String>,
}

fn dto(app: &AppHandle, cfg: &CloudConfig) -> CloudStatusDto {
    let claims = cfg.claims().unwrap_or_default();
    // Card E-D: the local expiry reading is a hint the relay can overrule — a
    // key it accepted on the live session is not shown as expired
    // (`CloudReadiness::shown`). `build_sink` re-emits this DTO whenever the
    // cloud session's `registered` flips, so the overrule tracks the session.
    let relay_accepted = sidecar_ctl::is_registered_on(app, Channel::Cloud);
    let readiness = cfg.readiness(channel::now_secs()).shown(relay_accepted);
    CloudStatusDto {
        endpoint: cfg.endpoint.clone(),
        key_set: cfg.jwt.is_some(),
        key_head: cfg.key_head(),
        plan: claims.plan,
        subject: claims.subject,
        expires_at: claims.exp,
        readiness: readiness.tag().to_string(),
        auth_error: cfg.auth_error.clone(),
    }
}

/// The current config, for the sidecar control layer's channel decisions.
pub fn snapshot(app: &AppHandle) -> CloudConfig {
    let state: State<CloudState> = app.state();
    state.snapshot()
}

/// Broadcast the cloud status to BOTH windows (device page card + capsule channel
/// label). A global emit, same mechanism as the sidecar-state channel.
pub fn emit_state(app: &AppHandle) {
    let cfg = snapshot(app);
    if let Ok(v) = serde_json::to_value(dto(app, &cfg)) {
        let _ = app.emit(bridge::channel::CLOUD_STATE, v);
    }
}

/// The auth-failure hook handed to a CLOUD socket session (T-2 ⑤).
///
/// Runs on a socket.io callback thread, so the teardown is moved onto a fresh
/// thread: dropping the `DesktopSocket` disconnects the client and JOINS its pump,
/// which must never happen from inside that client's own event handler.
///
/// An account-level refusal (`AUTH_TOKEN_EXPIRED` / `AUTH_TOKEN_INVALID` /
/// `auth:expired`) **arriving on the identity handshake** DROPS the Cloud Key so
/// the next start cannot re-dial a dead key; any other register refusal is
/// recorded loudly but keeps the key (a malformed payload or a registry error is
/// not the user's key going bad). The cloud PAIRING credential is deliberately
/// left alone in every case — it belongs to the relay's room, and wiping it would
/// force every paired phone to re-pair just because the account key lapsed.
///
/// 🔴 THE SENTENCE THAT USED TO BE HERE WAS FALSE, AND ITS FALSENESS COST THE
/// USER'S LOGIN. It read: 「the ONE thing that still produces this refusal is a
/// key that really was rejected」. It was written when the only producers were
/// `pc:register` / `pc:reconnect`; four days later five device-page verbs were
/// wired to this same hook, and `pc:list-mobiles` racing a cold start's handshake
/// became by far the most common producer. Four sign-outs on dev-pc-a between
/// 2026-08-30 and 2026-09-01 were all that shape, the handshake ack landing
/// 56–335 ms after the refusal every time. The claim did not become false because
/// it was careless — it became false because it asserted something about OTHER
/// code, and that code changed while this sentence could not (反 façade ④).
/// What pins the current claim is [`RefusalAuthority`]: the producer now has to
/// say which conversation it belongs to, and the compiler makes it say so.
pub(in crate::shell) fn handle_auth_failure_in(
    (code, authority, refused_jwt, dialed_to_register): (&str, RefusalAuthority, Option<&str>, bool),
    update_cfg: impl FnOnce(&mut dyn FnMut(&mut CloudConfig)),
    mut on_withdraw: impl FnMut(),
    clear_slot: impl FnOnce(),
    reconcile: impl FnOnce(),
    emit: impl FnOnce(),
) {
    let account_code = is_account_auth_failure(code) || code == "auth:expired";
    let account_level = account_code && authority == RefusalAuthority::IdentityHandshake;
    // Not kept as the account's answer: a stored refusal stops every later dial, also after a
    // restart (`CloudConfig::readiness`), and here the next dial is the cure (NR-377).
    let next_dial_cures = next_dial_can_register(code, authority, dialed_to_register);
    let mut accepted = false;
    update_cfg(&mut |c| {
        if !auth_failure_accepts_key(c.jwt.as_deref(), refused_jwt) {
            return;
        }
        accepted = true;
        if account_level {
            c.clear_key(Some(code));
            on_withdraw();
        } else if !next_dial_cures {
            c.auth_error = Some(code.to_string());
        }
    });
    if !accepted {
        forensic::record(
            "cloud",
            &format!("stale auth refusal ignored ({code}): active Cloud Key changed"),
        );
        if stale_handshake_clears_slot(authority) {
            clear_slot();
            reconcile();
        }
        return;
    }
    forensic::record(
        "cloud",
        &format!(
            "relay refused identity ({code}) — account_level={account_level} \
             (code_is_account={account_code} authority={authority:?} next_dial_cures={next_dial_cures})"
        ),
    );
    eprintln!("[flowmic] cloud relay refused identity: {code}");
    if authority == RefusalAuthority::IdentityHandshake {
        clear_slot();
        reconcile();
    }
    emit();
}

pub fn auth_failure_hook(app: &AppHandle, refused_jwt: Option<String>, session_tag: u64) -> AuthFailureHook {
    let app = app.clone();
    // Read before the handshake can drop the token: it decided which node this dial went to.
    let dialed_to_register = sidecar_ctl::cloud_registration_due();
    Arc::new(move |code: &str, authority: RefusalAuthority| {
        let app = app.clone();
        let code = code.to_string();
        let refused_jwt = refused_jwt.clone();
        std::thread::spawn(move || {
            let state: State<CloudState> = app.state();
            handle_auth_failure_in(
                (&code, authority, refused_jwt.as_deref(), dialed_to_register),
                |apply| {
                    state.update(|c| apply(c));
                },
                withdraw_cloud_sessions,
                || {
                    let _ = super::channel_session::clear_cloud_if_tag(&app, session_tag);
                },
                || sidecar_ctl::reconcile_cloud(&app),
                || emit_state(&app),
            );
        });
    })
}

// ── commands ─────────────────────────────────────────────────────────────────

/// Read the cloud-channel status for the device page / capsule.
///
/// 🔴 THIS READ CARRIES THE ENDPOINT SSOT INWARD AND CAN THEREFORE WRITE ONCE.
/// `canonical` + `legacy` are `DEFAULT_SAAS_ENDPOINT` and `LEGACY_SAAS_ENDPOINTS`
/// from `@flowmic/protocol`, packed by `lib/channel.ts` `cloudEndpointSsot()`.
/// They come in on the READ rather than on a command of their own because:
///   · the migration must run for a user who never re-saves — the stored endpoint
///     is otherwise permanent, and only an EMPTY one falls back to the default;
///   · the Cloud Key never crosses back to the frontend, so the frontend cannot
///     re-save the config itself — the write has to happen on this side;
///   · `channel.rs` forbids an endpoint literal in this crate, so the values have
///     to arrive from the frontend;
///   · `fetchCloudStatus` is the ONE funnel through which the frontend can learn
///     the endpoint, so no call site can forget to bring them, and the DTO that
///     goes back is post-migration by construction.
/// A separate command would have been a call someone can drop — and a status read
/// that answered with the value we had just decided to replace.
///
/// The write is bounded: value equality against a listed retired address, once
/// (the rewrite removes its own trigger), never for a self-hosted endpoint, and
/// never silently — see `socket::cloud_endpoint`.
#[tauri::command]
pub fn cloud_status(
    app: AppHandle,
    state: State<'_, CloudState>,
    canonical: String,
    legacy: Vec<String>,
) -> CloudStatusDto {
    if let Some(m) = state.migrate_endpoint(&canonical, &legacy) {
        forensic::record("cloud", &m.forensic_line());
        // The other window is holding the old address in its own copy of this DTO.
        // Push, or the capsule keeps showing a value that is no longer stored.
        emit_state(&app);
    }
    // ⚠️ NOT a redial, and that is the one bounded gap in this fix. `CloudState`
    // is loaded and `sidecar_ctl::start` dials BEFORE any window's first status
    // read, so the session that is already up on an upgrade launch was dialed at
    // the retired address. It stays there: both hosts are the same box (card C7's
    // measurement), so tearing a live relay session down to re-dial an equivalent
    // address would cost a reconnect to buy nothing. The stored value is corrected
    // within that first read, and the NEXT launch dials the corrected one.
    dto(&app, &state.snapshot())
}

/// Save a pasted Cloud Key + endpoint (the 「paste Cloud Key」 form).
///
/// A value that is not even JWT-shaped is REFUSED and never stored — the status
/// comes back with a `KEY_MALFORMED` rejection so the form says so, rather than
/// storing garbage and failing mysteriously at connect time. A good key re-dials
/// immediately.
#[tauri::command]
pub fn cloud_save_key(app: AppHandle, key: String, endpoint: String) -> CloudStatusDto {
    let key = key.trim().to_string();
    let endpoint = normalise_stored_endpoint(&endpoint);
    if !channel::is_jwt_shaped(&key) || endpoint.is_empty() {
        let state: State<CloudState> = app.state();
        forensic::record("cloud", "Cloud Key rejected locally (not JWT-shaped / no endpoint)");
        let cfg = state.update(|c| {
            if !endpoint.is_empty() {
                c.endpoint = endpoint.clone();
            }
            c.auth_error = Some(KEY_MALFORMED.to_string());
        });
        sidecar_ctl::reconcile_cloud(&app);
        let out = dto(&app, &cfg);
        emit_state(&app);
        return out;
    }
    store_verified_key(&app, &key, &endpoint)
}

fn auth_failure_accepts_key(held: Option<&str>, refused: Option<&str>) -> bool {
    refused.is_some() && held == refused
}

fn stale_handshake_clears_slot(authority: RefusalAuthority) -> bool {
    authority == RefusalAuthority::IdentityHandshake
}

/// Normalise a stored endpoint: trim whitespace and trailing slashes, and ASCII-lowercase
/// only scheme + authority while preserving case-sensitive URL path segments (`A8`/`B8b`).
pub(crate) fn normalise_stored_endpoint(endpoint: &str) -> String {
    let trimmed = endpoint.trim().trim_end_matches('/');
    let Some(scheme_end) = trimmed.find("://") else {
        return trimmed.to_ascii_lowercase();
    };
    let (scheme, after_scheme) = trimmed.split_at(scheme_end);
    let rest = &after_scheme[3..];
    let split = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(split);
    format!(
        "{}://{}{}",
        scheme.to_ascii_lowercase(),
        authority.to_ascii_lowercase(),
        tail
    )
}

fn same_account(prev_key: &str, new_key: &str) -> bool {
    if prev_key == new_key {
        return true;
    }
    match (channel::decode_subject(prev_key), channel::decode_subject(new_key)) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

pub(crate) fn cloud_slot_matches(
    slot_jwt: Option<&str>,
    slot_endpoint: Option<&str>,
    cfg_jwt: Option<&str>,
    cfg_endpoint: &str,
) -> bool {
    let Some(cfg_key) = cfg_jwt else {
        return false;
    };
    let cfg_ep = normalise_stored_endpoint(cfg_endpoint);
    if cfg_ep.is_empty() {
        return false;
    }
    slot_endpoint
        .map(normalise_stored_endpoint)
        .is_some_and(|ep| ep == cfg_ep)
        && slot_jwt.is_some_and(|k| same_account(k, cfg_key))
}

/// Store a verified Cloud Key + endpoint under `CloudState`, then reconcile the
/// Cloud slot against the persisted config (`cloud_save_key` and `shell/cloud_signin.rs`).
pub fn store_verified_key(app: &AppHandle, key: &str, endpoint: &str) -> CloudStatusDto {
    let state: State<CloudState> = app.state();
    let endpoint = normalise_stored_endpoint(endpoint);
    let head: String = key.chars().take(6).collect();
    forensic::record("cloud", &format!("Cloud Key saved (head={head}) endpoint={endpoint}"));
    let mut identity_changed = false;
    let cfg = state.update(|c| {
        if !cloud_slot_matches(c.jwt.as_deref(), Some(&c.endpoint), Some(key), &endpoint) {
            identity_changed = true;
            withdraw_cloud_sessions();
        }
        c.set_key(key, &endpoint);
    });
    if identity_changed {
        sidecar_ctl::clear_cloud_for_identity_change(app);
    }
    if cfg.readiness(channel::now_secs()).is_dialable() {
        crate::socket::redial::reset_for_new_key(Channel::Cloud);
        crate::socket::dial_slot::DialSlots::global().allow_probe_now(Channel::Cloud, "endpoint or key change");
    }
    sidecar_ctl::reconcile_cloud(app);
    let out = dto(app, &cfg);
    emit_state(app);
    out
}

// ── L3 account card: the LIVE account read ─────────────────────────────────────────
//
// Design doc: docs/archive/strategy/2026-08-02-l3-account-card-design.md §3.
//
// Everything the account card used to show (plan / expiry / account id) came out
// of `dto()` above — i.e. out of the JWT's own claims, frozen at the moment the
// key was issued. That made 「套餐」 ("plan/tier") answer 「你签发这把钥匙时是哪一档」
// ("which tier were you on when you issued this key") and made
// 「有效期至」 ("valid until") answer 「这把钥匙什么时候失效」 ("when does this key
// expire") while sitting under a 「套餐」 ("plan/tier") label.
// This command is the other half: it ASKS THE SERVER.
//
// 🔴 It exists in Rust, not in the frontend, for the reason stated at the top of
// this file: the Cloud Key never leaves the Rust side in the clear. The key is
// used here as a Bearer header and is never returned, never logged, never put in
// the DTO — only the two response BODIES cross back.
//
// Zero protocol change: `/api/me` and `/api/cloud/summary` are plain
// Bearer-authenticated HTTP routes that already exist on the relay (server-core
// http/auth-routes.ts + http/console-routes.ts). No socket event was added.
//
// The bodies come back as raw `serde_json::Value` ON PURPOSE. Every judgement
// about what they MEAN (which tier, is the quota exempt, is there a subscription
// expiry at all) lives in one place — `apps/desktop/src/lib/cloud-account.ts` —
// where it is unit-tested against the real payload shapes. A second interpreter
// here would be a second answer to 「which tier is this account」, which is exactly what D1
// created `PlanView` to prevent.

/// How long a single account read may take before it counts as 「could not be reached」.
/// Short on purpose: this is a card refresh, not a transfer — a user who has to
/// wait 30 s to learn we could not reach the server has been told nothing twice.
const ACCOUNT_HTTP_TIMEOUT: Duration = Duration::from_secs(6);

/// The live-account read-out. `outcome` is the ONE field that says what happened,
/// and its values are deliberately NOT collapsed into a bool:
///
///   `ok`            — both reads answered; `me` + `summary` are present.
///   `no_key`        — signed out. Nothing to ask with. Not a failure.
///   `no_endpoint`   — no relay address saved. Also not a failure.
///   `unauthorized`  — the server said 401, and ONLY a 401 (NR-109: a 403 is a
///                     verified credential being refused something, never a
///                     lapsed one). **Actionable**: sign in again.
///   `restricted`    — the server said `403 ACCOUNT_RESTRICTED`. The credential
///                     is FINE; the account is not being served. There is
///                     nothing to press, so it must never share a face with
///                     `unauthorized` — 「sign in again」 there would be a button
///                     that succeeds and changes nothing. `detail` carries the
///                     enumerated reason KEY, or `None` when the server sent
///                     none (owner ruling 2026-08-27 §R1 追加).
///   `unverified`    — the server said `403 EMAIL_NOT_VERIFIED` (NR-109). The
///                     credential is FINE; the account's mailbox is not verified
///                     yet, so the plan/usage read is withheld. Verify, then ask
///                     again — never 「sign in again」.
///   `unreachable`   — the network/relay did not answer. **Wait and retry**.
///   `bad_response`  — it answered, and we could not read what it said. That is
///                     OUR bug surface, not the user's, and folding it into
///                     `unreachable` would send someone to check their wifi over
///                     a JSON shape change.
///
/// `unauthorized` vs `unreachable` is the same split `cloudLoudReason` already
/// makes for the socket path (an expired key and a refused registration produce
/// different copy because they need different actions).
#[derive(serde::Serialize, Clone)]
pub struct CloudAccountDto {
    pub outcome: String,
    /// Unix seconds at which `ok` was produced — the frontend stamps 「updated at
    /// X」
    /// with it, and it is the ONLY thing that lets a stale reading say how old it
    /// is. `None` for every non-ok outcome (an outcome that failed has no
    /// as-of time, and inventing one would make 「could not be reached」 look answered).
    pub fetched_at: Option<i64>,
    /// Machine-readable extra for a non-ok outcome (an HTTP status, a transport
    /// error class). Never contains the key or any header.
    pub detail: Option<String>,
    /// `GET /api/me` body: `{ user: { id, email, display_name, plan } }`.
    pub me: Option<serde_json::Value>,
    /// `GET /api/cloud/summary` body: `{ plan: PlanView, quota, devices }`.
    pub summary: Option<serde_json::Value>,
}

impl CloudAccountDto {
    fn failed(outcome: &str, detail: Option<String>) -> Self {
        Self {
            outcome: outcome.to_string(),
            fetched_at: None,
            detail,
            me: None,
            summary: None,
        }
    }
}

/// Classify one transport error WITHOUT letting its Display text (which can carry
/// the full URL) reach the DTO verbatim.
fn transport_detail(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "timeout".to_string()
    } else if e.is_connect() {
        "connect".to_string()
    } else if e.is_decode() {
        "decode".to_string()
    } else {
        "transport".to_string()
    }
}

/// One authenticated GET. `Ok(Some(v))` = 200 with a JSON body; the error side
/// carries the OUTCOME name so the caller does not re-derive it.
fn get_json(
    client: &reqwest::blocking::Client,
    base: &str,
    path: &str,
    key: &str,
) -> Result<serde_json::Value, (String, Option<String>)> {
    let url = format!("{base}{path}");
    let resp = client
        .get(&url)
        .header("Authorization", format!("Bearer {key}"))
        .send()
        .map_err(|e| ("unreachable".to_string(), Some(transport_detail(&e))))?;
    let status = resp.status();
    if status.as_u16() == 401 || status.as_u16() == 403 {
        // 🔴 THE BODY IS READ BEFORE THE STATUS IS BELIEVED (owner ruling
        // 2026-08-27 §R1 追加). `/api/cloud/summary` and `/api/me` are
        // restriction-gated: a RESTRICTED account is refused with
        // `403 {error:'ACCOUNT_RESTRICTED', reason}`. This branch used to throw
        // the body away and answer `unauthorized` for both statuses, so the card
        // told a restricted user 「session expired — please sign in again」 —
        // an action that succeeds and changes nothing (a dead-end button), while
        // the enumerated `reason` the Terms promise them was discarded one line
        // before it would have been shown.
        //
        // 🔴 NR-109 (2026-09-26): the same fold was still there for every OTHER
        // 403, and `/api/cloud/summary` sends one to every account whose mailbox
        // is not verified yet — i.e. to every freshly registered user. The card
        // said 「登录已过期」 about a key the relay had accepted a minute earlier.
        // The whole decision now lives in `crate::cloud_account_outcome`, where
        // the lean test pass pins it: only a 401 may read as `unauthorized`.
        let body = resp.json::<serde_json::Value>().ok();
        // `refusal_outcome` answers `Some` for every 401/403 (its tests pin that);
        // the fallback is here only so the type does not need an `unwrap`.
        let (outcome, detail) = cloud_account_outcome::refusal_outcome(status.as_u16(), body.as_ref())
            .unwrap_or(("bad_response", Some(format!("http {}", status.as_u16()))));
        return Err((outcome.to_string(), detail));
    }
    if !status.is_success() {
        return Err(("bad_response".to_string(), Some(format!("http {}", status.as_u16()))));
    }
    resp.json::<serde_json::Value>()
        .map_err(|_| ("bad_response".to_string(), Some("body is not json".to_string())))
}

/// The blocking half. Runs on a thread of its own (see the command below).
fn fetch_account_blocking(base: String, key: String) -> CloudAccountDto {
    let client = match reqwest::blocking::Client::builder()
        .timeout(ACCOUNT_HTTP_TIMEOUT)
        .build()
    {
        Ok(c) => c,
        Err(e) => return CloudAccountDto::failed("bad_response", Some(transport_detail(&e))),
    };
    let me = match get_json(&client, &base, "/api/me", &key) {
        Ok(v) => v,
        Err((outcome, detail)) => return CloudAccountDto::failed(&outcome, detail),
    };
    let summary = match get_json(&client, &base, "/api/cloud/summary", &key) {
        Ok(v) => v,
        Err((outcome, detail)) => return CloudAccountDto::failed(&outcome, detail),
    };
    CloudAccountDto {
        outcome: "ok".to_string(),
        fetched_at: Some(channel::now_secs()),
        detail: None,
        me: Some(me),
        summary: Some(summary),
    }
}

/// Read the LIVE account (plan / quota / subscription) from the relay.
///
/// Returns a DTO in every case — it never throws — so the frontend's one
/// `undefined` branch keeps meaning exactly one thing (「the bridge is not
/// there」, i.e. running
/// outside Tauri) rather than doubling as 「the server did not answer」.
#[tauri::command(async)]
pub fn cloud_account_fetch(state: State<'_, CloudState>) -> CloudAccountDto {
    // P0 2026-09-03 — `#[tauri::command(async)]` puts this on a tokio
    // worker, and the body blocks joining the fetch thread (ACCOUNT_HTTP_TIMEOUT). See `socket::blocking`.
    run_blocking(|| {
        let cfg = state.snapshot();
        let base = cfg.endpoint.trim_end_matches('/').to_string();
        if base.is_empty() {
            return CloudAccountDto::failed("no_endpoint", None);
        }
        let Some(key) = cfg.jwt.clone() else {
            return CloudAccountDto::failed("no_key", None);
        };
        // 🔴 The blocking client runs on a thread WE own, never on whatever thread
        // Tauri handed this command: `reqwest::blocking` panics when it is driven
        // from inside an async runtime context, and that would turn a card refresh
        // into a process-level fault. Joining here is bounded by ACCOUNT_HTTP_TIMEOUT.
        let handle = std::thread::spawn(move || fetch_account_blocking(base, key));
        let out = match handle.join() {
            Ok(dto) => dto,
            Err(_) => CloudAccountDto::failed("bad_response", Some("worker panicked".to_string())),
        };
        // Forensics record the VERDICT only — no key, no header, no URL.
        forensic::record(
            "cloud",
            &format!(
                "account read → {}{}",
                out.outcome,
                out.detail.as_ref().map(|d| format!(" ({d})")).unwrap_or_default()
            ),
        );
        out
    })
}

/// NR-109 — how long a resend may take. Longer than the account read on purpose:
/// the relay AWAITS the mail transport before it answers (email-verification-
/// routes.ts, 「honesty beats latency here」), so a slow mail vendor is a slow 200,
/// not a failure.
const RESEND_HTTP_TIMEOUT: Duration = Duration::from_secs(20);

/// What `cloud_verification_resend` reports. `outcome` values:
/// `sent` / `already_verified` / `cooldown` / `rate_limited` / `no_email` /
/// `send_failed` / `unauthorized` / `bad_response` — one per answer of the route
/// (`crate::cloud_account_outcome::resend_outcome`) — plus two that are about the
/// request, not the answer, and are deliberately NOT one value:
///   `unreachable` — the connection was never made, so nothing was sent;
///   `no_answer`   — the request may have arrived and no answer came back in
///                   time, so whether a mail left is UNKNOWN and must be said so.
/// And `no_key` / `no_endpoint`, which mean there was nothing to ask with.
#[derive(serde::Serialize, Clone)]
pub struct VerificationResendDto {
    pub outcome: String,
    /// Only on `cooldown`, verbatim from the server.
    pub retry_after_ms: Option<u64>,
}

fn resend_blocking(base: String, key: String) -> (VerificationResendDto, String) {
    let done = |outcome: &str, retry: Option<u64>, detail: String| {
        (VerificationResendDto { outcome: outcome.to_string(), retry_after_ms: retry }, detail)
    };
    let client = match reqwest::blocking::Client::builder().timeout(RESEND_HTTP_TIMEOUT).build() {
        Ok(c) => c,
        Err(e) => return done("bad_response", None, transport_detail(&e)),
    };
    let resp = client
        .post(format!("{base}{}", cloud_account_outcome::RESEND_PATH))
        .header("Authorization", format!("Bearer {key}"))
        .json(&serde_json::json!({}))
        .send();
    let resp = match resp {
        Ok(r) => r,
        // Connect failed ⇒ the request never left: nothing was sent. Any other
        // transport failure (timeout included) may have happened after the relay
        // received it — and it sends the mail before it answers.
        Err(e) if e.is_connect() => return done("unreachable", None, transport_detail(&e)),
        Err(e) => return done("no_answer", None, transport_detail(&e)),
    };
    let status = resp.status().as_u16();
    let body = resp.json::<serde_json::Value>().ok();
    let (outcome, retry) = cloud_account_outcome::resend_outcome(status, body.as_ref());
    done(outcome, retry, cloud_account_outcome::resend_detail(status, body.as_ref()))
}

/// NR-109 (MAIN decision ①) — ask the relay to send the verification email again,
/// with this PC's Cloud Key. The key never leaves Rust (same rule as the account
/// read); only the verdict crosses back. Never throws, for the same reason
/// `cloud_account_fetch` never does.
#[tauri::command(async)]
pub fn cloud_verification_resend(state: State<'_, CloudState>) -> VerificationResendDto {
    run_blocking(|| {
        let cfg = state.snapshot();
        let base = cfg.endpoint.trim_end_matches('/').to_string();
        if base.is_empty() {
            return VerificationResendDto { outcome: "no_endpoint".to_string(), retry_after_ms: None };
        }
        let Some(key) = cfg.jwt.clone() else {
            return VerificationResendDto { outcome: "no_key".to_string(), retry_after_ms: None };
        };
        // Same thread discipline as `cloud_account_fetch` (reqwest::blocking must
        // not be driven from inside the async runtime).
        let (out, detail) = match std::thread::spawn(move || resend_blocking(base, key)).join() {
            Ok(r) => r,
            Err(_) => (
                VerificationResendDto { outcome: "bad_response".to_string(), retry_after_ms: None },
                "worker panicked".to_string(),
            ),
        };
        forensic::record("cloud", &format!("verification resend → {} ({detail})", out.outcome));
        out
    })
}

/// Sign out of the cloud relay (deliberate user action — no rejection latch).
#[tauri::command]
pub fn cloud_clear_key(app: AppHandle) -> CloudStatusDto {
    let state: State<CloudState> = app.state();
    // D-MKT-21 — withdraw BEFORE releasing CloudState so a concurrent sign-in
    // cannot have its newly stored session withdrawn out of order.
    let cfg = state.update(|c| {
        c.clear_key(None);
        withdraw_cloud_sessions();
    });
    forensic::record("cloud", "Cloud Key cleared (user sign-out)");
    sidecar_ctl::reconcile_cloud(&app);
    let out = dto(&app, &cfg);
    emit_state(&app);
    out
}

#[cfg(test)]
#[path = "cloud_tests.rs"]
mod tests;
