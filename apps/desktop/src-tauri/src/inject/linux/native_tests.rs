// SPEC-REF: L-4 actual external GTK editor, actual XTEST events and buffer reads.
use super::tests::Peer;
use super::*;
use crate::inject::{self, ClipboardFallbackClient};

#[test]
#[ignore = "requires a real GTK X11 peer and exclusive keyboard focus"]
fn linux_paste_timestamp_unavailable_restores_original() {
    for fault in ["timestamp-refused", "timestamp-invalid", "timestamp-second", "timestamp-third"] {
        let peer = Peer::start();
        let mut owner = Owner::open().unwrap();
        let target = activate(&peer, &mut owner);
        peer.command(&format!("metadata-fault:{fault}"));
        peer.wait_ack(&mut owner);
        let result = ClipboardFallbackClient::for_linux_target(target).paste_text("timestamp paste");
        assert!(result.is_ok(), "{fault}: {result:?}");
        assert_eq!(peer.wait_file("metadata-fault-hit"), fault.as_bytes());
        text_is(&peer, "timestamp paste");
        assert_eq!(peer.read(&mut owner, "UTF8_STRING").0, "original 中文 😀".as_bytes());
        assert_eq!(peer.read(&mut owner, "text/html").0, b"<b>original</b>");
    }
    println!("PASS NR122 TIMESTAMP: refusal, invalid type, post-snapshot refusal, pre-paste refusal; real GTK paste and original text/html restored");
}

#[test]
#[ignore = "requires a real GTK X11 peer and exclusive keyboard focus"]
fn linux_paste_targets_unreadable_matches_empty() {
    let mut empty_targets = None;
    for fault in ["empty-clipboard", "targets-refused", "targets-invalid"] {
        let peer = Peer::start();
        let mut owner = Owner::open().unwrap();
        let target = activate(&peer, &mut owner);
        let command = if fault == "empty-clipboard" { fault.into() } else { format!("metadata-fault:{fault}") };
        peer.command(&command);
        peer.wait_ack(&mut owner);
        let result = ClipboardFallbackClient::for_linux_target(target).paste_text("empty paste");
        assert!(result.is_ok(), "{fault}: {result:?}");
        if fault != "empty-clipboard" {
            assert_eq!(peer.wait_file("metadata-fault-hit"), fault.as_bytes());
        }
        text_is(&peer, "empty paste");
        let targets = peer.read(&mut owner, "TARGETS");
        if let Some(expected) = &empty_targets { assert_eq!(&targets, expected); }
        else { empty_targets = Some(targets); }
        peer.command("read:UTF8_STRING");
        peer.wait_ack(&mut owner);
        assert_eq!(peer.wait_file("result-error"), b"conversion refused");
    }
    println!("PASS NR122 TARGETS: refused and non-ATOM match empty clipboard; real GTK paste lands; borrowed text removed");
}

#[test]
#[ignore = "requires a real GTK X11 peer and exclusive keyboard focus"]
fn linux_first_inject_queries_current_foreground() {
    let peer = Peer::start();
    let mut owner = Owner::open().unwrap();
    let target = activate(&peer, &mut owner);
    assert_eq!(crate::focus::current_foreground_target().unwrap().0, target);
    // No tracker is started and no foreground event is delivered to the pipeline.
    let result = inject::pipeline::inject_text_with_probe("first utterance", None, None,
        crate::focus::set_foreground_window, inject::target_probe::focused_input_state,
        inject::self_focus::never_ours);
    assert!(result.ok, "first inject without focus event: {result:?}");
    text_is(&peer, "first utterance");
    assert_eq!(peer.read(&mut owner, "UTF8_STRING").0, "original 中文 😀".as_bytes());
    println!("PASS NR122 FIRST_FOCUS: first inject without tracker/event queries actual X11 foreground and lands in GTK");
}

#[test]
#[ignore = "requires a real GTK X11 peer and exclusive keyboard focus"]
fn linux_tracker_seeds_current_foreground() {
    use crate::focus::tracker::{HookHandle, WinEventSource};
    struct SilentSource;
    struct Handle;
    impl HookHandle for Handle {}
    impl WinEventSource for SilentSource {
        fn install(&self, _: std::sync::mpsc::SyncSender<crate::focus::FocusEvent>) -> Box<dyn HookHandle> { Box::new(Handle) }
        fn seed_current(&self) -> Option<crate::focus::FocusEvent> {
            crate::focus::WindowsWinEventSource.seed_current()
        }
    }
    let peer = Peer::start();
    let mut owner = Owner::open().unwrap();
    let target = activate(&peer, &mut owner);
    let tracker = crate::focus::FocusTracker::start(SilentSource);
    assert!(matches!(tracker.try_next_event(), Some(crate::focus::FocusEvent::ForegroundChanged { hwnd, .. }) if hwnd == target), "startup must queue current foreground before any event");
    println!("PASS NR122 STARTUP_SEED: tracker cold-read queues actual X11 foreground with silent event source");
}

fn activate(peer: &Peer, owner: &mut Owner) -> u64 {
    peer.command("focus");
    peer.wait_ack(owner);
    let target = String::from_utf8(peer.wait_file("xid"))
        .unwrap()
        .parse::<u64>()
        .unwrap();
    // Independent fixture focuses the real external GTK window. The subject's
    // expected-target check reads the X server; no focus result is faked here.
    unsafe {
        (owner.connection.api.XSetInputFocus)(
            owner.connection.display,
            target as _,
            xlib::RevertToParent,
            xlib::CurrentTime,
        );
    }
    owner.connection.sync().unwrap();
    assert!(owner.connection.contains_focus(target as _).unwrap());
    target
}
fn buffer(peer: &Peer, owner: &mut Owner, text: &str) {
    peer.command(&format!("buffer:{text}"));
    peer.wait_ack(owner);
}
fn text_is(peer: &Peer, expected: &str) {
    let start = Instant::now();
    loop {
        let got = std::fs::read(peer.directory.join("buffer")).unwrap_or_default();
        if got == expected.as_bytes() {
            return;
        }
        assert!(
            start.elapsed() < Duration::from_secs(4),
            "GTK actual buffer {:?}, expected {:?}",
            String::from_utf8_lossy(&got),
            expected
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
#[ignore = "requires a real GTK X11 peer and exclusive keyboard focus"]
fn linux_paste_real_gtk_buffer_delayed_target_and_restore() {
    let peer = Peer::start();
    let mut owner = Owner::open().unwrap();
    let target = activate(&peer, &mut owner);
    buffer(&peer, &mut owner, "");
    let result = ClipboardFallbackClient::for_linux_target(target)
        .paste_text("production 中文 😀\nsecond line")
        .unwrap();
    assert!(!result.confirmed);
    assert_eq!(
        result.landing,
        inject::readback::LandingEvidence::Unavailable
    );
    text_is(&peer, "production 中文 😀\nsecond line");
    assert_eq!(
        peer.read(&mut owner, "UTF8_STRING").0,
        "original 中文 😀".as_bytes()
    );
    // Snapshot first; the target then deliberately stops its own event loop.
    buffer(&peer, &mut owner, "");
    let snapshot = owner.save().unwrap();
    owner.requests.clear();
    peer.command("block:1600");
    peer.wait_file("blocked");
    let start = Instant::now();
    let result = owner
        .paste(
            &mut None,
            "delayed 中文 😀",
            inject::clipboard_paste::PASTE_HOLD,
            target,
        )
        .unwrap();
    owner.restore(snapshot).unwrap();
    // The restored owner must keep serving while the delayed external GTK
    // request arrives; production's persistent actor does this automatically.
    let wait = Instant::now();
    loop {
        owner.pump().unwrap();
        let got = std::fs::read(peer.directory.join("buffer")).unwrap_or_default();
        if got == "delayed 中文 😀".as_bytes() { break; }
        assert!(wait.elapsed() < Duration::from_secs(4), "delayed GTK actual buffer {:?}", String::from_utf8_lossy(&got));
        std::thread::sleep(Duration::from_millis(2));
    }
    println!("GTK_PASTE: immediate actual text exact; delayed target blocked=1600ms; hold={}ms; buffer-change-ms={}; wall={}ms; confirmed=false landing=Unavailable", result.held_ms, String::from_utf8(peer.wait_file("buffer-ms")).unwrap(),start.elapsed().as_millis());
    let blocked=String::from_utf8(peer.wait_file("blocked-ms")).unwrap().parse::<u64>().unwrap();
    let changed=String::from_utf8(peer.wait_file("buffer-ms")).unwrap().parse::<u64>().unwrap();
    println!("GTK_BUFFER_AFTER_BLOCK={}ms",changed-blocked);
    for (at,target,requestor) in &owner.requests {
        println!("X11_SELECTION_REQUEST at={}ms target={target} requestor={requestor}",at.saturating_duration_since(start).as_millis());
    }
    println!("GTK_PEER_ARTIFACTS={}", peer.directory.display());
}

#[test]
#[ignore = "requires a real GTK X11 peer and exclusive keyboard focus"]
fn linux_keys_real_gtk_six_keys_preserve_modifiers_and_target() {
    let peer = Peer::start();
    let mut owner = Owner::open().unwrap();
    let target = activate(&peer, &mut owner);
    buffer(&peer, &mut owner, "abc");
    for (kind, expected) in [
        ("backspace", "ab"),
        ("space", "ab "),
        ("enter", "ab \n"),
        ("tab", "ab \n\t"),
        ("clear", ""),
    ] {
        inject::send_chords(&inject::key_sequence_for(kind).unwrap(), target).unwrap();
        text_is(&peer, expected);
    }
    // The GTK peer provides an ordinary editor undo binding; assert real buffer.
    inject::send_chords(&inject::key_sequence_for("undo").unwrap(), target).unwrap();
    text_is(&peer, "ab \n\t");
    buffer(&peer, &mut owner, "safe");
    let wrong = unsafe {
        (owner.connection.api.XCreateSimpleWindow)(
            owner.connection.display,
            owner.connection.root,
            0,
            0,
            1,
            1,
            0,
            0,
            0,
        )
    };
    let result = inject::send_chords(&inject::key_sequence_for("clear").unwrap(), wrong);
    let wrong_text = inject::pipeline::inject_text_with_probe("must not land", Some(wrong), None,
        |_| true, inject::target_probe::focused_input_state, inject::self_focus::never_ours);
    assert_eq!(wrong_text.error_code, Some(crate::error_codes::INJECT_FOCUS_LOST));
    unsafe {
        (owner.connection.api.XDestroyWindow)(owner.connection.display, wrong);
    }
    assert!(matches!(
        result,
        Err(inject::FlowKeyError::TargetChanged(_))
    ));
    text_is(&peer, "safe");
    let api = x11_dl::xtest::Xf86vmode::open().unwrap();
    let shift = unsafe {
        (owner.connection.api.XKeysymToKeycode)(
            owner.connection.display,
            x11_dl::keysym::XK_Shift_L as _,
        )
    };
    unsafe {
        (api.XTestFakeKeyEvent)(owner.connection.display, shift as _, 1, 0);
    }
    owner.connection.sync().unwrap();
    let sent = inject::send_chords(&inject::key_sequence_for("backspace").unwrap(), target);
    let mut state = [0i8; 32];
    unsafe {
        (owner.connection.api.XQueryKeymap)(owner.connection.display, state.as_mut_ptr());
        (api.XTestFakeKeyEvent)(owner.connection.display, shift as _, 0, 0);
    }
    owner.connection.sync().unwrap();
    sent.unwrap();
    assert_ne!(
        state[shift as usize / 8] as u8 & (1 << (shift % 8)),
        0,
        "user's held Shift must survive"
    );
    text_is(&peer, "saf");
    println!("GTK_KEYS: six real keys changed actual editor text; held Shift restored; changed target refused before events");
    println!("GTK_PEER_ARTIFACTS={}", peer.directory.display());
}

#[test]
#[ignore = "requires a real GTK X11 peer and exclusive keyboard focus"]
fn linux_submission_real_xerror_after_keys_is_uncertain_without_duplicate() {
    let peer = Peer::start();
    let mut owner = Owner::open().unwrap();
    let target = activate(&peer, &mut owner);
    buffer(&peer, &mut owner, "");
    crate::inject::linux::keys::TEST_POST_SUBMISSION_XERROR
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let out = inject::pipeline::inject_text_with_probe(
        "one copy 中文",
        Some(target),
        None,
        |_| true,
        inject::target_probe::focused_input_state,
        inject::self_focus::never_ours,
    );
    assert!(!out.ok);
    assert_eq!(
        out.error_code,
        Some(crate::error_codes::INJECT_SUBMISSION_UNCERTAIN)
    );
    assert_eq!(out.mode, inject::InjectMode::Clipboard);
    text_is(&peer, "one copy 中文");
    // Replay inside the retention window, through the production deduper and
    // the real injection pipeline. A broken dedup branch actually types a
    // second copy into this external process before the buffer assertion fails.
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .unwrap().as_millis() as u64;
    let mut dedup = crate::socket::dedup::InjectDeduper::default_spec();
    dedup.record("manual", Some("gtk-retention-replay"), "one copy 中文",
        &serde_json::json!({"ok": false, "mode": "clipboard",
            "error": crate::error_codes::INJECT_SUBMISSION_UNCERTAIN}), now);
    let replay = dedup.classify("manual", Some("gtk-retention-replay"), "one copy 中文", now + 45_000);
    if replay == crate::socket::dedup::InjectDecision::Proceed {
        let _ = inject::pipeline::inject_text_with_probe("one copy 中文", Some(target), None,
            |_| true, inject::target_probe::focused_input_state, inject::self_focus::never_ours);
    }
    text_is(&peer, "one copy 中文");
    assert!(matches!(replay, crate::socket::dedup::InjectDecision::SubmissionUncertainRemembered { .. }));
    assert_eq!(
        peer.read(&mut owner, "UTF8_STRING").0,
        "original 中文 😀".as_bytes()
    );
    println!("GTK_UNCERTAIN: real X error after actual keys; pipeline reports uncertain; one exact buffer copy; original clipboard restored");
}

/// Another client that owns `selection` with `text`, as the user's own copy
/// or selection would, served until dropped.
struct UserSelection(Option<std::sync::mpsc::Sender<()>>, Option<std::thread::JoinHandle<()>>);
impl UserSelection {
    fn own(selection: &'static str, text: &'static str) -> Self {
        let (stop, stop_rx) = std::sync::mpsc::channel::<()>();
        let (ready, ready_rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            let mut user = Owner::open_selection(selection).unwrap();
            user.write_text(text).unwrap();
            ready.send(()).unwrap();
            while let Err(std::sync::mpsc::TryRecvError::Empty) = stop_rx.try_recv() {
                let _ = user.pump();
                std::thread::sleep(Duration::from_millis(2));
            }
        });
        ready_rx.recv().unwrap();
        Self(Some(stop), Some(handle))
    }
}
impl Drop for UserSelection {
    fn drop(&mut self) {
        drop(self.0.take());
        let _ = self.1.take().map(|h| h.join());
    }
}

/// Does `selection` currently offer `needle` (read by a fresh client)?
fn offers(selection: &str, needle: &[u8], serve: &mut [&mut Owner]) -> bool {
    let (send, receive) = std::sync::mpsc::channel();
    let selection = selection.to_string();
    let needle = needle.to_vec();
    let reader = std::thread::spawn(move || {
        let mut reader = Owner::open_selection(&selection).unwrap();
        let found = reader.save().is_ok_and(|s| {
            s.formats.iter().any(|(_, b)| b.windows(needle.len()).any(|w| w == needle))
        });
        let _ = send.send(found);
    });
    let found = loop {
        for owner in serve.iter_mut() {
            owner.pump().unwrap();
        }
        match receive.try_recv() {
            Ok(found) => break found,
            Err(std::sync::mpsc::TryRecvError::Disconnected) => panic!("selection reader failed"),
            Err(std::sync::mpsc::TryRecvError::Empty) => {}
        }
        std::thread::sleep(Duration::from_millis(2));
    };
    reader.join().unwrap();
    found
}

/// DL-1 fixture, set up by the operator under Xvfb: FLOWMIC_PASTE_XID is a
/// real xterm or VS Code window with keyboard focus; Ctrl+FLOWMIC_PASTE_PROBE_KEY
/// makes it write what it holds to FLOWMIC_PASTE_PROBE (a bash binding that
/// dumps $READLINE_LINE, or the editor's save). FLOWMIC_PASTE_KIND is `xterm`
/// or `vscode`. The user's CLIPBOARD and PRIMARY hold other text throughout.
#[test]
#[ignore = "requires a real xterm or VS Code fixture under an X server"]
fn linux_shift_insert_paste_lands_and_restores_clipboard_and_primary() {
    use crate::inject::x11_paste_chord::{classify_x11_paste_target, X11PasteTarget};
    let required = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("missing {name}"));
    let xid: u64 = required("FLOWMIC_PASTE_XID").parse().expect("decimal XID");
    let probe = std::path::PathBuf::from(required("FLOWMIC_PASTE_PROBE"));
    let key = required("FLOWMIC_PASTE_PROBE_KEY").bytes().next().expect("probe key") as u16;
    let kind = required("FLOWMIC_PASTE_KIND");
    let text = std::env::var("FLOWMIC_PASTE_TEXT").unwrap_or_else(|_| "fm-dl1 pasted line".into());
    let _ = std::fs::remove_file(&probe);
    let _clipboard = UserSelection::own("CLIPBOARD", "user clipboard keeps this");
    let _primary = UserSelection::own("PRIMARY", "user selection keeps this");
    let mut owner = Owner::open().unwrap();
    let identity = crate::focus::linux::window_identity_with(&owner.connection, xid);
    let expected = if kind == "xterm" { X11PasteTarget::TerminalWithoutClipboardKey } else { X11PasteTarget::VsCodeFamily };
    assert_eq!(classify_x11_paste_target(&identity), expected, "{identity:?}");
    assert!(owner.connection.contains_focus(xid as _).unwrap(), "fixture holds keyboard focus");
    let mut primary = None;
    let snapshot = owner.save().unwrap();
    let start = Instant::now();
    let result = owner.paste(&mut primary, &text, inject::clipboard_paste::PASTE_HOLD, xid);
    let wall = start.elapsed();
    owner.restore(snapshot).unwrap();
    let mut second = primary.expect("the PRIMARY owner was opened");
    for (at, target, requestor) in owner.requests.iter().map(|r| ("CLIPBOARD", r)).chain(second.requests.iter().map(|r| ("PRIMARY", r))).map(|(sel, (at, t, r))| (at.saturating_duration_since(start).as_millis(), format!("{sel}/{t}"), *r)) {
        println!("X11_SELECTION_REQUEST at={at}ms target={target} requestor={requestor:#x} target_client={}", crate::inject::x11_paste_chord::same_x_client(requestor, xid));
    }
    let outcome = result.expect("a paste the target read is not uncertain");
    inject::send_chords(&[inject::KeyChord { vk: key, modifiers: vec![crate::inject::x11_paste_chord::XK_CONTROL_L] }], xid).expect("probe key");
    let landed = loop {
        if let Ok(bytes) = std::fs::read(&probe) {
            if !bytes.is_empty() {
                break String::from_utf8_lossy(&bytes).into_owned();
            }
        }
        assert!(start.elapsed() < Duration::from_secs(10), "probe never written");
        owner.pump().unwrap();
        second.pump().unwrap();
        std::thread::sleep(Duration::from_millis(20));
    };
    assert_eq!(landed.trim_end_matches('\n'), text, "the target holds exactly the pasted text");
    assert!(offers("CLIPBOARD", b"user clipboard keeps this", &mut [&mut owner, &mut second]), "CLIPBOARD restored");
    assert!(offers("PRIMARY", b"user selection keeps this", &mut [&mut owner, &mut second]), "PRIMARY restored");
    println!("PASS DL-1 {kind}: Shift+Insert landed {text:?}; held={}ms wall={}ms; CLIPBOARD and PRIMARY restored", outcome.held_ms, wall.as_millis());
}

/// NR-126: an idle GTK target takes the text at once, so the hold ends a
/// margin after that read instead of after the whole `PASTE_HOLD`; the text is
/// ours and the user's clipboard comes back.
#[test]
#[ignore = "requires a real GTK X11 peer and exclusive keyboard focus"]
fn linux_paste_real_gtk_idle_target_ends_the_hold_early_and_restores() {
    let peer = Peer::start();
    let mut owner = Owner::open().unwrap();
    // Under a window manager the map is asynchronous; focusing an unviewable
    // window is a BadMatch.
    std::thread::sleep(Duration::from_millis(500));
    let target = activate(&peer, &mut owner);
    let mut held = Vec::new();
    for round in 0..5 {
        buffer(&peer, &mut owner, "");
        let text = format!("early {round} 中文");
        let start = Instant::now();
        let result = ClipboardFallbackClient::for_linux_target(target).paste_text(&text).unwrap();
        let wall = start.elapsed().as_millis();
        text_is(&peer, &text);
        assert_eq!(peer.read(&mut owner, "UTF8_STRING").0, "original 中文 😀".as_bytes());
        assert!(
            u128::from(result.held_ms) < inject::clipboard_paste::PASTE_HOLD.as_millis() / 2,
            "round {round}: held {}ms",
            result.held_ms
        );
        held.push((result.held_ms, wall));
    }
    println!("PASS NR-126 GTK: five idle pastes landed exactly, original restored; (held, wall) ms = {held:?}");
}

/// NR-126 race guard: another client (a bridge we cannot recognise) copies
/// the text at once while the target is busy. That read must not end the
/// hold: the target, reading 1600 ms later, still gets our text and never the
/// user's old clipboard (the 2026-08-22 P0 shape).
#[test]
#[ignore = "requires a real GTK X11 peer and exclusive keyboard focus"]
fn linux_paste_a_bridge_read_does_not_end_the_hold_before_a_busy_target() {
    let peer = Peer::start();
    let mut owner = Owner::open().unwrap();
    std::thread::sleep(Duration::from_millis(500));
    let target = activate(&peer, &mut owner);
    buffer(&peer, &mut owner, "");
    // The user's clipboard belongs to another client than the busy peer:
    // reading a blocked previous owner would stall the paste before its keys.
    let _user = UserSelection::own("CLIPBOARD", "user clipboard keeps this");
    let snapshot = owner.save().unwrap();
    let (bridge, ready, stop) = super::super::terminal_paste_tests::copying_client(
        false,
        "busy target 中文",
        Some(owner.window),
        false,
    );
    ready.recv().unwrap();
    peer.command("block:1600");
    peer.wait_file("blocked");
    owner.requests.clear();
    let start = Instant::now();
    let result = owner.paste(&mut None, "busy target 中文", inject::clipboard_paste::PASTE_HOLD, target);
    for (at, name, requestor) in &owner.requests {
        println!("X11_SELECTION_REQUEST at={}ms target={name} requestor={requestor:#x} paste_target={target:#x}", at.saturating_duration_since(start).as_millis());
    }
    owner.restore(snapshot).unwrap();
    stop.send(()).unwrap();
    assert!(bridge.join().unwrap(), "the bridge fixture must really have copied the text");
    let result = result.expect("the target read the text");
    let wait = Instant::now();
    loop {
        owner.pump().unwrap();
        let got = std::fs::read(peer.directory.join("buffer")).unwrap_or_default();
        if got == "busy target 中文".as_bytes() {
            break;
        }
        assert!(wait.elapsed() < Duration::from_secs(4), "busy target got {:?}", String::from_utf8_lossy(&got));
        std::thread::sleep(Duration::from_millis(2));
    }
    assert!(offers("CLIPBOARD", b"user clipboard keeps this", &mut [&mut owner]), "CLIPBOARD restored");
    assert!(result.held_ms >= 1500, "held {}ms: ended before the busy target read", result.held_ms);
    println!("PASS NR-126 BRIDGE: an immediate non-target read did not end the hold; busy target pasted our text; held={}ms", result.held_ms);
}

/// DL-2: a busy Chromium or Electron renderer still pastes our text, not the
/// user's clipboard. Fixture: FLOWMIC_PASTE_XID is such a window with keyboard
/// focus whose page blocks its renderer FLOWMIC_PASTE_BLOCK_MS on the paste
/// key's keydown, then puts `fm-dl2 <seq> <json>` in its title with the
/// textarea's `value` after the paste and its epoch millis when the renderer
/// was free again (`free`). Only Chromium's browser process talks to X, and it
/// reads the text at the key on its own; with the hold ending 150 ms after
/// that read (DL-1) this was red, 20 of 20 runs pasting the user's clipboard.
/// The page is `chromium_busy_paste_page.html?block=<ms>`, opened with
/// `chrome --app=file://...`; for VS Code the same listeners were installed
/// into its workbench page over the DevTools protocol. The same page in
/// Firefox 162 (content process blocked) is green with the early end, 30 of 30.
#[test]
#[ignore = "requires a real Chromium or Electron fixture under an X server"]
fn linux_paste_busy_chromium_renderer_pastes_our_text() {
    let required = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("missing {name}"));
    let xid: u64 = required("FLOWMIC_PASTE_XID").parse().expect("decimal XID");
    let block: u64 = required("FLOWMIC_PASTE_BLOCK_MS").parse().expect("block ms");
    let runs: usize = std::env::var("FLOWMIC_PASTE_RUNS").map_or(10, |r| r.parse().expect("runs"));
    let epoch = || std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    let _clipboard = UserSelection::own("CLIPBOARD", "user clipboard keeps this");
    let _primary = UserSelection::own("PRIMARY", "user selection keeps this");
    let mut arrived = Vec::new();
    // One owner for all runs, as production's persistent actor: dropping it
    // would leave the restored clipboard with no owner at all.
    let mut owner = Owner::open().unwrap();
    let mut second: Option<Owner> = None;
    for run in 0..runs {
        let text = format!("fm-dl2 run {run} block {block}");
        let seq_before = crate::focus::current_window_title(xid);
        assert!(owner.connection.contains_focus(xid as _).unwrap(), "fixture holds keyboard focus");
        let snapshot = owner.save().unwrap();
        owner.requests.clear();
        if let Some(p) = second.as_mut() {
            p.requests.clear();
        }
        let (start, start_epoch) = (Instant::now(), epoch());
        let result = owner.paste(&mut second, &text, inject::clipboard_paste::PASTE_HOLD, xid);
        let hold_end = start.elapsed().as_millis();
        owner.restore(snapshot).unwrap();
        let report = loop {
            let title = crate::focus::current_window_title(xid);
            if title != seq_before && title.starts_with("fm-dl2 ") && title.contains("\"value\"") {
                break Some(title);
            }
            if start.elapsed() > Duration::from_secs(6) {
                break None;
            }
            owner.pump().unwrap();
            if let Some(p) = second.as_mut() {
                p.pump().unwrap();
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        let json: serde_json::Value = report
            .as_deref()
            // Firefox appends its own name after the page title.
            .and_then(|t| Some(&t[t.find('{')?..=t.rfind('}')?]))
            .and_then(|j| serde_json::from_str(j).ok())
            .unwrap_or_default();
        let free = json["free"].as_i64().map(|f| f - start_epoch);
        let value = json["value"].as_str().unwrap_or("<no input event>").to_string();
        let reads: Vec<String> = owner.requests.iter().map(|r| ("CLIPBOARD", r))
            .chain(second.iter().flat_map(|p| p.requests.iter().map(|r| ("PRIMARY", r))))
            .map(|(sel, (at, name, requestor))| format!(
                "{sel}/{name}@{}ms{}",
                at.saturating_duration_since(start).as_millis(),
                if crate::inject::x11_paste_chord::same_x_client(*requestor, xid) { "" } else { "(other client)" },
            ))
            .collect();
        println!(
            "DL2_RUN block={block} run={run} result={} hold_end={hold_end}ms renderer_free={}ms arrived={value:?} reads=[{}]",
            result.as_ref().map_or_else(|e| format!("{e:?}"), |o| format!("ok held={}ms", o.held_ms)),
            free.map_or("?".into(), |f| f.to_string()),
            reads.join(" "),
        );
        arrived.push((run, value == text, value));
        let idle = Instant::now();
        while idle.elapsed() < Duration::from_millis(300) {
            owner.pump().unwrap();
            if let Some(p) = second.as_mut() {
                p.pump().unwrap();
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    let wrong: Vec<_> = arrived.iter().filter(|(_, ok, _)| !ok).collect();
    assert!(wrong.is_empty(), "block={block}: {} of {runs} pastes did not get our text: {wrong:?}", wrong.len());
    println!("PASS DL-2 block={block}: {runs} of {runs} pastes got our text");
}
