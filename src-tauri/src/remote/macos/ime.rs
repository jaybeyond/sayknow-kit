//! macOS Han/Eng (HID Lang1) switching via Carbon HIToolbox
//! `TISSelectInputSource` dispatched onto the main thread, with optional
//! `Ctrl+Space` CGEvent fallback (§3.3.1).

use std::ffi::CStr;
use std::ptr;
use std::sync::Mutex;

use core_foundation::array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef};
use core_foundation::base::{CFEqual, CFRelease, CFTypeRef};
use core_foundation::boolean::kCFBooleanTrue;
use core_foundation::string::{CFStringGetCString, CFStringRef};
use tauri::AppHandle;

type OSStatus = i32;

const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

#[link(name = "Carbon", kind = "framework")]
extern "C" {
    fn TISCopyCurrentKeyboardInputSource() -> CFTypeRef;
    fn TISCreateInputSourceList(properties: CFTypeRef, include_all_installed: u8) -> CFArrayRef;
    fn TISGetInputSourceProperty(source: CFTypeRef, property_key: CFStringRef) -> CFTypeRef;
    fn TISSelectInputSource(source: CFTypeRef) -> OSStatus;
    static kTISPropertyInputSourceID: CFStringRef;
    static kTISPropertyInputSourceCategory: CFStringRef;
    static kTISCategoryKeyboardInputSource: CFStringRef;
    static kTISPropertyInputSourceIsSelectCapable: CFStringRef;
}

static LAST_INPUT_SOURCE_ID: Mutex<Option<String>> = Mutex::new(None);

fn cf_to_string(s: CFStringRef) -> Option<String> {
    if s.is_null() {
        return None;
    }
    let mut buf = [0i8; 256];
    let ok = unsafe {
        CFStringGetCString(
            s,
            buf.as_mut_ptr(),
            buf.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
        )
    };
    if ok != 0 {
        Some(unsafe { CStr::from_ptr(buf.as_ptr()) }.to_string_lossy().into_owned())
    } else {
        None
    }
}

/// Pure helper choosing the next input source id to toggle to:
/// prefers the most recently used other source, or pairs Korean <-> ABC/US/Roman.
pub fn pick_next_source_id(
    current_id: Option<&str>,
    available: &[String],
    last_id: Option<&str>,
) -> Option<String> {
    if available.len() < 2 {
        return None;
    }
    if let Some(prev) = last_id {
        if current_id != Some(prev) && available.iter().any(|s| s == prev) {
            return Some(prev.to_string());
        }
    }
    let cur = current_id.unwrap_or("");
    let cur_is_korean = cur.to_ascii_lowercase().contains("korean");
    if cur_is_korean {
        if let Some(latin) = available.iter().find(|s| {
            let l = s.to_ascii_lowercase();
            s.as_str() != cur && (l.contains("abc") || l.contains(".us") || l.contains("roman"))
        }) {
            return Some(latin.clone());
        }
    } else if let Some(ko) = available.iter().find(|s| {
        s.as_str() != cur && s.to_ascii_lowercase().contains("korean")
    }) {
        return Some(ko.clone());
    }
    available.iter().find(|s| s.as_str() != cur).cloned()
}

/// Read-only list of selectable keyboard input source IDs on this macOS host.
#[cfg(test)]
pub fn list_selectable_keyboard_sources() -> Vec<String> {
    let mut out = Vec::new();
    unsafe {
        let list = TISCreateInputSourceList(ptr::null(), 0);
        if list.is_null() {
            return out;
        }
        let n = CFArrayGetCount(list);
        for i in 0..n {
            let item = CFArrayGetValueAtIndex(list, i);
            let cat = TISGetInputSourceProperty(item, kTISPropertyInputSourceCategory);
            let sel = TISGetInputSourceProperty(item, kTISPropertyInputSourceIsSelectCapable);
            if !cat.is_null()
                && CFEqual(cat, kTISCategoryKeyboardInputSource as CFTypeRef) != 0
                && sel == kCFBooleanTrue as CFTypeRef
            {
                if let Some(id) = cf_to_string(
                    TISGetInputSourceProperty(item, kTISPropertyInputSourceID) as CFStringRef,
                ) {
                    out.push(id);
                }
            }
        }
        CFRelease(list as CFTypeRef);
    }
    out
}

/// Execute TIS input source toggle directly (MUST run on the macOS main thread).
fn toggle_tis_on_main_thread() -> bool {
    unsafe {
        let cur = TISCopyCurrentKeyboardInputSource();
        let cur_id = if !cur.is_null() {
            let id = cf_to_string(
                TISGetInputSourceProperty(cur, kTISPropertyInputSourceID) as CFStringRef,
            );
            CFRelease(cur);
            id
        } else {
            None
        };

        let list = TISCreateInputSourceList(ptr::null(), 0);
        if list.is_null() {
            return false;
        }
        let n = CFArrayGetCount(list);
        let mut entries: Vec<(String, CFTypeRef)> = Vec::new();
        for i in 0..n {
            let item = CFArrayGetValueAtIndex(list, i);
            let cat = TISGetInputSourceProperty(item, kTISPropertyInputSourceCategory);
            let sel = TISGetInputSourceProperty(item, kTISPropertyInputSourceIsSelectCapable);
            if !cat.is_null()
                && CFEqual(cat, kTISCategoryKeyboardInputSource as CFTypeRef) != 0
                && sel == kCFBooleanTrue as CFTypeRef
            {
                if let Some(id) = cf_to_string(
                    TISGetInputSourceProperty(item, kTISPropertyInputSourceID) as CFStringRef,
                ) {
                    entries.push((id, item));
                }
            }
        }

        let ids: Vec<String> = entries.iter().map(|(id, _)| id.clone()).collect();
        let last = LAST_INPUT_SOURCE_ID.lock().ok().and_then(|g| g.clone());
        let picked = pick_next_source_id(cur_id.as_deref(), &ids, last.as_deref());
        let mut switched = false;
        if let Some(target_id) = picked {
            if let Some((_, src)) = entries.iter().find(|(id, _)| *id == target_id) {
                if TISSelectInputSource(*src) == 0 {
                    switched = true;
                    if let Ok(mut guard) = LAST_INPUT_SOURCE_ID.lock() {
                        *guard = cur_id;
                    }
                }
            }
        }
        CFRelease(list as CFTypeRef);
        switched
    }
}

/// Toggle macOS keyboard input source on the main thread (with optional
/// Ctrl+Space fallback callback when TIS is unavailable or fallback selected).
pub fn toggle_input_source(
    app: Option<&AppHandle>,
    use_ctrl_space_fallback: bool,
    fallback_ctrl_space: impl FnOnce() + Send + 'static,
) {
    if use_ctrl_space_fallback {
        fallback_ctrl_space();
        return;
    }
    if let Some(handle) = app {
        let _ = handle.run_on_main_thread(move || {
            if !toggle_tis_on_main_thread() {
                fallback_ctrl_space();
            }
        });
    } else if !toggle_tis_on_main_thread() {
        fallback_ctrl_space();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pick_next_source_toggles_korean_and_abc_and_remembers_last() {
        let avail = vec![
            "com.apple.keylayout.ABC".to_string(),
            "com.apple.inputmethod.Korean.2SetKorean".to_string(),
            "com.apple.keylayout.Japanese".to_string(),
        ];
        assert_eq!(
            pick_next_source_id(Some("com.apple.keylayout.ABC"), &avail, None).as_deref(),
            Some("com.apple.inputmethod.Korean.2SetKorean")
        );
        assert_eq!(
            pick_next_source_id(
                Some("com.apple.inputmethod.Korean.2SetKorean"),
                &avail,
                None
            )
            .as_deref(),
            Some("com.apple.keylayout.ABC")
        );
        assert_eq!(
            pick_next_source_id(
                Some("com.apple.keylayout.ABC"),
                &avail,
                Some("com.apple.keylayout.Japanese")
            )
            .as_deref(),
            Some("com.apple.keylayout.Japanese")
        );
    }

    #[test]
    fn tis_lists_selectable_keyboard_sources_without_mutating() {
        let sources = list_selectable_keyboard_sources();
        assert!(!sources.is_empty(), "macOS host should expose selectable keyboard sources");
    }
}
