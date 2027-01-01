//! Windows Win32 clipboard privacy helpers (§3.3.3 & §3.5):
//! - `write_remote_clipboard_text`: writes `CF_UNICODETEXT` alongside
//!   `CanIncludeInClipboardHistory = DWORD(0)` and
//!   `CanUploadToCloudClipboard = DWORD(0)` so remote text never enters Win+V
//!   history or Windows cloud sync.
//! - `win_clipboard_sequence_and_unrecorded`: reads `GetClipboardSequenceNumber()`
//!   and checks password-manager / privacy formats:
//!   `ExcludeClipboardContentFromMonitorProcessing`, `Clipboard Viewer Ignore`,
//!   `CanIncludeInClipboardHistory == 0`, `CanUploadToCloudClipboard == 0`.

/// Pure classification helper tested on both macOS and Windows.
pub fn is_unrecorded_win_marks(
    has_exclude_monitor: bool,
    has_viewer_ignore: bool,
    can_include_history_dword: Option<u32>,
    can_upload_cloud_dword: Option<u32>,
) -> bool {
    has_exclude_monitor
        || has_viewer_ignore
        || can_include_history_dword == Some(0)
        || can_upload_cloud_dword == Some(0)
}

#[cfg(target_os = "windows")]
mod imp {
    use std::io;
    use std::thread;
    use std::time::Duration;

    use windows::core::w;
    use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardSequenceNumber,
        IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
    };

    use super::is_unrecorded_win_marks;

    const CF_UNICODETEXT: u32 = 13;

    struct ClipboardGuard;

    impl ClipboardGuard {
        fn open() -> io::Result<Self> {
            for attempt in 0..5 {
                if unsafe { OpenClipboard(None) }.is_ok() {
                    return Ok(Self);
                }
                if attempt < 4 {
                    thread::sleep(Duration::from_millis(10));
                }
            }
            Err(io::Error::other("OpenClipboard failed after retries"))
        }
    }

    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    fn set_global_bytes(format: u32, bytes: &[u8]) -> io::Result<()> {
        let hmem: HGLOBAL = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes.len()) }
            .map_err(|e| io::Error::other(format!("GlobalAlloc({format}): {e}")))?;
        let ptr = unsafe { GlobalLock(hmem) } as *mut u8;
        if ptr.is_null() {
            unsafe {
                let _ = GlobalFree(Some(hmem));
            }
            return Err(io::Error::other("GlobalLock returned null"));
        }
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
            let _ = GlobalUnlock(hmem);
        }
        match unsafe { SetClipboardData(format, Some(HANDLE(hmem.0))) } {
            Ok(_) => Ok(()), // Ownership transferred to Windows clipboard.
            Err(e) => {
                unsafe {
                    let _ = GlobalFree(Some(hmem));
                }
                Err(io::Error::other(format!("SetClipboardData({format}): {e}")))
            }
        }
    }

    fn read_clipboard_dword(format: u32) -> Option<u32> {
        let handle = unsafe { GetClipboardData(format) }.ok()?;
        let hmem = HGLOBAL(handle.0);
        if unsafe { GlobalSize(hmem) } < std::mem::size_of::<u32>() {
            return None;
        }
        let ptr = unsafe { GlobalLock(hmem) } as *const u32;
        if ptr.is_null() {
            return None;
        }
        let val = unsafe { *ptr };
        unsafe {
            let _ = GlobalUnlock(hmem);
        }
        Some(val)
    }

    /// Lock-free clipboard sequence number probe (`GetClipboardSequenceNumber`)
    /// so idle polling never calls `OpenClipboard`.
    pub fn win_clipboard_sequence() -> u32 {
        unsafe { GetClipboardSequenceNumber() }
    }

    /// Write remote UTF-8 text to the Windows clipboard with Win+V history and
    /// Windows cloud-sync explicitly disabled (`DWORD 0`).
    pub fn write_remote_clipboard_text(text: &str) -> io::Result<()> {
        let fmt_history = unsafe { RegisterClipboardFormatW(w!("CanIncludeInClipboardHistory")) };
        let fmt_cloud = unsafe { RegisterClipboardFormatW(w!("CanUploadToCloudClipboard")) };

        let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let utf16_bytes: Vec<u8> = wide.iter().flat_map(|u| u.to_le_bytes()).collect();
        let zero_dword = 0u32.to_le_bytes();

        let _guard = ClipboardGuard::open()?;
        unsafe { EmptyClipboard() }
            .map_err(|e| io::Error::other(format!("EmptyClipboard: {e}")))?;

        set_global_bytes(CF_UNICODETEXT, &utf16_bytes)?;
        if fmt_history != 0 {
            set_global_bytes(fmt_history, &zero_dword)?;
        }
        if fmt_cloud != 0 {
            set_global_bytes(fmt_cloud, &zero_dword)?;
        }
        Ok(())
    }

    /// Return `(GetClipboardSequenceNumber(), is_unrecorded)` for the current
    /// Windows clipboard without reading the text payload when concealed.
    pub fn win_clipboard_sequence_and_unrecorded() -> (u32, bool) {
        let seq = unsafe { GetClipboardSequenceNumber() };

        let fmt_exclude =
            unsafe { RegisterClipboardFormatW(w!("ExcludeClipboardContentFromMonitorProcessing")) };
        let fmt_ignore = unsafe { RegisterClipboardFormatW(w!("Clipboard Viewer Ignore")) };
        let fmt_history = unsafe { RegisterClipboardFormatW(w!("CanIncludeInClipboardHistory")) };
        let fmt_cloud = unsafe { RegisterClipboardFormatW(w!("CanUploadToCloudClipboard")) };

        let has_exclude =
            fmt_exclude != 0 && unsafe { IsClipboardFormatAvailable(fmt_exclude) }.is_ok();
        let has_ignore =
            fmt_ignore != 0 && unsafe { IsClipboardFormatAvailable(fmt_ignore) }.is_ok();
        if has_exclude || has_ignore {
            return (seq, true);
        }

        let avail_history =
            fmt_history != 0 && unsafe { IsClipboardFormatAvailable(fmt_history) }.is_ok();
        let avail_cloud =
            fmt_cloud != 0 && unsafe { IsClipboardFormatAvailable(fmt_cloud) }.is_ok();
        if !avail_history && !avail_cloud {
            return (seq, false);
        }

        // Open clipboard only when history/cloud flag formats are present so we
        // can inspect whether their DWORD value is 0 (excluded) vs 1 (allowed).
        let Ok(_guard) = ClipboardGuard::open() else {
            // Fail closed when privacy flag is present and clipboard is busy.
            return (seq, true);
        };
        let hist_val = if avail_history {
            read_clipboard_dword(fmt_history).or(Some(0))
        } else {
            None
        };
        let cloud_val = if avail_cloud {
            read_clipboard_dword(fmt_cloud).or(Some(0))
        } else {
            None
        };
        (
            seq,
            is_unrecorded_win_marks(false, false, hist_val, cloud_val),
        )
    }
}

#[cfg(target_os = "windows")]
pub use imp::{
    win_clipboard_sequence, win_clipboard_sequence_and_unrecorded, write_remote_clipboard_text,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_privacy_marks_detect_exclude_ignore_and_zero_dword() {
        assert!(!is_unrecorded_win_marks(false, false, None, None));
        assert!(!is_unrecorded_win_marks(false, false, Some(1), Some(1)));
        assert!(is_unrecorded_win_marks(true, false, None, None));
        assert!(is_unrecorded_win_marks(false, true, None, None));
        assert!(is_unrecorded_win_marks(false, false, Some(0), None));
        assert!(is_unrecorded_win_marks(false, false, None, Some(0)));
    }
}
