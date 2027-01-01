// System-wide shortcuts. The frontend lists the same set in
// src/lib/shortcuts.ts; the test at the bottom keeps the two in step.
//
// ⌃⌥⌘ on macOS. ⌘⇧ letters are nearly all browser shortcuts (⌘⇧T reopens a
// closed tab, which the first open key collided with), and plain ⌃⌥ was next:
// it is VoiceOver's modifier and a common app and input-method chord, so ⌃⌥S
// was taken elsewhere on real desks. Holding all three of ⌃⌥⌘ is what apps
// leave alone. Elsewhere Ctrl+Alt is AltGr, so Ctrl+Alt+2 is how a Spanish
// keyboard types "@"; adding Shift keeps every character reachable.

use std::sync::Mutex;

use serde::Serialize;
use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

/// (id, key). Ids match the frontend registry.
pub const GLOBAL_SHORTCUTS: &[(&str, Code)] = &[
    ("global.toggle", Code::KeyS),
    ("global.translate", Code::Digit1),
    ("global.chat", Code::Digit2),
    ("global.clipboard", Code::Digit3),
    ("global.tools", Code::Digit4),
    ("global.newMemo", Code::KeyM),
];

pub fn modifiers() -> Modifiers {
    if cfg!(target_os = "macos") {
        Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER
    } else {
        Modifiers::CONTROL | Modifiers::ALT | Modifiers::SHIFT
    }
}

pub fn bindings() -> Vec<(&'static str, Shortcut)> {
    GLOBAL_SHORTCUTS
        .iter()
        .map(|&(id, code)| (id, Shortcut::new(Some(modifiers()), code)))
        .collect()
}

/// What the popover should do for a shortcut id: `None` for the plain
/// show/hide toggle, otherwise the navigation target sent to the webview
/// ("translate", "chat", "clipboard", "tools", "newMemo").
pub fn target(id: &str) -> Option<&str> {
    match id {
        "global.toggle" => None,
        other => other.strip_prefix("global."),
    }
}

#[derive(Clone, Serialize)]
pub struct ShortcutStatus {
    pub id: String,
    /// False when the OS refused the key, usually because another app owns it.
    pub registered: bool,
}

/// Dynamic emergency kill chord registered ONLY while a LAN remote session is
/// active (§3.2.5): Ctrl+Opt+Shift+Esc (macOS) / Ctrl+Alt+Shift+Esc (Windows).
pub const REMOTE_KILL_SHORTCUT_ID: &str = "remote.kill";

pub fn remote_kill_shortcut() -> Shortcut {
    Shortcut::new(
        Some(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SHIFT),
        Code::Escape,
    )
}

#[derive(Default)]
pub struct Status(pub Mutex<Vec<ShortcutStatus>>);

impl Status {
    /// Upsert or remove a dynamic shortcut status entry (e.g. `remote.kill`)
    /// without disturbing the startup global shortcut entries.
    pub fn set_dynamic_status(&self, id: &str, registered: Option<bool>) {
        let mut list = self.0.lock().unwrap();
        if let Some(state) = registered {
            if let Some(entry) = list.iter_mut().find(|e| e.id == id) {
                entry.registered = state;
            } else {
                list.push(ShortcutStatus {
                    id: id.to_string(),
                    registered: state,
                });
            }
        } else {
            list.retain(|e| e.id != id);
        }
    }
}

#[tauri::command]
pub fn get_global_shortcuts(status: tauri::State<'_, Status>) -> Vec<ShortcutStatus> {
    status.0.lock().unwrap().clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key_name(code: Code) -> String {
        let name = format!("{code:?}");
        name.strip_prefix("Key")
            .or_else(|| name.strip_prefix("Digit"))
            .unwrap_or(&name)
            .to_string()
    }

    #[test]
    fn frontend_registry_lists_exactly_the_registered_global_shortcuts() {
        let ts = include_str!("../../src/lib/shortcuts.ts");
        for &(id, code) in GLOBAL_SHORTCUTS {
            let entry = format!(
                r#"{{ id: "{id}", group: "global", combo: "Global+{}","#,
                key_name(code)
            );
            assert!(ts.contains(&entry), "shortcuts.ts is missing {entry}");
        }
        assert_eq!(
            ts.matches(r#"group: "global""#).count(),
            GLOBAL_SHORTCUTS.len(),
            "shortcuts.ts lists a global shortcut Rust does not register"
        );
    }

    #[test]
    fn global_shortcuts_are_unique_and_leave_the_browser_reopen_tab_key_alone() {
        let all = bindings();
        for (i, (_, a)) in all.iter().enumerate() {
            assert!(all[i + 1..].iter().all(|(_, b)| b != a), "duplicate {a:?}");
        }
        for mods in [Modifiers::SUPER | Modifiers::SHIFT, Modifiers::CONTROL | Modifiers::SHIFT] {
            let reopen_tab = Shortcut::new(Some(mods), Code::KeyT);
            assert!(all.iter().all(|(_, s)| *s != reopen_tab));
        }
    }

    #[test]
    fn non_mac_global_shortcuts_never_equal_altgr_alone() {
        // AltGr arrives as Ctrl+Alt; a hotkey on exactly Ctrl+Alt would eat
        // characters such as "@" on a Spanish layout.
        if cfg!(target_os = "macos") {
            // Not bare ⌃⌥: that chord belongs to VoiceOver and other apps.
            assert_eq!(modifiers(), Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER);
        } else {
            assert!(modifiers().contains(Modifiers::SHIFT));
        }
    }

    #[test]
    fn toggle_has_no_target_and_the_rest_name_their_panel() {
        assert_eq!(target("global.toggle"), None);
        assert_eq!(target("global.clipboard"), Some("clipboard"));
        assert_eq!(target("global.newMemo"), Some("newMemo"));
    }

    #[test]
    fn remote_kill_shortcut_never_collides_and_records_status() {
        let kill = remote_kill_shortcut();
        for (_, startup) in bindings() {
            assert_ne!(kill, startup, "remote kill shortcut must not collide with startup shortcuts");
        }
        let st = Status::default();
        st.set_dynamic_status(REMOTE_KILL_SHORTCUT_ID, Some(false));
        {
            let guard = st.0.lock().unwrap();
            assert_eq!(guard.len(), 1);
            assert_eq!(guard[0].id, REMOTE_KILL_SHORTCUT_ID);
            assert!(!guard[0].registered);
        }
        st.set_dynamic_status(REMOTE_KILL_SHORTCUT_ID, Some(true));
        assert!(st.0.lock().unwrap()[0].registered);
        st.set_dynamic_status(REMOTE_KILL_SHORTCUT_ID, None);
        assert!(st.0.lock().unwrap().is_empty());
    }
}
