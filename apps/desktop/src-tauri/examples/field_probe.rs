// Real-target probe for DW-2 (Stage 1c, `inject/field_check.rs`): what the
// production readers say about the element that holds keyboard focus RIGHT NOW,
// and how long they take.
//
//     cargo run --example field_probe -- <label> [<samples>]
//     cargo run --example field_probe -- front <hwnd>
//     cargo run --example field_probe -- inject <expected_hwnd> <text>
//
// `front` puts a window we opened in front (the product's
// `set_foreground_window`). `inject` runs the production text pipeline
// (`inject::inject_text`, Stages 0 to 3) into the window in front and prints the
// outcome; `<text>` may carry `\n`. 🔴 CLAUDE.md D-8: `inject` aborts (exit 3)
// unless `<expected_hwnd>` is in front. Never point it at a window you did not
// open.
//
// Prints one line per sample: the foreground window, `read_field_facts()` (the
// production reader, timed), the verdicts the pipeline draws from it, and, as
// extra raw context the product does not use, UIA Name length / AutomationId /
// ControlType / FrameworkId and the class names of up to six UIA ancestors, plus
// the MSAA reading. Read-only: no key is sent, no clipboard is touched.
//
// It also answers console-probe mode, because `read_field_facts` starts
// `current_exe()` (this example) as the console-selection helper.

use flowmic_desktop_lib::inject::field_check::{console_probe_child_mode, read_field_facts};

fn main() {
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if let Some(code) = console_probe_child_mode(&args) {
        std::process::exit(code);
    }
    let arg_str = |i: usize| -> Option<&str> { args.get(i).and_then(|s| s.to_str()) };
    let arg_lossy = |i: usize| -> String {
        args.get(i)
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default()
    };
    match arg_str(1) {
        Some("front") => {
            let hwnd: u64 = arg_str(2).and_then(|h| h.parse().ok()).unwrap_or(0);
            let ok = flowmic_desktop_lib::focus::set_foreground_window(hwnd);
            println!("front {hwnd} -> {ok}");
            return;
        }
        Some("inject") => {
            let expected: u64 = arg_str(2).and_then(|h| h.parse().ok()).unwrap_or(0);
            let text = arg_lossy(3).replace("\\n", "\n");
            let fg = flowmic_desktop_lib::focus::current_foreground_hwnd();
            if fg != expected || fg == 0 {
                println!("ABORT: foreground {fg} is not the expected window {expected}");
                std::process::exit(3);
            }
            let app = flowmic_desktop_lib::focus::current_app_name(fg);
            let t = std::time::Instant::now();
            let out = flowmic_desktop_lib::inject::inject_text(
                &text,
                Some(fg),
                Some(&app),
                flowmic_desktop_lib::focus::set_foreground_window,
            );
            println!(
                "inject app={app} ms={} ok={} mode={:?} code={:?} note={:?}",
                t.elapsed().as_millis(),
                out.ok,
                out.mode,
                out.error_code,
                out.error_message
            );
            return;
        }
        Some("find") => {
            println!("{}", find_window(arg_str(2).unwrap_or("")));
            return;
        }
        Some(mode @ ("rawpaste" | "rawtype")) => {
            // The roads WITHOUT Stage 1c, for the before/after comparison.
            let expected: u64 = arg_str(2).and_then(|h| h.parse().ok()).unwrap_or(0);
            let text = arg_lossy(3).replace("\\n", "\n");
            let fg = flowmic_desktop_lib::focus::current_foreground_hwnd();
            if fg != expected || fg == 0 {
                println!("ABORT: foreground {fg} is not the expected window {expected}");
                std::process::exit(3);
            }
            let app = flowmic_desktop_lib::focus::current_app_name(fg);
            if mode == "rawpaste" {
                let r = flowmic_desktop_lib::inject::ClipboardFallbackClient::new().paste_text(&text);
                println!("rawpaste app={app} {:?}", r.map(|_| "ok"));
            } else {
                let r = flowmic_desktop_lib::inject::SendInputClient::new().type_text_for_app(&text, Some(&app));
                println!("rawtype app={app} {r:?}");
            }
            return;
        }
        _ => {}
    }
    let label = args
        .get(1)
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "-".into());
    let samples: usize = arg_str(2).and_then(|s| s.parse().ok()).unwrap_or(1);
    for i in 0..samples {
        sample(&label, i);
        if i + 1 < samples {
            std::thread::sleep(std::time::Duration::from_millis(300));
        }
    }
}

#[cfg(windows)]
fn sample(label: &str, i: usize) {
    use flowmic_desktop_lib::focus::{current_app_name, current_foreground_hwnd};
    use flowmic_desktop_lib::inject::msaa_focus::read_focus_bounded;
    use flowmic_desktop_lib::inject::target_probe::focus_evidence;

    let fg = current_foreground_hwnd();
    let app = current_app_name(fg);
    let ev = focus_evidence();
    // Stage 1b's MSAA read (there before this card), then Stage 1c over it:
    // `stage1c_us` is the time this card adds.
    let t = std::time::Instant::now();
    let msaa = read_focus_bounded();
    let msaa_us = t.elapsed().as_micros();
    let t = std::time::Instant::now();
    let facts = read_field_facts(Some(&msaa));
    let us = t.elapsed().as_micros();
    println!(
        "[{label}#{i}] app={app} fg_class={} focus_class={} msaa_us={msaa_us} stage1c_us={us} password={} terminal={} sight={:?} {} | {} | msaa_protected={} | {}",
        ev.foreground_class,
        ev.focus_class,
        facts.password_field(),
        facts.terminal_panel(),
        facts.console_sight(),
        facts.one_line(),
        msaa.one_line(),
        msaa.state != -1 && msaa.state & 0x2000_0000 != 0,
        extra_uia(),
    );
}

#[cfg(windows)]
fn extra_uia() -> String {
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
    use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation};
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let Ok(a) = CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) else {
            return "extra=(no uia)".into();
        };
        let Ok(el) = a.GetFocusedElement() else { return "extra=(no focus)".into() };
        let name = el.CurrentName().map(|b| b.to_string()).unwrap_or_default();
        let mut s = format!(
            "extra name_len={} name_head={:?} aid={:?} ctype={} fw={:?} chain=",
            name.chars().count(),
            name.chars().take(24).collect::<String>(),
            el.CurrentAutomationId().map(|b| b.to_string()).unwrap_or_default(),
            el.CurrentControlType().map(|c| c.0).unwrap_or(-1),
            el.CurrentFrameworkId().map(|b| b.to_string()).unwrap_or_default(),
        );
        let Ok(walker) = a.ControlViewWalker() else { return s };
        let mut cur = el;
        for _ in 0..6 {
            let Ok(p) = walker.GetParentElement(&cur) else { break };
            s.push_str(&format!(
                "<{}|{}|{}>",
                p.CurrentClassName().map(|b| b.to_string()).unwrap_or_default(),
                p.CurrentAutomationId().map(|b| b.to_string()).unwrap_or_default(),
                p.CurrentAriaRole().map(|b| b.to_string()).unwrap_or_default(),
            ));
            cur = p;
        }
        s
    }
}

#[cfg(not(windows))]
fn sample(label: &str, i: usize) {
    let facts = read_field_facts(None);
    println!("[{label}#{i}] non-Windows host: {}", facts.one_line());
}

/// The first visible top-level window whose title contains `needle`, as a
/// decimal handle (0 = none).
#[cfg(windows)]
fn find_window(needle: &str) -> u64 {
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowTextW, IsWindowVisible};
    struct Search<'a> {
        needle: &'a str,
        found: u64,
    }
    unsafe extern "system" fn each(hwnd: HWND, lp: LPARAM) -> BOOL {
        let s = &mut *(lp.0 as *mut Search);
        let mut buf = [0u16; 512];
        let n = GetWindowTextW(hwnd, &mut buf);
        let title = String::from_utf16_lossy(&buf[..n.max(0) as usize]);
        if IsWindowVisible(hwnd).as_bool() && title.contains(s.needle) {
            s.found = hwnd.0 as u64;
            return BOOL(0);
        }
        BOOL(1)
    }
    let mut s = Search { needle, found: 0 };
    unsafe {
        let _ = EnumWindows(Some(each), LPARAM(&mut s as *mut Search as isize));
    }
    s.found
}

#[cfg(not(windows))]
fn find_window(_needle: &str) -> u64 {
    0
}
