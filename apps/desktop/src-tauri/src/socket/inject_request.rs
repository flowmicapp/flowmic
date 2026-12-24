// SPEC-REF:
//   docs/rebuild/04-PROTOCOL-SPEC.md §3.5 (`inject:request` / `inject:result`)
//   docs/rebuild/07-DESKTOP-SPEC.md §2 (the injection pipeline)
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// The `inject:request` subscription: one frame in, one verdict, one row, one answer. Moved out
// of client.rs character for character (that file stood at 787 of the 800-line cap), the way
// `control:key` went to control_key.rs. Since 0.5.11 the handler does not run the pipeline itself
// (`inject_queue.rs`).

use std::time::Instant;

use rust_socketio::{ClientBuilder, Payload};
use serde_json::Value;

use crate::error_codes;
use crate::events;
use crate::forensic;
use crate::socket::bridge::BridgeSink;
use crate::socket::channel::Channel;
use crate::socket::fanout::PrimaryGate;
use crate::inject::paste_rules::{with_answer_by, IMAGE_ANSWERED_WITHIN, TEXT_ANSWERED_WITHIN};
use crate::socket::inject_ops::{run_inject_at, Aim, TargetIntent};
use crate::socket::inject_queue;
use crate::socket::local_inject::InjectHandles;
use crate::socket::{row_transit, wire};

/// Register the `inject:request` handler on `builder`.
pub(in crate::socket) fn on_inject_request(
    builder: ClientBuilder,
    handles: InjectHandles,
    gate: PrimaryGate,
    bridge: Option<BridgeSink>,
    my_channel: Channel,
) -> ClientBuilder {
    let h = handles;
    let br_i = bridge;
    let g_i = gate;
    builder.on(events::INJECT_REQUEST, move |payload, socket| {
        // GA-28/GA-29: only the capsule owner's channel may type into this
        // machine. A non-primary inject is REFUSED, not silently swallowed —
        // the truthful `inject:result` below is what the phone acts on, and a
        // missing result would leave its entry stuck 「投递中」("delivering") forever.
        if !g_i.open() {
            if let Payload::Text(vals) = &payload {
                if let Some((obj, req)) = wire::first_arg(vals)
                    .and_then(|o| wire::parse_inject_request(o).map(|r| (o, r)))
                {
                    // `mode` is a required enum of three delivery PATHS and
                    // none of them describes「什么都没试」("nothing was even
                    // attempted"). The truth is carried
                    // by ok:false + the error code; the token only has to keep
                    // the server's mapping honest — `cached` would be read as
                    // 「已缓存，可补投」("cached, can be re-delivered") (a lie: nothing was kept), so anything
                    // NOT `cached` is the correct choice and it maps to
                    // status='failed' in relay.handler. ⚠️ Correction (card F2, 卡
                    // F2): the last sentence originally read
                    // 「the mobile displays none of it」, which grep disproves —
                    // the mobile once used it to judge
                    // 「未投递 vs 待投递」("not delivered vs. pending delivery"),
                    // violating an owner ruling. **A placeholder — downstream must
                    // not treat it as a criterion.**
                    // 🔴 IJ-01 — the `FocusObservation::default()` below is a
                    // RULING, not a gap: an ADMISSION refusal has not looked at a
                    // single window, so naming one would invent a place (same
                    // error the RV-83 branch refuses to make in inject_ops.rs).
                    let refused = wire::build_inject_result(
                        false,
                        "sendinput",
                        Some(error_codes::INJECT_NOT_PRIMARY),
                        None,
                        "",
                        &req,
                        wire::FocusObservation::default(),
                    );
                    forensic::record(
                        "admission",
                        &format!(
                            "inject:request REFUSED — channel not primary (request_id={:?})",
                            req.request_id
                        ),
                    );
                    // Ruling two (裁定二) — a REFUSAL is still a result, so it is still a row.
                    // The message reached this PC and was not typed into it, and
                    // 「时间线＝投递到这台 PC 的所有消息」("timeline = every
                    // message delivered to this PC") (owner 2026-07-30 ①).
                    row_transit::mint_row(&br_i, my_channel, obj, &req, Some(refused.clone()));
                    let _ = socket.emit(events::INJECT_RESULT, refused);
                }
            }
            return;
        }
        // owner 2026-07-29:「其它几次都返回：电脑没有回应」("the other times
        // it all came back: the computer did not respond"). That message is the
        // phone's 20 s watchdog, i.e. THIS machine never answered — and until
        // now nothing recorded whether the frame even arrived, so 「没到桌面」
        // ("didn't reach the desktop")
        // and 「到了但被丢掉」("arrived but was dropped") were indistinguishable in the record. Every
        // arrival is now stamped BEFORE any decision, and each of the two
        // silent drops below says so.
        let Payload::Text(vals) = payload else {
            forensic::record(
                "inject",
                "inject:request arrived as a NON-TEXT payload — dropped with no result",
            );
            return;
        };
        let Some(obj) = wire::first_arg(&vals) else {
            forensic::record("inject", "inject:request arrived EMPTY — dropped with no result");
            return;
        };
        let src = obj.get("source").and_then(Value::as_str).unwrap_or("?");
        let rid = obj.get("request_id").and_then(Value::as_str).unwrap_or("-");
        let bytes = obj.get("image_b64").and_then(Value::as_str).map_or(0, str::len);
        forensic::record(
            "inject",
            &format!("inject:request ARRIVED source={src} request_id={rid} image_b64_chars={bytes}"),
        );
        let Some(req) = wire::parse_inject_request(obj) else {
            forensic::record(
                "inject",
                "inject:request UNPARSEABLE (no `text` field?) — dropped with no result",
            );
            return;
        };
        // A FRAME asked for this, so the destination is the program the
        // user is in RIGHT NOW — and if that is FlowMic there is none. The rest happens when
        // it is this text's turn, on the delivery thread: this one is the connection's.
        let aim = Aim::take(&h.fsm, TargetIntent::LiveForeground);
        let within = if req.source == "image" { IMAGE_ANSWERED_WITHIN } else { TEXT_ANSWERED_WITHIN };
        let answer_by = Instant::now() + within;
        let (obj, h, br_i) = (obj.clone(), h.clone(), br_i.clone());
        inject_queue::submit(move || {
            with_answer_by(answer_by, || {
                // Ruling one (裁定一) — THE ROW IS MINTED HERE, AFTER the pipeline
                // resolved, so it is
                // born carrying the true (真) verdict and the 「还没等到判决」
                // ("hasn't gotten a verdict yet") row is never created
                // (socket::row_transit, which also records the dedup case). Minting is
                // wired INTO the expression that produces the result so the two cannot
                // drift apart; None = an INJ-1 duplicate → no result frame AND no row.
                let Some(minted) = row_transit::mint_row(
                    &br_i,
                    my_channel,
                    &obj,
                    &req,
                    run_inject_at(&req, &h.allowlist, &h.fsm, &h.lock_deadline, &h.deduper, &aim),
                ) else {
                    return;
                };
                // Truth to the frontend (the capsule renders just_injected; the timeline
                // stamps the row's delivery target — 07 §4/§9) and then to the server
                // (A-58). The BRIDGE copy carries three client-local stamps that the wire
                // frame must not; `row_transit::forward_verdict` states why each exists.
                row_transit::forward_verdict(&br_i, my_channel, &req, &minted);
                let _ = socket.emit(events::INJECT_RESULT, minted.result);
            });
        });
    })
}
