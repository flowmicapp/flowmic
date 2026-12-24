// The bytes the OS asks for, made when it asks: the two allocators behind `serve`
// (`clipboard_owner.rs`), whose window procedure and thread stand there. Until 0.5.11 this file
// also held them, for a paste that lived 1.5 s on its caller's thread.

use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Gdi::{
    CreateDIBitmap, GetDC, ReleaseDC, BITMAPINFO, BITMAPINFOHEADER, CBM_INIT, DIB_RGB_COLORS,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

/// Allocate a moveable HGLOBAL holding `bytes` verbatim; returns the raw
/// handle pointer for SetClipboardData (which takes ownership on success).
pub(super) unsafe fn alloc_bytes(bytes: &[u8]) -> Option<*mut core::ffi::c_void> {
    let hglobal = GlobalAlloc(GMEM_MOVEABLE, bytes.len()).ok()?;
    let dst = GlobalLock(hglobal) as *mut u8;
    if dst.is_null() {
        return None;
    }
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, bytes.len());
    let _ = GlobalUnlock(hglobal);
    Some(hglobal.0)
}

/// Materialise a packed DIB (BITMAPINFOHEADER + pixels) as a GDI bitmap for
/// the CF_BITMAP request path. Returns the raw handle for SetClipboardData.
pub(super) unsafe fn hbitmap_from_dib(dib: &[u8]) -> Option<*mut core::ffi::c_void> {
    const HEADER: usize = std::mem::size_of::<BITMAPINFOHEADER>();
    // `BITMAPINFO` is BITMAPINFOHEADER + RGBQUAD[1], i.e. STRICTLY LARGER
    // than the header we bounds-checked against. Casting a buffer that only
    // clears `HEADER` bytes to `*const BITMAPINFO` and handing it to GDI is
    // an out-of-bounds read: the palette member sits past the end. The
    // buffers we build ourselves are 32bpp (no palette) so nothing ever read
    // it in practice, but "in practice" is not a memory-safety argument, and
    // this file is on the human-audit path that just produced a
    // STATUS_HEAP_CORRUPTION crash. Require the larger size outright.
    const INFO: usize = std::mem::size_of::<BITMAPINFO>();
    if dib.len() <= HEADER.max(INFO) {
        return None;
    }
    let header = dib.as_ptr() as *const BITMAPINFOHEADER;
    let info = dib.as_ptr() as *const BITMAPINFO;
    let bits = dib.as_ptr().add(HEADER) as *const core::ffi::c_void;
    let hdc = GetDC(HWND(std::ptr::null_mut()));
    if hdc.is_invalid() {
        return None;
    }
    let bitmap = CreateDIBitmap(
        hdc,
        Some(header),
        CBM_INIT as u32,
        Some(bits),
        Some(info),
        DIB_RGB_COLORS,
    );
    ReleaseDC(HWND(std::ptr::null_mut()), hdc);
    if bitmap.is_invalid() {
        None
    } else {
        Some(bitmap.0)
    }
}
