//! NR-402: what a crashed window leaves behind stays on this PC (docs/rebuild/07, section 1).
//!
//! WebView2 sends the crash dumps of its processes to Microsoft unless the program says it
//! handles them itself. A dump can hold the text a window was showing. The switch is an
//! option of the WebView2 ENVIRONMENT (`IsCustomCrashReportingEnabled`), not a browser
//! argument, and neither Tauri's window configuration nor wry's own environment sets it.
//! So on Windows the windows of `tauri.conf.json` are held back from Tauri ([`hold_back`])
//! and opened here ([`open_all`]), all with ONE environment made with the option on. It is
//! the measure FlowMic Solo ships.
//!
//! One environment for every window also keeps a rule of WebView2: windows that share a
//! user data folder must have the same environment options, or the second does not open
//! (0x8007139F, measured with this very option on and off). The rule reaches past our own
//! process: the web processes of a FlowMic without the option live on for a moment after it
//! quit, and an update starts the new one in that moment. So [`open_all`] first opens a view
//! nobody sees, and asks again while the folder is still taken.
//!
//! Everything else in the environment is what wry 0.55 makes by itself (`create_environment`
//! in its `webview2/mod.rs`): the folder, the language, the browser arguments of
//! `tauri.conf.json`. A different FOLDER would lose the PC timeline, which lives in this
//! profile (`webview_profile.rs`).
//!
//! Nobody reads the dumps, so they are deleted at every start.

use std::path::Path;

use tauri::utils::config::WindowConfig;

/// Tauri must not open the windows of the configuration: [`open_all`] does.
pub fn hold_back(config: &mut tauri::Config) {
    for w in &mut config.app.windows {
        w.create = false;
    }
}

/// The browser arguments of the shared environment. Every window declares the same ones
/// (`every_declared_window_is_covered`), so the first speaks for all.
fn browser_args(windows: &[WindowConfig]) -> String {
    windows.first().and_then(|w| w.additional_browser_args.clone()).unwrap_or_default()
}

/// Delete the dumps crashed windows left below `profile`; returns how many files went. One
/// that is in use stays until the next start.
fn delete_dumps(profile: &Path) -> usize {
    let crashpad = profile.join("EBWebView").join("Crashpad");
    ["reports", "attachments"].iter().map(|d| delete_files(&crashpad.join(d))).sum()
}

fn delete_files(dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    entries
        .flatten()
        .map(|e| match e.file_type() {
            // A link is never entered: nothing outside this folder is ours to delete.
            Ok(t) if t.is_dir() => {
                let n = delete_files(&e.path());
                let _ = std::fs::remove_dir(e.path());
                n
            }
            Ok(t) if t.is_file() => usize::from(std::fs::remove_file(e.path()).is_ok()),
            _ => 0,
        })
        .sum()
}

#[cfg(windows)]
pub use on_windows::open_all;

#[cfg(windows)]
mod on_windows {
    use std::path::Path;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use tauri::Manager;
    // The `windows` crate Tauri links (0.61); the rest of this program is on 0.58.
    use tauri_windows::core::{Interface, BOOL, HRESULT, HSTRING, PCWSTR, PWSTR};
    use tauri_windows::Win32::Foundation::HWND;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2Controller, ICoreWebView2Environment, ICoreWebView2Environment11,
        ICoreWebView2EnvironmentOptions, ICoreWebView2EnvironmentOptions3,
    };
    use webview2_com::{
        take_pwstr, CoreWebView2EnvironmentOptions, CreateCoreWebView2ControllerCompletedHandler,
        CreateCoreWebView2EnvironmentCompletedHandler,
    };
    use windows::Win32::Globalization::{GetUserDefaultUILanguage, LCIDToLocaleName};
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::WindowsAndMessaging::HWND_MESSAGE;

    use crate::forensic;

    /// How long an older FlowMic's web processes may still hold the folder.
    const LET_GO_WITHIN: Duration = Duration::from_secs(10);
    const E_POINTER: HRESULT = HRESULT(0x8000_4003_u32 as i32);
    /// What WebView2 answers while processes with other options hold the folder.
    const TAKEN: HRESULT = HRESULT(0x8007_139F_u32 as i32);

    /// Open every window of the configuration with one environment. Called in `setup`, on
    /// the main thread, where Tauri would have opened them a moment earlier.
    ///
    /// If ours cannot be had, the windows still open the way Tauri does it, and the log says
    /// that dumps may go to Microsoft: a window that opens is worth more.
    pub fn open_all(app: &tauri::App) -> tauri::Result<()> {
        let windows = app.config().app.windows.clone();
        let ours = match app.path().app_local_data_dir() {
            Ok(folder) => {
                let gone = super::delete_dumps(&folder);
                if gone > 0 {
                    forensic::record("webview", &format!("deleted {gone} crash dump file(s) of earlier windows"));
                }
                ours(&folder, &super::browser_args(&windows), LET_GO_WITHIN)
            }
            Err(e) => Err(format!("no folder: {e}")),
        };
        match &ours {
            Ok(o) => forensic::record(
                "webview",
                &format!("crash dumps stay on this PC (WebView2 took the option; first web view opened after {} ms)", o.waited.as_millis()),
            ),
            Err(e) => forensic::record("webview", &format!("crash dumps could NOT be kept from Microsoft: {e}")),
        }
        for window in &windows {
            let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), window)?;
            if let Ok(o) = &ours {
                builder = builder.with_environment(o.env.clone());
            }
            builder.build()?;
        }
        Ok(())
    }

    /// Our environment, with a first view of it that nobody sees. The view holds the folder
    /// until the real windows have opened.
    struct Ours {
        env: ICoreWebView2Environment,
        view: ICoreWebView2Controller,
        waited: Duration,
    }

    impl Drop for Ours {
        fn drop(&mut self) {
            let _ = unsafe { self.view.Close() };
        }
    }

    fn ours(folder: &Path, browser_args: &str, within: Duration) -> Result<Ours, String> {
        let env = environment(folder, &options(browser_args)?)?;
        dump_folder(&env)?;
        let start = Instant::now();
        loop {
            match unseen_view(&env) {
                Ok(view) => return Ok(Ours { env, view, waited: start.elapsed() }),
                Err(e) if e.code() == TAKEN && start.elapsed() < within => std::thread::sleep(Duration::from_millis(100)),
                Err(e) => return Err(format!("a view of our environment does not open after {} ms: {e}", start.elapsed().as_millis())),
            }
        }
    }

    fn unseen_view(env: &ICoreWebView2Environment) -> tauri_windows::core::Result<ICoreWebView2Controller> {
        let (tx, rx) = mpsc::channel();
        let done = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |result, view| {
            let _ = tx.send(result.and_then(|()| view.ok_or_else(|| E_POINTER.into())));
            Ok(())
        }));
        unsafe {
            // WebView2 takes HWND_MESSAGE as the parent of a view nobody sees.
            env.CreateCoreWebView2Controller(HWND(HWND_MESSAGE.0), &done)?;
        }
        webview2_com::wait_with_pump(rx).map_err(|_| tauri_windows::core::Error::from(E_POINTER))?
    }

    /// The options wry would make, plus the one it does not set. An error if the options do
    /// not read back as set.
    fn options(browser_args: &str) -> Result<ICoreWebView2EnvironmentOptions, String> {
        let options = CoreWebView2EnvironmentOptions::default();
        unsafe {
            options.set_additional_browser_arguments(browser_args.to_string());
            options.set_language(ui_language());
            options.set_is_custom_crash_reporting_enabled(true);
        }
        let options: ICoreWebView2EnvironmentOptions = options.into();
        let mut on = BOOL(0);
        unsafe {
            options
                .cast::<ICoreWebView2EnvironmentOptions3>()
                .and_then(|o| o.IsCustomCrashReportingEnabled(&mut on))
                .map_err(|e| e.to_string())?;
        }
        if on.as_bool() {
            Ok(options)
        } else {
            Err("the crash report option still reads off".into())
        }
    }

    /// The language of the Windows user interface, as wry passes it.
    fn ui_language() -> String {
        const LOCALE_ALLOW_NEUTRAL_NAMES: u32 = 0x0800_0000;
        let mut name = [0u16; 85]; // LOCALE_NAME_MAX_LENGTH
        let len = unsafe {
            LCIDToLocaleName(u32::from(GetUserDefaultUILanguage()), Some(&mut name), LOCALE_ALLOW_NEUTRAL_NAMES)
        };
        // The length counts the closing zero.
        String::from_utf16_lossy(&name[..usize::try_from(len).unwrap_or(0).saturating_sub(1)])
    }

    fn environment(folder: &Path, options: &ICoreWebView2EnvironmentOptions) -> Result<ICoreWebView2Environment, String> {
        std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
        let (tx, rx) = mpsc::channel();
        let done = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |result, env| {
            // Nobody listens any more once the wait below gave up; nothing to do then.
            let _ = tx.send(result.map(|()| env));
            Ok(())
        }));
        unsafe {
            // As wry does before its first call; an apartment that is there already is fine.
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            CreateCoreWebView2EnvironmentWithOptions(
                PCWSTR::null(),
                &HSTRING::from(folder.as_os_str()),
                options,
                &done,
            )
            .map_err(|e| e.to_string())?;
        }
        webview2_com::wait_with_pump(rx)
            .map_err(|e| format!("{e:?}"))?
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "WebView2 answered without an environment".into())
    }

    /// The folder WebView2 keeps its dumps in. A WebView2 too old for the option has no such
    /// answer, and ignored the option.
    fn dump_folder(env: &ICoreWebView2Environment) -> Result<String, String> {
        unsafe {
            let env = env
                .cast::<ICoreWebView2Environment11>()
                .map_err(|e| format!("this WebView2 is too old ({e})"))?;
            let mut path = PWSTR::null();
            env.FailureReportFolderPath(&mut path).map_err(|e| e.to_string())?;
            Ok(take_pwstr(path))
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::path::PathBuf;

        const ARGS: &str = "--disable-features=CalculateNativeWinOcclusion";

        /// What Tauri lets wry make, and what FlowMic up to 0.5.12 therefore ran with.
        fn as_wry_makes_it(folder: &Path) -> ICoreWebView2Environment {
            let options = CoreWebView2EnvironmentOptions::default();
            unsafe {
                options.set_additional_browser_arguments(ARGS.to_string());
                options.set_language(ui_language());
            }
            environment(folder, &options.into()).expect("environment")
        }

        fn scratch() -> PathBuf {
            std::env::temp_dir().join(format!("flowmic-nr402-{}", uuid::Uuid::new_v4()))
        }

        #[test]
        fn the_environment_takes_the_option_and_keeps_dumps_in_our_folder() {
            let dir = scratch();
            let env = environment(&dir, &options(ARGS).expect("options")).expect("environment");
            let dumps = dump_folder(&env).expect("dump folder");
            assert!(Path::new(&dumps).starts_with(&dir), "{dumps}");
            drop(env);
            let _ = std::fs::remove_dir_all(&dir);
        }

        // The three below open real web views, which needs a signed-in desktop: over SSH
        // WebView2 answers "invalid window handle". Run them there with
        // `--ignored --test-threads=1 webview_env`.

        #[test]
        #[ignore = "needs a signed-in Windows desktop"]
        fn windows_of_one_environment_open_and_a_different_one_does_not() {
            let dir = scratch();
            let first = ours(&dir, ARGS, Duration::ZERO).expect("first view");
            let second = unseen_view(&first.env).expect("second view of the same environment");
            let other = unseen_view(&as_wry_makes_it(&dir)).expect_err("a view with other options opened");
            assert_eq!(other.code(), TAKEN, "{other}");
            let _ = unsafe { second.Close() };
        }

        /// The moment after an update: the old program is gone, its web processes are not.
        #[test]
        #[ignore = "needs a signed-in Windows desktop"]
        fn ours_waits_until_an_older_flowmic_lets_go() {
            let dir = scratch();
            let mut old = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--ignored", "--exact", "webview_env::on_windows::tests::an_older_flowmic", "--nocapture"])
                .env("FLOWMIC_NR402_FOLDER", &dir)
                .stdout(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            let mut out = std::io::BufReader::new(old.stdout.take().unwrap());
            let mut line = String::new();
            while !line.contains("OPEN") {
                line.clear();
                assert!(std::io::BufRead::read_line(&mut out, &mut line).unwrap() > 0, "the older one did not open");
            }
            let refused = ours(&dir, ARGS, Duration::ZERO).err().expect("ours opened beside the older one");
            assert!(refused.contains("8007139F"), "{refused}");
            let quit = Instant::now();
            old.kill().unwrap();
            old.wait().unwrap();
            let ours = ours(&dir, ARGS, LET_GO_WITHIN).expect("ours");
            println!("free {} ms after the older one was gone", quit.elapsed().as_millis());
            drop(ours);
        }

        #[test]
        #[ignore = "the other half of the test above"]
        fn an_older_flowmic() {
            let Some(dir) = std::env::var_os("FLOWMIC_NR402_FOLDER") else { return };
            let _view = unseen_view(&as_wry_makes_it(Path::new(&dir))).expect("view");
            println!("OPEN");
            std::thread::sleep(Duration::from_secs(30));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn crate_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
    }

    /// The configurations a Windows build can be made of, the window lists merged the way
    /// Tauri merges them (a list in a later file replaces the earlier one).
    fn windows_configs() -> Vec<tauri::Config> {
        let read = |f: &str| -> serde_json::Value {
            serde_json::from_str(&std::fs::read_to_string(crate_dir().join(f)).expect(f)).expect(f)
        };
        let base = read("tauri.conf.json");
        [vec![], vec!["tauri.windows.conf.json"], vec!["tauri.windows.conf.json", "tauri.store.conf.json"]]
            .iter()
            .map(|overlays| {
                let mut merged = base.clone();
                for windows in overlays.iter().filter_map(|f| read(f).pointer("/app/windows").cloned()) {
                    merged["app"]["windows"] = windows;
                }
                serde_json::from_value(merged).expect("configuration")
            })
            .collect()
    }

    /// Source files below `dir` with one of these endings.
    fn sources(dir: &Path, endings: &[&str], out: &mut Vec<PathBuf>) {
        for e in std::fs::read_dir(dir).expect("source folder").flatten() {
            let p = e.path();
            if p.is_dir() {
                sources(&p, endings, out);
            } else if endings.iter().any(|x| p.to_string_lossy().ends_with(x)) {
                out.push(p);
            }
        }
    }

    fn code_only(text: &str) -> String {
        text.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n")
    }

    #[test]
    fn every_declared_window_is_covered() {
        for mut config in windows_configs() {
            assert!(config.app.windows.len() >= 2, "the scan sees no windows");
            let args = browser_args(&config.app.windows);
            for w in &config.app.windows {
                assert_eq!(
                    w.additional_browser_args.as_deref(),
                    Some(args.as_str()),
                    "window '{}' must declare the same browser arguments as the first one: they share one environment",
                    w.label
                );
                // A folder of its own would need an environment of its own.
                assert!(w.data_directory.is_none(), "window '{}' has its own data folder", w.label);
            }
            for feature in ["msWebOOUI", "msPdfOOUI", "msSmartScreenProtection", "CalculateNativeWinOcclusion"] {
                assert!(args.contains(feature), "{feature} is gone from the browser arguments");
            }
            hold_back(&mut config);
            for w in &config.app.windows {
                assert!(!w.create, "Tauri would open window '{}' without our environment", w.label);
            }
        }
    }

    #[test]
    fn the_app_opens_its_windows_through_this_file() {
        let lib = code_only(&std::fs::read_to_string(crate_dir().join("src/lib.rs")).unwrap());
        let at = |needle: &str| lib.find(needle).unwrap_or_else(|| panic!("lib.rs no longer has `{needle}`"));
        assert_eq!(lib.matches("generate_context!").count(), 1);
        assert!(at("webview_env::hold_back(context.config_mut())") < at(".build(context)"));
        // Before the first line of `setup` that wants a window.
        assert!(at("webview_env::open_all(app)?") < at("app.webview_windows()"));
    }

    /// A window made anywhere else would get wry's own environment, with the reports on, and
    /// would not even open beside ours.
    #[test]
    fn no_window_is_made_anywhere_else() {
        let (mut rust, mut web) = (Vec::new(), Vec::new());
        sources(&crate_dir().join("src"), &[".rs"], &mut rust);
        sources(&crate_dir().join("../src"), &[".ts", ".vue"], &mut web);
        assert!(rust.len() > 50 && web.len() > 50, "the scan sees no sources");
        let makers = [
            (&rust, ["WebviewWindowBuilder", "WebviewBuilder", "WindowBuilder", "with_environment"].as_slice()),
            (&web, ["new WebviewWindow(", "new Webview(", "new Window("].as_slice()),
        ];
        for (files, words) in makers {
            for f in files.iter().filter(|f| !f.ends_with("src/webview_env.rs")) {
                let code = code_only(&std::fs::read_to_string(f).unwrap());
                for w in words {
                    assert!(!code.contains(w), "{} makes a window ({w}): open it in webview_env.rs", f.display());
                }
            }
        }
        // The pages may not ask Tauri for one either.
        for f in std::fs::read_dir(crate_dir().join("capabilities")).unwrap().flatten() {
            let text = std::fs::read_to_string(f.path()).unwrap();
            assert!(!text.contains("allow-create"), "{} lets a page make a window", f.path().display());
        }
    }

    #[test]
    fn dumps_go_and_nothing_else_does() {
        let base = std::env::temp_dir().join(format!("flowmic-dumps-{}", uuid::Uuid::new_v4()));
        let pad = base.join("EBWebView").join("Crashpad");
        let storage = base.join("EBWebView").join("Default").join("Local Storage").join("leveldb").join("1.log");
        let kept = [pad.join("settings.dat"), storage];
        let dumps = [pad.join("reports/a.dmp"), pad.join("reports/b.dmp"), pad.join("attachments/x/log.txt")];
        for f in kept.iter().chain(&dumps) {
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, "text").unwrap();
        }
        assert_eq!(delete_dumps(&base), 3);
        assert!(dumps.iter().all(|f| !f.exists()) && kept.iter().all(|f| f.exists()));
        assert_eq!(delete_dumps(&base), 0);
        assert_eq!(delete_dumps(&base.join("missing")), 0);
        let _ = std::fs::remove_dir_all(&base);
    }
}
