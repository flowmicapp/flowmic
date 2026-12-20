use super::{chan, forensic, Channel};

// NOTE: this doc comment and connect_socket's below (it had none) used to be one
// block, fused together and misattached here in full — split apart in
// hygiene-009, each half returned to the function it actually documents. Do not
// re-merge them.
/// Read BOTH credential files, pick the one machine name, and write it back to
/// whichever of them disagreed. Idempotent — after the first run it is two reads
/// and no writes. Returns the name that MUST go into `SocketConfig.device_name`
/// for the connect that follows (C-1): leaving that field as the factory default
/// from `socket_config_from_env` made a brand-new cloud credentials file register
/// as `FlowMic-xxxx` even when LAN already held the user's rename.
///
/// Deliberately does NOT touch the token / client_instance_id / pc_id in either
/// file: those are per-channel identity and merging them would be a completely
/// different (and wrong) thing. Only `device_name` is machine-level.
pub(super) fn reconcile_stored_pc_name() -> String {
    use crate::socket::Credentials;
    let lan_path = chan::credentials_path(Channel::Lan);
    let cloud_path = chan::credentials_path(Channel::Cloud);
    let lan = Credentials::load(&lan_path);
    let cloud = Credentials::load(&cloud_path);
    let fallback = crate::socket_config_from_env().device_name;
    // Nothing stored yet on either side ⇒ a fresh install; `Credentials::fresh`
    // will seed both from the same env/default value, so there is nothing to fix.
    if lan.is_none() && cloud.is_none() {
        return fallback;
    }
    let (name, conflicted) = crate::pc_name::reconcile_machine_name(
        lan.as_ref().map(|c| c.device_name.as_str()),
        cloud.as_ref().map(|c| c.device_name.as_str()),
        &fallback,
    );
    if conflicted {
        // Both sides carried a user-chosen name and they differed. LAN won (see
        // the precedence note); saying so is the difference between a rename that
        // 「it inexplicably changed back」 and one that has an explanation.
        forensic::record(
            "rename",
            &format!(
                "machine name conflict: lan={:?} cloud={:?} → {:?}",
                lan.as_ref().map(|c| &c.device_name),
                cloud.as_ref().map(|c| &c.device_name),
                name
            ),
        );
    }
    for (path, current) in [(lan_path, lan), (cloud_path, cloud)] {
        let Some(mut creds) = current else { continue };
        if creds.device_name == name {
            continue;
        }
        let was = creds.device_name.clone();
        creds.device_name = name.clone();
        let saved = creds.save(&path).is_ok();
        forensic::record(
            "rename",
            &format!("converged {was:?} → {name:?} in {path:?} ({})",
                if saved { "written" } else { "WRITE FAILED" }),
        );
    }
    name
}
