//! Platform backend traits (`VideoSource`, `InputInjector`, `PowerGuard`) plus
//! deterministic in-memory `FakeSource` / `RecordingInjector` for unit & TLS
//! integration tests on both CI runners.

use std::io;
#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
use std::collections::HashSet;
#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
use std::sync::{Arc, Mutex};
#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
use std::time::Instant;
use std::time::Duration;

#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
use super::keymap::{hid_to_macos, hid_to_windows, MacKey, WinKey};
use super::protocol::{CursorMsg, InputEvent, MonitorInfo};
#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
use super::protocol::RectI32;

#[derive(Debug, Clone)]
pub struct EncodedFrame {
    pub monitor_id: String,
    pub width: u16,
    pub height: u16,
    pub key: bool,
    pub pts_us: u64,
    pub sps: Vec<u8>,
    pub pps: Vec<u8>,
    /// Pure AVCC length-prefixed slice NALUs (in-band SPS/PPS stripped).
    pub avcc_data: Vec<u8>,
}

/// Capturer + H.264 encoder fused interface per OS host backend.
pub trait VideoSource: Send + Sync {
    fn topology(&self) -> Vec<MonitorInfo>;
    fn select_monitor(&self, monitor_id: &str) -> io::Result<()>;
    fn request_keyframe(&self);
    fn set_paused(&self, paused: bool);
    fn set_bitrate_kbps(&self, bitrate_kbps: u32);
    fn next_frame(&self, timeout: Duration) -> io::Result<Option<EncodedFrame>>;
    /// Poll the current Host cursor position & shape relative to `active_monitor`.
    fn poll_cursor(&self, _active_monitor: &MonitorInfo) -> Option<CursorMsg> {
        None
    }
    fn stop(&self);
}

/// Host-side input injector. Must track held keys/buttons so `release_all()`
/// always leaves zero stuck keys on disconnect, kill, heartbeat loss, or panic.
pub trait InputInjector: Send + Sync {
    fn inject(&self, event: InputEvent, active_monitor: &MonitorInfo, all_monitors: &[MonitorInfo]);
    fn release_all(&self);
    /// Non-blocking emergency release invoked from panic hook via `try_lock`.
    fn try_emergency_release(&self);
    #[cfg(test)]
    fn held_count(&self) -> usize;
}

/// RAII power-assertion guard held only while a Host session is Active.
pub trait PowerGuard: Send + Sync {}

pub struct NoopPowerGuard;
impl PowerGuard for NoopPowerGuard {}

/// Sample Constrained Baseline Level 4.0 SPS (`avc1.42C028`) and PPS used by
/// `FakeSource` and flow/protocol tests.
#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
pub const TEST_SPS_L40: &[u8] = &[
    0x67, 0x42, 0xC0, 0x28, 0xDA, 0x01, 0xE0, 0x08, 0x9F, 0x96, 0x10,
];
#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
pub const TEST_PPS: &[u8] = &[0x68, 0xCE, 0x38, 0x80];

/// Deterministic test video source: configurable GOP (e.g. 300), retains last
/// frame so `request_keyframe` or `select_monitor` yields an immediate IDR.
#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
pub struct FakeSource {
    monitors: Mutex<Vec<MonitorInfo>>,
    selected: Mutex<String>,
    gop: u32,
    frame_idx: AtomicU32,
    need_idr: AtomicBool,
    paused: AtomicBool,
    stopped: AtomicBool,
    frame_interval: Duration,
    bitrate_kbps: AtomicU32,
    cursor: Mutex<Option<CursorMsg>>,
}

#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
impl FakeSource {
    pub fn new(gop: u32, frame_interval: Duration) -> Self {
        let monitors = vec![
            MonitorInfo {
                id: "disp-1".to_string(),
                name: "Primary".to_string(),
                bounds_logical: RectI32 {
                    x: 0,
                    y: 0,
                    w: 1920,
                    h: 1080,
                },
                bounds_physical: RectI32 {
                    x: 0,
                    y: 0,
                    w: 1920,
                    h: 1080,
                },
                scale: 1.0,
                primary: true,
            },
            MonitorInfo {
                id: "disp-2".to_string(),
                name: "Secondary".to_string(),
                bounds_logical: RectI32 {
                    x: -1920,
                    y: 0,
                    w: 1920,
                    h: 1080,
                },
                bounds_physical: RectI32 {
                    x: -1920,
                    y: 0,
                    w: 1920,
                    h: 1080,
                },
                scale: 1.0,
                primary: false,
            },
        ];
        Self {
            monitors: Mutex::new(monitors),
            selected: Mutex::new("disp-1".to_string()),
            gop: gop.max(1),
            frame_idx: AtomicU32::new(0),
            need_idr: AtomicBool::new(true),
            paused: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            frame_interval,
            bitrate_kbps: AtomicU32::new(4000),
            cursor: Mutex::new(None),
        }
    }

    #[cfg(test)]
    pub fn set_cursor(&self, cursor: Option<CursorMsg>) {
        *self.cursor.lock().unwrap() = cursor;
    }
}

#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
impl VideoSource for FakeSource {
    fn topology(&self) -> Vec<MonitorInfo> {
        self.monitors.lock().unwrap().clone()
    }

    fn select_monitor(&self, monitor_id: &str) -> io::Result<()> {
        let mons = self.monitors.lock().unwrap();
        if !mons.iter().any(|m| m.id == monitor_id) {
            return Err(io::Error::new(io::ErrorKind::NotFound, "unknown monitor"));
        }
        drop(mons);
        *self.selected.lock().unwrap() = monitor_id.to_string();
        // Immediate IDR from retained surface on monitor switch.
        self.need_idr.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn request_keyframe(&self) {
        self.need_idr.store(true, Ordering::SeqCst);
    }

    fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::SeqCst);
        if !paused {
            self.need_idr.store(true, Ordering::SeqCst);
        }
    }

    fn set_bitrate_kbps(&self, bitrate_kbps: u32) {
        self.bitrate_kbps.store(bitrate_kbps, Ordering::Relaxed);
    }

    fn next_frame(&self, timeout: Duration) -> io::Result<Option<EncodedFrame>> {
        if self.stopped.load(Ordering::SeqCst) {
            return Ok(None);
        }
        if self.paused.load(Ordering::SeqCst) {
            std::thread::sleep(timeout.min(Duration::from_millis(10)));
            return Ok(None);
        }
        if !self.frame_interval.is_zero() {
            std::thread::sleep(self.frame_interval.min(timeout));
        }
        let idx = self.frame_idx.fetch_add(1, Ordering::SeqCst);
        let forced = self.need_idr.swap(false, Ordering::SeqCst);
        let key = forced || idx.rem_euclid(self.gop) == 0;
        let monitor_id = self.selected.lock().unwrap().clone();
        // Encode a small valid 4-byte length-prefixed AVCC IDR (type 5) or non-IDR (type 1) slice.
        let nal_header = if key { 0x65u8 } else { 0x41u8 };
        let payload_len: u32 = if key { 128 } else { 32 };
        let mut avcc_data = Vec::with_capacity(4 + payload_len as usize);
        avcc_data.extend_from_slice(&payload_len.to_be_bytes());
        avcc_data.push(nal_header);
        avcc_data.resize(4 + payload_len as usize, (idx & 0xFF) as u8);
        // Slightly vary PPS byte on secondary monitor so epoch/SPS-PPS transitions are exercised.
        let mut pps = TEST_PPS.to_vec();
        if monitor_id == "disp-2" {
            pps[3] = 0x81;
        }
        Ok(Some(EncodedFrame {
            monitor_id,
            width: 1920,
            height: 1080,
            key,
            pts_us: (idx as u64) * 33_333,
            sps: TEST_SPS_L40.to_vec(),
            pps,
            avcc_data,
        }))
    }

    fn poll_cursor(&self, _active_monitor: &MonitorInfo) -> Option<CursorMsg> {
        self.cursor.lock().unwrap().clone()
    }

    fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
    }
}

#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
#[derive(Debug, Clone, PartialEq)]
pub enum RecordedAction {
    MacKeyDown(u16),
    MacKeyUp(u16),
    MacSelectInputSource,
    WinScanKey { code: u16, extended: bool, down: bool },
    WinVkKey { vk: u16, down: bool },
    MouseMove { nx: u16, ny: u16, dragged_button: Option<u8> },
    MouseButton { button: u8, down: bool, click_state: u32 },
    MouseWheel { dx: i16, dy: i16 },
    ReleaseAll,
}

#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
struct InjectorInner {
    held_keys: HashSet<u16>,
    held_buttons: HashSet<u8>,
    last_click: Option<(u8, u16, u16, Instant, u32)>,
    actions: Vec<RecordedAction>,
}

/// Deterministic injector used in unit & integration tests (verifies held-key
/// tracking, macOS drag & click-state 1/2/3, Lang1 -> `select_input_source`,
/// Windows `VK_HANGUL` without SCANCODE, and non-blocking `try_emergency_release`).
#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
pub struct RecordingInjector {
    inner: Mutex<InjectorInner>,
    release_calls: AtomicUsize,
    emulate_windows: bool,
}

#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
impl RecordingInjector {
    pub fn new(emulate_windows: bool) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(InjectorInner {
                held_keys: HashSet::new(),
                held_buttons: HashSet::new(),
                last_click: None,
                actions: Vec::new(),
            }),
            release_calls: AtomicUsize::new(0),
            emulate_windows,
        })
    }

    #[cfg(test)]
    pub fn actions(&self) -> Vec<RecordedAction> {
        self.inner.lock().unwrap().actions.clone()
    }

    #[cfg(test)]
    pub fn release_call_count(&self) -> usize {
        self.release_calls.load(Ordering::SeqCst)
    }

    fn record_release(inner: &mut InjectorInner, emulate_windows: bool) {
        let keys: Vec<u16> = inner.held_keys.drain().collect();
        for hid in keys {
            if emulate_windows {
                match hid_to_windows(hid) {
                    Some(WinKey::ScanCode { code, extended }) => inner.actions.push(
                        RecordedAction::WinScanKey {
                            code,
                            extended,
                            down: false,
                        },
                    ),
                    Some(WinKey::VirtualKey(vk)) => {
                        inner.actions.push(RecordedAction::WinVkKey { vk, down: false })
                    }
                    None => {}
                }
            } else if let Some(MacKey::VirtualKey(vk)) = hid_to_macos(hid) {
                inner.actions.push(RecordedAction::MacKeyUp(vk));
            }
        }
        let buttons: Vec<u8> = inner.held_buttons.drain().collect();
        for b in buttons {
            inner.actions.push(RecordedAction::MouseButton {
                button: b,
                down: false,
                click_state: 1,
            });
        }
        inner.actions.push(RecordedAction::ReleaseAll);
    }
}

#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
impl InputInjector for RecordingInjector {
    fn inject(&self, event: InputEvent, _active_monitor: &MonitorInfo, _all_monitors: &[MonitorInfo]) {
        let mut inner = self.inner.lock().unwrap();
        match event {
            InputEvent::MouseMove { nx, ny } => {
                let dragged_button = inner.held_buttons.iter().next().copied();
                inner.actions.push(RecordedAction::MouseMove {
                    nx,
                    ny,
                    dragged_button,
                });
            }
            InputEvent::MouseButton { button, down, nx, ny } => {
                let click_state = if down {
                    inner.held_buttons.insert(button);
                    let now = Instant::now();
                    let next = match inner.last_click {
                        Some((pb, px, py, pt, cnt))
                            if pb == button
                                && now.saturating_duration_since(pt) <= Duration::from_millis(500)
                                && (px as i32 - nx as i32).abs() <= 200
                                && (py as i32 - ny as i32).abs() <= 200 =>
                        {
                            (cnt % 3) + 1
                        }
                        _ => 1,
                    };
                    inner.last_click = Some((button, nx, ny, now, next));
                    next
                } else {
                    inner.held_buttons.remove(&button);
                    inner.last_click.map(|(_, _, _, _, c)| c).unwrap_or(1)
                };
                inner.actions.push(RecordedAction::MouseButton {
                    button,
                    down,
                    click_state,
                });
            }
            InputEvent::MouseWheel { dx, dy } => {
                inner.actions.push(RecordedAction::MouseWheel { dx, dy });
            }
            InputEvent::Key { hid, down, .. } => {
                if self.emulate_windows {
                    if let Some(wk) = hid_to_windows(hid) {
                        if down {
                            inner.held_keys.insert(hid);
                        } else {
                            inner.held_keys.remove(&hid);
                        }
                        match wk {
                            WinKey::ScanCode { code, extended } => inner.actions.push(
                                RecordedAction::WinScanKey {
                                    code,
                                    extended,
                                    down,
                                },
                            ),
                            WinKey::VirtualKey(vk) => {
                                inner.actions.push(RecordedAction::WinVkKey { vk, down })
                            }
                        }
                    }
                } else if let Some(mk) = hid_to_macos(hid) {
                    match mk {
                        MacKey::TisToggle => {
                            if down {
                                inner.actions.push(RecordedAction::MacSelectInputSource);
                            }
                        }
                        MacKey::VirtualKey(vk) => {
                            if down {
                                inner.held_keys.insert(hid);
                                inner.actions.push(RecordedAction::MacKeyDown(vk));
                            } else {
                                inner.held_keys.remove(&hid);
                                inner.actions.push(RecordedAction::MacKeyUp(vk));
                            }
                        }
                    }
                }
            }
        }
    }

    fn release_all(&self) {
        self.release_calls.fetch_add(1, Ordering::SeqCst);
        let mut inner = self.inner.lock().unwrap();
        Self::record_release(&mut inner, self.emulate_windows);
    }

    fn try_emergency_release(&self) {
        if let Ok(mut inner) = self.inner.try_lock() {
            self.release_calls.fetch_add(1, Ordering::SeqCst);
            Self::record_release(&mut inner, self.emulate_windows);
        }
    }

    #[cfg(test)]
    fn held_count(&self) -> usize {
        let inner = self.inner.lock().unwrap();
        inner.held_keys.len() + inner.held_buttons.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::keymap::HID_LANG1;

    fn dummy_mon() -> MonitorInfo {
        MonitorInfo {
            id: "m1".into(),
            name: "Main".into(),
            bounds_logical: RectI32 {
                x: 0,
                y: 0,
                w: 1920,
                h: 1080,
            },
            bounds_physical: RectI32 {
                x: 0,
                y: 0,
                w: 1920,
                h: 1080,
            },
            scale: 1.0,
            primary: true,
        }
    }

    #[test]
    fn recording_injector_macos_drag_click_state_lang1_and_release() {
        let inj = RecordingInjector::new(false);
        let m = dummy_mon();
        // Triple click -> click_state 1, 2, 3.
        for _ in 0..3 {
            inj.inject(
                InputEvent::MouseButton {
                    button: 0,
                    down: true,
                    nx: 1000,
                    ny: 1000,
                },
                &m,
                std::slice::from_ref(&m),
            );
            inj.inject(
                InputEvent::MouseButton {
                    button: 0,
                    down: false,
                    nx: 1000,
                    ny: 1000,
                },
                &m,
                std::slice::from_ref(&m),
            );
        }
        // Hold left button and move -> dragged_button = Some(0).
        inj.inject(
            InputEvent::MouseButton {
                button: 0,
                down: true,
                nx: 2000,
                ny: 2000,
            },
            &m,
            std::slice::from_ref(&m),
        );
        inj.inject(InputEvent::MouseMove { nx: 2500, ny: 2500 }, &m, std::slice::from_ref(&m));
        // Lang1 triggers select_input_source on macOS.
        inj.inject(
            InputEvent::Key {
                hid: HID_LANG1,
                down: true,
                modifiers: 0,
            },
            &m,
            std::slice::from_ref(&m),
        );
        // Hold KeyA then release_all.
        inj.inject(
            InputEvent::Key {
                hid: 4,
                down: true,
                modifiers: 0,
            },
            &m,
            std::slice::from_ref(&m),
        );
        assert_eq!(inj.held_count(), 2);
        inj.release_all();
        assert_eq!(inj.held_count(), 0);

        let acts = inj.actions();
        assert!(acts.contains(&RecordedAction::MouseButton {
            button: 0,
            down: true,
            click_state: 1
        }));
        assert!(acts.contains(&RecordedAction::MouseButton {
            button: 0,
            down: true,
            click_state: 2
        }));
        assert!(acts.contains(&RecordedAction::MouseButton {
            button: 0,
            down: true,
            click_state: 3
        }));
        assert!(acts.contains(&RecordedAction::MouseMove {
            nx: 2500,
            ny: 2500,
            dragged_button: Some(0)
        }));
        assert!(acts.contains(&RecordedAction::MacSelectInputSource));
    }

    #[test]
    fn recording_injector_windows_lang1_is_vk_hangul_without_scancode() {
        let inj = RecordingInjector::new(true);
        let m = dummy_mon();
        inj.inject(
            InputEvent::Key {
                hid: HID_LANG1,
                down: true,
                modifiers: 0,
            },
            &m,
            std::slice::from_ref(&m),
        );
        inj.release_all();
        assert_eq!(inj.held_count(), 0);
        let acts = inj.actions();
        assert!(acts.contains(&RecordedAction::WinVkKey {
            vk: 0x15,
            down: true
        }));
        assert!(acts.contains(&RecordedAction::WinVkKey {
            vk: 0x15,
            down: false
        }));
    }
}
