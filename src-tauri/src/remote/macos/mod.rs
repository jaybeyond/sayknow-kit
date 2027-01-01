//! macOS Host backend (M2 / §3.3.1): ScreenCaptureKit + VideoToolbox +
//! CGEvent + TIS + IOKit/NSProcessInfo power guard + TCC preflight.

pub mod capture;
pub mod encode;
pub mod ime;
pub mod input;
pub mod monitors;
pub mod power;

use std::sync::Arc;

use tauri::AppHandle;

use crate::remote::backend::{InputInjector, PowerGuard, VideoSource};
use crate::remote::{HostCapability, RemotePermissionsStatus};

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

/// Host capability check guarded by `objc2::available!(macos = 12.3)`.
pub fn host_capability() -> HostCapability {
    if objc2::available!(macos = 12.3) {
        HostCapability {
            supported: true,
            reason_code: None,
        }
    } else {
        HostCapability {
            supported: false,
            reason_code: Some("requires_os_12_3"),
        }
    }
}

/// Non-prompting TCC permission preflight for Screen Recording & Accessibility.
pub fn permissions_status() -> RemotePermissionsStatus {
    RemotePermissionsStatus {
        screen_recording: unsafe { CGPreflightScreenCaptureAccess() },
        accessibility: crate::accessibility_backlight::is_trusted(false),
    }
}

/// Prompt macOS for Screen Recording permission once (explicit user click).
pub fn request_screen_recording() -> bool {
    unsafe { CGRequestScreenCaptureAccess() }
}

pub fn create_video_source(app: AppHandle) -> Arc<dyn VideoSource> {
    Arc::new(capture::MacScreenSource::start(Some(app)))
}

pub fn create_input_injector(app: AppHandle, use_ctrl_space_fallback: bool) -> Arc<dyn InputInjector> {
    input::MacInputInjector::new(Some(app), use_ctrl_space_fallback)
}

pub fn acquire_power_guard() -> Box<dyn PowerGuard> {
    Box::new(power::MacPowerGuard::acquire())
}
