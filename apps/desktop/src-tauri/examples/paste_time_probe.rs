// NR-396 / NR-388: how long a text takes when nothing is in its way. Compiles against 0.5.6 too,
// so that old and new can be measured side by side.
//
//     paste_time_probe front|<expected_hwnd> <rounds>
//
// `front` = whatever is in front two seconds after the start. For each text: when Ctrl+V went
// out, when it was answered and what was said, and when the person's own clipboard was back. All
// in ms from the moment the text was handed over. It never reads the clipboard while a text of
// ours is on it: a reader changes what is measured.
//
// It types into a real window. It looks before every text whether that window is in front and
// ends (exit 3) when it is not. Never point it at a window you did not open.

#[cfg(not(windows))]
fn main() {
    eprintln!("Windows only");
}

#[cfg(windows)]
fn main() {
    use flowmic_desktop_lib::{focus, inject};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};
    use windows::Win32::System::DataExchange::GetClipboardOwner;
    use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    use windows::Win32::UI::WindowsAndMessaging::GetClassNameW;

    let all: Vec<_> = std::env::args_os().collect();
    if let Some(code) = inject::field_check::console_probe_child_mode(&all) {
        std::process::exit(code);
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [window, rounds] = &args[..] else {
        eprintln!("usage: paste_time_probe front|<expected_hwnd> <rounds>");
        std::process::exit(2);
    };
    let window = if window == "front" {
        std::thread::sleep(Duration::from_secs(2));
        focus::current_foreground_hwnd()
    } else {
        window.parse().expect("hwnd")
    };
    let app = focus::current_app_name(window);
    println!("app={app} hwnd={window}");
    flowmic_desktop_lib::forensic::init_default();
    let wide = |s: &str| -> Vec<u8> { s.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect() };
    let ours_is_on_it = || {
        let mut name = [0u16; 64];
        let n = unsafe { GetClipboardOwner().map_or(0, |h| GetClassNameW(h, &mut name)) };
        String::from_utf16_lossy(&name[..n as usize]) == "FlowMicClipboardRender"
    };
    let mut all: [Vec<u128>; 3] = Default::default();
    for n in 1..=rounds.parse::<usize>().expect("rounds") {
        if focus::current_foreground_hwnd() != window {
            println!("ANOTHER WINDOW IS IN FRONT: stopped");
            std::process::exit(3);
        }
        let own = wide(&format!("OWN-{n} "));
        inject::clipboard_snapshot::write_clipboard_formats(vec![(13, own.clone())]).expect("clipboard");
        std::thread::sleep(Duration::from_millis(500));
        let from = Instant::now();
        let (tell, key) = mpsc::channel();
        // The lowest bit = pressed since the last look, so no press is missed.
        std::thread::spawn(move || {
            unsafe { GetAsyncKeyState(0x56) };
            while from.elapsed() < Duration::from_secs(20) {
                if unsafe { GetAsyncKeyState(0x56) } != 0 {
                    let _ = tell.send(from.elapsed().as_millis());
                    return;
                }
                std::thread::sleep(Duration::from_millis(1));
            }
        });
        let out = inject::inject_text(&format!("Text number {n}. "), Some(window), Some(&app), focus::set_foreground_window);
        let answered = from.elapsed().as_millis();
        while ours_is_on_it() && from.elapsed() < Duration::from_secs(40) {
            std::thread::sleep(Duration::from_millis(5));
        }
        let back = from.elapsed().as_millis();
        std::thread::sleep(Duration::from_millis(300));
        // Whoever reads the clipboard keeps it open: "it could not be read" is not "it was lost".
        let until = Instant::now() + Duration::from_secs(10);
        let there = loop {
            match inject::clipboard_snapshot::save_clipboard() {
                Ok(c) => break Ok(c.formats.into_iter().find(|(f, _)| *f == 13).map(|(_, b)| b)),
                Err(e) if Instant::now() >= until => break Err(e),
                Err(_) => std::thread::sleep(Duration::from_millis(50)),
            }
        };
        let is_own = matches!(&there, Ok(Some(b)) if *b == own);
        let instead = match &there {
            Err(_) => "COULD NOT BE READ".into(),
            Ok(None) => "NOT BACK, no text".into(),
            // Only what this probe has written itself is ever shown.
            Ok(Some(b)) => {
                let text = String::from_utf16_lossy(&b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect::<Vec<_>>());
                if text.starts_with("OWN-") || text.starts_with("Text number") { format!("NOT BACK, it holds {text:?}") } else { "NOT BACK, something else".into() }
            }
        };
        let key = key.try_recv().ok();
        println!(
            "{n}: key {} answer {answered} own clipboard {} | ok={} code={}",
            key.map_or("NEVER".into(), |k| k.to_string()),
            if is_own { back.to_string() } else { instead },
            out.ok,
            out.error_code.unwrap_or("-"),
        );
        all[0].extend(key);
        all[1].push(answered);
        all[2].extend(is_own.then_some(back));
    }
    for (what, mut v) in ["key", "answer", "own clipboard back"].into_iter().zip(all) {
        v.sort_unstable();
        if let (Some(a), Some(z)) = (v.first(), v.last()) {
            println!("TOTAL {what}: {} values, {a} to {z} ms, median {}", v.len(), v[v.len() / 2]);
        }
    }
}
