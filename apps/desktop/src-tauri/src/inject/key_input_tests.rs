use super::*;

#[test]
fn a_scan_code_and_the_extended_flag_come_from_the_key() {
    // (vk, what MAPVK_VK_TO_VSC_EX answered on Windows 11, wScan, extended)
    for (vk, mapped, scan, extended) in [
        (0x56u16, 0x2Fu32, 0x2Fu16, false), // V
        (0x11, 0x1D, 0x1D, false),          // Ctrl
        (0x10, 0x2A, 0x2A, false),          // Shift
        (0x0D, 0x1C, 0x1C, false),          // Enter
        (0x2E, 0x53, 0x53, true),           // Delete: no 0xE0 from Windows
        (0x2D, 0x52, 0x52, true),           // Insert
        (0x24, 0x47, 0x47, true),           // Home
        (0x23, 0x4F, 0x4F, true),           // End
        (0x25, 0x4B, 0x4B, true),           // Left
        (0x28, 0x50, 0x50, true),           // Down
        (0x67, 0x47, 0x47, false),          // numpad 7: the same code, not extended
        (0xA3, 0xE01D, 0x1D, true),         // right Ctrl
        (0xA5, 0xE038, 0x38, true),         // right Alt
        (0x5B, 0xE05B, 0x5B, true),         // Windows key
    ] {
        assert_eq!(scan_code(vk, mapped), (scan, extended), "vk {vk:#04x}");
    }
    assert_eq!(
        scan_code(0x56, 0),
        (0, false),
        "a layout without the key: as before"
    );
}

/// The batch as it is handed to Windows: (wVk, wScan, dwFlags).
#[cfg(target_os = "windows")]
fn seen(inputs: &[windows::Win32::UI::Input::KeyboardAndMouse::INPUT]) -> Vec<(u16, u16, u32)> {
    inputs
        .iter()
        .map(|i| {
            let ki = unsafe { i.Anonymous.ki };
            (ki.wVk.0, ki.wScan, ki.dwFlags.0)
        })
        .collect()
}

#[cfg(target_os = "windows")]
#[test]
fn ctrl_v_and_the_control_keys_carry_their_scan_codes() {
    const UP: u32 = 2;
    const EXT: u32 = 1;
    let plan = [(0x11, false), (0x56, false), (0x56, true), (0x11, true)];
    // This thread's own layout; Ctrl and Delete sit at the same place on every
    // one, and V does on all but Dvorak and its like.
    let us = unsafe { windows::Win32::UI::Input::KeyboardAndMouse::GetKeyboardLayout(0) };
    assert_eq!(
        seen(&key_inputs_on(&plan, us)),
        [
            (0x11, 0x1D, 0),
            (0x56, 0x2F, 0),
            (0x56, 0x2F, UP),
            (0x11, 0x1D, UP)
        ]
    );
    assert_eq!(
        seen(&key_inputs_on(
            &[(0x2E, false), (0x2E, true), (0x0D, false)],
            us
        )),
        [(0x2E, 0x53, EXT), (0x2E, 0x53, EXT | UP), (0x0D, 0x1C, 0)]
    );
    // A layout Windows does not know (0x7bad0bad): the place on ours.
    let unknown = windows::Win32::UI::Input::KeyboardAndMouse::HKL(0x7bad0bad as *mut _);
    assert_eq!(
        seen(&key_inputs_on(&plan, unknown)),
        seen(&key_inputs_on(&plan, us))
    );
    // The production door asks for the layout itself.
    assert!(seen(&key_inputs(&plan))
        .iter()
        .all(|&(vk, scan, _)| vk != 0 && scan != 0));
}

/// Every keyboard event is built in `key_input.rs`, except the characters. A
/// new `KEYBDINPUT` elsewhere is a new place that can forget the scan code, and
/// so is one that is filled in field by field; the builder itself fills it from
/// the key.
#[test]
fn a_virtual_key_event_is_built_in_one_place_only() {
    fn rs_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        for e in std::fs::read_dir(dir).expect("source folder") {
            let p = e.expect("entry").path();
            if p.is_dir() {
                rs_files(&p, out);
            } else if p.extension().is_some_and(|x| x == "rs") {
                out.push(p);
            }
        }
    }
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut all = Vec::new();
    rs_files(&src, &mut all);
    let (mut elsewhere, mut here, mut scans) = (Vec::new(), 0, Vec::new());
    for p in all {
        let name = p
            .strip_prefix(&src)
            .expect("under src")
            .to_string_lossy()
            .replace('\\', "/");
        if name == "inject/key_input_tests.rs" {
            continue;
        }
        let text = std::fs::read_to_string(&p).expect("utf-8");
        let lines: Vec<&str> = text
            .lines()
            .map(str::trim)
            .filter(|l| !l.starts_with("//"))
            .collect();
        for (i, line) in lines.iter().enumerate() {
            if name == "inject/key_input.rs" && line.contains("wScan") {
                scans.push(line.to_string());
            }
            let by_field = [" INPUT::default()", "INPUT_0::default()", ".wVk", "KEYBDINPUT as "]
                .iter()
                .any(|w| line.contains(w));
            if by_field {
                elsewhere.push(format!("{name}: {line}"));
            }
            if !line.contains("KEYBDINPUT {") && !line.contains("keybd_event(") {
                continue;
            }
            if name == "inject/key_input.rs" {
                here += 1;
                continue;
            }
            let character = lines[i..]
                .iter()
                .take(4)
                .any(|l| l.contains("KEYEVENTF_UNICODE"))
                && lines[i..]
                    .iter()
                    .take(4)
                    .any(|l| *l == "wVk: VIRTUAL_KEY(0),");
            if !character {
                elsewhere.push(format!("{name}: {line}"));
            }
        }
    }
    assert_eq!(here, 1, "the scan found the builder itself");
    assert_eq!(scans, ["wScan: scan,"], "the builder fills it from the key");
    assert!(
        elsewhere.is_empty(),
        "build these with key_input::key_inputs: {elsewhere:#?}"
    );
}

/// What a window really receives, on every kind of layout: the key it is told
/// is V, the place is the one V has on that layout, and Ctrl+V is still 0x16.
/// Needs the desktop (its own window in front), so it is started by hand:
/// `cargo test --lib key_input -- --ignored --nocapture`.
#[cfg(target_os = "windows")]
#[test]
#[ignore = "sends real keys to its own window: needs a desktop"]
fn v_stays_v_on_every_layout() {
    use windows::core::{w, HSTRING};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        ActivateKeyboardLayout, GetKeyboardLayout, GetKeyboardLayoutList, LoadKeyboardLayoutW,
        MapVirtualKeyExW, SendInput, SetFocus, UnloadKeyboardLayout, HKL, INPUT, KLF_NOTELLSHELL,
        MAPVK_VSC_TO_VK_EX,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, DispatchMessageW, GetForegroundWindow, PeekMessageW,
        TranslateMessage, MSG, PM_REMOVE, WINDOW_EX_STYLE, WM_CHAR, WM_KEYDOWN, WS_POPUP,
        WS_VISIBLE,
    };

    // The layout this test has loaded into the session of the person, 0 = none.
    // It goes again on every way out: at the end of its round, on a panic, and
    // when the time is over.
    static LOADED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    struct Unload;
    impl Drop for Unload {
        fn drop(&mut self) {
            let layout = LOADED.swap(0, std::sync::atomic::Ordering::SeqCst);
            if layout != 0 {
                let _ = unsafe { UnloadKeyboardLayout(HKL(layout as *mut _)) };
            }
        }
    }

    // It has the desktop: whatever goes wrong, it is over after this. Called
    // off when `done` goes away, on a panic too.
    let (done, over) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        use std::sync::mpsc::RecvTimeoutError::Timeout;
        if over.recv_timeout(std::time::Duration::from_secs(20)) == Err(Timeout) {
            eprintln!("v_stays_v_on_every_layout: not done after 20 s, ended");
            drop(Unload);
            std::process::exit(101);
        }
    });
    let window = unsafe {
        CreateWindowExW(
            WINDOW_EX_STYLE(0),
            w!("STATIC"),
            w!("key_input test"),
            WS_POPUP | WS_VISIBLE,
            0,
            0,
            200,
            60,
            None,
            None,
            None,
            None,
        )
    }
    .expect("window");
    assert!(
        crate::focus::set_foreground_window(window.0 as u64),
        "own window in front"
    );
    let mut before = [HKL::default(); 64];
    let n = unsafe { GetKeyboardLayoutList(Some(&mut before)) } as usize;
    let first = unsafe { GetKeyboardLayout(0) };
    let mut wrong = Vec::new();
    for (name, id, place) in [
        ("US", "00000409", 0x2F),
        ("French AZERTY", "0000040C", 0x2F),
        ("German", "00000407", 0x2F),
        ("US Dvorak", "00010409", 0x34),
        ("Russian", "00000419", 0x2F),
        ("Chinese (PRC)", "00000804", 0x2F),
        ("Japanese", "00000411", 0x2F),
        ("Korean", "00000412", 0x2F),
        ("French BEPO", "0002040c", 0x16),
        ("Turkish F", "0001041f", 0x2E),
    ] {
        unsafe {
            let layout = LoadKeyboardLayoutW(&HSTRING::from(id), KLF_NOTELLSHELL).expect(name);
            let _round = Unload;
            if !before[..n].contains(&layout) {
                LOADED.store(layout.0 as usize, std::sync::atomic::Ordering::SeqCst);
            }
            let _ = ActivateKeyboardLayout(layout, Default::default());
            let _ = SetFocus(window);
            assert_eq!(GetForegroundWindow(), window, "still in front");
            let inputs = key_inputs(&[(0x11, false), (0x56, false), (0x56, true), (0x11, true)]);
            SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
            let (mut key, mut character) = (None, None);
            let until = std::time::Instant::now() + std::time::Duration::from_millis(400);
            while std::time::Instant::now() < until {
                let mut m = MSG::default();
                while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() {
                    if m.message == WM_KEYDOWN && m.wParam.0 != 0x11 {
                        key = Some((m.wParam.0, (m.lParam.0 >> 16) & 0xFF));
                    }
                    if m.message == WM_CHAR {
                        character = Some(m.wParam.0);
                    }
                    let _ = TranslateMessage(&m);
                    // A WM_PAINT that is not handled comes back for ever.
                    DispatchMessageW(&m);
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            let back = MapVirtualKeyExW(place, MAPVK_VSC_TO_VK_EX, layout);
            println!(
                "{name}: layout {:x?} key {key:x?} char {character:x?} place->vk {back:#x}",
                layout.0
            );
            if (key, character, back) != (Some((0x56, place as isize)), Some(0x16), 0x56) {
                wrong.push(name);
            }
            let _ = ActivateKeyboardLayout(first, Default::default());
        }
    }
    let _ = unsafe { DestroyWindow(window) };
    drop(done);
    let mut after = [HKL::default(); 64];
    let m = unsafe { GetKeyboardLayoutList(Some(&mut after)) } as usize;
    assert_eq!(after[..m], before[..n], "the session has the layouts it had");
    assert!(wrong.is_empty(), "{wrong:?}");
}
