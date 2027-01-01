//! Remote viewer & indicator window management, OS settings launchers, and
//! viewer-local accelerator suppression (§3.2.4, §3.2.5, §3.4).

#[cfg(target_os = "macos")]
use serde::Serialize;
#[cfg(target_os = "macos")]
use tauri::Emitter;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_notification::NotificationExt;
use uuid::Uuid;

pub const VIEWER_WINDOW_LABEL: &str = "remote-viewer";
pub const INDICATOR_WINDOW_LABEL: &str = "remote-indicator";

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Serialize)]
struct ViewerKeyPayload {
    code: &'static str,
    modifiers: u8,
}

/// Best-effort OS notification for Host consent requests and trusted auto-approve.
pub fn send_host_notification(app: &AppHandle, title: &str, body: &str) {
    let _ = app.notification().builder().title(title).body(body).show();
}

/// Open (or focus) the standard `remote-viewer` window for `session_id` (UUID-validated).
/// Never uses `.incognito(true)` so theme, locale, and `Prefs.remoteShare` sync
/// automatically via `localStorage` (§3.2.4).
#[tauri::command]
pub fn remote_open_viewer(app: AppHandle, session_id: String) -> Result<(), String> {
    let id = Uuid::parse_str(&session_id).map_err(|_| "invalid session_id".to_string())?;
    if let Some(existing) = app.get_webview_window(VIEWER_WINDOW_LABEL) {
        let _ = existing.show();
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(());
    }

    let url = format!("index.html?window=remote-viewer&session={id}");
    let win = WebviewWindowBuilder::new(&app, VIEWER_WINDOW_LABEL, WebviewUrl::App(url.into()))
        .title("SayKnow Kit — Remote")
        .inner_size(1280.0, 800.0)
        .min_inner_size(720.0, 480.0)
        .resizable(true)
        .build()
        .map_err(|e| e.to_string())?;

    crate::bring_settings_to_active_space(&win);

    // Disable browser accelerators (F5, Ctrl+R/P/F) in WebView2 on Windows (§3.4).
    #[cfg(target_os = "windows")]
    disable_webview2_accelerators(&win);

    // Swallow & forward Cmd+Q/W/H/M while remote-viewer is key window on macOS (§3.4).
    #[cfg(target_os = "macos")]
    install_macos_viewer_key_monitor(&app, &win);

    let handle = app.clone();
    win.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { .. } => {
            // Only terminate an active Viewer session; closing an idle
            // disconnected viewer window must never kill an active Host session.
            crate::remote::kill_viewer(&handle, "viewer_closed");
        }
        WindowEvent::Destroyed => {
            #[cfg(target_os = "macos")]
            remove_macos_viewer_key_monitor(&handle);
        }
        _ => {}
    });

    Ok(())
}

/// Show the always-on-top, non-focusable `remote-indicator` floating pill on Host
/// session start (§3.2.5). `CloseRequested` triggers immediate `remote::kill`.
/// Re-checks `owns_host_session(session_id)` on the main thread right before
/// showing or creating the window so a concurrent `kill_active` can never leave
/// an orphaned indicator window.
pub fn open_remote_indicator(app: &AppHandle, session_id: Uuid) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if !crate::remote::owns_host_session(&handle, session_id) {
            return;
        }
        if let Some(existing) = handle.get_webview_window(INDICATOR_WINDOW_LABEL) {
            let _ = existing.show();
            return;
        }
        let Ok(win) = WebviewWindowBuilder::new(
            &handle,
            INDICATOR_WINDOW_LABEL,
            WebviewUrl::App("index.html?window=remote-indicator".into()),
        )
        .title("SayKnow Kit — Sharing")
        .inner_size(340.0, 44.0)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .focused(false)
        .focusable(false)
        // Non-focusable macOS windows never become key, so without
        // accept_first_mouse(true) AppKit swallows clicks on the Disconnect
        // button and drag region (tao 0.35.2 / wry 0.55.1).
        .accept_first_mouse(true)
        .closable(false)
        .minimizable(false)
        .skip_taskbar(true)
        .build()
        else {
            log::warn!("remote indicator: failed to create window");
            return;
        };

        // Position near top-center of primary display.
        if let Ok(Some(mon)) = win.primary_monitor() {
            let scale = mon.scale_factor().max(1.0);
            let mon_w = mon.size().width as f64 / scale;
            let x = ((mon_w - 340.0) * 0.5).max(16.0);
            let y = 36.0;
            let _ = win.set_position(tauri::LogicalPosition::new(x, y));
        }

        let kill_handle = handle.clone();
        win.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                crate::remote::kill(&kill_handle, "indicator_closed");
            }
        });
    });
}

/// Main-thread destruction gate symmetric with `open_remote_indicator`'s
/// `owns_host_session` check: returns `true` only when no Host session owns
/// the active slot, so a stale teardown closure from session A can never
/// destroy a newly reconnected Host session B's indicator pill.
pub(crate) fn should_close_remote_indicator(has_active_host: bool) -> bool {
    !has_active_host
}

/// Immediately destroy `remote-indicator` when no Host session owns the slot
/// (no animation wait).
pub fn close_remote_indicator(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if !should_close_remote_indicator(crate::remote::has_active_host_session(&handle)) {
            return;
        }
        if let Some(win) = handle.get_webview_window(INDICATOR_WINDOW_LABEL) {
            let _ = win.destroy();
        }
    });
}

#[tauri::command]
pub fn remote_open_screen_recording_settings(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
                None::<&str>,
            )
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(())
    }
}

#[tauri::command]
pub fn remote_open_local_network_settings(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(
                "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork",
                None::<&str>,
            )
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(())
    }
}

#[cfg(target_os = "windows")]
fn disable_webview2_accelerators(win: &tauri::WebviewWindow) {
    use webview2_com_sys::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
    use windows::core::Interface;

    let _ = win.with_webview(|wv| unsafe {
        if let Ok(core) = wv.controller().CoreWebView2() {
            if let Ok(settings) = core.Settings() {
                if let Ok(s3) = settings.cast::<ICoreWebView2Settings3>() {
                    let _ = s3.SetAreBrowserAcceleratorKeysEnabled(false);
                }
            }
        }
    });
}

#[cfg(target_os = "macos")]
thread_local! {
    static VIEWER_KEY_MONITOR: std::cell::RefCell<Option<objc2::rc::Retained<objc2::runtime::AnyObject>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(target_os = "macos")]
fn remove_macos_viewer_key_monitor_on_main() {
    use objc2_app_kit::NSEvent;
    VIEWER_KEY_MONITOR.with(|slot| {
        if let Some(monitor) = slot.borrow_mut().take() {
            unsafe {
                NSEvent::removeMonitor(&monitor);
            }
        }
    });
}

#[cfg(target_os = "macos")]
fn remove_macos_viewer_key_monitor(app: &AppHandle) {
    let _ = app.run_on_main_thread(remove_macos_viewer_key_monitor_on_main);
}

#[cfg(target_os = "macos")]
fn install_macos_viewer_key_monitor(app: &AppHandle, win: &tauri::WebviewWindow) {
    use block2::RcBlock;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSEvent, NSEventMask, NSEventModifierFlags};
    use std::ptr::NonNull;

    let Ok(ns_win_ptr) = win.ns_window() else {
        return;
    };
    if ns_win_ptr.is_null() {
        return;
    }
    let ns_win_addr = ns_win_ptr as usize;
    let owner = app.clone();

    let _ = app.run_on_main_thread(move || {
        remove_macos_viewer_key_monitor_on_main();
        let handler = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
            let ev = unsafe { event.as_ref() };
            let flags = ev.modifierFlags();
            if !flags.contains(NSEventModifierFlags::Command) {
                return std::ptr::from_ref(ev).cast_mut();
            }
            // Compare keyWindow address without dereferencing a raw NSWindow pointer.
            let is_key = MainThreadMarker::new()
                .and_then(|mtm| NSApplication::sharedApplication(mtm).keyWindow())
                .is_some_and(|kw| std::ptr::from_ref(&*kw) as usize == ns_win_addr);
            if !is_key {
                return std::ptr::from_ref(ev).cast_mut();
            }
            let code = match ev.keyCode() {
                12 => Some("KeyQ"), // Cmd+Q
                13 => Some("KeyW"), // Cmd+W
                4 => Some("KeyH"),  // Cmd+H
                46 => Some("KeyM"), // Cmd+M
                _ => None,
            };
            if let Some(dom_code) = code {
                let mut mods = 0u8;
                if flags.contains(NSEventModifierFlags::Shift) {
                    mods |= 1 << 0;
                }
                if flags.contains(NSEventModifierFlags::Control) {
                    mods |= 1 << 1;
                }
                if flags.contains(NSEventModifierFlags::Option) {
                    mods |= 1 << 2;
                }
                if flags.contains(NSEventModifierFlags::Command) {
                    mods |= 1 << 3;
                }
                let _ = owner.emit_to(
                    VIEWER_WINDOW_LABEL,
                    "remote://viewer-key",
                    ViewerKeyPayload {
                        code: dom_code,
                        modifiers: mods,
                    },
                );
                // Swallow locally so macOS does not quit/close/hide/minimize SayKnow Kit.
                return std::ptr::null_mut();
            }
            std::ptr::from_ref(ev).cast_mut()
        });

        let monitor = unsafe {
            NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &handler)
        };
        VIEWER_KEY_MONITOR.with(|slot| {
            *slot.borrow_mut() = monitor;
        });
    });
}

#[cfg(test)]
mod tests {
    use super::should_close_remote_indicator;

    #[test]
    fn close_remote_indicator_guard_preserves_pill_when_host_session_is_active() {
        assert!(!should_close_remote_indicator(true));
        assert!(should_close_remote_indicator(false));
        let src = include_str!("windows_ui.rs");
        let start = src
            .find("pub fn close_remote_indicator")
            .expect("close_remote_indicator present");
        let end = src[start..]
            .find("pub fn remote_open_screen_recording_settings")
            .map(|i| start + i)
            .expect("next fn present");
        assert!(
            src[start..end].contains("crate::remote::has_active_host_session(&handle)"),
            "close_remote_indicator must re-check active Host session ownership on the main thread"
        );
    }

    #[test]
    fn indicator_window_sets_focusable_false_and_accept_first_mouse_true() {
        let src = include_str!("windows_ui.rs");
        let start = src
            .find("pub fn open_remote_indicator")
            .expect("open_remote_indicator present");
        let end = src[start..]
            .find("pub fn close_remote_indicator")
            .map(|i| start + i)
            .expect("close_remote_indicator present");
        let fn_body = &src[start..end];
        assert!(
            fn_body.contains(".focusable(false)"),
            "remote-indicator must stay non-focusable"
        );
        assert!(
            fn_body.contains(".accept_first_mouse(true)"),
            "remote-indicator must accept first mouse so macOS Disconnect button is clickable"
        );
        assert!(
            fn_body.contains("crate::remote::owns_host_session(&handle, session_id)"),
            "open_remote_indicator must re-verify session ownership on the main thread to prevent orphaned pills"
        );
        let viewer_start = src
            .find("pub fn remote_open_viewer")
            .expect("remote_open_viewer present");
        let viewer_body = &src[viewer_start..start];
        assert!(
            viewer_body.contains("crate::remote::kill_viewer("),
            "closing remote-viewer must only kill a Viewer session, never a Host session"
        );
    }
}
