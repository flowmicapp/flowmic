// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §2 (what of the user's clipboard comes back)
//   docs/strategy/2026-12-23-desktop-paste-hold-design.md §1 (saving within a second; passwords)
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// THE USER'S OWN CLIPBOARD, READ BEFORE OURS GOES ON IT.
//
// The program that owns a format may have to make it when it is asked for: a spreadsheet took
// 86 s for all the formats of one copied table (LibreOffice Calc 24.2 on FlowMic Solo,
// 2026-12-23). So the formats are read in the order of what they are worth to the user, plain
// text first and pictures of the content last, and after [`READ_FOR`] no further one is asked
// for. ONE format that takes long itself cannot be cut short.
//
// Written over `ClipboardApi`, so the order, the clock and the password rule are tested with a
// clipboard that is not there.

use std::time::Duration;

use super::ClipboardApi;
use crate::inject::sendinput::InjectError;

pub(crate) const READ_FOR: Duration = Duration::from_secs(1);
/// A password that was away for longer is not given back: its password manager may have looked
/// for it meanwhile to clear it, found our text, and will not look again.
pub(crate) const SECRET_BACK_WITHIN: Duration = Duration::from_secs(2);
/// On what was given back with [`NOT_KEPT`]: without it we, and FlowMic Solo, would take it for
/// a password the next time. The name is shared with Solo.
pub(crate) const GAVE_BACK: &str = "FlowMic gave this back";
const HISTORY: &str = "CanIncludeInClipboardHistory";
/// The marks that keep a content out of clipboard programs, the history and other devices.
pub(crate) const NOT_KEPT: [&str; 4] =
    ["ExcludeClipboardContentFromMonitorProcessing", "Clipboard Viewer Ignore", HISTORY, "CanUploadToCloudClipboard"];

const CF_UNICODETEXT: u32 = 13;
const CF_HDROP: u32 = 15;

/// What the user had.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Person {
    /// In the order in which their program offers them.
    pub formats: Vec<(u32, Vec<u8>)>,
    /// By its marks it comes from a password manager.
    pub secret: bool,
    /// There was something, and nothing of it that a person would call the content was saved.
    pub lost: bool,
    /// Windows' number for the state of the clipboard when this was read (0 = not to be looked at).
    pub as_of: u32,
}

impl Person {
    /// What goes back: the content and the marks it does not have yet. It was on the clipboard
    /// before and every clipboard program has dealt with it then; Ditto would open the clipboard
    /// again in the moment we give it back.
    pub fn with_marks(&self, id_of: &dyn Fn(&str) -> u32) -> Vec<(u32, Vec<u8>)> {
        let mut out = self.formats.clone();
        if out.is_empty() {
            return out;
        }
        let ours = (!self.secret).then_some(GAVE_BACK);
        for name in NOT_KEPT.into_iter().chain(ours) {
            let id = id_of(name);
            if id != 0 && !out.iter().any(|(f, _)| *f == id) {
                out.push((id, vec![0; 4]));
            }
        }
        out
    }

    /// Given back after `away`, or is the clipboard left empty?
    pub fn too_late(&self, away: Duration) -> bool {
        self.secret && away > SECRET_BACK_WITHIN
    }
}

/// What a format is worth to the user when it comes back, best first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Worth {
    Text,
    Formatted,
    Files,
    /// The one plain form of a copied picture. Where there is text or a file as well, a picture
    /// of it comes after what its own program knows.
    ThePicture,
    Own,
    Picture,
    /// Windows makes these from the text.
    Copy,
}

fn worth(format: u32, name: &str, is_picture: bool) -> Worth {
    match (format, name) {
        (CF_UNICODETEXT, _) => Worth::Text,
        (CF_HDROP, _) => Worth::Files,
        (8, _) if is_picture => Worth::ThePicture,
        (6 | 8 | 17, _) => Worth::Picture,
        (1 | 7, _) => Worth::Copy,
        (_, "HTML Format" | "Rich Text Format") => Worth::Formatted,
        (_, "PNG" | "JFIF" | "GIF") => Worth::Picture,
        (_, n) if n.starts_with("image/") => Worth::Picture,
        _ => Worth::Own,
    }
}

/// The clipboard is open. `spent` = since the reading began. Also returns what was left out, for
/// the log: names only, the content is the user's.
pub(super) fn read_open(
    api: &mut impl ClipboardApi,
    name_of: &dyn Fn(u32) -> String,
    spent: &dyn Fn() -> Duration,
    budget: Duration,
) -> Result<(Person, Vec<String>), InjectError> {
    let mut there: Vec<(u32, String)> = Vec::new();
    while let Some(f) = api.enum_next(there.last().map_or(0, |t| t.0)).map_err(InjectError::Win32)? {
        there.push((f, name_of(f)));
    }
    let has = |f: u32| there.iter().any(|t| t.0 == f);
    let is_picture = !has(CF_UNICODETEXT) && !has(CF_HDROP);
    let mut order: Vec<(usize, u32, Worth)> =
        there.iter().enumerate().map(|(at, (f, n))| (at, *f, worth(*f, n, is_picture))).collect();
    order.sort_by_key(|(at, _, w)| (*w, *at));

    let is_content = |w: Worth| !matches!(w, Worth::Own | Worth::Copy);
    let (mut had, mut left_out, mut content, mut asked) = (Vec::new(), Vec::new(), false, false);
    let mut history_says_no = false;
    for (at, format, w) in order {
        let name = &there[at].1;
        // The marks are ours to know whatever the clock says; nobody has to make them.
        let mark = NOT_KEPT.contains(&name.as_str()) || name == GAVE_BACK;
        if !mark && asked && spent() >= budget {
            left_out.push(name.clone());
            continue;
        }
        asked |= !mark;
        match api.read(format) {
            Ok(bytes) => {
                history_says_no |= name == HISTORY && bytes.starts_with(&[0; 4]);
                content |= is_content(w);
                had.push((at, format, bytes));
            }
            Err(_) => left_out.push(format!("{name} (not handed over)")),
        }
    }
    had.sort_by_key(|(at, ..)| *at);
    let named = |n: &str| there.iter().any(|t| t.1 == n);
    let person = Person {
        formats: had.into_iter().map(|(_, f, b)| (f, b)).collect(),
        secret: !named(GAVE_BACK) && (named(NOT_KEPT[0]) || named(NOT_KEPT[1]) || history_says_no),
        lost: !content && there.iter().any(|(f, n)| is_content(worth(*f, n, is_picture))),
        as_of: 0,
    };
    Ok((person, left_out))
}

/// The number Windows gives a name (0 = none).
#[cfg(target_os = "windows")]
pub(crate) fn format_id(name: &str) -> u32 {
    let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
    unsafe { windows::Win32::System::DataExchange::RegisterClipboardFormatW(windows::core::PCWSTR(wide.as_ptr())) }
}

#[cfg(target_os = "windows")]
fn format_name(format: u32) -> String {
    let mut name = [0u16; 80];
    let n = unsafe { windows::Win32::System::DataExchange::GetClipboardFormatNameW(format, &mut name) };
    match (n, format) {
        (0, 1 | 7 | 13) => format!("text {format}"),
        (0, 2 | 8 | 17) => format!("picture {format}"),
        (0, 15) => "files".into(),
        (0, _) => format!("format {format}"),
        _ => String::from_utf16_lossy(&name[..n as usize]),
    }
}

/// The user's clipboard as it is now.
#[cfg(target_os = "windows")]
pub(crate) fn read_person() -> Result<Person, InjectError> {
    let mut api = super::WinClipboardApi::default();
    api.open().map_err(InjectError::Win32)?;
    let began = std::time::Instant::now();
    let read = read_open(&mut api, &format_name, &|| began.elapsed(), READ_FOR);
    // While it is still open, and at the end: what was only promised is written when it is read,
    // and that counts as a change too.
    let as_of = unsafe { windows::Win32::System::DataExchange::GetClipboardSequenceNumber() };
    let _ = api.close();
    let (mut person, left_out) = read?;
    person.as_of = as_of;
    let took = began.elapsed().as_millis();
    if took >= 200 || !left_out.is_empty() {
        crate::forensic::record(
            "inject",
            &format!(
                "clipboard of the user: read in {took} ms, {} format(s) kept, left out: [{}], content lost={}",
                person.formats.len(),
                left_out.join(", "),
                person.lost
            ),
        );
    }
    Ok(person)
}

#[cfg(test)]
#[path = "clipboard_person_tests.rs"]
mod tests;
