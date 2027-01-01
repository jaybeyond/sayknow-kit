//! USB HID usage translation loaded from the shared `src/lib/remote-hid.json`
//! table (single source of truth across TypeScript viewer and Rust host).

use std::collections::HashMap;
use std::sync::OnceLock;

use serde::Deserialize;

#[cfg_attr(not(test), allow(dead_code))]
pub const HID_LANG1: u16 = 0x90;
#[cfg_attr(not(test), allow(dead_code))]
pub const HID_LANG2: u16 = 0x91;
#[cfg_attr(not(test), allow(dead_code))]
pub const HID_CONTROL_LEFT: u16 = 0xE0;
#[cfg_attr(not(test), allow(dead_code))]
pub const HID_META_LEFT: u16 = 0xE3;
#[cfg_attr(not(test), allow(dead_code))]
pub const HID_CONTROL_RIGHT: u16 = 0xE4;
#[cfg_attr(not(test), allow(dead_code))]
pub const HID_META_RIGHT: u16 = 0xE7;

#[derive(Debug, Deserialize)]
struct HidTableFile {
    version: u32,
    keys: Vec<HidEntry>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HidEntry {
    #[cfg(test)]
    pub code: String,
    pub hid: u16,
    #[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
    #[serde(default)]
    pub mac_vk: Option<u16>,
    #[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
    #[serde(default)]
    pub mac_special: Option<String>,
    #[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
    #[serde(default)]
    pub win_scancode: Option<u16>,
    #[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
    #[serde(default)]
    pub win_extended: bool,
    #[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
    #[serde(default)]
    pub win_vk: Option<u16>,
}

#[cfg(any(test, target_os = "macos"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MacKey {
    VirtualKey(u16),
    TisToggle,
}

#[cfg(any(test, target_os = "windows"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WinKey {
    ScanCode { code: u16, extended: bool },
    VirtualKey(u16),
}

struct CompiledKeymap {
    by_hid: HashMap<u16, HidEntry>,
}

static KEYMAP: OnceLock<CompiledKeymap> = OnceLock::new();

fn table() -> &'static CompiledKeymap {
    KEYMAP.get_or_init(|| {
        let raw = include_str!("../../../src/lib/remote-hid.json");
        let parsed: HidTableFile =
            serde_json::from_str(raw).expect("src/lib/remote-hid.json must be valid JSON");
        assert_eq!(parsed.version, 1, "unexpected remote-hid.json version");
        let mut by_hid = HashMap::with_capacity(parsed.keys.len());
        for entry in parsed.keys {
            by_hid.insert(entry.hid, entry);
        }
        CompiledKeymap { by_hid }
    })
}

#[cfg(any(test, target_os = "macos"))]
pub fn hid_to_macos(hid: u16) -> Option<MacKey> {
    let entry = table().by_hid.get(&hid)?;
    if entry.mac_special.as_deref() == Some("tis_toggle") {
        return Some(MacKey::TisToggle);
    }
    entry.mac_vk.map(MacKey::VirtualKey)
}

#[cfg(any(test, target_os = "windows"))]
pub fn hid_to_windows(hid: u16) -> Option<WinKey> {
    let entry = table().by_hid.get(&hid)?;
    if let Some(code) = entry.win_scancode {
        return Some(WinKey::ScanCode {
            code,
            extended: entry.win_extended,
        });
    }
    entry.win_vk.map(WinKey::VirtualKey)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn shared_hid_table_has_unique_codes_and_hids() {
        let raw = include_str!("../../../src/lib/remote-hid.json");
        let parsed: HidTableFile = serde_json::from_str(raw).unwrap();
        let mut codes = HashSet::new();
        let mut hids = HashSet::new();
        for e in &parsed.keys {
            assert!(codes.insert(e.code.clone()), "duplicate code {}", e.code);
            assert!(hids.insert(e.hid), "duplicate hid {}", e.hid);
        }
        assert!(parsed.keys.len() >= 90);
    }

    #[test]
    fn lang1_and_lang2_use_tis_on_macos_and_vk_only_on_windows() {
        assert_eq!(hid_to_macos(HID_LANG1), Some(MacKey::TisToggle));
        // Windows VK_HANGUL = 0x15 (21), VK_HANJA = 0x19 (25), NO scancode.
        assert_eq!(hid_to_windows(HID_LANG1), Some(WinKey::VirtualKey(0x15)));
        assert_eq!(hid_to_windows(HID_LANG2), Some(WinKey::VirtualKey(0x19)));
        // Arrow keys are extended scancodes on Windows.
        assert_eq!(
            hid_to_windows(79),
            Some(WinKey::ScanCode {
                code: 77,
                extended: true
            })
        );
    }
}
