// NR-396: does a text arrive whole in the window that is in front, typed at a given speed, or
// with the clipboard kept open by somebody else?
//
//     typed_text_probe <expected_hwnd> <rounds> pace <units>:<ms> [<units>:<ms> ...]
//         types with `SendInputClient` at each speed (`0:0` = everything at once, as until 0.5.11)
//     typed_text_probe <expected_hwnd> <rounds> lock <ms> [<ms> ...]
//         another window of this process keeps the clipboard open for so long, and the text goes
//         the whole way (`inject::inject_text`); 0 = nobody keeps it
//     ... pace-long | lock-long ...     the same with one text of 200 characters
//
// `front` for <expected_hwnd> = whatever is in front two seconds after the start. Texts are added
// to what is in the box; nothing is cleared. The box is read with UI Automation. One line for
// each text: whole | damaged | nothing | unreadable, how long it took, what was said, what came.
//
// 🔴 It types into a real window. It looks before every text whether <expected_hwnd> is in front
// and ends (exit 3) when it is not. Never point it at a window you did not open.

#[cfg(not(windows))]
fn main() {
    eprintln!("Windows only");
}

#[cfg(windows)]
fn main() {
    use flowmic_desktop_lib::focus::{current_app_name, current_foreground_hwnd};
    use flowmic_desktop_lib::inject::{self, readback::box_reader, typed_text::Pace, SendInputClient};
    use std::time::{Duration, Instant};

    const TEXTS: [&str; 5] = [
        "Thanks, I'll call you after lunch.",
        "Can we move the review to Thursday?",
        "It's very late, and nobody has answered the second letter yet.",
        "Keep the receipts of the hotel and of both flights.",
        "The report is ready: 24 pages, 3 tables, and one open question.",
    ];

    const LONG: &str = "I looked through the plan again and I think we should start with the small rooms, \
because the painters come on Monday, and the big hall needs two more weeks, so please tell Anna and Ben about it before Friday.";

    let args: Vec<String> = std::env::args().skip(1).collect();
    let usage = || -> ! {
        eprintln!("usage: typed_text_probe <expected_hwnd>|front <rounds> pace <units>:<ms> ... | lock <ms> ...");
        std::process::exit(2)
    };
    if args.len() < 4 {
        usage()
    }
    let expected = if args[0] == "front" {
        std::thread::sleep(Duration::from_secs(2));
        current_foreground_hwnd()
    } else {
        args[0].parse().unwrap_or_else(|_| usage())
    };
    let rounds: usize = args[1].parse().unwrap_or_else(|_| usage());
    let app = current_app_name(expected);
    println!("app={app} hwnd={expected}");
    flowmic_desktop_lib::forensic::init_default();
    let mut read = box_reader();
    let mut read = move || (0..5).find_map(|_| read()).map(|r| r.value.replace("\r\n", "\n").replace('\r', "\n").replace('\u{a0}', " "));

    for how in &args[3..] {
        let (mut whole, mut said_wrong) = (0, 0);
        for n in 0..rounds {
            if current_foreground_hwnd() != expected {
                eprintln!("ABORT: window {expected} is not in front");
                std::process::exit(3);
            }
            let text = format!("{} ", if args[2].ends_with("-long") { LONG } else { TEXTS[n % TEXTS.len()] });
            let before = read().unwrap_or_default();
            let began = Instant::now();
            let (ok, said) = match args[2].trim_end_matches("-long") {
                "pace" => {
                    let (units, ms) = how.split_once(':').unwrap_or_else(|| usage());
                    let (units, ms): (usize, u64) = (units.parse().unwrap_or_else(|_| usage()), ms.parse().unwrap_or_else(|_| usage()));
                    let pace = if units == 0 { Pace::AT_ONCE } else { Pace { units, pause: Duration::from_millis(ms) } };
                    let r = SendInputClient::new().with_pace(pace).type_text_for_app(&text, Some(&app));
                    (r.is_ok(), format!("{r:?}"))
                }
                "lock" => {
                    let ms: u64 = how.parse().unwrap_or_else(|_| usage());
                    let held = keep_open(ms);
                    let out = inject::inject_text(&text, Some(expected), Some(&app), |h| current_foreground_hwnd() == h);
                    held.join().unwrap();
                    (out.ok, format!("{:?} {}", out.mode, out.error_code.unwrap_or("-")))
                }
                _ => usage(),
            };
            let took = began.elapsed().as_millis();
            std::thread::sleep(Duration::from_millis(1_500));
            let (is, came) = match read() {
                None => ("unreadable", String::new()),
                Some(now) => {
                    let count = |s: &str| s.matches(text.trim_end()).count();
                    let same = now.chars().zip(before.chars()).take_while(|(a, b)| a == b).count();
                    let new: String = now.chars().skip(same).collect();
                    (if count(&now) > count(&before) { "whole" } else if now == before { "nothing" } else { "damaged" }, new)
                }
            };
            whole += usize::from(is == "whole");
            said_wrong += usize::from(ok && (is == "damaged" || is == "nothing"));
            println!("{how} #{n}: {is} in {took} ms, said ok={ok} {said}; sent {text:?}{}", if is == "whole" { String::new() } else { format!(", came {came:?}") });
        }
        println!("{how}: {whole} of {rounds} whole, {said_wrong} called sent and not whole");
    }
}

/// Another window keeps the clipboard open for `ms`. Returns when it has it.
#[cfg(windows)]
fn keep_open(ms: u64) -> std::thread::JoinHandle<()> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::System::DataExchange::{CloseClipboard, OpenClipboard};
    use windows::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, HWND_MESSAGE, WINDOW_EX_STYLE, WINDOW_STYLE};
    let (tx, rx) = std::sync::mpsc::channel();
    let t = std::thread::spawn(move || unsafe {
        if ms == 0 {
            return drop(tx);
        }
        let h = CreateWindowExW(WINDOW_EX_STYLE(0), w!("STATIC"), PCWSTR::null(), WINDOW_STYLE(0), 0, 0, 0, 0, HWND_MESSAGE, None, None, None).expect("window");
        // A window that has not been given back our last text yet, or a clipboard program.
        let got = (0..2_000).any(|_| OpenClipboard(h).is_ok() || { std::thread::sleep(std::time::Duration::from_millis(5)); false });
        let _ = tx.send(got);
        std::thread::sleep(std::time::Duration::from_millis(ms));
        let _ = CloseClipboard();
        let _ = DestroyWindow(h);
    });
    assert!(rx.recv().unwrap_or(ms == 0), "the clipboard could not be opened");
    t
}
