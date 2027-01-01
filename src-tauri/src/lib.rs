// Most of this crate is macOS-specific — mach, IOKit, CoreGraphics, PTY. The
// Windows build compiles the same modules but never reaches those paths, so
// dead code there is the shape of the port, not a finding. macOS, where the
// code actually runs, stays fully linted.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

mod agent_usage;
#[cfg(target_os = "macos")]
mod accessibility_backlight;
#[cfg(target_os = "macos")]
mod thermal_macos;
#[cfg(target_os = "macos")]
mod battery_macos;
#[cfg(target_os = "macos")]
mod iokit_macos;
mod mole;
mod network_metrics;
mod speed_test;
mod display;
mod clipboard;
mod global_shortcuts;
mod oauth_callback;
mod cursor;
mod cursor_chat;
mod skc;
#[cfg(target_os = "macos")]
mod acp_terminal;
mod attachments;

mod system_metrics;
mod chat_links;
mod chat_schedule;
mod orca_terminal;
mod remote;
mod system_monitor;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use keyring::Entry;
use tauri::{
    image::Image,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder,
};
use tauri::Emitter;
use tauri::menu::{Menu, MenuItem};
#[cfg(target_os = "macos")]
use tauri::ActivationPolicy;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_positioner::{Position, WindowExt};

/// Global state shared between Rust handlers and JS via Tauri commands/events.
struct AppState {
    pinned: AtomicBool,
    /// The window's logical size, in points, as last requested or dragged to.
    /// A small display may show it smaller (`fit_popover`); this stays the
    /// size to go back to.
    ///
    /// `outer_size()` is not usable for this: right after a show, a hide, or a
    /// resize it can report a mix of logical and physical numbers, and every
    /// one of those moments is exactly when the popover is being placed.
    /// Tracking what we asked for removes the guesswork.
    wanted_size: Mutex<(f64, f64)>,
    /// False in compact mode, whose size is fixed.
    resizable: AtomicBool,
    /// True once the positioner plugin has cached the tray icon's geometry
    /// (set when the user first hovers / clicks the tray, or we feed it a
    /// synthetic event). `move_window(TrayCenter)` panics if this isn't set.
    tray_positioned: AtomicBool,
    /// Last time the popover was shown. The focus-loss handler ignores blur
    /// for a beat after this so a tray click does not open-then-hide.
    shown_at: AtomicI64,
    /// Whether we currently have the popover up. AppKit's own answers are
    /// unreliable for this window (see `popover_is_showing`), so the toggle
    /// reads the state we set ourselves.
    popover_open: AtomicBool,
    /// True while a native OS dialog (such as the workspace folder picker) is
    /// modal on screen, so focus moving to that dialog does not hide an
    /// unpinned popover underneath.
    dialog_open: AtomicBool,
    /// Click anchor and display bounds in global logical points.
    #[cfg(target_os = "macos")]
    popover_anchor: Mutex<Option<(Rect, Rect)>>,
}

/// Move the main window under the tray, but only if the positioner plugin
/// already has the tray's geometry cached. Without this guard,
/// `move_window(TrayCenter)` unwraps on `None` and aborts the process.
/// Index of the monitor containing `point`, in physical pixels.
fn monitor_containing(point: (i32, i32), monitors: &[Rect]) -> Option<usize> {
    let (px, py) = point;
    monitors.iter().position(|&(mx, my, mw, mh)| {
        px >= mx && px < mx + mw as i32 && py >= my && py < my + mh as i32
    })
}

/// Which display the tray icon is on. `candidates[i]` is the tray rect
/// converted with display `i`'s scale factor; the right pairing is the one
/// that lands inside display `i` itself.
///
/// The icon's centre is tested, not its corner: the status item's rect starts
/// a few points above the top of its display (y = -1085 on a display whose
/// top is -1080), so the corner sat on no display and every opening fell
/// back to the positioner's guess.
fn monitor_for_tray(candidates: &[(f64, f64, f64, f64)], monitors: &[Rect]) -> Option<usize> {
    candidates.iter().enumerate().find_map(|(i, &(x, y, w, h))| {
        let centre = ((x + w / 2.0).round() as i32, (y + h / 2.0).round() as i32);
        (monitor_containing(centre, monitors) == Some(i)).then_some(i)
    })
}

/// Where the popover belongs: centred under the tray icon, kept inside the
/// display the icon is on. All inputs are physical pixels.
fn tray_anchored_origin(
    tray: Rect,
    win_w: u32,
    monitor: Rect,
    margin: i32,
) -> (i32, i32) {
    let (tx, ty, tw, th) = tray;
    let (mx, _my, mw, _mh) = monitor;
    let x = tx + tw as i32 / 2 - win_w as i32 / 2;
    let min_x = mx + margin;
    let max_x = mx + mw as i32 - win_w as i32 - margin;
    // A window wider than the display has nowhere to be clamped to; pinning it
    // to the left edge at least keeps the title and controls reachable.
    let x = if max_x >= min_x {
        x.clamp(min_x, max_x)
    } else {
        min_x
    };
    (x, ty + th as i32)
}

/// Whether the icon sits along the bottom of `monitor`, as on a Windows
/// taskbar: the popover then opens above it.
fn opens_above(tray: Rect, monitor: Rect) -> bool {
    tray.1 + tray.3 as i32 / 2 > monitor.1 + monitor.3 as i32 / 2
}

/// The size the popover gets next to `tray` on `monitor`: the wanted one, or as
/// much of it as fits. The chat's input is the bottom row, so a window taller
/// than the display would hide the one thing it is for.
fn fit_popover(wanted: (f64, f64), monitor: Rect, tray: Rect) -> (f64, f64) {
    const MARGIN: f64 = 8.0;
    let (_, my, mw, mh) = monitor;
    let room = if opens_above(tray, monitor) {
        tray.1 - my
    } else {
        my + mh as i32 - (tray.1 + tray.3 as i32)
    };
    (
        wanted.0.min(f64::from(mw) - 2.0 * MARGIN).max(320.0),
        wanted.1.min(f64::from(room) - MARGIN).max(200.0),
    )
}

/// The popover's top edge for a window `height` tall.
fn popover_top(tray: Rect, height: f64, monitor: Rect) -> i32 {
    if opens_above(tray, monitor) {
        tray.1 - height.round() as i32
    } else {
        tray.1 + tray.3 as i32
    }
}

/// The size limits a popover of `size` gets. Compact is held at its size by equal
/// ones; toggling `resizable` instead rebuilds the style mask, which takes focus off
/// the webview. Neither may keep a small display from shrinking it.
fn popover_limits(size: (f64, f64), resizable: bool) -> ((f64, f64), Option<(f64, f64)>) {
    if resizable {
        ((size.0.min(400.0), size.1.min(420.0)), None)
    } else {
        (size, Some(size))
    }
}

fn set_popover_size(
    win: &tauri::WebviewWindow,
    size: (f64, f64),
    resizable: bool,
) -> tauri::Result<()> {
    let logical = |(width, height)| tauri::LogicalSize::<f64>::new(width, height);
    let (min, max) = popover_limits(size, resizable);
    // The old maximum goes first, or the new minimum could exceed it.
    win.set_max_size(None::<tauri::LogicalSize<f64>>)?;
    win.set_min_size(Some(logical(min)))?;
    win.set_max_size(max.map(logical))?;
    win.set_size(logical(size))
}

/// Sizes the popover for the display it is about to open on; returns its origin.
fn apply_fitted_size(
    app: &AppHandle,
    win: &tauri::WebviewWindow,
    monitor: Rect,
    tray: Rect,
) -> (i32, i32) {
    let wanted = *app.state::<AppState>().wanted_size.lock().unwrap();
    let resizable = app.state::<AppState>().resizable.load(Ordering::Relaxed);
    let (width, height) = fit_popover(wanted, monitor, tray);
    if let Err(e) = set_popover_size(win, (width, height), resizable) {
        log::warn!("popover: set_size failed: {e}");
    }
    let (x, _) = tray_anchored_origin(tray, width.round() as u32, monitor, 8);
    (x, popover_top(tray, height, monitor))
}

/// Position the popover from the tray rect Tauri reports, rather than the one
/// tauri-plugin-positioner caches.
///
/// The plugin converts the cached rect with a hardcoded scale factor of 1.0 and
/// then subtracts the window's *physical* width. On a mixed-DPI setup those are
/// different coordinate spaces, so the same tray icon lands the window in a
/// different place depending on which display the window happened to be on
/// last — which is what "the position keeps being wrong" looks like. Reading
/// the rect and converting it with the display's real scale factor keeps both
/// sides in physical pixels.
/// The width comes from `wanted_size`, not the window: `set_size` doesn't land
/// before the next run-loop turn, so `outer_size()` still reports the old width
/// and the window ends up centred for a size it no longer has.
fn position_under_tray(app: &AppHandle) -> bool {
    let Some(win) = app.get_webview_window("main") else {
        log::info!("place: no main window");
        return false;
    };
    #[cfg(target_os = "macos")]
    let saved_anchor = *app.state::<AppState>().popover_anchor.lock().unwrap();
    #[cfg(target_os = "macos")]
    if let Some((anchor, monitor)) = saved_anchor {
        let (x, y) = apply_fitted_size(app, &win, monitor, anchor);
        log::info!("place(click): anchor={anchor:?} monitor={monitor:?} -> ({x},{y})");
        return win.set_position(tauri::LogicalPosition::new(x as f64, y as f64)).is_ok();
    }
    let Some(tray) = app.tray_by_id("sayknow-tray") else {
        log::info!("place: no tray by id");
        return false;
    };
    let rect = match tray.rect() {
        Ok(Some(r)) => r,
        Ok(None) => {
            log::info!("place: tray.rect() = None");
            return false;
        }
        Err(e) => {
            log::info!("place: tray.rect() failed: {e}");
            return false;
        }
    };
    let Ok(monitors) = win.available_monitors() else {
        return false;
    };
    if monitors.is_empty() {
        return false;
    }

    let logical_rect = |m: &tauri::Monitor| -> Rect {
        let p = m.position().to_logical::<f64>(m.scale_factor());
        let sz = m.size().to_logical::<f64>(m.scale_factor());
        (
            p.x.round() as i32,
            p.y.round() as i32,
            sz.width.round() as u32,
            sz.height.round() as u32,
        )
    };

    // Which display the tray icon is on is not fixed: with "Displays have
    // separate Spaces" — the macOS default — the menu bar follows the active
    // display, so clicking the icon over there must open the popover over
    // there. Assuming the primary display pulled the window back to the
    // built-in screen every time.
    //
    // The rect may arrive logical or physical and we can't tell which, so try
    // each display's own scale factor: the correct pairing is the one whose
    // converted point lands inside that same display.
    let rects: Vec<Rect> = monitors.iter().map(logical_rect).collect();
    // One candidate per display: the tray rect as that display would read it.
    let candidates: Vec<(f64, f64, f64, f64)> = monitors
        .iter()
        .map(|m| {
            let p = rect.position.to_logical::<f64>(m.scale_factor());
            let s = rect.size.to_logical::<f64>(m.scale_factor());
            (p.x, p.y, s.width, s.height)
        })
        .collect();
    let found = monitor_for_tray(&candidates, &rects);
    // A tray rect that sits on no display at all is not a layout we can reason
    // about — it shows up briefly around startup as (0, screen_height), and
    // forcing it onto a display anyway put the window below the bottom edge.
    // Hand those to the fallback, which ends in a visibility check.
    let Some(index) = found else {
        log::info!(
            "place: tray rect {:?} is on no display; falling back",
            rect.position
        );
        return false;
    };
    let monitor = &monitors[index];

    let scale = monitor.scale_factor();
    let tp = rect.position.to_logical::<f64>(scale);
    let ts = rect.size.to_logical::<f64>(scale);
    let mrect = rects[index];

    let (x, y) = apply_fitted_size(
        app,
        &win,
        mrect,
        (
            tp.x.round() as i32,
            tp.y.round() as i32,
            ts.width.round() as u32,
            ts.height.round() as u32,
        ),
    );
    // Multi-monitor placement can only be diagnosed from the numbers the app
    // actually saw; a screenshot of the result doesn't say which display or
    // scale factor it worked from.
    log::info!(
        "place(pt): tray_raw={:?} scale={} tray=({:.0},{:.0},{:.0},{:.0}) \
monitor#{}=({},{},{},{}) -> ({},{})",
        rect.position,
        scale,
        tp.x,
        tp.y,
        ts.width,
        ts.height,
        index,
        mrect.0,
        mrect.1,
        mrect.2,
        mrect.3,
        x,
        y
    );
    if win
        .set_position(tauri::LogicalPosition::new(x as f64, y as f64))
        .is_err()
    {
        return false;
    }
    // Cheap last look: the arithmetic above is clamped to the target display,
    // but a display that disappears between reading the monitor list and
    // moving the window would still strand it.
    ensure_on_screen(&win);
    true
}

fn safe_move_to_tray(app: &AppHandle) {
    // Our own placement is already clamped to the menu bar's display, so it
    // needs no rescue pass.
    if position_under_tray(app) {
        return;
    }
    let state = app.state::<AppState>();
    if !state.tray_positioned.load(Ordering::Relaxed) {
        return;
    }
    let Some(win) = app.get_webview_window("main") else { return };
    // Defense in depth: even if the cache exists, positioner does Option
    // arithmetic that could panic on multi-display edge cases. catch_unwind
    // keeps a crashy positioner from taking the whole app down.
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = win.move_window(Position::TrayCenter);
    }));
    ensure_on_screen(&win);
}

/// A rectangle in logical points: (x, y, width, height).
///
/// Points, not pixels, deliberately. macOS's global coordinate space is in
/// points and `set_outer_position` divides whatever it is given by the scale
/// factor of the display the window is on *right now* — so a physical
/// coordinate computed for a different display arrives divided by the wrong
/// number. With displays of differing density that is the whole bug.
type Rect = (i32, i32, u32, u32);

/// Area of the window that falls inside `monitor`.
fn overlap_area(win: Rect, monitor: Rect) -> i64 {
    let (wx, wy, ww, wh) = win;
    let (mx, my, mw, mh) = monitor;
    let x = (wx + ww as i32).min(mx + mw as i32) - wx.max(mx);
    let y = (wy + wh as i32).min(my + mh as i32) - wy.max(my);
    if x <= 0 || y <= 0 {
        0
    } else {
        x as i64 * y as i64
    }
}

/// True when no single monitor shows enough of the window to be usable.
///
/// The positioner anchors to a tray rect captured at click time. Unplug a
/// display, change the arrangement, or move the menu bar to another screen and
/// that rect can point into space that no longer exists — the window then
/// "opens" somewhere nobody can see it, which reads as the app being broken.
fn is_offscreen(win: Rect, monitors: &[Rect]) -> bool {
    let area = win.2 as i64 * win.3 as i64;
    if area == 0 || monitors.is_empty() {
        return false;
    }
    let best = monitors
        .iter()
        .map(|m| overlap_area(win, *m))
        .max()
        .unwrap_or(0);
    // Two thirds keeps a deliberately half-hidden window alone while still
    // catching one that landed on a detached display.
    best * 3 < area * 2
}

/// True when the popover is up but mostly not on `pointer_display`, the
/// display the user just clicked or typed on.
///
/// Pressing the key or the icon while the popover was open always read as
/// "close it", even when it was open on another screen. On a desk with
/// several displays that hid it from a screen the user was not looking at,
/// showed nothing on the one they were, and took a second press to bring it
/// over. More than half of it elsewhere means it is not where the user is.
fn is_on_other_display(win: Rect, pointer_display: Rect) -> bool {
    let area = win.2 as i64 * win.3 as i64;
    area > 0 && overlap_area(win, pointer_display) * 2 < area
}

/// Top-right of `monitor`, just below the menu bar — where a tray popover
/// belongs when we have to place it ourselves.
fn tray_fallback_origin(win: Rect, monitor: Rect, scale: f64) -> (i32, i32) {
    let margin = (8.0 * scale).round() as i32;
    let menubar = (26.0 * scale).round() as i32;
    let x = monitor.0 + monitor.2 as i32 - win.2 as i32 - margin;
    let y = monitor.1 + menubar;
    (x.max(monitor.0), y)
}

/// The window's frame in logical points, the space `Rect` is defined in.
fn logical_window_rect(win: &tauri::WebviewWindow) -> Option<Rect> {
    // Logical points throughout, for the same reason as the placement above:
    // a pixel coordinate only means something on the display it came from.
    let scale = win.scale_factor().unwrap_or(1.0);
    let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) else {
        return None;
    };
    let pos = pos.to_logical::<f64>(scale);
    let size = size.to_logical::<f64>(scale);
    Some((
        pos.x.round() as i32,
        pos.y.round() as i32,
        size.width.round() as u32,
        size.height.round() as u32,
    ))
}

fn ensure_on_screen(win: &tauri::WebviewWindow) {
    let Some(win_rect) = logical_window_rect(win) else {
        return;
    };
    let Ok(monitors) = win.available_monitors() else {
        return;
    };
    let rects: Vec<Rect> = monitors
        .iter()
        .map(|m| {
            let p = m.position().to_logical::<f64>(m.scale_factor());
            let sz = m.size().to_logical::<f64>(m.scale_factor());
            (
                p.x.round() as i32,
                p.y.round() as i32,
                sz.width.round() as u32,
                sz.height.round() as u32,
            )
        })
        .collect();
    if !is_offscreen(win_rect, &rects) {
        return;
    }
    // Prefer the primary monitor: on macOS that is the one carrying the menu
    // bar, and therefore the tray icon the user just clicked.
    let Some(rect) = rects.first().copied() else {
        return;
    };
    // Prefer the display carrying the menu bar when we can identify it.
    let rect = win
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| {
            let p = m.position().to_logical::<f64>(m.scale_factor());
            let sz = m.size().to_logical::<f64>(m.scale_factor());
            (
                p.x.round() as i32,
                p.y.round() as i32,
                sz.width.round() as u32,
                sz.height.round() as u32,
            )
        })
        .unwrap_or(rect);
    let (x, y) = tray_fallback_origin(win_rect, rect, 1.0);
    let _ = win.set_position(tauri::LogicalPosition::new(x as f64, y as f64));
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

const KEYRING_SERVICE: &str = "com.sayknow.app";
const KEYRING_USER: &str = "openrouter_api_key";

/// Providers the app can sign into through its own browser OAuth flow. Kept
/// in sync with `OAUTH_PROVIDERS` in `src/lib/oauth/registry.ts`; the test
/// below fails if the two drift.
const OAUTH_PROVIDER_ACCOUNTS: &[&str] = &[
    "anthropic",
    "openai-codex",
    "google-gemini-cli",
    "xai",
    "cursor",
];

fn entry() -> Result<Entry, String> {
    Entry::new(KEYRING_SERVICE, KEYRING_USER).map_err(|e| e.to_string())
}

/// Secondary credentials live under their own Keychain account in the same
/// service. Named accounts rather than one blob so signing out of one
/// provider can't take the other's key with it.
fn named_entry(account: &str) -> Result<Entry, String> {
    // The account name reaches the Keychain, so it is never taken straight
    // from the frontend. `oauth_*` covers the browser-login providers, whose
    // suffixes are checked against the registry rather than accepted as any
    // free-form string.
    // `*_api_key` are the key-based providers that keep their own key
    // (src/lib/openrouter.ts PROVIDER_PRESETS.keyAccount).
    let allowed = matches!(account, "deepl_api_key" | "nvidia_api_key" | "zai_api_key")
        || account
            .strip_prefix("oauth_")
            .is_some_and(|provider| OAUTH_PROVIDER_ACCOUNTS.contains(&provider));
    if !allowed {
        return Err(format!("unknown credential: {account}"));
    }
    Entry::new(KEYRING_SERVICE, account).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn get_secret(account: String) -> Result<Option<String>, String> {
    match named_entry(&account)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command(async)]
fn set_secret(account: String, key: String) -> Result<(), String> {
    named_entry(&account)?
        .set_password(&key)
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn delete_secret(account: String) -> Result<(), String> {
    match named_entry(&account)?.delete_credential() {
        Ok(_) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command(async)]
fn get_api_key() -> Result<Option<String>, String> {
    match entry()?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command(async)]
fn set_api_key(key: String) -> Result<(), String> {
    entry()?.set_password(&key).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn delete_api_key() -> Result<(), String> {
    match entry()?.delete_credential() {
        Ok(_) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn send_chat_notification(app: &AppHandle, title: &str) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .show()
        .map_err(|_| "notification failed".to_string())
}

#[tauri::command]
fn chat_request_notification_permission(app: AppHandle) -> Result<bool, String> {
    use tauri_plugin_notification::NotificationExt;
    // Desktop plugin 2.4 always returns Granted; this is not proof of OS delivery.
    app.notification()
        .request_permission()
        .map(|state| matches!(state, tauri::plugin::PermissionState::Granted))
        .map_err(|_| "notification permission unavailable".into())
}

#[tauri::command]
async fn chat_notify_message(
    app: AppHandle,
    message_id: String,
    title: String,
) -> Result<&'static str, String> {
    if title.trim().is_empty() || title.chars().count() > 80 || title.chars().any(char::is_control) {
        return Err("invalid notification title".into());
    }
    if !chat_schedule::record_notification(&app, &message_id)? {
        return Ok("deduped");
    }
    match send_chat_notification(&app, &title) {
        Ok(()) => Ok("shown"),
        Err(_) => {
            log::warn!("chat schedule: notify(error)");
            Ok("error")
        }
    }
}

#[tauri::command]
fn hide_window(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        win.hide().map_err(|e| e.to_string())?;
        app.state::<AppState>()
            .popover_open
            .store(false, Ordering::Relaxed);
        let _ = app.emit("sayknow:hidden", ());
    }
    Ok(())
}

#[tauri::command]
async fn is_main_window_visible(app: AppHandle) -> Result<bool, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let owner = app.clone();
    app.run_on_main_thread(move || {
        let visible = owner.get_webview_window("main").is_some_and(|win| {
            popover_is_showing(&owner, &win) && popover_is_on_screen(&win)
        });
        let _ = send.send(visible);
    })
    .map_err(|error| error.to_string())?;
    receive.await.map_err(|error| error.to_string())
}

#[tauri::command]
fn set_pinned(app: AppHandle, pinned: bool) {
    app.state::<AppState>()
        .pinned
        .store(pinned, Ordering::Relaxed);
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_always_on_top(pinned);
    }
}

#[tauri::command]
fn resize_main_window(
    app: AppHandle,
    width: f64,
    height: f64,
    resizable: bool,
) -> Result<(), String> {
    *app.state::<AppState>().wanted_size.lock().unwrap() = (width, height);
    app.state::<AppState>().resizable.store(resizable, Ordering::Relaxed);
    if let Some(win) = app.get_webview_window("main") {
        set_popover_size(&win, (width, height), resizable).map_err(|e| e.to_string())?;
        refresh_window_shadow(&win);
    }
    // Re-anchor under the tray after resize so a smaller window doesn't end
    // up half-offscreen.
    safe_move_to_tray(&app);
    Ok(())
}

/// Swap the popover's backing between the blurred window material and macOS's
/// own Liquid Glass, for the "clear" look. Before macOS 26 there is no such
/// glass and the material stays.
#[tauri::command]
fn set_window_glass(app: AppHandle, clear: bool) {
    #[cfg(target_os = "macos")]
    if let Some(win) = app.get_webview_window("main") {
        set_liquid_glass(&win, clear);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, clear);
}

#[cfg(target_os = "macos")]
fn set_liquid_glass(win: &tauri::WebviewWindow, on: bool) {
    use objc2::runtime::{AnyClass, NSObjectProtocol};
    use objc2::{MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{
        NSAutoresizingMaskOptions, NSGlassEffectView, NSWindow, NSWindowOrderingMode,
    };

    let (Some(mtm), Ok(ptr)) = (MainThreadMarker::new(), win.ns_window()) else {
        return;
    };
    let (Some(glass_class), Some(material_class)) = (
        AnyClass::get(c"NSGlassEffectView"),
        AnyClass::get(c"NSVisualEffectView"),
    ) else {
        return;
    };
    if ptr.is_null() {
        return;
    }
    let window = unsafe { &*(ptr as *const NSWindow) };
    let Some(content) = window.contentView() else {
        return;
    };
    let mut has_glass = false;
    for view in content.subviews().iter() {
        if view.isKindOfClass(glass_class) {
            has_glass = true;
            view.setHidden(!on);
        } else if view.isKindOfClass(material_class) {
            view.setHidden(on);
        }
    }
    if on && !has_glass {
        let glass = NSGlassEffectView::initWithFrame(NSGlassEffectView::alloc(mtm), content.bounds());
        // The card's own radius, as windowEffects gives the material.
        glass.setCornerRadius(16.0);
        glass.setAutoresizingMask(
            NSAutoresizingMaskOptions::ViewWidthSizable
                | NSAutoresizingMaskOptions::ViewHeightSizable,
        );
        content.addSubview_positioned_relativeTo(&glass, NSWindowOrderingMode::Below, None);
    }
    refresh_window_shadow(win);
}

/// Update the tray icon's hover tooltip. Same rationale as the quit label:
/// the builder can only bake in a locale-neutral default, so React pushes
/// the resolved i18n string once the WebView is up.
#[tauri::command]
fn set_tray_tooltip(app: AppHandle, tooltip: String) -> Result<(), String> {
    let tray = app
        .tray_by_id("sayknow-tray")
        .ok_or_else(|| "tray not found".to_string())?;
    tray.set_tooltip(Some(&tooltip)).map_err(|e| e.to_string())
}

/// Localize the tray's right-click quit item. The builder can only bake in a
/// locale-neutral default, so React pushes the resolved i18n string once the
/// WebView is up, same as the tooltip.
///
/// macOS builds the menu per click from TRAY_QUIT_LABEL; the other platforms
/// keep a real attached menu, and tauri's TrayIcon only exposes `set_menu`, so
/// there the one-item menu is rebuilt with the new title. The quit id stays the
/// same, so the handler the builder registered keeps matching it.
#[tauri::command]
fn set_tray_quit_label(app: AppHandle, label: String) -> Result<(), String> {
    if label.trim().is_empty() {
        return Err("quit label must not be empty".into());
    }
    #[cfg(target_os = "macos")]
    {
        let _ = &app;
        let mut current = TRAY_QUIT_LABEL
            .lock()
            .map_err(|_| "tray quit label lock poisoned".to_string())?;
        *current = label;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let mut current = TRAY_QUIT_LABEL
            .lock()
            .map_err(|_| "tray quit label lock poisoned".to_string())?;
        *current = label;
        drop(current);
        refresh_tray_menu(&app);
        Ok(())
    }
}

#[tauri::command]
fn set_tray_remote_disconnect_label(app: AppHandle, label: String) -> Result<(), String> {
    if label.trim().is_empty() {
        return Err("remote disconnect label must not be empty".into());
    }
    let mut current = TRAY_REMOTE_DISCONNECT_LABEL
        .lock()
        .map_err(|_| "tray remote disconnect label lock poisoned".to_string())?;
    *current = label;
    drop(current);
    refresh_tray_menu(&app);
    Ok(())
}

/// Rebuild the attached tray menu on non-macOS platforms so the remote
/// disconnect item appears only while a remote session is active (§3.2.5).
/// No-op on macOS, where `strip_tray_click_overlay` builds the menu per click.
pub(crate) fn refresh_tray_menu(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(tray) = app.tray_by_id("sayknow-tray") {
            let remote_active = crate::remote::session_active(app);
            if let Ok(menu) = build_tray_quit_menu(app, &tray_quit_label(), remote_active) {
                let _ = tray.set_menu(Some(menu));
            }
        }
    }
}

/// Ordered menu-item ids for the non-macOS tray menu (unit-tested).
#[cfg_attr(not(test), allow(dead_code))]
fn tray_menu_item_ids(remote_active: bool) -> Vec<&'static str> {
    if remote_active {
        vec![TRAY_REMOTE_DISCONNECT_ID, TRAY_QUIT_ID]
    } else {
        vec![TRAY_QUIT_ID]
    }
}

/// The tray right-click menu on non-macOS platforms (Quit, plus Disconnect
/// remote session while a remote session is active).
///
/// Compiled on every platform even though only the others call it: a macOS
/// build is the one that gets run here, so type-checking the menu API on it is
/// what keeps the Windows build from breaking in CI instead.
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn build_tray_quit_menu(
    app: &AppHandle,
    label: &str,
    remote_active: bool,
) -> Result<Menu<tauri::Wry>, String> {
    let quit = MenuItem::with_id(app, TRAY_QUIT_ID, label, true, None::<&str>)
        .map_err(|e| e.to_string())?;
    if remote_active {
        let disconnect = MenuItem::with_id(
            app,
            TRAY_REMOTE_DISCONNECT_ID,
            tray_remote_disconnect_label(),
            true,
            None::<&str>,
        )
        .map_err(|e| e.to_string())?;
        Menu::with_items(app, &[&disconnect, &quit]).map_err(|e| e.to_string())
    } else {
        Menu::with_items(app, &[&quit]).map_err(|e| e.to_string())
    }
}

#[tauri::command]
fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    // Only allow http(s) URLs — no file://, no scheme injection.
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("only http(s) URLs are allowed".into())
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

pub(crate) struct ModalDialogGuard(AppHandle);

impl Drop for ModalDialogGuard {
    fn drop(&mut self) {
        self.0
            .state::<AppState>()
            .dialog_open
            .store(false, Ordering::Relaxed);
        restore_popover(&self.0);
    }
}

/// Holds `dialog_open` while a native OS file/folder panel is modal so an
/// unpinned popover does not auto-hide behind it, then restores the popover.
pub(crate) fn begin_modal_dialog(app: &AppHandle) -> ModalDialogGuard {
    app.state::<AppState>()
        .dialog_open
        .store(true, Ordering::Relaxed);
    ModalDialogGuard(app.clone())
}

/// Native folder picker for choosing the coding agent's workspace directory.
/// Holds `dialog_open` while modal so an unpinned popover does not auto-hide
/// behind the OS panel, then restores the popover once a folder is chosen.
#[tauri::command]
async fn pick_folder(
    app: AppHandle,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    let _guard = begin_modal_dialog(&app);

    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            use objc2::MainThreadMarker;
            use objc2_app_kit::{NSApplication, NSModalResponseOK, NSOpenPanel};
            use objc2_foundation::{NSString, NSURL};

            let picked = MainThreadMarker::new().and_then(|mtm| {
                let ns_app = NSApplication::sharedApplication(mtm);
                #[allow(deprecated)]
                ns_app.activateIgnoringOtherApps(true);
                let panel = NSOpenPanel::openPanel(mtm);
                panel.setCanChooseFiles(false);
                panel.setCanChooseDirectories(true);
                panel.setAllowsMultipleSelection(false);
                panel.setCanCreateDirectories(true);
                if let Some(dir) = default_path
                    .as_deref()
                    .filter(|d| !d.trim().is_empty() && std::path::Path::new(d).is_dir())
                {
                    let url = NSURL::fileURLWithPath(&NSString::from_str(dir));
                    panel.setDirectoryURL(Some(&url));
                }
                if panel.runModal() == NSModalResponseOK {
                    panel.URL().and_then(|url| url.path()).map(|p| p.to_string())
                } else {
                    None
                }
            });
            let _ = tx.send(picked);
        })
        .map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())
    }

    #[cfg(target_os = "windows")]
    {
        let mut cmd = tokio::process::Command::new("powershell");
        let script = r#"
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.ShowNewFolderButton = $true
if ($env:SAYKNOW_DEFAULT_DIR -and (Test-Path $env:SAYKNOW_DEFAULT_DIR)) {
  $dlg.SelectedPath = $env:SAYKNOW_DEFAULT_DIR
}
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write($dlg.SelectedPath)
}
"#;
        cmd.args(["-NoProfile", "-STA", "-Command", script])
            .creation_flags(0x0800_0000);
        if let Some(dir) = default_path.filter(|d| !d.trim().is_empty()) {
            cmd.env("SAYKNOW_DEFAULT_DIR", dir);
        }
        let out = cmd.output().await.map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        Ok(if text.is_empty() { None } else { Some(text) })
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = default_path;
        Ok(None)
    }
}

/// Relaunch ourselves. macOS hands an Accessibility grant to a *new* process:
/// an app that was untrusted at launch keeps failing the check until it
/// restarts, which is exactly the "I allowed it and it still asks" loop.
#[tauri::command]
fn relaunch_app(app: AppHandle) {
    app.restart();
}

/// Quit from the app's own UI.
///
/// The tray's right-click menu quits too, but a left click opens the popover,
/// so this stays wired to the About panel's quit button: it is the way out for
/// anyone who is already looking at the app.
#[tauri::command]
fn quit_app(app: AppHandle) {
    log::info!("quit: requested from the app UI");
    app.exit(0);
}

#[tauri::command]
fn open_settings(app: AppHandle, section: Option<String>) -> Result<(), String> {
    // The section lands in a URL, so only a plain identifier is accepted.
    let section = section.filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric()));
    if let Some(existing) = app.get_webview_window("settings") {
        let _ = existing.show();
        let _ = existing.set_focus();
        let _ = existing.unminimize();
        if let Some(section) = section {
            let _ = app.emit_to("settings", "settings:section", section);
        }
        return Ok(())
    }
    let url = match section {
        Some(section) => format!("index.html?window=settings&section={section}"),
        None => "index.html?window=settings".to_string(),
    };
    let settings = WebviewWindowBuilder::new(
        &app,
        "settings",
        WebviewUrl::App(url.into()),
    )
    .title("SayKnow Kit")
    .inner_size(820.0, 580.0)
    .min_inner_size(720.0, 500.0)
    .resizable(true)
    // Glass, like the popover: the window server blurs what is behind the
    // window and the page tints it. Transparency is what lets it through.
    .transparent(true)
    .effects(
        tauri::window::EffectsBuilder::new()
            .effect(tauri::window::Effect::UnderWindowBackground)
            .state(tauri::window::EffectState::FollowsWindowActiveState)
            .build(),
    )
    .build()
    .map_err(|e| e.to_string())?;
    bring_settings_to_active_space(&settings);
    Ok(())
}

/// Whether the popover is up, from what we did rather than what AppKit
/// reports.
///
/// `is_focused()` is not usable here: this is a borderless window in an
/// Accessory app, so it frequently never becomes key and the query stays
/// false forever — every tray click then took the "show" branch and the
/// popover could not be toggled shut. `is_visible()` alone is not enough
/// either, because macOS 27 keeps reporting true for a window it has
/// occluded. So track the state we set ourselves, and require the window
/// to still be visible.
fn popover_is_showing(app: &AppHandle, win: &tauri::WebviewWindow) -> bool {
    app.state::<AppState>().popover_open.load(Ordering::Relaxed)
        && win.is_visible().unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn popover_is_on_screen(win: &tauri::WebviewWindow) -> bool {
    use objc2_app_kit::{NSWindow, NSWindowOcclusionState};
    let Ok(ptr) = win.ns_window() else { return false };
    if ptr.is_null() { return false; }
    // The visibility command dispatches here on the main thread; Tauri owns
    // the native window for the lifetime of this borrowed WebviewWindow.
    unsafe { (&*(ptr as *const NSWindow)).occlusionState().contains(NSWindowOcclusionState::Visible) }
}

#[cfg(not(target_os = "macos"))]
fn popover_is_on_screen(_win: &tauri::WebviewWindow) -> bool { true }

#[cfg(target_os = "macos")]
thread_local! {
    static VISIBILITY_OBSERVER: std::cell::RefCell<Option<objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2::runtime::NSObjectProtocol>>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(target_os = "macos")]
fn remove_visibility_observer() {
    VISIBILITY_OBSERVER.with(|slot| {
        if let Some(observer) = slot.borrow_mut().take() {
            // The retained observer was returned by this same notification center.
            unsafe { objc2_foundation::NSNotificationCenter::defaultCenter().removeObserver(observer.as_ref()); }
        }
    });
}

#[cfg(target_os = "macos")]
fn observe_popover_visibility(app: &AppHandle, win: &tauri::WebviewWindow) {
    use block2::RcBlock;
    use objc2_app_kit::{NSWindow, NSWindowDidChangeOcclusionStateNotification};
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSOperationQueue};
    use std::ptr::NonNull;
    let Ok(ptr) = win.ns_window() else { return };
    if ptr.is_null() { return; }
    let owner = app.clone();
    let handler = RcBlock::new(move |_: NonNull<NSNotification>| {
        let _ = owner.emit("sayknow:visibility-change", ());
    });
    // Register once on the UI thread and remove at exit. Unlike leaking a
    // callback, this releases its AppHandle and observer token when the app quits.
    unsafe {
        let window = &*(ptr as *const NSWindow);
        let observer = NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(NSWindowDidChangeOcclusionStateNotification),
            Some(window),
            Some(&NSOperationQueue::mainQueue()),
            &handler,
        );
        remove_visibility_observer();
        VISIBILITY_OBSERVER.with(|slot| *slot.borrow_mut() = Some(observer));
    }
}

#[cfg(not(target_os = "macos"))]
fn observe_popover_visibility(_app: &AppHandle, _win: &tauri::WebviewWindow) {}

/// Put the clear background back and force one repaint.
///
/// Clicking the wallpaper to reveal the desktop (and Stage Manager) has
/// WindowServer hide and restore this window behind our back. It comes back
/// opaque — a black rectangle with a hard black edge — and WKWebView does
/// not composite into it again on its own, so the popover reads as a dead
/// black box. Re-applying the clear background fixes the edge; the one-pixel
/// resize is what actually makes the webview redraw.
#[cfg(target_os = "macos")]
fn reassert_window_transparency(win: &tauri::WebviewWindow) {
    use objc2_app_kit::{NSColor, NSWindow};

    let Ok(ptr) = win.ns_window() else {
        return;
    };
    if ptr.is_null() {
        return;
    }
    unsafe {
        let window = &*(ptr as *const NSWindow);
        window.setOpaque(false);
        window.setBackgroundColor(Some(&NSColor::clearColor()));
        round_window_content(window);
        // The shadow is cached against the old opaque shape; without this the
        // black outline survives the background change.
        window.invalidateShadow();
        if let Some(view) = window.contentView() {
            view.setNeedsDisplay(true);
        }
        window.displayIfNeeded();
    }
    // Layer-backed WKWebView ignores setNeedsDisplay when its surface is
    // stale. A size change is the one thing that reliably re-composites it.
    if let Ok(size) = win.outer_size() {
        let nudged = tauri::PhysicalSize::new(size.width, size.height.saturating_add(1));
        if win.set_size(nudged).is_ok() {
            let _ = win.set_size(size);
        }
    }
}

/// Corner radius of the popover card, matching `rounded-xl` on the React root.
#[cfg(target_os = "macos")]
const POPOVER_CORNER_RADIUS: f64 = 12.0;

/// Clip the window's content layer to the popover's rounded shape.
///
/// The webview draws a rounded card, but the NSWindow underneath is a plain
/// rectangle, and macOS computes the drop shadow from the window's opaque
/// region — so the shadow had four square corners poking out from under the
/// rounded card as a hard black edge. Masking the content layer makes the
/// window's alpha match what is drawn, and the shadow follows.
#[cfg(target_os = "macos")]
unsafe fn round_window_content(window: &objc2_app_kit::NSWindow) {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;

    let Some(view) = window.contentView() else {
        return;
    };
    view.setWantsLayer(true);
    let layer: *mut AnyObject = msg_send![&*view, layer];
    if layer.is_null() {
        return;
    }
    let _: () = msg_send![layer, setCornerRadius: POPOVER_CORNER_RADIUS];
    let _: () = msg_send![layer, setMasksToBounds: true];
}

/// Re-derive the shadow after any size change. `resize_main_window` and the
/// compact-mode toggle both change the window's shape, and a shadow computed
/// for the old rectangle shows as a black line along the old edge.
#[cfg(target_os = "macos")]
fn refresh_window_shadow(win: &tauri::WebviewWindow) {
    use objc2_app_kit::NSWindow;
    let Ok(ptr) = win.ns_window() else {
        return;
    };
    if ptr.is_null() {
        return;
    }
    unsafe {
        let window = &*(ptr as *const NSWindow);
        round_window_content(window);
        window.invalidateShadow();
    }
}

#[cfg(not(target_os = "macos"))]
fn refresh_window_shadow(_win: &tauri::WebviewWindow) {}

/// Whether the user is dragging an edge, as opposed to a resize of our own
/// (compact mode, fitting a small display), which must not be remembered.
#[cfg(target_os = "macos")]
fn is_user_resizing(win: &tauri::WebviewWindow) -> bool {
    use objc2_app_kit::NSWindow;
    match win.ns_window() {
        Ok(ptr) if !ptr.is_null() => unsafe { (*(ptr as *const NSWindow)).inLiveResize() },
        _ => false,
    }
}

// ponytail: off macOS a drag is not told apart, so it lasts until the popover
// is placed again; hook WM_ENTERSIZEMOVE if Windows should remember it.
#[cfg(not(target_os = "macos"))]
fn is_user_resizing(_win: &tauri::WebviewWindow) -> bool {
    false
}

#[cfg(not(target_os = "macos"))]
fn reassert_window_transparency(_win: &tauri::WebviewWindow) {}

#[cfg(target_os = "macos")]
fn raise_popover(win: &tauri::WebviewWindow) {
    use objc2_app_kit::{NSApplication, NSWindow};
    use objc2_foundation::MainThreadMarker;

    let _ = win.unminimize();
    let _ = win.show();

    // An Accessory (LSUIElement) app is never "active", and a window of an
    // inactive app cannot become key. Tauri's set_focus alone therefore left
    // the popover unfocused, WindowServer marked it occluded, and WKWebView
    // suspends rendering while occluded — which is the black box. Activating
    // the app first is what makes the window real.
    if let Some(mtm) = MainThreadMarker::new() {
        let app = NSApplication::sharedApplication(mtm);
        #[allow(deprecated)]
        app.activateIgnoringOtherApps(true);
        if let Ok(ptr) = win.ns_window() {
            if !ptr.is_null() {
                unsafe {
                    let window = &*(ptr as *const NSWindow);
                    window.makeKeyAndOrderFront(None);
                    window.orderFrontRegardless();
                }
            }
        }
    }
    let _ = win.set_focus();
    reassert_window_transparency(win);
}

#[cfg(not(target_os = "macos"))]
fn raise_popover(win: &tauri::WebviewWindow) {
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
}

/// Collection behavior for the popover: on every Space, full-screen ones too.
///
/// A window belongs to the Space it was last shown on, and macOS's default
/// "switch to a Space with open windows for the application" answers raising
/// it from any other Space by sliding the user's display over to that one.
/// With many desktops that read as the popover opening somewhere else and
/// dragging the screen after it. A menu bar popover belongs where the menu bar
/// is — on every Space, a full-screen app's included, or showing it switches
/// away from that app. AppKit allows one member of each of these groups and
/// raises on a conflict, so the rivals are cleared rather than set beside.
#[cfg(target_os = "macos")]
fn popover_collection_behavior(
    current: objc2_app_kit::NSWindowCollectionBehavior,
) -> objc2_app_kit::NSWindowCollectionBehavior {
    use objc2_app_kit::NSWindowCollectionBehavior as B;
    let rivals = B::MoveToActiveSpace.0 | B::FullScreenPrimary.0 | B::FullScreenNone.0;
    B((current.0 & !rivals) | B::CanJoinAllSpaces.0 | B::FullScreenAuxiliary.0)
}

/// Collection behavior for the settings window: it comes to the user's Space.
///
/// Settings is an ordinary window the user may leave open, so it is not put
/// on every Space. But opening it from the popover on one desktop while it sat
/// on another switched the display over to it; moving to the active Space
/// brings it to the user instead.
#[cfg(target_os = "macos")]
fn settings_collection_behavior(
    current: objc2_app_kit::NSWindowCollectionBehavior,
) -> objc2_app_kit::NSWindowCollectionBehavior {
    use objc2_app_kit::NSWindowCollectionBehavior as B;
    B((current.0 & !B::CanJoinAllSpaces.0) | B::MoveToActiveSpace.0)
}

/// Rewrite a window's collection behavior on the main thread, where AppKit
/// requires it, and log the before/after: which Spaces a window follows is
/// otherwise invisible from outside the process.
#[cfg(target_os = "macos")]
fn apply_collection_behavior(
    win: &tauri::WebviewWindow,
    adjust: fn(objc2_app_kit::NSWindowCollectionBehavior) -> objc2_app_kit::NSWindowCollectionBehavior,
) {
    let target = win.clone();
    let _ = win.run_on_main_thread(move || {
        use objc2_app_kit::NSWindow;
        let Ok(ptr) = target.ns_window() else {
            return;
        };
        if ptr.is_null() {
            return;
        }
        let window = unsafe { &*(ptr as *const NSWindow) };
        let before = window.collectionBehavior();
        let after = adjust(before);
        window.setCollectionBehavior(after);
        log::info!(
            "window {}: collectionBehavior {:#x} -> {:#x}",
            target.label(),
            before.0,
            after.0
        );
    });
}

#[cfg(target_os = "macos")]
fn keep_popover_on_every_space(win: &tauri::WebviewWindow) {
    apply_collection_behavior(win, popover_collection_behavior);
}

#[cfg(not(target_os = "macos"))]
fn keep_popover_on_every_space(_win: &tauri::WebviewWindow) {}

#[cfg(target_os = "macos")]
pub(crate) fn bring_settings_to_active_space(win: &tauri::WebviewWindow) {
    apply_collection_behavior(win, settings_collection_behavior);
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn bring_settings_to_active_space(_win: &tauri::WebviewWindow) {}

fn should_hide_after_blur(pinned: bool, focused: bool, observed_show: i64, latest_show: i64) -> bool {
    !pinned && !focused && observed_show == latest_show
}

/// Where the pointer is: an anchor under its display's menu bar, and that
/// display's frame, both in the top-left logical points `Rect` uses. AppKit
/// screen frames and mouseLocation share global points (Y upwards).
#[cfg(target_os = "macos")]
fn pointer_anchor() -> Option<(Rect, Rect)> {
    use objc2_app_kit::{NSEvent, NSScreen};
    use objc2_foundation::MainThreadMarker;
    let mtm = MainThreadMarker::new()?;
    let screens = NSScreen::screens(mtm);
    let primary = screens.iter().next()?;
    let desktop_top = primary.frame().origin.y + primary.frame().size.height;
    let mouse = NSEvent::mouseLocation();
    screens.iter().find_map(|screen| {
        let frame = screen.frame();
        if mouse.x < frame.origin.x || mouse.x >= frame.origin.x + frame.size.width
            || mouse.y < frame.origin.y || mouse.y >= frame.origin.y + frame.size.height {
            return None;
        }
        let visible = screen.visibleFrame();
        let top = desktop_top - frame.origin.y - frame.size.height;
        let menu_bottom = desktop_top - visible.origin.y - visible.size.height;
        let monitor = (frame.origin.x.round() as i32, top.round() as i32,
            frame.size.width.round() as u32, frame.size.height.round() as u32);
        Some(((mouse.x.round() as i32, menu_bottom.round() as i32, 0, 0), monitor))
    })
}

/// The icon's centre when the pointer is on it, else the pointer.
///
/// Anchoring to the raw pointer shifted the popover by however far into the
/// 34-point icon the click landed — up to ~36 points between two clicks. The
/// pointer stays the fallback because, with a menu bar on every display, the
/// tray may report the icon on a display other than the one clicked.
fn snap_anchor_x(pointer_x: i32, tray: (f64, f64, f64, f64), monitor: Rect) -> i32 {
    let (tx, ty, tw, th) = tray;
    let (_, my, _, mh) = monitor;
    let centre_y = ty + th / 2.0;
    let on_this_display = centre_y >= my as f64 && centre_y < (my + mh as i32) as f64;
    let under_pointer = (pointer_x as f64) >= tx - 4.0 && (pointer_x as f64) <= tx + tw + 4.0;
    if on_this_display && under_pointer {
        (tx + tw / 2.0).round() as i32
    } else {
        pointer_x
    }
}

/// Capture the pointer before activation can change the active screen.
#[cfg(target_os = "macos")]
fn capture_popover_anchor(app: &AppHandle) {
    let anchor = pointer_anchor().map(|(mut anchor, monitor)| {
        if let Some(tray) = tray_rect_on(app, monitor) {
            let snapped = snap_anchor_x(anchor.0, tray, monitor);
            log::info!("anchor: pointer_x={} tray={tray:?} -> x={snapped}", anchor.0);
            anchor.0 = snapped;
        }
        (anchor, monitor)
    });
    *app.state::<AppState>().popover_anchor.lock().unwrap() = anchor;
}

/// The tray icon's rect in logical points, read with the scale of `monitor`
/// (the clicked display, in logical points).
#[cfg(target_os = "macos")]
fn tray_rect_on(app: &AppHandle, monitor: Rect) -> Option<(f64, f64, f64, f64)> {
    let rect = app.tray_by_id("sayknow-tray")?.rect().ok()??;
    let win = app.get_webview_window("main")?;
    let scale = win.available_monitors().ok()?.iter().find_map(|m| {
        let p = m.position().to_logical::<f64>(m.scale_factor());
        (p.x.round() as i32 == monitor.0 && p.y.round() as i32 == monitor.1)
            .then(|| m.scale_factor())
    })?;
    let p = rect.position.to_logical::<f64>(scale);
    let s = rect.size.to_logical::<f64>(scale);
    Some((p.x, p.y, s.width, s.height))
}

/// Whether the popover is on a display other than the one under the pointer.
#[cfg(target_os = "macos")]
fn popover_on_other_display(win: &tauri::WebviewWindow) -> bool {
    let (Some((_, display)), Some(rect)) = (pointer_anchor(), logical_window_rect(win)) else {
        return false;
    };
    is_on_other_display(rect, display)
}

#[cfg(not(target_os = "macos"))]
fn popover_on_other_display(_win: &tauri::WebviewWindow) -> bool {
    false
}

fn toggle_window(app: &AppHandle, source: &str) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let state = app.state::<AppState>();
    let showing = popover_is_showing(app, &win);
    // Up on another display is not up for this press: it is brought here.
    let elsewhere = showing && popover_on_other_display(&win);
    log::info!("toggle_window source={source} showing={showing} elsewhere={elsewhere}");
    if showing && !elsewhere {
        if win.hide().is_ok() {
            state.popover_open.store(false, Ordering::Relaxed);
            let _ = app.emit("sayknow:hidden", ());
        }
        return;
    }
    #[cfg(target_os = "macos")]
    capture_popover_anchor(app);
    safe_move_to_tray(app);
    state.shown_at.store(now_ms(), Ordering::Relaxed);
    raise_popover(&win);
    // Activating the app can pull the window back to the display it was last
    // on, which lands the popover on the built-in even though the icon was
    // clicked on an external menu bar. Place it again now that the window is
    // up, so the tray we actually clicked wins.
    safe_move_to_tray(app);
    state.popover_open.store(true, Ordering::Relaxed);
    // JS listens for this — it re-runs the reveal animation and auto-fills
    // the clipboard on shortcut open. It is also the only reliable "you are
    // visible now" signal the webview gets, because this window does not
    // always become key.
    let _ = app.emit("sayknow:open", source);
}

/// Put the popover back after something outside the app took focus and the
/// blur handler hid it — Control Center, for the built-in backlight.
///
/// A bare `show()` left the window wherever AppKit had it, which after the
/// hide is not under the tray, and never told the webview it was visible
/// again. This repeats the toggle's placement with the anchor captured when
/// the popover was opened: the pointer now sits on the slider, not the icon,
/// so it is deliberately not captured again.
pub(crate) fn restore_popover(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(win) = handle.get_webview_window("main") else {
            return;
        };
        let state = handle.state::<AppState>();
        // Still up (pinned, or the blur had not fired): leave it where it is.
        if state.popover_open.load(Ordering::Relaxed) {
            raise_popover(&win);
            return;
        }
        // A blur still waiting to hide the old opening must not hide this one.
        state.shown_at.store(now_ms(), Ordering::Relaxed);
        safe_move_to_tray(&handle);
        raise_popover(&win);
        safe_move_to_tray(&handle);
        state.popover_open.store(true, Ordering::Relaxed);
        let _ = handle.emit("sayknow:open", "restore");
    });
}

/// A panel shortcut shows the popover already on its panel. When the popover
/// is up on the user's display, the webview decides: the same panel again
/// hides it, another panel switches to it. Up on another display, it is
/// brought over on the shortcut's panel instead.
fn dispatch_global_shortcut(app: &AppHandle, id: &str) {
    let Some(target) = global_shortcuts::target(id) else {
        toggle_window(app, "shortcut");
        return;
    };
    let showing_here = app
        .get_webview_window("main")
        .is_some_and(|win| popover_is_showing(app, &win) && !popover_on_other_display(&win));
    if showing_here {
        let _ = app.emit("sayknow:shortcut", target);
    } else {
        toggle_window(app, &format!("shortcut:{target}"));
    }
}

/// When the status-item button last ran its own left-click action, in
/// milliseconds since the epoch.
///
/// AppKit has been seen delivering a secondary-button event to the app right
/// after a plain left click on the menu-bar button, which pops the quit menu
/// on top of the popover the same click just opened.
static TRAY_LEFT_CLICK_AT_MS: AtomicI64 = AtomicI64::new(0);

/// Label for the tray's quit item. The right-click menu is rebuilt on every
/// click, so React can push the resolved i18n string at any time and the next
/// click picks it up. Empty means "use the locale-neutral default".
static TRAY_QUIT_LABEL: Mutex<String> = Mutex::new(String::new());

/// The tray quit label React has not localized yet.
const TRAY_QUIT_LABEL_DEFAULT: &str = "Quit SayKnow Kit";

/// Localized label for the tray's remote-disconnect item (shown only while a
/// remote session is active).
static TRAY_REMOTE_DISCONNECT_LABEL: Mutex<String> = Mutex::new(String::new());
const TRAY_REMOTE_DISCONNECT_LABEL_DEFAULT: &str = "Disconnect remote session";

/// Menu-item ids on the platforms where the tray menu is a real attached menu
/// (everything except macOS).
const TRAY_QUIT_ID: &str = "sayknow-tray-quit";
const TRAY_REMOTE_DISCONNECT_ID: &str = "sayknow-tray-remote-disconnect";

/// The resolved quit label, falling back to the baked-in default.
fn tray_quit_label() -> String {
    match TRAY_QUIT_LABEL.lock() {
        Ok(label) if !label.trim().is_empty() => label.clone(),
        _ => TRAY_QUIT_LABEL_DEFAULT.to_string(),
    }
}

fn tray_remote_disconnect_label() -> String {
    match TRAY_REMOTE_DISCONNECT_LABEL.lock() {
        Ok(label) if !label.trim().is_empty() => label.clone(),
        _ => TRAY_REMOTE_DISCONNECT_LABEL_DEFAULT.to_string(),
    }
}

/// Milliseconds since the epoch, for the echo window above.
fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// A secondary event this soon after a left click is the echo of that same
/// click, not a new one. Two deliberate clicks are never this close.
const TRAY_SECONDARY_ECHO_MS: i64 = 400;

/// Whether a secondary-button event should pop the quit menu.
///
/// Left click opens the popover, right click pops the quit menu — but only
/// when the event is really ours: on our button, and not the echo AppKit
/// delivers right after the left click whose action already ran, which would
/// throw a menu over the popover that click just opened.
///
/// Split out so the rule is testable without AppKit: the live handler only
/// gathers the facts and calls this.
fn should_show_quit_menu(inside_button: bool, ms_since_left_click: i64) -> bool {
    if !inside_button {
        return false;
    }
    ms_since_left_click > TRAY_SECONDARY_ECHO_MS
}


/// macOS 27 status-item scenes swallow clicks that land on tray-icon's
/// transparent overlay view. Live log: Enter/Move/Leave fire, mouseDown
/// never does. Remove that overlay and bind the real NSStatusItem button
/// so a left click opens the popover, and pop the quit menu ourselves on a
/// right click.
///
/// The menu is never attached to the status item: AppKit answers *every*
/// click on an item with a `menu` by opening that menu and never runs the
/// button's action, which is how a left click used to produce a menu instead
/// of the popover. tray-icon sets it that way too (`setMenu` in its macOS
/// backend), so the menu has to stay ours and be popped by hand.
#[cfg(target_os = "macos")]
fn strip_tray_click_overlay(app: &AppHandle, tray: &tauri::tray::TrayIcon) {
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{NSObject, NSObjectProtocol, Sel};
    use objc2::{define_class, msg_send, DefinedClass, MainThreadOnly};
    use objc2_app_kit::{NSEvent, NSEventMask, NSMenu, NSMenuItem};
    use objc2_foundation::{MainThreadMarker, NSString};
    use std::ptr::NonNull;

    struct ClickIvars {
        app: AppHandle,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "SayKnowTrayClickTarget"]
        #[ivars = ClickIvars]
        struct TrayClickTarget;

        impl TrayClickTarget {
            #[unsafe(method(sayknowTrayClicked:))]
            fn clicked(&self, _sender: Option<&NSObject>) {
                let app = &self.ivars().app;
                log::info!("tray: left click -> popover");
                TRAY_LEFT_CLICK_AT_MS.store(now_millis(), Ordering::Relaxed);
                app.state::<AppState>()
                    .tray_positioned
                    .store(true, Ordering::Relaxed);
                toggle_window(app, "tray-button");
            }

            #[unsafe(method(sayknowTrayDisconnect:))]
            fn disconnect_remote(&self, _sender: Option<&NSObject>) {
                log::info!("tray: remote disconnect chosen from the right-click menu");
                crate::remote::kill(&self.ivars().app, "tray");
            }

            #[unsafe(method(sayknowTrayQuit:))]
            fn quit(&self, _sender: Option<&NSObject>) {
                log::info!("tray: quit chosen from the right-click menu");
                self.ivars().app.exit(0);
            }
        }

        unsafe impl NSObjectProtocol for TrayClickTarget {}
    );

    let bound = tray.with_inner_tray_icon({
        let app = app.clone();
        move |inner| {
            let Some(item) = inner.ns_status_item() else {
                log::info!("tray: ns_status_item missing; overlay stays");
                return false;
            };
            unsafe {
                let Some(mtm) = MainThreadMarker::new() else {
                    return false;
                };
                let Some(button) = item.button(mtm) else {
                    return false;
                };
                let subviews = button.subviews();
                for view in subviews.iter() {
                    let class_name = view.class().name().to_string_lossy();
                    if class_name.contains("TrayTarget") {
                        view.removeFromSuperview();
                        log::info!("tray: removed overlay {class_name}");
                    }
                }
                let target = TrayClickTarget::alloc(mtm)
                    .set_ivars(ClickIvars { app: app.clone() });
                let target: Retained<TrayClickTarget> = msg_send![super(target), init];
                button.setTarget(Some(&*target));
                button.setAction(Some(Sel::register(c"sayknowTrayClicked:")));
                std::mem::forget(target.clone());

                // Right click pops a one-item quit menu. It is built fresh per
                // click so the label tracks the UI locale, and it is never
                // handed to the status item, which would hijack the left click
                // as well.
                let button_for_secondary = button.clone();
                let target_for_secondary = target.clone();
                let handler = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
                    let event = event.as_ref();
                    let window_match = event
                        .window(mtm)
                        .zip(button_for_secondary.window())
                        .is_some_and(|(a, b)| a == b);

                    if window_match {
                        // The menu-bar window hosts every status item, so the
                        // click has to land on our button to be ours.
                        let local = button_for_secondary
                            .convertPoint_fromView(event.locationInWindow(), None);
                        let bounds = button_for_secondary.bounds();
                        let inside_button = local.x >= bounds.origin.x
                            && local.y >= bounds.origin.y
                            && local.x <= bounds.origin.x + bounds.size.width
                            && local.y <= bounds.origin.y + bounds.size.height;
                        let since_left =
                            now_millis() - TRAY_LEFT_CLICK_AT_MS.load(Ordering::Relaxed);

                        if should_show_quit_menu(inside_button, since_left) {
                            log::info!("tray: secondary click -> quit menu");
                            let menu = NSMenu::initWithTitle(
                                NSMenu::alloc(mtm),
                                &NSString::from_str(""),
                            );
                            if crate::remote::session_active(&target_for_secondary.ivars().app) {
                                let disconnect = menu.addItemWithTitle_action_keyEquivalent(
                                    &NSString::from_str(&tray_remote_disconnect_label()),
                                    Some(Sel::register(c"sayknowTrayDisconnect:")),
                                    &NSString::from_str(""),
                                );
                                disconnect.setTarget(Some(&*target_for_secondary));
                                menu.addItem(&NSMenuItem::separatorItem(mtm));
                            }
                            let item = menu.addItemWithTitle_action_keyEquivalent(
                                &NSString::from_str(&tray_quit_label()),
                                Some(Sel::register(c"sayknowTrayQuit:")),
                                &NSString::from_str(""),
                            );
                            item.setTarget(Some(&*target_for_secondary));
                            NSMenu::popUpContextMenu_withEvent_forView(
                                &menu,
                                event,
                                &button_for_secondary,
                            );
                            // The menu consumed the click; letting it travel on
                            // would reach the button action too.
                            return std::ptr::null_mut();
                        }
                        log::info!(
                            "tray: secondary event ignored \
                             (inside={inside_button} since_left={since_left}ms)"
                        );
                    }
                    std::ptr::from_ref(event).cast_mut()
                });
                let _monitor = NSEvent::addLocalMonitorForEventsMatchingMask_handler(
                    NSEventMask::RightMouseDown,
                    &handler,
                );
                std::mem::forget(_monitor);
                true
            }
        }
    });
    match bound {
        Ok(true) => log::info!("tray: overlay stripped; left opens the popover, right quits"),
        Ok(false) => log::info!("tray: overlay strip skipped"),
        Err(e) => log::info!("tray: overlay strip failed: {e}"),
    }
}

#[cfg(not(target_os = "macos"))]
fn strip_tray_click_overlay(_app: &AppHandle, _tray: &tauri::tray::TrayIcon) {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    eprintln!("[sayknow] run() called");
    tauri::Builder::default()
        .plugin(tauri_plugin_positioner::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        // Updates are minisign-verified against the key baked into
        // tauri.conf.json, which is what makes installing an ad-hoc signed
        // build in place defensible at all.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .manage(AppState {
            pinned: AtomicBool::new(false),
            tray_positioned: AtomicBool::new(false),
            wanted_size: Mutex::new((480.0, 580.0)),
            resizable: AtomicBool::new(true),
            shown_at: AtomicI64::new(0),
            popover_open: AtomicBool::new(false),
            dialog_open: AtomicBool::new(false),
            #[cfg(target_os = "macos")]
            popover_anchor: Mutex::new(None),
        })
        .manage(system_metrics::SystemMetricsService::new())
        .manage(system_monitor::MonitorState::default())
        .manage(oauth_callback::OAuthCallbackState::default())
        .manage(cursor_chat::CursorState::default())
        .manage(skc::SkcState::default())
        .manage(attachments::AttachmentState::default())
        .manage(remote::RemoteState::default())
        .invoke_handler(tauri::generate_handler![
            oauth_callback::oauth_callback_start,
            oauth_callback::oauth_callback_stop,
            cursor_chat::cursor_chat_send,
            cursor_chat::cursor_chat_cancel,
            cursor_chat::cursor_list_models,
            skc::skc_status,
            skc::skc_install,
            skc::skc_session_new,
            skc::skc_session_resume,
            skc::skc_session_load,
            skc::skc_session_list,
            skc::skc_session_close,
            skc::skc_session_delete,
            skc::skc_session_set_config,
            skc::skc_session_set_mode,
            skc::skc_prompt,
            skc::skc_cancel,
            skc::skc_respond_permission,
            skc::skc_list_models,
            skc::skc_logged_in_providers,
            skc::skc_login_providers,
            skc::skc_login,
            skc::skc_logout,
            skc::skc_login_input,
            skc::skc_login_cancel,
            skc::skc_prompt_oneshot,
            skc::skc_cancel_oneshot,
            attachments::pick_attachments,
            attachments::read_attachment_paths,
            pick_folder,
            get_api_key,
            set_api_key,
            delete_api_key,
            get_secret,
            set_secret,
            delete_secret,
            hide_window,
            is_main_window_visible,
            set_pinned,
            resize_main_window,
            set_window_glass,
            open_settings,
            open_external,
            chat_links::chat_paths_resolve,
            chat_links::chat_path_open,
            quit_app,
            set_tray_tooltip,
            set_tray_quit_label,
            set_tray_remote_disconnect_label,
            clipboard::get_clipboard_history,
            clipboard::set_clipboard_text,
            clipboard::delete_clipboard_entry,
            clipboard::toggle_clipboard_pin,
            clipboard::set_clipboard_entry_note,
            clipboard::create_clipboard_memo,
            clipboard::update_clipboard_memo,
            clipboard::clear_clipboard_history,
            clipboard::wipe_clipboard_history,
            clipboard::set_clipboard_capture,
            clipboard::get_clipboard_capture,
            clipboard::set_clipboard_max_entries,
            global_shortcuts::get_global_shortcuts,
            display::list_displays,
            display::set_display_brightness,
            display::set_builtin_backlight,
            display::request_accessibility_permission,
            display::reset_accessibility_permission,
            display::accessibility_status,
            relaunch_app,
            display::set_display_power,
            display::sync_builtin_brightness,
            agent_usage::agent_usage,
            system_metrics::get_system_metrics,
            system_metrics::get_system_history,
            system_metrics::get_top_processes,
            mole::detect_mole,
            mole::run_mole_action,
            mole::mole_full_disk_access,
            mole::open_full_disk_access_settings,
            mole::removal::list_mole_apps,
            mole::removal::preview_mole_app_removal,
            mole::removal::cancel_mole_app_removal,
            mole::removal::trash_mole_app_selection,
            speed_test::run_speed_test,
            speed_test::cancel_speed_test,
            system_monitor::set_system_monitor_config,
            chat_notify_message,
            chat_request_notification_permission,
            chat_schedule::chat_schedule_create,
            orca_terminal::orca_terminal_list,
            orca_terminal::orca_terminal_screen,
            chat_schedule::chat_schedule_list,
            chat_schedule::chat_schedule_cancel,
            chat_schedule::chat_schedule_delete,
            chat_schedule::chat_schedule_clear_finished,
            chat_schedule::chat_schedule_resume,
            chat_schedule::chat_schedule_cancel_for_conversation,
            chat_schedule::chat_schedule_mark_missing,
            chat_schedule::chat_schedule_due,
            chat_schedule::chat_schedule_reconcile,
            chat_schedule::chat_schedule_claim,
            chat_schedule::chat_schedule_check_lease,
            chat_schedule::chat_schedule_ack,
            chat_schedule::chat_schedule_release,
            remote::remote_state,
            remote::remote_update_host_prefs,
            remote::remote_start_host,
            remote::remote_stop_host,
            remote::remote_respond_consent,
            remote::remote_discover_hosts,
            remote::remote_connect,
            remote::remote_disconnect,
            remote::remote_subscribe,
            remote::remote_ack,
            remote::remote_stream_control,
            remote::remote_select_monitor,
            remote::remote_set_clipboard_sync,
            remote::remote_send_input,
            remote::remote_release_all,
            remote::remote_permissions_status,
            remote::remote_request_screen_recording,
            remote::remote_list_trusted,
            remote::remote_remove_trusted,
            remote::windows_ui::remote_open_viewer,
            remote::windows_ui::remote_open_screen_recording_settings,
            remote::windows_ui::remote_open_local_network_settings,
        ])
        .setup(|app| {
            eprintln!("[sayknow] setup hook entered");
            // Hide Dock icon — true menu bar utility behavior.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(ActivationPolicy::Accessory);
            remote::init();
            eprintln!("[sayknow] activation policy set (Accessory)");
            crate::display::restore_disconnected_displays();

            // Logging in release too. A shipped build had no log of any kind,
            // so a misplaced window or a failed request could only be guessed
            // at from a screenshot — twice that cost a diagnosis. Info level
            // into the standard log directory is cheap and is the difference
            // between "it's in the wrong place" and knowing which display and
            // scale factor it worked from.
            app.handle().plugin(
                tauri_plugin_log::Builder::default()
                    .level(log::LevelFilter::Info)
                    .targets([
                        tauri_plugin_log::Target::new(
                            tauri_plugin_log::TargetKind::LogDir { file_name: None },
                        ),
                        tauri_plugin_log::Target::new(
                            tauri_plugin_log::TargetKind::Stdout,
                        ),
                    ])
                    .build(),
            )?;

            // Clipboard history capture. Polls the system pasteboard every
            // 800ms and emits `clipboard:new` for fresh entries. Runs whether
            // the popover is visible or not — that's the whole point.
            let clipboard_handle = clipboard::ClipboardHandle::new();
            app.manage(clipboard_handle.clone());
            clipboard::spawn_poller(app.handle().clone(), clipboard_handle);

            // Tracks the last show() time so the focus-loss handler can ignore
            // the brief blur that fires while the window is being raised.

            // Global shortcuts (see global_shortcuts.rs for the key choice).
            // One key the OS refuses — usually because another app owns it —
            // must not stop the app from starting, so each registers on its
            // own and the outcome is reported to the shortcuts settings page.
            let bindings = global_shortcuts::bindings();
            let bindings_for_handler = bindings.clone();
            app.handle().plugin(
                tauri_plugin_global_shortcut::Builder::new()
                    .with_handler(move |app, sc, ev| {
                        if ev.state() != ShortcutState::Pressed {
                            return;
                        }
                        if let Some((id, _)) = bindings_for_handler.iter().find(|(_, s)| s == sc) {
                            dispatch_global_shortcut(app, id);
                        }
                    })
                    .build(),
            )?;
            let mut shortcut_status = Vec::with_capacity(bindings.len());
            for (id, shortcut) in &bindings {
                let registered = match app.global_shortcut().register(*shortcut) {
                    Ok(()) => true,
                    Err(e) => {
                        log::warn!("global shortcut {id} not registered: {e}");
                        false
                    }
                };
                shortcut_status.push(global_shortcuts::ShortcutStatus {
                    id: (*id).to_string(),
                    registered,
                });
            }
            app.manage(global_shortcuts::Status(Mutex::new(shortcut_status)));

            // Tray icon — use small dedicated 44x44 PNG so it fits the macOS menu bar.
            eprintln!("[sayknow] building tray icon...");
            let icon = Image::from_bytes(include_bytes!("../icons/tray.png"))?;

            // Left click opens the popover; right click offers quit. On macOS
            // the menu must not be attached here — AppKit opens an attached
            // status-item menu on *every* click and never runs the button
            // action, so strip_tray_click_overlay pops it by hand instead.
            // Everywhere else the platform's own right-click menu is the menu.
            let tray_builder = TrayIconBuilder::with_id("sayknow-tray")
                .icon(icon)
                .icon_as_template(true)
                .tooltip("SayKnow Kit")
                .show_menu_on_left_click(false);

            #[cfg(not(target_os = "macos"))]
            let tray_builder = {
                let quit_menu =
                    build_tray_quit_menu(app.handle(), TRAY_QUIT_LABEL_DEFAULT, false)?;
                tray_builder
                    .menu(&quit_menu)
                    .on_menu_event(|app, event| {
                        if event.id() == TRAY_REMOTE_DISCONNECT_ID {
                            log::info!("tray: remote disconnect chosen from the right-click menu");
                            crate::remote::kill(app, "tray");
                        } else if event.id() == TRAY_QUIT_ID {
                            log::info!("tray: quit chosen from the right-click menu");
                            app.exit(0);
                        }
                    })
            };

            let tray = tray_builder
                .on_tray_icon_event(move |tray, event| {
                    let app = tray.app_handle();
                    tauri_plugin_positioner::on_tray_event(app, &event);
                    // Mark tray geometry as cached so safe_move_to_tray()
                    // is allowed to position windows under the tray.
                    app.state::<AppState>()
                        .tray_positioned
                        .store(true, Ordering::Relaxed);
                    // macOS 27 status items often never deliver MouseUp
                    // (menu-bar scene swallows it). Opening on Down is
                    // what actually toggles. Ignore the matching Up so a
                    // machine that still sends both does not open+close.
                    match event {
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Down,
                            ..
                        } => {
                            log::info!("tray: left down");
                            toggle_window(app, "tray");
                        }
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } => {
                            log::info!("tray: left up ignored (opened on down)");
                        }
                        other => {
                            log::info!("tray: {other:?}");
                        }
                    }
                })
                .build(app)?;
            eprintln!("[sayknow] tray icon built: id={:?}", tray.id());
            strip_tray_click_overlay(app.handle(), &tray);

            // Brightness-key observer: keeps the built-in slider in step with
            // F1/F2. Registry snapshot seeds the level; the tap tracks deltas.
            #[cfg(target_os = "macos")]
            display::start_brightness_sync(app.handle());

            // Menu bar readout and system alerts. Idle until the user turns
            // one of them on.
            system_monitor::spawn(app.handle().clone());
            chat_schedule::start(app.handle().clone());

            // The popover opens on whichever desktop the user is on, instead
            // of switching the display to the one it was last shown on.
            if let Some(win) = app.get_webview_window("main") {
                keep_popover_on_every_space(&win);
                observe_popover_visibility(app.handle(), &win);
            }

            // Recheck transient blur instead of dropping it: a discarded blur
            // may be the only one delivered after the user clicks elsewhere.
            if let Some(win) = app.get_webview_window("main") {
                let win_clone = win.clone();
                let app_handle_for_blur = app.handle().clone();
                win.on_window_event(move |event| {
                    match event {
                        // Closing the popover must not destroy the main webview.
                        // Explicit Quit uses app.exit rather than this event.
                        tauri::WindowEvent::CloseRequested { api, .. } => {
                            api.prevent_close();
                            if hide_window(app_handle_for_blur.clone()).is_err() {
                                log::warn!("popover: hide on close failed");
                            }
                        }
                        // WindowServer restored us after a desktop reveal or a
                        // Space switch. It hands the window back opaque and
                        // the webview does not repaint, so the popover shows
                        // as a black box until this runs.
                        tauri::WindowEvent::Focused(true) => {
                            reassert_window_transparency(&win_clone);
                        }
                        // Any size change reshapes the window; a shadow kept
                        // from the previous rectangle draws a black line along
                        // the old edge until it is recomputed.
                        tauri::WindowEvent::Resized(size) => {
                            refresh_window_shadow(&win_clone);
                            if is_user_resizing(&win_clone) {
                                let scale = win_clone.scale_factor().unwrap_or(1.0);
                                let size = size.to_logical::<f64>(scale);
                                *app_handle_for_blur
                                    .state::<AppState>()
                                    .wanted_size
                                    .lock()
                                    .unwrap() = (size.width, size.height);
                                let _ = app_handle_for_blur
                                    .emit("sayknow:resized", (size.width, size.height));
                            }
                        }
                        tauri::WindowEvent::Focused(false) => {
                            let app = app_handle_for_blur.clone();
                            let shown_at = app.state::<AppState>().shown_at.load(Ordering::Relaxed);
                            std::thread::spawn(move || {
                                std::thread::sleep(std::time::Duration::from_millis(150));
                                let handle = app.clone();
                                let _ = app.run_on_main_thread(move || {
                                    let Some(win) = handle.get_webview_window("main") else { return };
                                    let state = handle.state::<AppState>();
                                    if !state.dialog_open.load(Ordering::Relaxed)
                                        && should_hide_after_blur(
                                            state.pinned.load(Ordering::Relaxed),
                                            win.is_focused().unwrap_or(true),
                                            shown_at,
                                            state.shown_at.load(Ordering::Relaxed),
                                        )
                                        && win.hide().is_ok()
                                    {
                                        state.popover_open.store(false, Ordering::Relaxed);
                                        let _ = handle.emit("sayknow:hidden", ());
                                    }
                                });
                            });
                        }
                        tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                            app_handle_for_blur
                                .state::<attachments::AttachmentState>()
                                .allow_paths(paths);
                        }
                        _ => {}
                    }
                });
                let app_handle_for_drop = app.handle().clone();
                win.on_webview_event(move |event| {
                    if let tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop {
                        paths,
                        ..
                    }) = event
                    {
                        app_handle_for_drop
                            .state::<attachments::AttachmentState>()
                            .allow_paths(paths);
                    }
                });
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build tauri app")
        .run(|app, event| {
            // Leaving a panel gamma-dimmed or CGS-disabled after quit, with
            // no obvious way back, is a support ticket. Restore on the way
            // out. restore_disconnected_displays also runs at next launch
            // because a crash never reaches here.
            if let tauri::RunEvent::ExitRequested { .. } = event {
                crate::remote::shutdown(app);
                crate::skc::shutdown(app);
                crate::mole::shutdown();
                crate::speed_test::shutdown();
                crate::display::restore_disconnected_displays();
                crate::display::restore_builtin_gamma();
            }
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::RunEvent::Exit) {
                remove_visibility_observer();
            }
        });
}

#[cfg(test)]
mod window_placement_tests {
    use super::{
        is_offscreen, is_on_other_display, monitor_containing, monitor_for_tray, overlap_area,
        should_hide_after_blur, snap_anchor_x,
        should_show_quit_menu, tray_anchored_origin, tray_fallback_origin, tray_menu_item_ids,
        tray_quit_label, tray_remote_disconnect_label, Rect, TRAY_QUIT_ID, TRAY_QUIT_LABEL,
        TRAY_QUIT_LABEL_DEFAULT, TRAY_REMOTE_DISCONNECT_ID, TRAY_REMOTE_DISCONNECT_LABEL,
        TRAY_REMOTE_DISCONNECT_LABEL_DEFAULT, TRAY_SECONDARY_ECHO_MS,
    };

    #[test]
    fn clicks_anywhere_on_the_icon_open_the_popover_in_one_place() {
        let lg = (-2560, -1080, 2560, 1080);
        let icon = (-455.0, -1083.0, 34.0, 30.0);
        // The pointer x values the log recorded across clicks on one icon.
        for x in [-455, -436, -423, -422, -419] {
            assert_eq!(snap_anchor_x(x, icon, lg), -438);
        }
        // Icon reported on another display, or the pointer is off it: the
        // pointer is all there is to go on.
        assert_eq!(snap_anchor_x(-436, (1497.0, -1085.0, 34.0, 30.0), lg), -436);
        assert_eq!(snap_anchor_x(-300, icon, lg), -300);
        let builtin = (0, 0, 1728, 1117);
        assert_eq!(snap_anchor_x(-436, icon, builtin), -436);
    }

    #[test]
    fn a_tray_rect_poking_above_its_display_still_belongs_to_it() {
        // The four-display layout the "no display; falling back" log came
        // from: the status item reported (1497, -1085), five points above the
        // top of the 1920x1080 display at (0, -1080).
        let monitors: [Rect; 4] = [
            (0, 0, 1728, 1117),
            (-2560, -1080, 2560, 1080),
            (0, -1080, 1920, 1080),
            (-1473, 1117, 1920, 1080),
        ];
        let at = |scale: f64| (1497.0 / scale, -1085.0 / scale, 30.0 / scale, 24.0 / scale);
        let candidates = [at(2.0), at(1.0), at(1.0), at(1.0)];
        assert_eq!(monitor_for_tray(&candidates, &monitors), Some(2));
        // The startup rect at (0, screen_height) is on no display and must
        // still fall back rather than be forced onto one.
        let below = [(0.0, 3000.0, 30.0, 24.0); 4];
        assert_eq!(monitor_for_tray(&below, &monitors), None);
    }

    /// This machine, in logical points — the space macOS actually positions
    /// windows in. The built-in is Retina and carries the menu bar; the 1080p
    /// external sits to its left, so at negative x, and is offset downward.
    const BUILTIN: Rect = (0, 0, 1710, 1112);
    const EXTERNAL_LEFT: Rect = (-1920, 441, 1920, 1080);
    /// 480pt normal, 720pt compact. Points on every display, whatever its
    /// density — which is the entire reason placement works in points.
    const NORMAL_W: u32 = 480;
    const COMPACT_W: u32 = 720;

    fn win_at(x: i32, y: i32) -> Rect {
        (x, y, NORMAL_W, 580)
    }

    #[test]
    fn popover_fits_the_display_it_opens_on() {
        const MENU: Rect = (700, 0, 30, 25);
        let display = (0, 0, 1440, 900);
        assert_eq!(crate::fit_popover((480.0, 580.0), display, MENU), (480.0, 580.0));
        // Taller or wider than the display: the bottom row stays on screen.
        assert_eq!(crate::fit_popover((860.0, 1200.0), display, MENU), (860.0, 867.0));
        assert_eq!(crate::fit_popover((2000.0, 600.0), display, MENU), (1424.0, 600.0));
        // A display above the primary one has negative coordinates.
        assert_eq!(crate::fit_popover((480.0, 1200.0), (0, -1050, 1680, 1050), (0, -1050, 30, 25)), (480.0, 1017.0));
    }

    #[test]
    fn the_limits_never_stop_the_popover_from_fitting() {
        // 1920x1080 at 250%: 384 points above the taskbar, under the usual minimum.
        let size = crate::fit_popover((480.0, 580.0), (0, 0, 768, 432), (700, 384, 24, 48));
        assert_eq!(size, (480.0, 376.0));
        assert_eq!(crate::popover_limits(size, true), ((400.0, 376.0), None));
        // Compact on a display narrower than itself.
        let size = crate::fit_popover((720.0, 240.0), (0, 0, 640, 480), (600, 0, 24, 24));
        assert_eq!(size, (624.0, 240.0));
        assert_eq!(crate::popover_limits(size, false), (size, Some(size)));
        assert_eq!(crate::popover_limits((860.0, 900.0), true), ((400.0, 420.0), None));
    }

    #[test]
    fn a_bottom_taskbar_opens_the_popover_above_the_icon() {
        let display = (0, 0, 1920, 1080);
        let tray: Rect = (1700, 1032, 24, 48);
        assert_eq!(crate::fit_popover((480.0, 580.0), display, tray), (480.0, 580.0));
        assert_eq!(crate::popover_top(tray, 580.0, display), 1032 - 580);
        assert_eq!(crate::fit_popover((480.0, 1200.0), display, tray), (480.0, 1024.0));
        assert_eq!(crate::popover_top(tray, 1024.0, display), 8);
        assert_eq!(crate::popover_top((700, 0, 30, 25), 580.0, display), 25);
    }

    #[test]
    fn pointer_anchors_stay_on_external_displays_in_global_points() {
        let right = (2056, -885, 1080, 1920);
        let above = (-504, -1080, 2560, 1080);
        assert_eq!(tray_anchored_origin((3000, -855, 0, 0), 480, right, 8), (2648, -855));
        assert_eq!(tray_anchored_origin((-400, -1050, 0, 0), 480, above, 8), (-496, -1050));
        // A width change must use the saved click rather than today's pointer.
        assert_eq!(tray_anchored_origin((1500, -1050, 0, 0), 800, above, 8), (1100, -1050));
    }
    #[test]
    fn the_popover_is_centred_under_the_tray_icon() {
        // Icon as reported on the built-in: 34pt wide at x 1010.
        let tray: Rect = (1010, 0, 34, 39);
        let (x, y) = tray_anchored_origin(tray, NORMAL_W, BUILTIN, 8);
        assert_eq!(x, 787);
        assert_eq!(x + NORMAL_W as i32 / 2, 1010 + 17);
        assert_eq!(y, 39);
    }

    /// The report that started this: the same icon geometry on a display of a
    /// different density must land in the same place relative to the icon.
    /// Mixing pixels and points is what put the window hundreds of points off.
    #[test]
    fn density_does_not_change_where_the_window_lands() {
        let on_builtin: Rect = (1010, 0, 34, 39);
        let a = tray_anchored_origin(on_builtin, NORMAL_W, BUILTIN, 8);
        assert_eq!(a.0 + NORMAL_W as i32 / 2, 1027);

        // Icon at the same offset into the 1x external display.
        let on_external: Rect = (-1920 + 1010, 441, 34, 30);
        let b = tray_anchored_origin(on_external, NORMAL_W, EXTERNAL_LEFT, 8);
        assert_eq!(b.0 + NORMAL_W as i32 / 2, -1920 + 1027);
        // Same distance from the icon on both, despite 2x versus 1x.
        assert_eq!(a.0 - 1010, b.0 - (-1920 + 1010));
    }

    #[test]
    fn the_popover_opens_on_the_display_holding_the_tray() {
        let tray: Rect = (-700, 441, 34, 30);
        let (x, y) = tray_anchored_origin(tray, NORMAL_W, EXTERNAL_LEFT, 8);
        assert_eq!(x + NORMAL_W as i32 / 2, -700 + 17);
        assert_eq!(y, 471);
        assert!(!is_offscreen((x, y, NORMAL_W, 580), &[EXTERNAL_LEFT]));
        assert!(is_offscreen((x, y, NORMAL_W, 580), &[BUILTIN]));
    }

    #[test]
    fn a_tray_icon_near_the_corner_does_not_push_the_window_off() {
        let tray: Rect = (1690, 0, 34, 39);
        let (x, _) = tray_anchored_origin(tray, NORMAL_W, BUILTIN, 8);
        assert_eq!(x, 1710 - 480 - 8);
        assert!(!is_offscreen((x, 0, NORMAL_W, 580), &[BUILTIN]));
    }

    /// Toggling compact/normal re-anchors immediately, before the window has
    /// applied the new size; the width asked for is what must be used.
    #[test]
    fn a_resize_is_anchored_with_the_width_it_asked_for() {
        let tray: Rect = (1010, 0, 34, 39);
        let normal = tray_anchored_origin(tray, NORMAL_W, BUILTIN, 8);
        let compact = tray_anchored_origin(tray, COMPACT_W, BUILTIN, 8);
        assert_eq!(normal.0, 787);
        assert_eq!(compact.0, 667);
        // Both keep the icon centred; only the extra width differs.
        assert_eq!(
            normal.0 + NORMAL_W as i32 / 2,
            compact.0 + COMPACT_W as i32 / 2
        );
        assert_eq!(normal.0 - compact.0, 120);
    }

    #[test]
    fn the_tray_display_is_picked_by_which_one_contains_the_icon() {
        let monitors = [BUILTIN, EXTERNAL_LEFT];
        assert_eq!(monitor_containing((1010, 10), &monitors), Some(0));
        assert_eq!(monitor_containing((-700, 500), &monitors), Some(1));
        // A point on neither resolves to nothing rather than guessing.
        assert_eq!(monitor_containing((9000, 10), &monitors), None);
        // The external is offset downward, so its own top-left is inside it
        // while the same x above that offset is not.
        assert_eq!(monitor_containing((-1920, 441), &monitors), Some(1));
        assert_eq!(monitor_containing((-1920, 440), &monitors), None);
    }

    #[test]
    fn a_window_on_a_live_monitor_is_left_alone() {
        assert!(!is_offscreen(win_at(1000, 40), &[BUILTIN, EXTERNAL_LEFT]));
        assert!(!is_offscreen(win_at(-1000, 500), &[BUILTIN, EXTERNAL_LEFT]));
    }

    #[test]
    fn a_window_on_a_detached_display_is_flagged() {
        assert!(is_offscreen(win_at(-1000, 500), &[BUILTIN]));
    }

    #[test]
    fn a_mostly_visible_window_is_not_dragged_around() {
        let win = win_at(BUILTIN.2 as i32 - 360, 40);
        assert!(!is_offscreen(win, &[BUILTIN]));
    }

    #[test]
    fn overlap_is_zero_when_rects_do_not_touch() {
        assert_eq!(overlap_area(win_at(-1000, 500), BUILTIN), 0);
        assert!(overlap_area(win_at(100, 40), BUILTIN) > 0);
    }

    #[test]
    fn fallback_lands_top_right_under_the_menu_bar() {
        let (x, y) = tray_fallback_origin(win_at(0, 0), BUILTIN, 1.0);
        assert_eq!(x, 1710 - 480 - 8);
        assert_eq!(y, 26);
        assert!(!is_offscreen((x, y, NORMAL_W, 580), &[BUILTIN]));
    }

    #[test]
    fn fallback_never_pushes_past_the_left_edge() {
        let narrow: Rect = (0, 0, 300, 400);
        let (x, _) = tray_fallback_origin((0, 0, 480, 580), narrow, 1.0);
        assert_eq!(x, 0);
    }

    /// This desk from the placement log: built-in with the menu bar, a wide
    /// display above it, a portrait one to its right.
    const DESK_BUILTIN: Rect = (0, 0, 2056, 1329);
    const DESK_ABOVE: Rect = (-504, -1080, 2560, 1080);
    const DESK_RIGHT: Rect = (2056, -885, 1080, 1920);

    /// The log that showed it: opened on the display above, then a click on
    /// the built-in's icon only closed it up there.
    #[test]
    fn a_popover_open_on_another_display_is_not_where_the_user_is() {
        let up_there = (1302, -1050, NORMAL_W, 580);
        assert!(is_on_other_display(up_there, DESK_BUILTIN));
        assert!(!is_on_other_display(up_there, DESK_ABOVE));
        let on_the_right = (2396, -855, NORMAL_W, 580);
        assert!(is_on_other_display(on_the_right, DESK_ABOVE));
        assert!(!is_on_other_display(on_the_right, DESK_RIGHT));
    }

    #[test]
    fn a_popover_mostly_on_the_pointer_display_counts_as_here() {
        // 300 of 480 points wide on the built-in, the rest past its right edge.
        let straddling = (2056 - 300, 40, NORMAL_W, 580);
        assert!(!is_on_other_display(straddling, DESK_BUILTIN));
        assert!(is_on_other_display(straddling, DESK_RIGHT));
    }

    #[test]
    fn a_window_without_a_size_is_never_moved() {
        assert!(!is_on_other_display((5000, 5000, 0, 0), DESK_BUILTIN));
    }

    #[test]
    fn a_window_wider_than_the_display_clamps_to_the_left_edge() {
        let tiny: Rect = (0, 0, 300, 400);
        let (x, _) = tray_anchored_origin((150, 0, 20, 24), 480, tiny, 8);
        assert_eq!(x, 8);
    }

    #[test]
    fn no_monitors_means_no_opinion() {
        assert!(!is_offscreen(win_at(-1000, 500), &[]));
    }

    #[test]
    fn the_popover_does_not_depend_on_a_window_that_never_becomes_key() {
        let source = include_str!("lib.rs");
        let body = source
            .split_once("fn popover_is_showing(")
            .expect("popover_is_showing still exists")
            .1
            .split_once("\n}")
            .expect("popover_is_showing has an end")
            .0;
        // A borderless window in an Accessory app often never becomes key,
        // so is_focused() stays false forever and every tray click took the
        // show branch — the popover could not be closed.
        assert!(
            !body.contains("is_focused()"),
            "toggling must not hang on a focus state this window never reaches"
        );
        assert!(
            body.contains("popover_open"),
            "the toggle has to read the state we set ourselves"
        );
        let app_source = include_str!("../../src/App.tsx");
        assert!(
            app_source.contains("sayknow:open"),
            "the webview reveals its content on the native show event, not on DOM focus"
        );
        let toggle = source
            .split_once("fn toggle_window(")
            .expect("toggle_window still exists")
            .1
            .split_once("\n}")
            .expect("toggle_window has an end")
            .0;
        assert!(
            toggle.contains("raise_popover("),
            "showing the popover must orderFrontRegardless, not only set_focus"
        );
        assert!(
            source.contains("fn quit_app("),
            "the About panel's quit button must keep working"
        );
    }

    #[test]
    fn backlight_puts_the_popover_back_under_the_tray() {
        // Control Center hides the popover mid-drag. A bare show() brought it
        // back wherever AppKit left it, off the tray and invisible to the
        // webview's visibility state.
        let display = include_str!("display.rs").replace("\r\n", "\n");
        let backlight = display
            .split_once("fn set_builtin_backlight(")
            .expect("set_builtin_backlight still exists")
            .1
            .split_once("\n}")
            .expect("set_builtin_backlight has an end")
            .0;
        assert!(backlight.contains("crate::restore_popover(&app)"));
        assert!(!backlight.contains(".show()"));
        let source = include_str!("lib.rs").replace("\r\n", "\n");
        let restore = source
            .split_once("fn restore_popover(")
            .expect("restore_popover still exists")
            .1
            .split_once("\n}")
            .expect("restore_popover has an end")
            .0;
        assert!(restore.contains("safe_move_to_tray(&handle)"));
        assert!(
            !restore.contains("capture_popover_anchor"),
            "the pointer is on the slider now; the opening's anchor must be kept"
        );
        assert!(restore.contains("\"sayknow:open\""));
    }

    #[test]
    fn a_left_click_opens_the_popover_and_a_right_click_pops_the_quit_menu() {
        // Windows runners check out CRLF; the multi-line anchors below are
        // written with LF.
        let source = include_str!("lib.rs").replace("\r\n", "\n");
        let click_path = source
            .split_once("fn strip_tray_click_overlay(")
            .expect("the macOS click path still exists")
            .1
            .split_once("#[cfg(not(target_os = \"macos\"))]")
            .expect("the macOS click path has an end")
            .0;
        assert!(
            click_path.contains("toggle_window(app, \"tray-button\")"),
            "a left click on the status item must open the popover"
        );
        // Built at runtime: a literal here would be found in this very file and
        // the check would pass on its own text.
        let pop_up_menu = format!("popUp{}", "ContextMenu_withEvent_forView");
        let secondary = click_path
            .split_once("if should_show_quit_menu(")
            .expect("the right-click branch still exists")
            .1;
        assert!(
            secondary.contains(&pop_up_menu),
            "a right click has to pop the quit menu itself"
        );
        assert!(
            !secondary.contains("toggle_window"),
            "a right click must show the menu, not also toggle the popover"
        );
        assert!(
            click_path.contains("NSEventMask::RightMouseDown"),
            "only the secondary button may reach the menu path"
        );

        // An attached status-item menu is what made macOS answer *every* click
        // with a menu and never run the button action, so the attach has to
        // stay compiled out on macOS, and the macOS path must never set one
        // either.
        let attach_menu = format!(".menu(&{}", "quit_menu)");
        let gated = source
            .split_once("#[cfg(not(target_os = \"macos\"))]\n            let tray_builder = {")
            .expect("the tray menu is attached in a block macOS does not compile")
            .1
            .split_once("\n            };")
            .expect("that block has an end")
            .0;
        assert!(
            gated.contains(&attach_menu),
            "the menu attach must stay inside the non-macOS block"
        );
        let set_menu = format!("set{}", "Menu(");
        assert!(
            !click_path.contains(&set_menu),
            "handing the menu to the status item makes AppKit open it on left click too"
        );
        assert!(
            source.contains("show_menu_on_left_click(false)"),
            "wherever a menu is attached, the left click must not open it"
        );
    }

    #[test]
    fn a_left_click_echo_does_not_pop_the_quit_menu() {
        // Observed live: the button's own left-click action ran and a
        // secondary event for the same click arrived milliseconds later.
        // Acting on it would throw the quit menu over the popover that click
        // just opened.
        assert!(!should_show_quit_menu(true, 12));
        assert!(!should_show_quit_menu(true, TRAY_SECONDARY_ECHO_MS));
    }

    #[test]
    fn a_real_secondary_click_pops_the_quit_menu() {
        assert!(should_show_quit_menu(true, TRAY_SECONDARY_ECHO_MS + 1));
        assert!(should_show_quit_menu(true, 60_000));
    }

    #[test]
    fn a_secondary_click_elsewhere_in_the_menu_bar_is_not_ours() {
        // The menu-bar window hosts every status item, so the window alone
        // cannot decide whose click this was.
        assert!(!should_show_quit_menu(false, 10_000));
    }

    #[test]
    fn the_quit_label_is_the_default_until_react_localizes_it() {
        // The menu is built per click, so an empty or whitespace push must not
        // leave the user with a blank menu entry.
        assert_eq!(tray_quit_label(), TRAY_QUIT_LABEL_DEFAULT);
        *TRAY_QUIT_LABEL.lock().unwrap() = "   ".to_string();
        assert_eq!(tray_quit_label(), TRAY_QUIT_LABEL_DEFAULT);
        *TRAY_QUIT_LABEL.lock().unwrap() = "SayKnow Kit 종료".to_string();
        assert_eq!(tray_quit_label(), "SayKnow Kit 종료");
        TRAY_QUIT_LABEL.lock().unwrap().clear();
    }

    #[test]
    fn tray_remote_disconnect_dual_path_and_label_invariants() {
        let source = include_str!("lib.rs").replace("\r\n", "\n");
        let click_path = source
            .split_once("fn strip_tray_click_overlay(")
            .expect("macOS tray path exists")
            .1
            .split_once("#[cfg(not(target_os = \"macos\"))]")
            .expect("macOS tray path ends")
            .0;
        assert!(
            click_path.contains("sayknowTrayDisconnect:"),
            "macOS tray path must define and bind sayknowTrayDisconnect:"
        );
        let set_menu = format!("set{}", "Menu(");
        assert!(
            !click_path.contains(&set_menu),
            "macOS tray disconnect must not attach a menu via setMenu("
        );

        assert_eq!(tray_menu_item_ids(false), vec![TRAY_QUIT_ID]);
        assert_eq!(
            tray_menu_item_ids(true),
            vec![TRAY_REMOTE_DISCONNECT_ID, TRAY_QUIT_ID]
        );

        assert_eq!(
            tray_remote_disconnect_label(),
            TRAY_REMOTE_DISCONNECT_LABEL_DEFAULT
        );
        *TRAY_REMOTE_DISCONNECT_LABEL.lock().unwrap() = "원격 세션 종료".to_string();
        assert_eq!(tray_remote_disconnect_label(), "원격 세션 종료");
        TRAY_REMOTE_DISCONNECT_LABEL.lock().unwrap().clear();
    }

    #[test]
    fn blur_closes_only_the_same_unpinned_unfocused_opening() {
        assert!(should_hide_after_blur(false, false, 100, 100));
        assert!(!should_hide_after_blur(true, false, 100, 100));
        assert!(!should_hide_after_blur(false, true, 100, 100));
        assert!(!should_hide_after_blur(false, false, 100, 101));
    }
}

#[cfg(all(test, target_os = "macos"))]
mod space_behavior_tests {
    use super::{popover_collection_behavior, settings_collection_behavior};
    use objc2_app_kit::NSWindowCollectionBehavior as B;

    fn has(behavior: B, flag: B) -> bool {
        behavior.0 & flag.0 == flag.0
    }

    #[test]
    fn the_popover_is_on_every_space_including_full_screen_ones() {
        let behavior = popover_collection_behavior(B::Default);
        assert!(has(behavior, B::CanJoinAllSpaces));
        assert!(has(behavior, B::FullScreenAuxiliary));
    }

    /// AppKit raises when two members of one group are set, so the popover's
    /// flags replace their rivals and leave every other bit as it was.
    #[test]
    fn the_popover_clears_the_flags_its_own_ones_exclude() {
        let before = B(B::MoveToActiveSpace.0 | B::FullScreenPrimary.0 | B::IgnoresCycle.0);
        let behavior = popover_collection_behavior(before);
        assert!(!has(behavior, B::MoveToActiveSpace));
        assert!(!has(behavior, B::FullScreenPrimary));
        assert!(has(behavior, B::IgnoresCycle));
        assert!(!has(popover_collection_behavior(B::FullScreenNone), B::FullScreenNone));
    }

    #[test]
    fn settings_moves_to_the_active_space_instead_of_joining_all() {
        let behavior = settings_collection_behavior(B(B::CanJoinAllSpaces.0 | B::FullScreenPrimary.0));
        assert!(has(behavior, B::MoveToActiveSpace));
        assert!(!has(behavior, B::CanJoinAllSpaces));
        assert!(has(behavior, B::FullScreenPrimary));
    }
}

#[cfg(test)]
mod credential_account_tests {
    use super::{named_entry, OAUTH_PROVIDER_ACCOUNTS};

    #[test]
    fn oauth_accounts_are_accepted_and_anything_else_is_refused() {
        // The frontend stores each provider's tokens under `oauth_<id>`.
        // Refusing these is what made a completed browser sign-in fail with
        // "unknown credential" and silently drop the token.
        for provider in OAUTH_PROVIDER_ACCOUNTS {
            assert!(
                named_entry(&format!("oauth_{provider}")).is_ok(),
                "oauth_{provider} must be storable"
            );
        }
        assert!(named_entry("deepl_api_key").is_ok());
    }

    #[test]
    fn every_provider_key_account_the_frontend_uses_is_storable() {
        // A refused account would make the NVIDIA / z.ai key field look saved
        // while nothing reached the Keychain.
        let presets = include_str!("../../src/lib/openrouter.ts");
        let accounts: Vec<&str> = presets
            .split("keyAccount: \"")
            .skip(1)
            .filter_map(|rest| rest.split('"').next())
            .collect();
        assert_eq!(accounts, ["nvidia_api_key", "zai_api_key"]);
        for account in accounts {
            assert!(named_entry(account).is_ok(), "{account} must be storable");
        }
    }

    #[test]
    fn the_account_name_is_not_a_free_form_string() {
        // It reaches the Keychain, so an unknown suffix stays refused even
        // with the right prefix.
        for account in [
            "oauth_",
            "oauth_not-a-provider",
            "oauth_anthropic/../deepl_api_key",
            "openrouter_api_key",
            "",
        ] {
            assert!(named_entry(account).is_err(), "{account} must be refused");
        }
    }

    #[test]
    fn the_provider_list_matches_the_frontend_registry() {
        // Drift here means a provider can sign in but never persist.
        let registry = include_str!("../../src/lib/oauth/registry.ts");
        for provider in OAUTH_PROVIDER_ACCOUNTS {
            assert!(
                registry.contains(&format!("id: \"{provider}\"")),
                "{provider} is missing from the frontend registry"
            );
        }
    }
}

#[cfg(test)]
mod capability_tests {
    /// The webview's HTTP plugin scope. Cleartext is only for services on this
    /// machine (Ollama, LM Studio, OAuth callbacks); a blanket `http://*`
    /// would let any page script reach the LAN or the internet unencrypted
    /// with the app's credentials attached.
    #[test]
    fn cleartext_http_is_limited_to_this_machine() {
        let caps: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("capabilities/default.json is valid JSON");
        let http = caps["permissions"]
            .as_array()
            .expect("permissions is a list")
            .iter()
            .find(|p| p["identifier"] == "http:default")
            .expect("the http plugin is scoped");
        let urls: Vec<&str> = http["allow"]
            .as_array()
            .expect("the http scope has an allow list")
            .iter()
            .map(|a| a["url"].as_str().expect("every scope entry has a url"))
            .collect();
        for url in &urls {
            if let Some(rest) = url.strip_prefix("http://") {
                assert!(
                    rest.starts_with("localhost:") || rest.starts_with("127.0.0.1:"),
                    "cleartext http must stay on this machine, found {url}"
                );
            }
        }
        assert!(
            urls.contains(&"http://localhost:**") && urls.contains(&"http://127.0.0.1:**"),
            "local model servers and OAuth callbacks still need loopback http"
        );
    }

    /// The popover stays up while the user works in another app (pinned, or
    /// shown again without focus). Without this, the first click on a tab or
    /// button only activates the window and the user has to click again.
    #[test]
    fn popover_takes_the_first_click_while_inactive() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json is valid JSON");
        let main = conf["app"]["windows"]
            .as_array()
            .expect("windows is a list")
            .iter()
            .find(|w| w["label"] == "main")
            .expect("the popover window is declared");
        assert_eq!(main["acceptFirstMouse"], serde_json::Value::Bool(true));
    }

    /// Option A capability boundary (§3.2.4): default.json remains untouched
    /// (no remote windows), remote.json grants only minimal window/event
    /// permissions (no http/updater/process/global-shortcut/clipboard-manager),
    /// and tauri.conf.json CSP stays free of ws:/wss:.
    #[test]
    fn remote_capabilities_and_csp_preserve_minimal_scope() {
        let default_caps: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("capabilities/default.json is valid JSON");
        let default_wins: Vec<&str> = default_caps["windows"]
            .as_array()
            .expect("default windows list")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(!default_wins.contains(&"remote-viewer"));
        assert!(!default_wins.contains(&"remote-indicator"));

        let remote_caps: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/remote.json"))
                .expect("capabilities/remote.json is valid JSON");
        let remote_wins: Vec<&str> = remote_caps["windows"]
            .as_array()
            .expect("remote windows list")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(remote_wins, vec!["remote-viewer", "remote-indicator"]);

        let perms = remote_caps["permissions"]
            .as_array()
            .expect("remote permissions list");
        for p in perms {
            let id = p.as_str().or_else(|| p["identifier"].as_str()).unwrap_or("");
            assert!(
                !id.starts_with("http:")
                    && !id.starts_with("updater:")
                    && !id.starts_with("process:")
                    && !id.starts_with("global-shortcut:")
                    && !id.starts_with("clipboard-manager:"),
                "remote.json must not grant elevated plugin permission: {id}"
            );
        }

        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json"))
                .expect("tauri.conf.json is valid JSON");
        let csp = conf["app"]["security"]["csp"].as_str().unwrap_or("");
        assert!(!csp.contains("ws:") && !csp.contains("wss:"), "CSP must not add ws:/wss:");
    }
}
