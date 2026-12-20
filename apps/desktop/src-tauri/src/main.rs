// FlowMic desktop binary. Only built under the `app` feature (see Cargo.toml
// [[bin]] required-features) — the injection/socket/focus core is exercised by
// `cargo test` and the golden_inject example without the Tauri toolchain.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // DW-2: our own executable doubles as the short-lived console-selection
    // helper (`inject/field_check.rs`). In that mode it answers and exits before
    // anything else: no window, no sidecar, no single-instance lock.
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if let Some(code) = flowmic_desktop_lib::inject::field_check::console_probe_child_mode(&args) {
        std::process::exit(code);
    }
    flowmic_desktop_lib::run();
}
