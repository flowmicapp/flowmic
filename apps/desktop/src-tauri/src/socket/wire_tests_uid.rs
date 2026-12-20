// Split verbatim from wire.rs to stay under the 800-line source cap.

use super::*;

#[test]
fn register_and_reconnect_carry_the_uid_when_there_is_one() {
    let r = build_pc_register("PC", "inst-0123456789abcdef", Some("pc-0011223344556677"));
    assert_eq!(r["machine_uid"], "pc-0011223344556677");
    let c = build_pc_reconnect("t".repeat(32).as_str(), "inst-0123456789abcdef", Some("pc-0011223344556677"));
    assert_eq!(c["machine_uid"], "pc-0011223344556677");
    // The pre-0.2.4 fields are untouched — this is an additive field, and
    // that has to be true of the FRAME, not only of the schema.
    assert_eq!(r["device_name"], "PC");
    assert_eq!(r["client_instance_id"], "inst-0123456789abcdef");
}

#[test]
fn the_key_is_absent_when_the_machine_could_not_be_identified() {
    // Not null, not "": omitted. A frame from a machine that cannot name
    // itself must be byte-identical to what every pre-0.2.4 build sent.
    for uid in [None, Some(""), Some("   ")] {
        let r = build_pc_register("PC", "inst-0123456789abcdef", uid);
        assert!(r.get("machine_uid").is_none(), "uid={uid:?}");
        let c = build_pc_reconnect("t".repeat(32).as_str(), "inst-0123456789abcdef", uid);
        assert!(c.get("machine_uid").is_none(), "uid={uid:?}");
    }
}
