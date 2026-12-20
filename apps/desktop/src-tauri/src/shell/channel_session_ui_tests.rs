use super::drop_off_main_tests::{prod_fn_body, test_socket_config, StubAckRelay};
use super::*;
use std::sync::mpsc;

#[test]
fn b3_publish_ui_reads_offline_and_locale_inside_publisher_lock() {
    use crate::ui_i18n::{text, Msg, UiLocale};
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
    use std::sync::Mutex;

    let run_race = |mode: &'static str| {
        let pub_ui = Mutex::new(UiPublisher::new(UiLocale::En));
        let sessions = Mutex::new(super::super::Sessions::new(Channel::Lan));
        let offline = AtomicBool::new(false);
        let locale_raw = AtomicU8::new(0); // 0 = En, 1 = ZhCn
        let read_locale = || if locale_raw.load(Ordering::SeqCst) == 0 { UiLocale::En } else { UiLocale::ZhCn };
        let emitted = Mutex::new(Vec::<(String, serde_json::Value)>::new());
        let record_emit = |ch: &str, v: serde_json::Value| emitted.lock().unwrap().push((ch.to_string(), v));

        publish_ui_with(
            &pub_ui,
            &sessions,
            || offline.load(Ordering::SeqCst),
            read_locale,
            record_emit,
            || {
                if mode == "offline" {
                    offline.store(true, Ordering::SeqCst);
                } else {
                    locale_raw.store(1, Ordering::SeqCst);
                }
                publish_ui_with(
                    &pub_ui,
                    &sessions,
                    || offline.load(Ordering::SeqCst),
                    read_locale,
                    |ch, v| emitted.lock().unwrap().push((ch.to_string(), v)),
                    || {},
                );
            },
        );
        let frames = emitted.into_inner().unwrap();
        let tray_tips: Vec<String> = frames
            .iter()
            .filter(|(ch, _)| *ch == socket::bridge::channel::TRAY_STATE)
            .filter_map(|(_, v)| v.get("tooltip").and_then(|s| s.as_str()).map(str::to_string))
            .collect();
        tray_tips
    };

    let offline_tips = run_race("offline");
    assert_eq!(
        offline_tips.last().map(String::as_str),
        Some(text(UiLocale::En, Msg::TrayTooltipOffline)),
        "stale pre-lock offline=false must never overwrite tray back to Disconnected: {offline_tips:?}"
    );
    assert_eq!(offline_tips.len(), 1, "stale Thread A must emit nothing once Thread B already published: {offline_tips:?}");

    let locale_tips = run_race("locale");
    assert_eq!(
        locale_tips.last().map(String::as_str),
        Some(text(UiLocale::ZhCn, Msg::TrayTooltipDisconnected)),
        "stale pre-lock locale=En must never overwrite tray back to English: {locale_tips:?}"
    );
    assert_eq!(locale_tips.len(), 1, "stale Thread A must emit nothing once Thread B already localized: {locale_tips:?}");
}

#[test]
fn a3_b7_cold_boot_locale_switch_and_on_ui_dirty_tray_ownership() {
    use crate::ui_i18n::{text, Msg, UiLocale};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    // 1. With `on_ui_dirty: Some(...)` (as production `dial_off_main` configures), the pump
    //    delegates tray publishing to `publish_ui`, leaving `tray_showing_snapshot()` == None.
    let dirty_called = std::sync::Arc::new(AtomicBool::new(false));
    let dirty_c = dirty_called.clone();
    let relay = StubAckRelay::start("[]");
    let adm = std::sync::Arc::new(socket::Admission::new(Channel::Lan));
    let mut cfg = test_socket_config(&relay.url, Channel::Lan, adm);
    cfg.bridge = Some(std::sync::Arc::new(|_, _| {}));
    cfg.on_ui_dirty = Some(std::sync::Arc::new(move || {
        dirty_c.store(true, Ordering::SeqCst);
    }));
    let sock = socket::connect(cfg).unwrap();
    let dl = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < dl && !dirty_called.load(Ordering::SeqCst) {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert!(dirty_called.load(Ordering::SeqCst));
    assert_eq!(socket::pump::tray_showing_snapshot(), None);
    drop(sock);

    // 2. When `UiPublisher` is initialized with the boot locale BEFORE switching locale
    //    (matching `tray::setup_tray` + `locale_sync::init_ui_publisher`), switching locale
    //    on cold boot (empty slots) still emits the localized TRAY_STATE frame.
    let pub_ui = Mutex::new(UiPublisher::new(UiLocale::En));
    let sessions = Mutex::new(super::super::Sessions::new(Channel::Lan));
    let mut emitted = Vec::<serde_json::Value>::new();
    let _ = publish_ui_with(
        &pub_ui,
        &sessions,
        || false,
        || UiLocale::ZhCn,
        |ch, v| {
            if ch == socket::bridge::channel::TRAY_STATE {
                emitted.push(v);
            }
        },
        || {},
    );
    assert_eq!(
        emitted.last().and_then(|v| v.get("tooltip")).and_then(|v| v.as_str()),
        Some(text(UiLocale::ZhCn, Msg::TrayTooltipDisconnected)),
        "UiPublisher must emit translated TRAY_STATE even on cold boot first locale switch"
    );

    // 3. Also verify `locale_sync.rs` initializes UI_PUBLISHER before changing `ui_i18n::set_current`.
    let ls = include_str!("locale_sync.rs");
    let fn_start = ls.find("pub fn ui_locale_set").unwrap();
    let body = &ls[fn_start..];
    let init_pos = body.find("init_ui_publisher()").expect("locale_sync must seed UI_PUBLISHER before set_current");
    let set_pos = body.find("ui_i18n::set_current").unwrap();
    assert!(init_pos < set_pos, "init_ui_publisher MUST run before ui_i18n::set_current");
}

#[test]
fn a8a_emit_ui_fallback_preserves_order_across_background_and_main_threads() {
    use std::sync::{Arc, Mutex, OnceLock};

    static TEST_Q: OnceLock<FallbackQueue<&'static str>> = OnceLock::new();
    let q = TEST_Q.get_or_init(FallbackQueue::new);
    let delivered = Arc::new(Mutex::new(Vec::<&'static str>::new()));
    let proxy_queue = Arc::new(Mutex::new(Vec::<Box<dyn FnOnce() + Send>>::new()));

    // Background pump enqueues "bg-1" first (`proxy.send_event`: deferred).
    let d_bg = delivered.clone();
    let pq_bg = proxy_queue.clone();
    emit_fallback_with(
        q,
        "bg-1",
        move |job| pq_bg.lock().unwrap().push(job),
        move |msg| d_bg.lock().unwrap().push(msg),
    );

    // Before `proxy_queue` drains on main thread, main thread runs `emit_fallback_with("main-2")`
    // where wry executes `run_on_main_thread` synchronously inline.
    let d_main = delivered.clone();
    emit_fallback_with(
        q,
        "main-2",
        |job| job(),
        move |msg| d_main.lock().unwrap().push(msg),
    );

    for job in proxy_queue.lock().unwrap().drain(..) {
        job();
    }
    assert_eq!(
        *delivered.lock().unwrap(),
        vec!["bg-1", "main-2"],
        "A8a: main-thread fallback must not overtake an earlier background emit"
    );
}

#[test]
fn a8b_redundant_only_if_empty_dial_settles_installed_without_relaunch_or_error_log() {
    let body = prod_fn_body("dial_off_main");
    let land_body = prod_fn_body("land");
    assert!(
        !body.contains(r#"Err("not dialed: slot already holds a usable session""#)
            && land_body.contains("Ok(None)"),
        "A8b: redundant OnlyIfEmpty skip in dial_off_main must resolve as Ok(None) (installed=true) rather than logging socket connect FAILED"
    );
    let slots = crate::socket::dial_slot::DialSlots::new();
    let req = crate::socket::dial_slot::DialRequest {
        url: "http://127.0.0.1:9".into(),
        jwt: None,
        endpoint: None,
        mode: SlotMode::OnlyIfEmpty,
    };
    let (gate_tx, gate_rx) = mpsc::channel::<()>();
    let (next_tx, next_rx) = mpsc::channel();
    let _ = slots.launch(
        Channel::Lan,
        req.clone(),
        std::time::Duration::from_secs(5),
        move |_| {
            let _ = gate_rx.recv();
            Ok::<Option<()>, String>(None)
        },
        move |landing, out| {
            let installed = matches!(out, Ok(None));
            let _ = next_tx.send(landing.settle(installed));
        },
    );
    assert_eq!(
        slots.launch(Channel::Lan, req, std::time::Duration::from_secs(5), |_| Ok::<Option<()>, String>(None), |l, _| { let _ = l.settle(false); }),
        Launch::Queued
    );
    let _ = gate_tx.send(());
    assert_eq!(next_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap(), None);
}

#[test]
fn a8c_offline_clear_both_slots_never_promotes_cloud_in_between() {
    use crate::ui_i18n::UiLocale;
    use std::sync::Mutex;

    let relay_lan = StubAckRelay::start(r#"["mob-1"]"#);
    let relay_cloud = StubAckRelay::start("[]");
    let mut sessions = super::super::Sessions::new(Channel::Lan);
    let adm = sessions.admission.clone();
    let s_lan = socket::connect(test_socket_config(&relay_lan.url, Channel::Lan, adm.clone())).unwrap();
    let s_cloud = socket::connect(test_socket_config(&relay_cloud.url, Channel::Cloud, adm)).unwrap();
    let _ = install_in_sessions(&mut sessions, Channel::Lan, s_lan, 1, None, None, SlotMode::OnlyIfEmpty);
    let _ = install_in_sessions(&mut sessions, Channel::Cloud, s_cloud, 2, None, None, SlotMode::OnlyIfEmpty);
    let sessions = Mutex::new(sessions);

    let pub_ui = Mutex::new(UiPublisher::new(UiLocale::En));
    let mut emitted = Vec::<(Channel, bool, bool)>::new();
    let _ = publish_ui_with(
        &pub_ui,
        &sessions,
        || false,
        || UiLocale::En,
        |ch, v| {
            if ch == socket::bridge::channel::CONNECTION {
                let c = if v.get("channel").and_then(|x| x.as_str()) == Some("cloud") { Channel::Cloud } else { Channel::Lan };
                let p = v.get("primary").and_then(|x| x.as_bool()).unwrap_or(false);
                let conn = v.get("connected").and_then(|x| x.as_bool()).unwrap_or(false);
                emitted.push((c, p, conn));
            }
        },
        || {},
    );

    let offline_src = include_str!("offline.rs");
    let offline_prod = offline_src.split("#[cfg(test)]").next().unwrap_or(offline_src);
    assert!(
        !offline_prod.contains("set_socket(app, Channel::Lan, None)")
            && offline_prod.contains("clear_slots("),
        "A8c: offline::apply(true) must clear both channels atomically under one lock before publishing UI so Cloud never flashes primary:true"
    );

    let dropped = clear_slots_in_sessions(&mut sessions.lock().unwrap(), &[Channel::Lan, Channel::Cloud], true);
    assert_eq!(dropped.len(), 2);
    drop(dropped);
    let _ = publish_ui_with(
        &pub_ui,
        &sessions,
        || true,
        || UiLocale::En,
        |ch, v| {
            if ch == socket::bridge::channel::CONNECTION {
                let c = if v.get("channel").and_then(|x| x.as_str()) == Some("cloud") { Channel::Cloud } else { Channel::Lan };
                let p = v.get("primary").and_then(|x| x.as_bool()).unwrap_or(false);
                let conn = v.get("connected").and_then(|x| x.as_bool()).unwrap_or(false);
                emitted.push((c, p, conn));
            }
        },
        || {},
    );
    assert!(
        !emitted.iter().any(|&(ch, pri, conn)| ch == Channel::Cloud && pri && conn),
        "Cloud must never temporarily become primary:true connected during offline transition: {emitted:?}"
    );
}

#[test]
fn r8_publish_ui_single_admission_step_keeps_primary_consistent() {
    use crate::ui_i18n::UiLocale;
    use std::sync::Mutex;

    let mut r_lan = StubAckRelay::start("[]");
    let r_cloud = StubAckRelay::start("[]");
    let sessions = Mutex::new(super::super::Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();

    let d_lan = socket::dial(test_socket_config(&r_lan.url, Channel::Lan, adm.clone()), None).unwrap();
    r_lan.wait_acks(1);
    let d_cloud = socket::dial(test_socket_config(&r_cloud.url, Channel::Cloud, adm.clone()), None).unwrap();
    r_cloud.wait_acks(1);

    let s_lan = d_lan.finish();
    let s_cloud = d_cloud.finish();
    let lan_sid = s_lan.session_id();
    let cloud_sid = s_cloud.session_id();
    {
        let mut g = sessions.lock().unwrap();
        g.lan = Some(s_lan);
        g.cloud = Some(s_cloud);
    }
    r_lan.push_and_sync(&[r#"42["pc:mobile-joined",{"mobile_id":"mob-lan"}]"#.into()]);
    assert_eq!(adm.sync_slots_and_primary([(Some(lan_sid), true), (Some(cloud_sid), true)]), Channel::Lan);
    assert_eq!(adm.sync_slots_and_primary([(Some(lan_sid), false), (Some(cloud_sid), true)]), Channel::Cloud);
    assert_eq!(adm.primary(), Channel::Cloud);

    // Force LAN dead and verify publish_ui_with keeps Admission::primary and emitted primary identical.
    sessions.lock().unwrap().lan.as_ref().unwrap().force_transport_lost();
    let pub_ui = Mutex::new(UiPublisher::new(UiLocale::En));
    let mut emitted_primary = Vec::new();
    let ops_before = adm.lock_ops();
    let _ = publish_ui_with(
        &pub_ui,
        &sessions,
        || false,
        || UiLocale::En,
        |ch, v| {
            if ch == socket::bridge::channel::CONNECTION && v.get("primary").and_then(|p| p.as_bool()) == Some(true) {
                if let Some(tag) = v.get("channel").and_then(|c| c.as_str()) {
                    emitted_primary.push(tag.to_string());
                }
            }
        },
        || {},
    );
    assert_eq!(adm.lock_ops() - ops_before, 1, "publish_ui_with must sync slots and read primary in one Admission lock");
    assert_eq!(emitted_primary.last().map(String::as_str), Some("cloud"));
    assert_eq!(adm.primary(), Channel::Cloud);
    drop(sessions.lock().unwrap().lan.take());
    drop(sessions.lock().unwrap().cloud.take());
}
