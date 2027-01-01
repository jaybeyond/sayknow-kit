//! Windows Host input injector (`SendInput`):
//! - Normal keys: `KEYEVENTF_SCANCODE` (+ `KEYEVENTF_EXTENDEDKEY`) from `keymap::hid_to_windows`.
//! - VK-only keys (`VK_HANGUL`, `VK_HANJA`, media keys): `wVk` ONLY (never `KEYEVENTF_SCANCODE`).
//! - Mouse: `MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK` using `coords::norm_to_windows_virtual_desk`.
//! - Tracks every held key and mouse button; `release_all()` and non-blocking
//!   `try_emergency_release()` guarantee zero stuck inputs on end/kill/panic.

#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
const WHEEL_DELTA: i32 = 120;

/// Portable wheel notch accumulator converting protocol signed scroll deltas
/// into multiples of Windows `WHEEL_DELTA` (120) while retaining remainders.
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
#[derive(Debug, Default)]
struct WheelAccumulator {
    x: i32,
    y: i32,
}

#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
impl WheelAccumulator {
    fn push(&mut self, dx: i16, dy: i16) -> (Option<i32>, Option<i32>) {
        self.y = self.y.saturating_add(i32::from(dy));
        let emit_y = if self.y.abs() >= WHEEL_DELTA {
            let emit = (self.y / WHEEL_DELTA) * WHEEL_DELTA;
            self.y -= emit;
            Some(emit)
        } else {
            None
        };
        self.x = self.x.saturating_add(i32::from(dx));
        let emit_x = if self.x.abs() >= WHEEL_DELTA {
            let emit = (self.x / WHEEL_DELTA) * WHEEL_DELTA;
            self.x -= emit;
            Some(emit)
        } else {
            None
        };
        (emit_x, emit_y)
    }

    fn reset(&mut self) {
        self.x = 0;
        self.y = 0;
    }
}

/// Portable mapping of protocol mouse button indices (`0..=4`) + press state
/// into Win32 `MOUSEEVENTF_*` action kinds and `mouseData` values.
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WinMouseButtonAction {
    LeftDown,
    LeftUp,
    RightDown,
    RightUp,
    MiddleDown,
    MiddleUp,
    XDown(u32),
    XUp(u32),
}

#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
const XBUTTON1_DATA: u32 = 0x0001;
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
const XBUTTON2_DATA: u32 = 0x0002;

#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
fn map_mouse_button(button: u8, down: bool) -> Option<WinMouseButtonAction> {
    match (button, down) {
        (0, true) => Some(WinMouseButtonAction::LeftDown),
        (0, false) => Some(WinMouseButtonAction::LeftUp),
        (1, true) => Some(WinMouseButtonAction::RightDown),
        (1, false) => Some(WinMouseButtonAction::RightUp),
        (2, true) => Some(WinMouseButtonAction::MiddleDown),
        (2, false) => Some(WinMouseButtonAction::MiddleUp),
        (3, true) => Some(WinMouseButtonAction::XDown(XBUTTON1_DATA)),
        (3, false) => Some(WinMouseButtonAction::XUp(XBUTTON1_DATA)),
        (4, true) => Some(WinMouseButtonAction::XDown(XBUTTON2_DATA)),
        (4, false) => Some(WinMouseButtonAction::XUp(XBUTTON2_DATA)),
        _ => None,
    }
}

#[cfg(target_os = "windows")]
mod imp {
    use std::collections::HashSet;
    use std::sync::{Arc, Mutex};

    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
        KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, MOUSEEVENTF_ABSOLUTE,
        MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
        MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
        MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP,
        MOUSEINPUT, VIRTUAL_KEY,
    };

    use super::{map_mouse_button, WheelAccumulator, WinMouseButtonAction};
    use crate::remote::backend::InputInjector;
    use crate::remote::coords::{norm_to_windows_virtual_desk, virtual_desktop_bounds};
    use crate::remote::keymap::{hid_to_windows, WinKey};
    use crate::remote::protocol::{InputEvent, MonitorInfo};

    struct WinInjectorState {
        held_keys: HashSet<u16>,
        held_buttons: HashSet<u8>,
        wheel: WheelAccumulator,
    }

    pub struct WinInputInjector {
        state: Mutex<WinInjectorState>,
    }

    impl WinInputInjector {
        pub fn new() -> Arc<Self> {
            Arc::new(Self {
                state: Mutex::new(WinInjectorState {
                    held_keys: HashSet::new(),
                    held_buttons: HashSet::new(),
                    wheel: WheelAccumulator::default(),
                }),
            })
        }

        fn send_one(input: INPUT) {
            unsafe {
                let _ = SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
            }
        }

        fn key_input(wk: WinKey, down: bool) -> INPUT {
            let (w_vk, w_scan, mut flags) = match wk {
                WinKey::ScanCode { code, extended } => {
                    let mut f = KEYEVENTF_SCANCODE;
                    if extended {
                        f |= KEYEVENTF_EXTENDEDKEY;
                    }
                    (VIRTUAL_KEY(0), code, f)
                }
                WinKey::VirtualKey(vk) => (VIRTUAL_KEY(vk), 0, KEYBD_EVENT_FLAGS(0)),
            };
            if !down {
                flags |= KEYEVENTF_KEYUP;
            }
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: w_vk,
                        wScan: w_scan,
                        dwFlags: flags,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            }
        }

        fn mouse_button_flags(
            button: u8,
            down: bool,
        ) -> Option<(windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS, u32)> {
            match map_mouse_button(button, down)? {
                WinMouseButtonAction::LeftDown => Some((MOUSEEVENTF_LEFTDOWN, 0)),
                WinMouseButtonAction::LeftUp => Some((MOUSEEVENTF_LEFTUP, 0)),
                WinMouseButtonAction::RightDown => Some((MOUSEEVENTF_RIGHTDOWN, 0)),
                WinMouseButtonAction::RightUp => Some((MOUSEEVENTF_RIGHTUP, 0)),
                WinMouseButtonAction::MiddleDown => Some((MOUSEEVENTF_MIDDLEDOWN, 0)),
                WinMouseButtonAction::MiddleUp => Some((MOUSEEVENTF_MIDDLEUP, 0)),
                WinMouseButtonAction::XDown(d) => Some((MOUSEEVENTF_XDOWN, d)),
                WinMouseButtonAction::XUp(d) => Some((MOUSEEVENTF_XUP, d)),
            }
        }

        fn release_locked(st: &mut WinInjectorState) {
            let mut batch: Vec<INPUT> = Vec::new();
            for hid in st.held_keys.drain() {
                if let Some(wk) = hid_to_windows(hid) {
                    batch.push(Self::key_input(wk, false));
                }
            }
            for button in st.held_buttons.drain() {
                if let Some((flags, mouse_data)) = Self::mouse_button_flags(button, false) {
                    batch.push(INPUT {
                        r#type: INPUT_MOUSE,
                        Anonymous: INPUT_0 {
                            mi: MOUSEINPUT {
                                dx: 0,
                                dy: 0,
                                mouseData: mouse_data,
                                dwFlags: flags,
                                time: 0,
                                dwExtraInfo: 0,
                            },
                        },
                    });
                }
            }
            st.wheel.reset();
            if !batch.is_empty() {
                unsafe {
                    let _ = SendInput(&batch, std::mem::size_of::<INPUT>() as i32);
                }
            }
        }
    }

    impl InputInjector for WinInputInjector {
        fn inject(
            &self,
            event: InputEvent,
            active_monitor: &MonitorInfo,
            all_monitors: &[MonitorInfo],
        ) {
            let mut st = self.state.lock().unwrap();
            match event {
                InputEvent::MouseMove { nx, ny } => {
                    let phys: Vec<_> = all_monitors.iter().map(|m| m.bounds_physical).collect();
                    let vd = virtual_desktop_bounds(&phys);
                    let (ax, ay) =
                        norm_to_windows_virtual_desk(nx, ny, active_monitor.bounds_physical, vd);
                    Self::send_one(INPUT {
                        r#type: INPUT_MOUSE,
                        Anonymous: INPUT_0 {
                            mi: MOUSEINPUT {
                                dx: ax,
                                dy: ay,
                                mouseData: 0,
                                dwFlags: MOUSEEVENTF_MOVE
                                    | MOUSEEVENTF_ABSOLUTE
                                    | MOUSEEVENTF_VIRTUALDESK,
                                time: 0,
                                dwExtraInfo: 0,
                            },
                        },
                    });
                }
                InputEvent::MouseButton {
                    button,
                    down,
                    nx,
                    ny,
                } => {
                    let Some((btn_flags, mouse_data)) = Self::mouse_button_flags(button, down)
                    else {
                        return;
                    };
                    if down {
                        st.held_buttons.insert(button);
                    } else {
                        st.held_buttons.remove(&button);
                    }
                    let phys: Vec<_> = all_monitors.iter().map(|m| m.bounds_physical).collect();
                    let vd = virtual_desktop_bounds(&phys);
                    let (ax, ay) =
                        norm_to_windows_virtual_desk(nx, ny, active_monitor.bounds_physical, vd);
                    Self::send_one(INPUT {
                        r#type: INPUT_MOUSE,
                        Anonymous: INPUT_0 {
                            mi: MOUSEINPUT {
                                dx: ax,
                                dy: ay,
                                mouseData: mouse_data,
                                dwFlags: MOUSEEVENTF_MOVE
                                    | MOUSEEVENTF_ABSOLUTE
                                    | MOUSEEVENTF_VIRTUALDESK
                                    | btn_flags,
                                time: 0,
                                dwExtraInfo: 0,
                            },
                        },
                    });
                }
                InputEvent::MouseWheel { dx, dy } => {
                    // Protocol sends signed scroll units; accumulate toward WHEEL_DELTA (120).
                    let (emit_x, emit_y) = st.wheel.push(dx, dy);
                    if let Some(emit) = emit_y {
                        Self::send_one(INPUT {
                            r#type: INPUT_MOUSE,
                            Anonymous: INPUT_0 {
                                mi: MOUSEINPUT {
                                    dx: 0,
                                    dy: 0,
                                    mouseData: emit as u32,
                                    dwFlags: MOUSEEVENTF_WHEEL,
                                    time: 0,
                                    dwExtraInfo: 0,
                                },
                            },
                        });
                    }
                    if let Some(emit) = emit_x {
                        Self::send_one(INPUT {
                            r#type: INPUT_MOUSE,
                            Anonymous: INPUT_0 {
                                mi: MOUSEINPUT {
                                    dx: 0,
                                    dy: 0,
                                    mouseData: emit as u32,
                                    dwFlags: MOUSEEVENTF_HWHEEL,
                                    time: 0,
                                    dwExtraInfo: 0,
                                },
                            },
                        });
                    }
                }
                InputEvent::Key { hid, down, .. } => {
                    let Some(wk) = hid_to_windows(hid) else {
                        return;
                    };
                    if down {
                        st.held_keys.insert(hid);
                    } else {
                        st.held_keys.remove(&hid);
                    }
                    Self::send_one(Self::key_input(wk, down));
                }
            }
        }

        fn release_all(&self) {
            let mut st = self.state.lock().unwrap();
            Self::release_locked(&mut st);
        }

        fn try_emergency_release(&self) {
            if let Ok(mut st) = self.state.try_lock() {
                Self::release_locked(&mut st);
            }
        }

        #[cfg(test)]
        fn held_count(&self) -> usize {
            let st = self.state.lock().unwrap();
            st.held_keys.len() + st.held_buttons.len()
        }
    }
}

#[cfg(target_os = "windows")]
pub use imp::WinInputInjector;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wheel_accumulator_emits_wheel_delta_multiples_and_preserves_remainder() {
        let mut acc = WheelAccumulator::default();
        assert_eq!(acc.push(50, 60), (None, None));
        assert_eq!(acc.push(80, 90), (Some(120), Some(120)));
        // Remainders: x=10, y=30. Next negative push crosses -120 on y.
        assert_eq!(acc.push(0, -150), (None, Some(-120)));
        // Multi-notch jump emits exact multiple and leaves remainder.
        assert_eq!(acc.push(250, 0), (Some(240), None));
        acc.reset();
        assert_eq!(acc.push(119, -119), (None, None));
    }

    #[test]
    fn map_mouse_button_covers_buttons_0_to_4_and_rejects_unknown() {
        assert_eq!(map_mouse_button(0, true), Some(WinMouseButtonAction::LeftDown));
        assert_eq!(map_mouse_button(0, false), Some(WinMouseButtonAction::LeftUp));
        assert_eq!(map_mouse_button(1, true), Some(WinMouseButtonAction::RightDown));
        assert_eq!(map_mouse_button(1, false), Some(WinMouseButtonAction::RightUp));
        assert_eq!(map_mouse_button(2, true), Some(WinMouseButtonAction::MiddleDown));
        assert_eq!(map_mouse_button(2, false), Some(WinMouseButtonAction::MiddleUp));
        assert_eq!(
            map_mouse_button(3, true),
            Some(WinMouseButtonAction::XDown(XBUTTON1_DATA))
        );
        assert_eq!(
            map_mouse_button(3, false),
            Some(WinMouseButtonAction::XUp(XBUTTON1_DATA))
        );
        assert_eq!(
            map_mouse_button(4, true),
            Some(WinMouseButtonAction::XDown(XBUTTON2_DATA))
        );
        assert_eq!(
            map_mouse_button(4, false),
            Some(WinMouseButtonAction::XUp(XBUTTON2_DATA))
        );
        assert_eq!(map_mouse_button(5, true), None);
        assert_eq!(map_mouse_button(255, false), None);
    }
}
