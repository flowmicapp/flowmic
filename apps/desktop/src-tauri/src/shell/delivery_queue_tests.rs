// The delivery thread behind a real connection (`socket/inject_queue.rs`; the frames go through
// the product's own handlers). Windows only: nowhere else is there such a thread.

use std::sync::mpsc;
use std::time::Duration;

use super::super::install_in_slot_state;
use super::{test_socket_config, StubAckRelay};
use crate::shell::{Sessions, SocketState};
use crate::socket::dial_slot::SlotMode;
use crate::socket::{self, inject_queue, Channel};

/// A text that waits for its window for eight seconds must not keep the connection: the relay
/// asks `sys:ping` with a limit of 1.5 s and drops a link that says nothing for 20 s.
#[test]
fn while_a_text_waits_the_connection_still_answers() {
    let mut relay = StubAckRelay::start("[]");
    let sessions = SocketState::new(Sessions::new(Channel::Lan));
    let adm = sessions.lock().unwrap().admission.clone();
    let dialed = socket::dial(test_socket_config(&relay.url, Channel::Lan, adm), None).unwrap();
    relay.wait_registered(&dialed);
    // Only an installed session of the primary channel may type here.
    assert!(install_in_slot_state(&sessions, Channel::Lan, dialed.finish(), 1, None, None, SlotMode::OnlyIfEmpty));

    let (busy, is_busy) = mpsc::channel();
    let (go_on, may_go_on) = mpsc::channel::<()>();
    let before = std::thread::spawn(move || {
        inject_queue::run(move || {
            busy.send(()).unwrap();
            let _ = may_go_on.recv_timeout(Duration::from_secs(30));
        })
    });
    is_busy.recv_timeout(Duration::from_secs(10)).expect("the thread runs");

    let text = |id: &str| format!(r#"42["inject:request",{{"text":"x","source":"stt","request_id":"{id}"}}]"#);
    // Returns when the `sys:pong` is there, and that comes after both texts were taken in.
    relay.push_and_sync(&[text("queue-1"), text("queue-2")]);
    assert_eq!(relay.count_sent("inject:result"), 0, "they wait for their turn");

    go_on.send(()).unwrap();
    before.join().unwrap();
    let answers = relay.wait_sent_contains("inject:result", 2);
    assert!(answers[0].contains("queue-1") && answers[1].contains("queue-2"), "in the order they came: {answers:?}");
    assert!(!answers.concat().contains("INJECT_NOT_PRIMARY"), "answered by the pipeline: {answers:?}");
}
