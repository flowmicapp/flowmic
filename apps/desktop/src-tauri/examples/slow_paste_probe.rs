// NR-388 / NR-376: what a target that gets to our Ctrl+V LATE ends up with, and
// what we say about it. Production pipeline (`inject::inject_text`), real Edge.
//
//     cargo run --example slow_paste_probe -- <limit_s> <rounds> <busy_ms> [<busy_ms> ...]
//     ... -- native <limit_s> <rounds> <busy_ms> [...]     a plain Windows text box instead of
//                       Edge, whose window hangs for <busy_ms> from just before the delivery on
//       Words that may stand among the numbers: `fresh` = a new Edge for every text, and
//       the text the moment its window is there; `burst` = three texts one right after the
//       other; `load` = every core busy meanwhile; `leave` = the control: the same text and
//       Ctrl+V without FlowMic's paste, and nobody touches the clipboard afterwards;
//       `known<n>` = the page is not busy for the first n texts, so that the box has shown one;
//       `own<ms>` = the page has no text box, only something that takes a paste (it cannot be
//       read), and so long after our text the person presses Ctrl+V: is it their own text?
//       `ctrl<ms>` = the person presses Ctrl alone so long after the delivery began;
//       `local-account` = do not wait for the answer about the password (see `template`): only on
//       a PC with a local account that is thrown away afterwards, where Edge never writes it.
//       `offer` = the text only offered, as FlowMic does, for the busy time and 2 s more,
//       and who read it when.
//     ... -- hotkey     can RegisterHotKey(Ctrl+V) notice the person's own paste during a
//                       hold: is our own SendInput noticed too, a held Ctrl, key repeat, a
//                       second owner. The "person" is SendInput as well: a real keyboard is
//                       not proven by it.
//     ... -- who <ms>   who reads a text that is only offered (delayed, with the product's
//                       marks), and when, while nobody presses a key: three offers of <ms>.
//     ... -- save <formats> <ms>     how long saving the old clipboard takes when its owner
//                       makes each of <formats> formats only when it is asked for it, in
//                       <ms> each (a large table in a spreadsheet program). No desktop needed.
//
// It starts its own Edge (a copy of one profile of its own, one page with one text box) whose
// page is busy for <busy_ms> when it sees Ctrl+V, puts "OLD-<n>" on the
// clipboard as the user's own, delivers a text of its own, waits until the page
// had time, and reads the box back from the window title the page keeps.
// Prints one line per delivery: `arrived` = new | old | nothing | other.
//
// It needs a desktop (hold the console lock), sends keys only while its own
// window is in front, and ends itself and its Edge after <limit_s> seconds
// whatever happens.

#[cfg(not(windows))]
fn main() {
    eprintln!("Windows only");
}

/// The plain target: a window with one EDIT that keeps the text in its title and stops handling
/// anything for `wparam` ms when it gets `HANG`. A process of its own, because FlowMic refuses
/// its own windows. Ends itself after `limit` seconds.
#[cfg(windows)]
fn native_target(limit: u64) {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::*;
    use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
    use windows::Win32::UI::WindowsAndMessaging::*;
    unsafe extern "system" fn proc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
        let edit = || GetDlgItem(h, 1).unwrap_or_default();
        match m {
            HANG => std::thread::sleep(std::time::Duration::from_millis(w.0 as u64)),
            CLEAR => _ = (SetWindowTextW(edit(), w!("")), SetWindowTextW(h, w!("probe:"))),
            WM_SETFOCUS => _ = SetFocus(edit()),
            WM_COMMAND if (w.0 >> 16) as u32 == EN_CHANGE => {
                let mut buf = [0u16; 2048];
                let n = GetWindowTextW(edit(), &mut buf) as usize;
                let title: Vec<u16> = "probe:".encode_utf16().chain(buf[..n].iter().copied()).chain([0]).collect();
                let _ = SetWindowTextW(h, PCWSTR(title.as_ptr()));
            }
            WM_DESTROY => PostQuitMessage(0),
            _ => return DefWindowProcW(h, m, w, l),
        }
        LRESULT(0)
    }
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(limit));
        std::process::exit(3);
    });
    unsafe {
        let class = w!("FlowMicSlowPasteTarget");
        RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(proc), lpszClassName: class, ..Default::default() });
        let top = CreateWindowExW(WINDOW_EX_STYLE(0), class, w!("probe:"), WS_OVERLAPPEDWINDOW | WS_VISIBLE, 100, 100, 700, 300, None, None, None, None).expect("window");
        let style = WS_CHILD | WS_VISIBLE | WINDOW_STYLE((ES_MULTILINE | ES_AUTOVSCROLL) as u32);
        CreateWindowExW(WINDOW_EX_STYLE(0), w!("EDIT"), PCWSTR::null(), style, 0, 0, 660, 240, top, HMENU(1usize as *mut _), None, None).expect("box");
        // The window became active before its box existed.
        let _ = SetFocus(GetDlgItem(top, 1).unwrap_or_default());
        let _ = SetForegroundWindow(top);
        let mut m = MSG::default();
        while GetMessageW(&mut m, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&m);
            DispatchMessageW(&m);
        }
    }
}

#[cfg(windows)]
const HANG: u32 = windows::Win32::UI::WindowsAndMessaging::WM_APP + 1;
#[cfg(windows)]
const CLEAR: u32 = HANG + 1;

#[cfg(windows)]
fn main() {
    // The product's own child process for the console check (field_check.rs).
    let all: Vec<_> = std::env::args_os().collect();
    if let Some(code) = flowmic_desktop_lib::inject::field_check::console_probe_child_mode(&all) {
        std::process::exit(code);
    }
    let first = std::env::args().nth(1).unwrap_or_default();
    if first == "target" {
        return native_target(std::env::args().nth(2).and_then(|s| s.parse().ok()).unwrap_or(60));
    }
    if first == "save" {
        let n = |i: usize| std::env::args().nth(i).and_then(|s| s.parse().ok()).expect("save <formats> <ms>");
        return save(n(2), n(3));
    }
    if first == "hotkey" {
        return hotkey();
    }
    if first == "who" {
        let ms = std::env::args().nth(2).and_then(|s| s.parse().ok()).unwrap_or(3000);
        for round in 1..=3 {
            offer("x", ms, false).iter().for_each(|l| println!("offer {round}: {l}"));
        }
        return;
    }
    let native = first == "native";
    // Beside the lines printed here: who read the clipboard and what was seen in the box.
    flowmic_desktop_lib::forensic::init_default();
    use flowmic_desktop_lib::{focus, inject};
    use std::process::{Child, Command};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    const PAGE: &str = r#"<!doctype html><meta charset=utf-8><title>probe:</title>
<textarea id=t autofocus style="width:90%;height:60%"></textarea><script>
const t=document.getElementById('t');const q=new URLSearchParams(location.search);let idle=+q.get('idle'),busy=+q.get('busy');
const say=()=>document.title='probe:'+t.value;
if(q.get('mute')=='1'){const d=document.createElement('div');d.tabIndex=0;d.textContent='a drawing';t.replaceWith(d);d.focus();
window.addEventListener('focus',()=>d.focus());let got='';// A title loses the space at its end, so it is not added to.
document.addEventListener('paste',e=>document.title='probe:'+(got+=e.clipboardData.getData('text')));}
t.addEventListener('keydown',e=>{if(e.ctrlKey&&e.code!='ControlLeft'&&e.key=='v'&&--idle<0){const u=performance.now()+busy;while(performance.now()<u);}});
t.addEventListener('input',say);window.addEventListener('focus',()=>t.focus());t.focus();</script>"#;

    let args: Vec<u64> = std::env::args().skip(1).filter_map(|a| a.parse().ok()).collect();
    let [limit, rounds, busy @ ..] = &args[..] else {
        eprintln!("usage: <limit_s> <rounds> <busy_ms>...");
        std::process::exit(2);
    };
    let edge: Arc<Mutex<Option<Child>>> = Arc::default();
    let end = {
        let edge = edge.clone();
        move || {
            if let Some(mut c) = edge.lock().unwrap_or_else(|p| p.into_inner()).take() {
                // /T: Edge's own children too; by id, never by name.
                let _ = Command::new("taskkill").args(["/F", "/T", "/PID", &c.id().to_string()]).output();
                let _ = c.wait();
            }
        }
    };
    {
        let (end, limit) = (end.clone(), *limit);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(limit));
            eprintln!("over the time limit, ended");
            end();
            std::process::exit(3);
        });
    }
    let dir = std::env::temp_dir().join(format!("flowmic-slow-paste-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("folder");
    let page = dir.join("page.html");
    std::fs::write(&page, PAGE).expect("page");
    let wide = |s: &str| -> Vec<u8> { s.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect() };
    let app = if native { "slow_paste_probe" } else { "msedge" };
    let word = |w: &str| std::env::args().any(|a| a == w);
    // One NEW Edge profile ever, copied for every start: in a new profile Edge tries whether the
    // account of Windows has an empty password, Windows counts that as a wrong password, and ten
    // in ten minutes lock the account. The answer is kept in the profile's "Local State".
    let template = std::env::current_dir().expect("folder").join("edge-profile");
    let start_edge = |profile: &std::path::Path, url: &str| {
        Command::new(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")
            .arg(format!("--user-data-dir={}", profile.display()))
            .args(["--no-first-run", "--no-default-browser-check", "--disable-sync", "--window-size=700,400"])
            .arg(format!("--app={url}"))
            .spawn()
            .expect("Edge")
    };
    let wait_window = || {
        let began = Instant::now();
        loop {
            let h = focus::current_foreground_hwnd();
            if focus::current_window_title(h).starts_with("probe:") {
                return h;
            }
            if began.elapsed() > Duration::from_secs(20) {
                println!("the page never came to the front; in front is [{}]", focus::current_window_title(h));
                end();
                std::process::exit(6);
            }
            // Something else got in front of it while it was starting.
            if began.elapsed() > Duration::from_secs(4) {
                use windows::{core::w, Win32::UI::WindowsAndMessaging::FindWindowW};
                if let Ok(ours) = unsafe { FindWindowW(windows::core::PCWSTR::null(), w!("probe:")) } {
                    focus::set_foreground_window(ours.0 as u64);
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    let answered = || word("local-account") || std::fs::read_to_string(template.join("Local State")).is_ok_and(|s| s.contains("os_password_last_changed"));
    if !native && !template.exists() {
        *edge.lock().unwrap() = Some(start_edge(&template, &format!("file:///{}?busy=0", page.to_string_lossy().replace('\\', "/"))));
        let window = wait_window();
        // It is written about 12 s after the start.
        let began = Instant::now();
        while !answered() && began.elapsed() < Duration::from_secs(40) {
            std::thread::sleep(Duration::from_millis(500));
        }
        use windows::Win32::{Foundation::{HWND, LPARAM, WPARAM}, UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE}};
        let _ = unsafe { PostMessageW(HWND(window as *mut _), WM_CLOSE, WPARAM(0), LPARAM(0)) };
        std::thread::sleep(Duration::from_secs(5));
        end();
        println!("new Edge profile made; the answer about the password is in it: {}", answered());
    }
    if !native && !answered() {
        eprintln!("no answer about the password in the profile: a copy would ask again, stopped");
        std::process::exit(5);
    }
    let known: u64 = std::env::args().find_map(|a| a.strip_prefix("known")?.parse().ok()).unwrap_or(0);
    let own_after: Option<u64> = std::env::args().find_map(|a| a.strip_prefix("own")?.parse().ok());
    let (fresh, burst, leave) = (word("fresh"), word("burst"), word("leave"));
    if word("load") {
        for _ in 0..std::thread::available_parallelism().map_or(8, usize::from) {
            std::thread::spawn(|| loop {
                std::hint::spin_loop();
            });
        }
    }
    let runs: Vec<(u64, u64)> = busy.iter().flat_map(|&ms| if fresh { vec![(ms, 1); *rounds as usize] } else { vec![(ms, *rounds)] }).collect();
    let mut n = 0u32;
    let mut total = std::collections::BTreeMap::<String, u32>::new();
    for (run, &(ms, rounds)) in runs.iter().enumerate() {
        let url = format!("file:///{}?busy={ms}&idle={}&mute={}", page.to_string_lossy().replace('\\', "/"), known, own_after.is_some() as u8);
        let child = if native {
            Command::new(std::env::current_exe().expect("exe")).args(["target", &limit.to_string()]).spawn().expect("target")
        } else {
            let profile = dir.join(format!("p{run}"));
            copy_folder(&template, &profile);
            start_edge(&profile, &url)
        };
        *edge.lock().unwrap() = Some(child);
        let window = wait_window();
        if !fresh {
            std::thread::sleep(Duration::from_millis(1500));
        }
        let read = || -> Vec<String> {
            let title = focus::current_window_title(window);
            title.trim_start_matches("probe:").split_whitespace().map(str::to_string).collect()
        };
        for _ in 0..rounds {
            let had = read().len();
            let mut sent = Vec::new();
            let (mut old, mut copied) = (String::new(), Instant::now());
            for _ in 0..if burst { 3 } else { 1 } {
                n += 1;
                if focus::current_foreground_hwnd() != window {
                    println!("ANOTHER WINDOW IS IN FRONT: stopped, no key sent");
                    end();
                    std::process::exit(4);
                }
                let new = format!("new-{n} ");
                // The user copies once, before the first of several texts: what they copy between
                // two texts is theirs, and the first text gives way to it.
                if sent.is_empty() || leave {
                    old = if leave { new.clone() } else { format!("OLD-{n} ") };
                    inject::clipboard_snapshot::write_clipboard_formats(vec![(13, wide(&old))]).expect("clipboard");
                    copied = Instant::now();
                }
                if native && sent.is_empty() {
                    use windows::Win32::{Foundation::{HWND, LPARAM, WPARAM}, UI::WindowsAndMessaging::PostMessageW};
                    unsafe { PostMessageW(HWND(window as *mut _), HANG, WPARAM(ms as usize), LPARAM(0)) }.expect("hang");
                }
                let t = Instant::now();
                if let Some(after) = std::env::args().find_map(|a| a.strip_prefix("ctrl")?.parse().ok()) {
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(after));
                        send(&[(0x11, false)]);
                        std::thread::sleep(Duration::from_millis(100));
                        send(&[(0x11, true)]);
                    });
                }
                let said = if leave {
                    std::thread::sleep(Duration::from_millis(80));
                    send(&[(0x11, false), (0x56, false), (0x56, true), (0x11, true)]);
                    "control".to_string()
                } else if word("offer") {
                    offer(&new, ms + 2500, true).iter().for_each(|l| println!("   {l}"));
                    "offered".to_string()
                } else {
                    let out = inject::inject_text(&new, Some(window), Some(app), focus::set_foreground_window);
                    format!("ok={} mode={} code={}", out.ok, out.mode.wire(), out.error_code.unwrap_or("-"))
                };
                sent.push((new.trim().to_string(), format!("{said} after {} ms", t.elapsed().as_millis())));
            }
            if let Some(after) = own_after {
                std::thread::sleep(Duration::from_millis(after).saturating_sub(copied.elapsed()));
                let pressed = copied.elapsed().as_millis();
                // As a hand does it.
                send(&[(0x11, false)]);
                std::thread::sleep(Duration::from_millis(60));
                send(&[(0x56, false), (0x56, true)]);
                std::thread::sleep(Duration::from_millis(40));
                send(&[(0x11, true)]);
                // On a busy PC it comes later than half a second.
                let until = Instant::now() + Duration::from_secs(4);
                let mut now = read();
                while now.len() < had + 2 && Instant::now() < until {
                    std::thread::sleep(Duration::from_millis(100));
                    now = read();
                }
                let came = &now[had.min(now.len())..];
                let as_wanted = came == [sent[0].0.clone(), old.trim().to_string()];
                println!("own {n}: {} {came:?}, Ctrl after {pressed} ms, said {}", if as_wanted { "their own" } else { "NOT their own" }, sent[0].1);
                *total.entry(format!("own Ctrl+V after {after} ms: {}", if as_wanted { "their own text" } else { "NOT their own text" })).or_default() += 1;
                continue;
            }
            // Past the busy time of every one of them, then a second more.
            std::thread::sleep(Duration::from_millis(ms.max(1500) * sent.len() as u64 + 1000));
            let now = read();
            let came = &now[had.min(now.len())..];
            if !leave && !word("offer") {
                // FlowMic holds its text for up to 8 s after the key.
                let is_back = || {
                    let on_it = inject::clipboard_snapshot::save_clipboard().map(|c| c.formats).unwrap_or_default();
                    on_it.iter().any(|(f, b)| *f == 13 && *b == wide(&old))
                };
                let from = Instant::now();
                while !is_back() && from.elapsed() < Duration::from_secs(12) {
                    std::thread::sleep(Duration::from_millis(250));
                }
                let how = if is_back() { "is back" } else { "is NOT back" };
                println!("   the user's own {how}, looked {} ms after it was copied", copied.elapsed().as_millis());
                *total.entry(format!("busy={ms}: the user's own clipboard {how}")).or_default() += 1;
            }
            for (new, said) in &sent {
                let arrived = match came.iter().filter(|c| *c == new).count() {
                    0 if came.iter().any(|c| c.starts_with("OLD-")) => "OLD content instead",
                    0 => "LOST",
                    1 => "arrived",
                    _ => "arrived more than once",
                };
                println!("busy={ms} {new}: said {said}; {arrived} {came:?}");
                *total.entry(format!("busy={ms}: said {}, {arrived}", said.split(" after").next().unwrap_or(""))).or_default() += 1;
            }
        }
        end();
    }
    for (what, times) in total {
        println!("TOTAL {what}: {times}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(windows)]
fn copy_folder(from: &std::path::Path, to: &std::path::Path) {
    std::fs::create_dir_all(to).expect("folder");
    for e in std::fs::read_dir(from).expect("profile").flatten() {
        let to = to.join(e.file_name());
        if e.path().is_dir() {
            copy_folder(&e.path(), &to);
        } else {
            std::fs::copy(e.path(), to).expect("copy");
        }
    }
}

/// Keys as SendInput gets them: (virtual key, up).
#[cfg(windows)]
fn send(keys: &[(u16, bool)]) {
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    let inputs: Vec<INPUT> = keys
        .iter()
        .map(|&(vk, up)| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    wScan: if vk == 0x11 { 0x1D } else { 0x2F },
                    dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) },
                    ..Default::default()
                },
            },
        })
        .collect();
    assert_eq!(unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) } as usize, inputs.len(), "SendInput");
}

#[cfg(windows)]
fn hotkey() {
    use flowmic_desktop_lib::{focus, inject::clipboard_snapshot::write_clipboard_formats};
    use std::time::{Duration, Instant};
    use windows::Win32::UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*};
    const CTRL: u16 = 0x11;
    const V: u16 = 0x56;
    let nap = |ms| std::thread::sleep(Duration::from_millis(ms));
    let put = |s: &str| write_clipboard_formats(vec![(13, s.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect())]).expect("clipboard");
    let mut target = std::process::Command::new(std::env::current_exe().expect("exe")).args(["target", "60"]).spawn().expect("target");
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(50));
        eprintln!("over the time limit, ended (the target ends itself)");
        std::process::exit(3);
    });
    let began = Instant::now();
    let window = loop {
        let h = focus::current_foreground_hwnd();
        if focus::current_window_title(h).starts_with("probe:") {
            break h;
        }
        assert!(began.elapsed() < Duration::from_secs(15), "the window never came to the front");
        nap(50);
    };
    // WM_HOTKEY messages that came within `ms`; `on_each` does what the product would do.
    let count = |ms: u64, on_each: &mut dyn FnMut()| {
        let (t, mut n) = (Instant::now(), 0);
        while t.elapsed() < Duration::from_millis(ms) {
            let mut m = MSG::default();
            while unsafe { PeekMessageW(&mut m, None, WM_HOTKEY, WM_HOTKEY, PM_REMOVE) }.as_bool() {
                n += 1;
                on_each();
            }
            nap(1);
        }
        n
    };
    let take = |repeat: bool| unsafe { RegisterHotKey(None, 1, if repeat { MOD_CONTROL } else { MOD_CONTROL | MOD_NOREPEAT }, V as u32) };
    let give = || unsafe { UnregisterHotKey(None, 1) };
    let ctrl_down = || unsafe { GetAsyncKeyState(CTRL as i32) } as u16 & 0x8000 != 0;
    let front = || assert_eq!(focus::current_foreground_hwnd(), window, "another window is in front: stopped");
    // What has come into the box since the last call; the box is empty afterwards, because a
    // long title comes back cut off.
    let came = || {
        let title = focus::current_window_title(window);
        unsafe { SendMessageW(windows::Win32::Foundation::HWND(window as *mut _), CLEAR, None, None) };
        title.trim_start_matches("probe:").trim().to_string()
    };
    nap(1000); // the title is there before the box has the keyboard
    front();
    put("control ");
    nap(80);
    send(&[(CTRL, false), (V, false), (V, true), (CTRL, true)]);
    nap(200);
    let control = came();
    println!("0 control, no hotkey: [{control}]");
    assert_eq!(control, "control", "the box cannot be read: nothing below would count");

    // 1. Our own Ctrl+V, the hotkey registered right after it.
    let (mut noticed, mut lost) = (0, 0);
    for _ in 0..30 {
        front();
        put("ours ");
        nap(80);
        send(&[(CTRL, false), (V, false), (V, true), (CTRL, true)]);
        take(false).expect("RegisterHotKey");
        noticed += count(120, &mut || ());
        give().expect("UnregisterHotKey");
        lost += i32::from(came() != "ours");
    }
    println!("1 ours: noticed as the person's {noticed} of 30, lost {lost} of 30");

    // 2-4. The person's: on the hotkey theirs goes back, the key goes on.
    for (name, keys, want) in [
        ("2 once", vec![(CTRL, false), (V, false), (V, true), (CTRL, true)], 1),
        ("3 Ctrl held, V twice", vec![(CTRL, false), (V, false), (V, true), (V, false), (V, true), (CTRL, true)], 2),
        ("4 V held (repeat)", vec![(CTRL, false), (V, false), (V, false), (V, false), (V, false), (V, true), (CTRL, true)], 4),
    ] {
        for together in [true, false] {
            front();
            put("ours ");
            take(false).expect("RegisterHotKey");
            let mut hits = 0;
            let mut on = || {
                hits += 1;
                let _ = give();
                put("theirs ");
                let held = ctrl_down();
                send(if held { &[(V, false), (V, true)] } else { &[(CTRL, false), (V, false), (V, true), (CTRL, true)] });
            };
            if together {
                send(&keys);
                count(300, &mut on);
            } else {
                // As a hand does it: 40 ms between the keys.
                for k in &keys {
                    send(std::slice::from_ref(k));
                    count(40, &mut on);
                }
                count(200, &mut on);
            }
            let _ = give();
            println!("{name}, {}: noticed {hits}, arrived [{}], wanted {want} x theirs", if together { "in one go" } else { "40 ms apart" }, came());
        }
    }
    send(&[(V, true), (CTRL, true)]);

    // 5. Somebody else has it.
    let other = std::thread::spawn(|| unsafe {
        let r = RegisterHotKey(None, 1, MOD_CONTROL, 0x56);
        std::thread::sleep(Duration::from_millis(600));
        r.is_ok()
    });
    nap(200);
    println!("5 another owner: ours says {:?}", take(false));
    let _ = give();
    println!("  (the other one had it: {})", other.join().unwrap_or(false));
    let _ = target.kill();
    let _ = target.wait();
}

/// How long one format takes to be made; how many were made so far.
#[cfg(windows)]
static MAKES: (std::sync::atomic::AtomicU64, std::sync::atomic::AtomicU64) = (std::sync::atomic::AtomicU64::new(0), std::sync::atomic::AtomicU64::new(0));

#[cfg(windows)]
fn save(formats: u64, ms: u64) {
    use std::sync::atomic::Ordering::SeqCst;
    use windows::core::{w, HSTRING, PCWSTR};
    use windows::Win32::Foundation::*;
    use windows::Win32::System::{DataExchange::*, Memory::*};
    use windows::Win32::UI::WindowsAndMessaging::*;
    unsafe extern "system" fn proc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
        if m == WM_RENDERFORMAT {
            std::thread::sleep(std::time::Duration::from_millis(MAKES.0.load(SeqCst)));
            MAKES.1.fetch_add(1, SeqCst);
            let memory = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, 1024).expect("memory");
            let _ = SetClipboardData(w.0 as u32, HANDLE(memory.0));
            return LRESULT(0);
        }
        DefWindowProcW(h, m, w, l)
    }
    MAKES.0.store(ms, SeqCst);
    let (ready, wait) = std::sync::mpsc::channel();
    std::thread::spawn(move || unsafe {
        let class = w!("FlowMicSlowOwner");
        RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(proc), lpszClassName: class, ..Default::default() });
        let h = CreateWindowExW(WINDOW_EX_STYLE(0), class, PCWSTR::null(), WINDOW_STYLE(0), 0, 0, 0, 0, HWND_MESSAGE, None, None, None).expect("window");
        OpenClipboard(h).expect("open");
        EmptyClipboard().expect("empty");
        for i in 0..formats {
            let _ = SetClipboardData(RegisterClipboardFormatW(&HSTRING::from(format!("SlowOwner{i}"))), HANDLE::default());
        }
        CloseClipboard().expect("close");
        ready.send(()).expect("ready");
        let mut m = MSG::default();
        while GetMessageW(&mut m, None, 0, 0).as_bool() {
            DispatchMessageW(&m);
        }
    });
    wait.recv().expect("owner");
    let t = std::time::Instant::now();
    let saved = flowmic_desktop_lib::inject::clipboard_snapshot::save_clipboard().map(|s| (s.formats.len(), s.skipped.len()));
    println!("{formats} formats, {ms} ms each: saved (read, skipped) {saved:?} after {} ms, {} were made", t.elapsed().as_millis(), MAKES.1.load(SeqCst));
}

/// Offers "`text`" for `ms` as the product does (delayed, with its marks), presses Ctrl+V if
/// told to, and says who read it and when.
#[cfg(windows)]
fn offer(text: &str, ms: u64, press: bool) -> Vec<String> {
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::*;
    use windows::Win32::System::{DataExchange::*, Memory::*};
    use windows::Win32::UI::WindowsAndMessaging::*;
    static TEXT: Mutex<Vec<u8>> = Mutex::new(Vec::new());
    static READERS: Mutex<Vec<(Instant, u32, usize, u32)>> = Mutex::new(Vec::new());
    fn memory(bytes: &[u8]) -> HANDLE {
        unsafe {
            let m = GlobalAlloc(GMEM_MOVEABLE, bytes.len()).expect("memory");
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), GlobalLock(m) as *mut u8, bytes.len());
            let _ = GlobalUnlock(m);
            HANDLE(m.0)
        }
    }
    unsafe extern "system" fn proc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
        if m == WM_RENDERFORMAT {
            let reader = GetOpenClipboardWindow().unwrap_or_default();
            let mut pid = 0;
            GetWindowThreadProcessId(reader, Some(&mut pid));
            READERS.lock().unwrap().push((Instant::now(), w.0 as u32, reader.0 as usize, pid));
            let _ = SetClipboardData(w.0 as u32, memory(&TEXT.lock().unwrap()));
            return LRESULT(0);
        }
        DefWindowProcW(h, m, w, l)
    }
    *TEXT.lock().unwrap() = text.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect();
    unsafe {
        let class = w!("FlowMicWhoReads");
        RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(proc), lpszClassName: class, ..Default::default() });
        let h = CreateWindowExW(WINDOW_EX_STYLE(0), class, PCWSTR::null(), WINDOW_STYLE(0), 0, 0, 0, 0, HWND_MESSAGE, None, None, None).expect("window");
        OpenClipboard(h).expect("open");
        EmptyClipboard().expect("empty");
        for name in [w!("ExcludeClipboardContentFromMonitorProcessing"), w!("CanIncludeInClipboardHistory"), w!("CanUploadToCloudClipboard"), w!("Clipboard Viewer Ignore")] {
            SetClipboardData(RegisterClipboardFormatW(name), memory(&[0; 4])).expect("mark");
        }
        let _ = SetClipboardData(13, HANDLE::default());
        CloseClipboard().expect("close");
        let began = Instant::now();
        let mut pressed = !press;
        while began.elapsed() < Duration::from_millis(ms) {
            // Late enough to tell the readers of every change from the one who pastes.
            if !pressed && began.elapsed() > Duration::from_millis(500) {
                pressed = true;
                send(&[(0x11, false), (0x56, false), (0x56, true), (0x11, true)]);
            }
            let mut m = MSG::default();
            while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() {
                DispatchMessageW(&m);
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        let _ = (OpenClipboard(h), EmptyClipboard(), CloseClipboard(), DestroyWindow(h));
        let readers = std::mem::take(&mut *READERS.lock().unwrap());
        if readers.is_empty() {
            return vec![format!("nobody in {ms} ms")];
        }
        let say = |(at, format, window, pid): (Instant, u32, usize, u32)| {
            let mut name = [0u16; 128];
            let n = GetClassNameW(HWND(window as *mut _), &mut name) as usize;
            let task = std::process::Command::new("tasklist").args(["/SVC", "/NH", "/FO", "CSV", "/FI", &format!("PID eq {pid}")]).output();
            let task = task.map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default();
            let at = at.duration_since(began).as_millis() as i64 - if press { 500 } else { 0 };
            format!("format {format} read {at} ms after {} by window {window:#x} [{}] of {task}", if press { "Ctrl+V" } else { "the offer" }, String::from_utf16_lossy(&name[..n]))
        };
        readers.into_iter().map(say).collect()
    }
}
