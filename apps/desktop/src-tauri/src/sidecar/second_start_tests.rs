//! 07 §5: a service that does not answer is ended and started once more. Real
//! processes on a real port; only the program they run is a small one of ours.

use super::io::{bring_up, BringUp, BringUpOptions};
use super::state::{FailReason, Phase};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Writes one line per start: its own pid, and how many earlier ones still run.
/// `START` is 1 or 2; `answer()` is what the real one does when it is ready.
const HEAD: &str = r#"
const fs = require('fs'), http = require('http'), path = require('path');
const seen = path.join(process.env.FLOWMIC_HOME, 'starts');
const before = fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trim().split('\n').map((l) => +l.split(' ')[0]) : [];
const there = before.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } }).length;
fs.appendFileSync(seen, `${process.pid} ${there}\n`);
const START = before.length + 1;
const answer = () => http.createServer((q, s) => s.end('{"ok":true}')).listen(+process.env.FLOWMIC_PORT, '127.0.0.1',
  () => console.log(`FLOWMIC_LISTENING port=${process.env.FLOWMIC_PORT}`));
setInterval(() => {}, 1000);
"#;

struct World {
    home: PathBuf,
    opts: BringUpOptions,
    _alone: std::sync::MutexGuard<'static, ()>,
}

impl World {
    fn new(name: &str, script: &str) -> Self {
        let alone = super::job::TESTS_WITH_A_CHILD.lock().unwrap_or_else(|p| p.into_inner());
        let home = std::env::temp_dir().join(format!("flowmic-second-start-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("server.js"), format!("{HEAD}\n{script}")).unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let opts = BringUpOptions {
            candidate_dirs: vec![home.clone()],
            port,
            db_path: home.join("db"),
            home: home.clone(),
            handshake_timeout: Duration::from_secs(4),
            ..Default::default()
        };
        World { home, opts, _alone: alone }
    }

    /// (pid, how many earlier ones were still running when it started)
    fn starts(&self) -> Vec<(u32, u32)> {
        std::fs::read_to_string(self.home.join("starts")).unwrap_or_default().lines()
            .filter_map(|l| l.split_once(' '))
            .map(|(pid, there)| (pid.parse().unwrap(), there.parse().unwrap()))
            .collect()
    }

    /// The port is free again: nothing we started is left on it.
    fn port_is_free(&self) -> bool {
        std::net::TcpListener::bind(("127.0.0.1", self.opts.port)).is_ok()
    }
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

fn end(mut up: BringUp) {
    let mut child = up.child.take().expect("a healthy service has its child");
    child.kill().unwrap();
    child.wait().unwrap();
}

#[test]
fn a_slow_service_has_30_seconds() {
    assert_eq!(BringUpOptions::default().handshake_timeout, Duration::from_secs(30));
    // The same in small: slower than most of the limit is still in time.
    let w = World::new("slow", "setTimeout(answer, 1500);");
    let up = bring_up(&w.opts);
    assert!(matches!(up.phase, Phase::Healthy { .. }), "{:?}", up.phase);
    assert_eq!(w.starts().len(), 1);
    end(up);
}

#[test]
#[ignore = "takes 20 s: cargo test --lib second_start -- --ignored"]
fn a_service_that_answers_after_20_seconds_is_waited_for() {
    let mut w = World::new("slow20", "setTimeout(answer, 20000);");
    w.opts.handshake_timeout = BringUpOptions::default().handshake_timeout;
    let up = bring_up(&w.opts);
    assert!(matches!(up.phase, Phase::Healthy { .. }), "{:?}", up.phase);
    assert_eq!(w.starts().len(), 1);
    end(up);
}

#[test]
fn a_service_that_never_answers_is_started_twice_and_never_two_at_once() {
    let w = World::new("never", "");
    let up = bring_up(&w.opts);
    assert_eq!(up.phase, Phase::Failed { reason: FailReason::HandshakeTimeout });
    let starts = w.starts();
    assert_eq!(starts.iter().map(|s| s.1).collect::<Vec<_>>(), [0, 0], "an earlier one still ran: {starts:?}");
    assert!(w.port_is_free());
}

#[test]
fn a_service_that_answers_the_second_time_is_up() {
    let w = World::new("second", "if (START === 2) answer();");
    let up = bring_up(&w.opts);
    assert!(matches!(up.phase, Phase::Healthy { .. }), "{:?}", up.phase);
    let starts = w.starts();
    assert_eq!(starts.iter().map(|s| s.1).collect::<Vec<_>>(), [0, 0], "{starts:?}");
    assert_eq!(up.child.as_ref().map(std::process::Child::id), Some(starts[1].0));
    end(up);
}

#[test]
fn a_service_that_listens_and_does_not_answer_is_ended_before_the_second_one() {
    let mut w = World::new("mute", r#"
        if (START === 2) answer();
        else http.createServer(() => {}).listen(+process.env.FLOWMIC_PORT, '127.0.0.1', () => console.log(`FLOWMIC_LISTENING port=${process.env.FLOWMIC_PORT}`));"#);
    w.opts.health_timeout = Duration::from_secs(2);
    let up = bring_up(&w.opts);
    assert!(matches!(up.phase, Phase::Healthy { .. }), "{:?}", up.phase);
    let starts = w.starts();
    assert_eq!(starts.iter().map(|s| s.1).collect::<Vec<_>>(), [0, 0], "{starts:?}");
    end(up);
}

#[test]
fn a_service_that_dies_at_once_is_tried_twice_and_says_why() {
    let w = World::new("dies", "console.error('cannot open it'); process.exit(3);");
    let up = bring_up(&w.opts);
    match &up.phase {
        Phase::Failed { reason: FailReason::ChildExited { code: Some(3), stderr: Some(said) } } => {
            assert!(said.contains("cannot open it"), "{said}");
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(w.starts().len(), 2);
}

/// The first one may still be there: a second would be two on one port and one
/// database.
fn no_second_start_after(name: &str, script: &str) {
    let mut w = World::new(name, script);
    w.opts.health_timeout = Duration::from_secs(2);
    super::child_end::NOT_CERTAIN.set(true);
    let up = bring_up(&w.opts);
    super::child_end::NOT_CERTAIN.set(false);
    assert!(matches!(up.phase, Phase::Failed { .. }), "{:?}", up.phase);
    assert_eq!(w.starts().len(), 1, "started again beside one that may still run");
}

#[test]
fn a_first_one_that_did_not_answer_and_may_still_run_gets_no_second() {
    no_second_start_after("stays", "");
}

#[test]
fn a_first_one_that_listened_and_may_still_run_gets_no_second() {
    no_second_start_after("staysmute", r#"
        http.createServer(() => {}).listen(+process.env.FLOWMIC_PORT, '127.0.0.1', () => console.log(`FLOWMIC_LISTENING port=${process.env.FLOWMIC_PORT}`));"#);
}

/// Quit while start number `during` runs: it is ended soon, and nothing starts.
fn quit_during(during: usize) {
    let mut w = World::new(&format!("quit{during}"), "if (START < 2) process.exit(3);");
    if during == 1 {
        std::fs::write(w.home.join("server.js"), HEAD).unwrap();
    }
    w.opts.handshake_timeout = Duration::from_secs(60);
    let stop = Arc::new(AtomicBool::new(false));
    w.opts.stop = Arc::clone(&stop);
    std::thread::scope(|s| {
        let running = s.spawn(|| bring_up(&w.opts));
        let until = Instant::now() + Duration::from_secs(30);
        while w.starts().len() < during {
            assert!(Instant::now() < until, "start {during} never came");
            std::thread::sleep(Duration::from_millis(20));
        }
        stop.store(true, Ordering::SeqCst);
        let asked = Instant::now();
        let up = running.join().unwrap();
        assert!(asked.elapsed() < Duration::from_secs(10), "quitting waited for {:?}", asked.elapsed());
        assert!(matches!(up.phase, Phase::Failed { .. }) && up.child.is_none(), "{:?}", up.phase);
    });
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(w.starts().len(), during, "something was started after quitting");
}

#[test]
fn quitting_during_the_second_start_ends_it_and_starts_no_third() {
    quit_during(2);
}

#[test]
fn quitting_during_the_first_start_starts_no_second() {
    quit_during(1);
}
