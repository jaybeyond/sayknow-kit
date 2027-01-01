//! macOS CGEvent input injector (§3.3.1):
//! - Checks `AXIsProcessTrusted` via existing `accessibility_backlight::is_trusted(false)`;
//!   degrades cleanly to view-only (no-op) if Accessibility is not granted.
//! - Tracks held keys & mouse buttons so `release_all()` and non-blocking
//!   `try_emergency_release()` always leave zero stuck keys.
//! - Emits `*MouseDragged` while buttons are held and maintains click-state
//!   1/2/3 within double-click interval and 4 px radius.
//! - Routes HID Lang1 (`0x90`) to `TISSelectInputSource` on main thread
//!   (with optional Ctrl+Space fallback).

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use objc2_core_foundation::CGPoint;
use objc2_core_graphics::{
    CGEvent, CGEventField, CGEventFlags, CGEventTapLocation, CGEventType, CGMouseButton,
    CGScrollEventUnit,
};
use tauri::AppHandle;

use super::ime;
use crate::remote::backend::InputInjector;
use crate::remote::coords::norm_to_macos_point;
use crate::remote::keymap::{
    hid_to_macos, MacKey, HID_CONTROL_LEFT, HID_CONTROL_RIGHT, HID_META_LEFT, HID_META_RIGHT,
};
use crate::remote::protocol::{InputEvent, MonitorInfo};

// HID modifier usages for Shift / Alt (Control / Meta imported from keymap).
const HID_SHIFT_LEFT: u16 = 0xE1;
const HID_ALT_LEFT: u16 = 0xE2;
const HID_SHIFT_RIGHT: u16 = 0xE5;
const HID_ALT_RIGHT: u16 = 0xE6;

// Carbon virtual keycodes for Ctrl+Space fallback.
const K_VK_CONTROL: u16 = 59;
const K_VK_SPACE: u16 = 49;

#[derive(Default)]
struct ClickTracker {
    last: Option<(u8, f64, f64, Instant, i64)>,
}

impl ClickTracker {
    fn next_click_state(
        &mut self,
        button: u8,
        x: f64,
        y: f64,
        now: Instant,
        interval: Duration,
    ) -> i64 {
        let count = match self.last {
            Some((pb, px, py, pt, cnt))
                if pb == button
                    && now.saturating_duration_since(pt) <= interval
                    && (px - x).abs() <= 4.0
                    && (py - y).abs() <= 4.0 =>
            {
                (cnt % 3) + 1
            }
            _ => 1,
        };
        self.last = Some((button, x, y, now, count));
        count
    }

    fn current_click_state(&self) -> i64 {
        self.last.map(|(_, _, _, _, c)| c).unwrap_or(1)
    }
}

fn modifier_flags_from_held(held_keys: &HashSet<u16>) -> CGEventFlags {
    let mut flags = CGEventFlags::empty();
    if held_keys.contains(&HID_SHIFT_LEFT) || held_keys.contains(&HID_SHIFT_RIGHT) {
        flags |= CGEventFlags::MaskShift;
    }
    if held_keys.contains(&HID_CONTROL_LEFT) || held_keys.contains(&HID_CONTROL_RIGHT) {
        flags |= CGEventFlags::MaskControl;
    }
    if held_keys.contains(&HID_ALT_LEFT) || held_keys.contains(&HID_ALT_RIGHT) {
        flags |= CGEventFlags::MaskAlternate;
    }
    if held_keys.contains(&HID_META_LEFT) || held_keys.contains(&HID_META_RIGHT) {
        flags |= CGEventFlags::MaskCommand;
    }
    flags
}

fn double_click_interval() -> Duration {
    let secs = objc2_app_kit::NSEvent::doubleClickInterval();
    if secs.is_finite() && secs > 0.05 && secs < 3.0 {
        Duration::from_secs_f64(secs)
    } else {
        Duration::from_millis(500)
    }
}

fn post_key(vk: u16, down: bool, flags: CGEventFlags) {
    if let Some(ev) = CGEvent::new_keyboard_event(None, vk, down) {
        CGEvent::set_flags(Some(&ev), flags);
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&ev));
    }
}

fn post_mouse(
    event_type: CGEventType,
    pos: CGPoint,
    button: CGMouseButton,
    click_state: Option<i64>,
    flags: CGEventFlags,
) {
    if let Some(ev) = CGEvent::new_mouse_event(None, event_type, pos, button) {
        if !flags.is_empty() {
            CGEvent::set_flags(Some(&ev), flags);
        }
        if let Some(cs) = click_state {
            CGEvent::set_integer_value_field(Some(&ev), CGEventField::MouseEventClickState, cs);
        }
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&ev));
    }
}

/// Map wire scroll deltas (`dy > 0` = up, `dx > 0` = right) onto Quartz
/// `CGEventCreateScrollWheelEvent2` axes (`wheel1 > 0` = up, `wheel2 > 0` = left).
/// Widens to `i32` before negating so `dx == i16::MIN` cannot overflow.
fn macos_scroll_axes(dx: i16, dy: i16) -> (i32, i32) {
    (i32::from(dy), -i32::from(dx))
}

fn post_scroll(dx: i16, dy: i16) {
    let (wheel1, wheel2) = macos_scroll_axes(dx, dy);
    if let Some(ev) =
        CGEvent::new_scroll_wheel_event2(None, CGScrollEventUnit::Pixel, 2, wheel1, wheel2, 0)
    {
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&ev));
    }
}

fn post_ctrl_space() {
    post_key(K_VK_CONTROL, true, CGEventFlags::MaskControl);
    post_key(K_VK_SPACE, true, CGEventFlags::MaskControl);
    post_key(K_VK_SPACE, false, CGEventFlags::MaskControl);
    post_key(K_VK_CONTROL, false, CGEventFlags::empty());
}

struct InjectorState {
    held_keys: HashSet<u16>,
    held_buttons: HashSet<u8>,
    last_pos: CGPoint,
    clicks: ClickTracker,
}

pub struct MacInputInjector {
    app: Option<AppHandle>,
    use_ctrl_space_fallback: AtomicBool,
    state: Mutex<InjectorState>,
}

impl MacInputInjector {
    pub fn new(app: Option<AppHandle>, use_ctrl_space_fallback: bool) -> Arc<Self> {
        Arc::new(Self {
            app,
            use_ctrl_space_fallback: AtomicBool::new(use_ctrl_space_fallback),
            state: Mutex::new(InjectorState {
                held_keys: HashSet::new(),
                held_buttons: HashSet::new(),
                last_pos: CGPoint::new(0.0, 0.0),
                clicks: ClickTracker::default(),
            }),
        })
    }

    fn release_inner(st: &mut InjectorState) {
        let keys: Vec<u16> = st.held_keys.drain().collect();
        for hid in keys {
            if let Some(MacKey::VirtualKey(vk)) = hid_to_macos(hid) {
                post_key(vk, false, CGEventFlags::empty());
            }
        }
        let buttons: Vec<u8> = st.held_buttons.drain().collect();
        for b in buttons {
            let (up_type, cg_btn) = match b {
                0 => (CGEventType::LeftMouseUp, CGMouseButton::Left),
                1 => (CGEventType::RightMouseUp, CGMouseButton::Right),
                _ => (CGEventType::OtherMouseUp, CGMouseButton::Center),
            };
            post_mouse(up_type, st.last_pos, cg_btn, Some(1), CGEventFlags::empty());
        }
    }
}

impl InputInjector for MacInputInjector {
    fn inject(&self, event: InputEvent, active_monitor: &MonitorInfo, _all_monitors: &[MonitorInfo]) {
        // Degrade silently to view-only when Accessibility is not granted (§3.3.1).
        if !crate::accessibility_backlight::is_trusted(false) {
            return;
        }
        let Ok(mut st) = self.state.lock() else {
            return;
        };
        let flags = modifier_flags_from_held(&st.held_keys);
        match event {
            InputEvent::MouseMove { nx, ny } => {
                let (x, y) = norm_to_macos_point(nx, ny, active_monitor.bounds_logical);
                let pos = CGPoint::new(x, y);
                st.last_pos = pos;
                let (ev_type, cg_btn) = if st.held_buttons.contains(&0) {
                    (CGEventType::LeftMouseDragged, CGMouseButton::Left)
                } else if st.held_buttons.contains(&1) {
                    (CGEventType::RightMouseDragged, CGMouseButton::Right)
                } else if !st.held_buttons.is_empty() {
                    (CGEventType::OtherMouseDragged, CGMouseButton::Center)
                } else {
                    (CGEventType::MouseMoved, CGMouseButton::Left)
                };
                post_mouse(ev_type, pos, cg_btn, None, flags);
            }
            InputEvent::MouseButton { button, down, nx, ny } => {
                let (x, y) = norm_to_macos_point(nx, ny, active_monitor.bounds_logical);
                let pos = CGPoint::new(x, y);
                st.last_pos = pos;
                let click_state = if down {
                    st.held_buttons.insert(button);
                    st.clicks
                        .next_click_state(button, x, y, Instant::now(), double_click_interval())
                } else {
                    st.held_buttons.remove(&button);
                    st.clicks.current_click_state()
                };
                let (ev_type, cg_btn) = match (button, down) {
                    (0, true) => (CGEventType::LeftMouseDown, CGMouseButton::Left),
                    (0, false) => (CGEventType::LeftMouseUp, CGMouseButton::Left),
                    (1, true) => (CGEventType::RightMouseDown, CGMouseButton::Right),
                    (1, false) => (CGEventType::RightMouseUp, CGMouseButton::Right),
                    (_, true) => (CGEventType::OtherMouseDown, CGMouseButton::Center),
                    (_, false) => (CGEventType::OtherMouseUp, CGMouseButton::Center),
                };
                post_mouse(ev_type, pos, cg_btn, Some(click_state), flags);
            }
            InputEvent::MouseWheel { dx, dy } => {
                post_scroll(dx, dy);
            }
            InputEvent::Key { hid, down, .. } => {
                if let Some(mk) = hid_to_macos(hid) {
                    match mk {
                        MacKey::TisToggle => {
                            if down {
                                let fallback = self.use_ctrl_space_fallback.load(Ordering::Relaxed);
                                ime::toggle_input_source(
                                    self.app.as_ref(),
                                    fallback,
                                    post_ctrl_space,
                                );
                            }
                        }
                        MacKey::VirtualKey(vk) => {
                            if down {
                                st.held_keys.insert(hid);
                            } else {
                                st.held_keys.remove(&hid);
                            }
                            let updated_flags = modifier_flags_from_held(&st.held_keys);
                            post_key(vk, down, updated_flags);
                        }
                    }
                }
            }
        }
    }

    fn release_all(&self) {
        if let Ok(mut st) = self.state.lock() {
            Self::release_inner(&mut st);
        }
    }

    fn try_emergency_release(&self) {
        if let Ok(mut st) = self.state.try_lock() {
            Self::release_inner(&mut st);
        }
    }

    #[cfg(test)]
    fn held_count(&self) -> usize {
        let st = self.state.lock().unwrap();
        st.held_keys.len() + st.held_buttons.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn click_tracker_counts_1_2_3_within_4px_and_resets_outside() {
        let mut t = ClickTracker::default();
        let now = Instant::now();
        let iv = Duration::from_millis(500);
        assert_eq!(t.next_click_state(0, 100.0, 200.0, now, iv), 1);
        assert_eq!(
            t.next_click_state(0, 102.0, 198.0, now + Duration::from_millis(120), iv),
            2
        );
        assert_eq!(
            t.next_click_state(0, 103.0, 199.0, now + Duration::from_millis(240), iv),
            3
        );
        // Moved > 4px -> resets to 1.
        assert_eq!(
            t.next_click_state(0, 120.0, 200.0, now + Duration::from_millis(300), iv),
            1
        );
        // Elapsed > interval -> resets to 1.
        assert_eq!(
            t.next_click_state(0, 120.0, 200.0, now + Duration::from_millis(900), iv),
            1
        );
    }

    #[test]
    fn modifier_flags_reflect_held_modifier_hids() {
        let mut held = HashSet::new();
        assert_eq!(modifier_flags_from_held(&held), CGEventFlags::empty());
        held.insert(HID_META_LEFT);
        held.insert(HID_SHIFT_LEFT);
        let flags = modifier_flags_from_held(&held);
        assert_eq!(flags, CGEventFlags::MaskCommand | CGEventFlags::MaskShift);
    }

    #[test]
    fn macos_scroll_axes_negates_horizontal_wire_delta_without_overflow() {
        // Wire: dy > 0 = up, dx > 0 = right.
        // CoreGraphics: wheel1 > 0 = up, wheel2 > 0 = left (wheel2 < 0 = right).
        assert_eq!(macos_scroll_axes(12, 24), (24, -12));
        assert_eq!(macos_scroll_axes(-15, -30), (-30, 15));
        assert_eq!(macos_scroll_axes(i16::MIN, i16::MIN), (-32768, 32768));
        assert_eq!(macos_scroll_axes(i16::MAX, i16::MAX), (32767, -32767));
    }
}
