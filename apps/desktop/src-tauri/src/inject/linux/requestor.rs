// SPEC-REF: DL-1 (docs/rebuild/07-DESKTOP-SPEC.md §14 addendum). Maps the
// requestor window of a SelectionRequest to `x11_paste_evidence::Requestor`.
// The requestor is often an unmapped helper window without properties, so
// the client is identified by its resource-id prefix (`same_x_client`) and by
// the properties of its other top-level windows.
use crate::focus::linux_x11::Connection;
use crate::inject::x11_paste_chord::same_x_client;
use crate::inject::x11_paste_evidence::{is_clipboard_manager_name, Requestor};
use x11_dl::xlib;

pub(super) fn classify(connection: &Connection, requestor: u64, target: u64, ours: &[u64]) -> Requestor {
    if same_x_client(requestor, target) {
        return Requestor::Target;
    }
    if ours.iter().any(|window| same_x_client(requestor, *window)) {
        return Requestor::Ourselves;
    }
    if let Ok(atom) = connection.atom("CLIPBOARD_MANAGER") {
        let owner = unsafe { (connection.api.XGetSelectionOwner)(connection.display, atom) };
        if same_x_client(requestor, owner) {
            return Requestor::ClipboardManager;
        }
    }
    let me = std::env::current_exe()
        .ok()
        .and_then(|path| path.file_name().map(|name| name.to_string_lossy().into_owned()))
        .unwrap_or_default();
    let mut kind = Requestor::Other;
    let windows = std::iter::once(requestor).chain(
        top_level_windows(connection)
            .into_iter()
            .filter(|window| *window != requestor && same_x_client(*window, requestor)),
    );
    for window in windows {
        let id = crate::focus::linux::window_identity_with(connection, window);
        if [&id.wm_instance, &id.wm_class, &id.exe]
            .iter()
            .any(|name| is_clipboard_manager_name(name))
        {
            return Requestor::ClipboardManager;
        }
        if !me.is_empty() && id.exe == me {
            kind = Requestor::Ourselves;
        }
    }
    kind
}

fn top_level_windows(connection: &Connection) -> Vec<u64> {
    let (mut root, mut parent, mut count) = (0, 0, 0);
    let mut children: *mut xlib::Window = std::ptr::null_mut();
    let status = unsafe {
        (connection.api.XQueryTree)(
            connection.display,
            connection.root,
            &mut root,
            &mut parent,
            &mut children,
            &mut count,
        )
    };
    let mut windows = Vec::new();
    if status != 0 && !children.is_null() {
        // SAFETY: Xlib returned `count` windows, owned until XFree below.
        windows = unsafe { std::slice::from_raw_parts(children, count as usize) }.to_vec();
    }
    if !children.is_null() {
        unsafe {
            (connection.api.XFree)(children.cast());
        }
    }
    let _ = connection.sync();
    windows
}
