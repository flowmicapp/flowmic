// SPEC-REF:
//   apps/desktop/src-tauri/src/socket/client.rs (the caller; RV-34 handshake
//     judgment, GA-28 primary/presence dual channel)
//
// The socket.io transport's own "open"/"close" events — split out of
// client.rs at its 800-line cap, the same move that already produced
// fanout.rs (see that file's header): `builder: ClientBuilder -> ClientBuilder`
// so a chain of `.on()` registrations stays one line each at the call site.

use rust_socketio::ClientBuilder;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::forensic;
use crate::socket::session_stop::Admit;
use crate::socket::link_probe::{RelayAnswer, TransportLost};
use crate::socket::pairing::{self, Pairing};
use crate::socket::reconcile::Reconciler;
use crate::socket::session_stop;

/// register or reconnect (fires on initial connect AND each reconnect)
pub(in crate::socket) fn wire_open(
    builder: ClientBuilder,
    pairing_state: Arc<Pairing>,
    reconciler: Arc<Reconciler>,
    connected: Arc<AtomicBool>,
    admit: Option<Admit>,
) -> ClientBuilder {
    let p_o = pairing_state;
    let rec_o = reconciler;
    let conn_o = connected;
    builder.on("open", move |_payload, socket| {
        // D-MKT-21: a closed session that got through a reconnect anyway ends here,
        // before it can say anything. See socket::session_stop.
        session_stop::end_polling_thread_if_over(&p_o, "open");
        // DN-3 ②: so does a dial that came back after it stopped being wanted.
        session_stop::end_polling_thread_unless_admitted(&p_o, admit.as_ref());
        conn_o.store(true, Ordering::SeqCst);
        // RV-34: a NEW connection carries none of the previous one's standing. The
        // ack that confirmed the last socket says nothing about this one, and the
        // handshake below is what has to earn the claim again — so the judgment
        // starts false here, which is also what arms the pump's watchdog.
        p_o.clear_handshake_ack("new socket — the handshake starts over");
        // 「本机存着 token 吗」("does this machine have a token stored") is the
        // ONE question that decides which frame to
        // send, and it is the only thing this variable is allowed to answer.
        let has_token = p_o.creds.lock().map(|c| c.is_registered()).unwrap_or(false);
        eprintln!("[flowmic] socket open (has_token={has_token})");
        forensic::record("socket", &format!("open (has_token={has_token})"));
        // connected rising edge → pc:reconnect (07 §6); a fresh session registers.
        if has_token {
            pairing::emit_reconnect(&socket, &p_o, &rec_o);
        } else {
            pairing::emit_register(&socket, &p_o, &rec_o);
        }
        // And again on the way out: a close that landed while this handler ran
        // would otherwise leave the thread spinning (session_stop::POLLING_THREAD_CHECKPOINTS).
        session_stop::end_polling_thread_if_over(&p_o, "open (end)");
    })
}

/// D-MKT-21 residue (2026-11-10): `on_any` runs on the polling thread after the
/// handler of EVERY incoming event, so it is the one place that covers them all.
/// See `socket::session_stop::POLLING_THREAD_CHECKPOINTS` for why the end of a
/// handler is a place the thread has to be able to stop.
///
/// DN-1: an incoming event is also the relay answering (socket::link_probe).
pub(in crate::socket) fn wire_any(builder: ClientBuilder, pairing_state: Arc<Pairing>, answer: RelayAnswer) -> ClientBuilder {
    builder.on_any(move |_event, _payload, _socket| {
        answer.note();
        session_stop::end_polling_thread_if_over(&pairing_state, "event");
    })
}

/// D-MKT-21 — runs on the polling thread before the error that would start the
/// library's `reconnect()` is returned, so this is where a closed session's ladder
/// ends (socket::session_stop). A session still in use is not touched: this handler
/// reports nothing and marks nothing.
///
/// DN-2: a transport loss ends the polling thread for every session, so the library
/// never redials; a session in use is first marked disconnected (its `close` handler
/// does not run on this path) and the pump rebuilds it (`link_probe::transport_dropped`).
pub(in crate::socket) fn wire_error(
    builder: ClientBuilder,
    pairing_state: Arc<Pairing>,
    connected: Arc<AtomicBool>,
    lost: TransportLost,
) -> ClientBuilder {
    builder.on("error", move |payload, _socket| {
        session_stop::end_polling_thread_if_over(&pairing_state, "transport error");
        if session_stop::is_transport_loss(&payload) {
            if !pairing_state.is_closing() {
                connected.store(false, Ordering::SeqCst);
                pairing_state.clear_handshake_ack("transport lost");
                lost.note();
            }
            session_stop::end_polling_thread_on_transport_loss(&pairing_state);
        }
    })
}

/// mark disconnected so the pump forwards the transition; the settings/timeline
/// queues flush again on the next open.
/// An earlier comment claimed "close / error" — only `"close"` did this until DN-2;
/// since then [`wire_error`] also marks a transport loss (the `close` handler does not
/// run on that path). `"open"` is the sole room-entering
/// emitter; Error is not a second handshake author. Engine Close that never becomes
/// `"close"` (Edge 1) is detected at the pump's heartbeat emit (`socket::hb_death`).
pub(in crate::socket) fn wire_close(
    builder: ClientBuilder,
    pairing_state: Arc<Pairing>,
    connected: Arc<AtomicBool>,
    lost: TransportLost,
) -> ClientBuilder {
    let conn_c = connected;
    let p_c = pairing_state;
    builder.on("close", move |_payload, _socket| {
        conn_c.store(false, Ordering::SeqCst);
        // DN-2: a close we did not start (the relay's Disconnect) ends the session.
        if !p_c.is_closing() {
            lost.note();
            p_c.mark_unusable_in_admission();
        }
        // RV-34: the connection the server confirmed is gone. The TOKEN survives
        // (that is the point of a token, and the reconnect ladder needs it), but
        // 「服务端认了我」("the server recognized me") does not survive the socket it was granted on — that
        // conflation is what put `connected=false registered=true` in the log.
        p_c.clear_handshake_ack("socket closed");
        eprintln!("[flowmic] socket close");
        forensic::record("socket", "close");
    })
}
