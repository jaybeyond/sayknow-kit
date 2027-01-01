//! Windows Host backend (M3 / §3.3.3, F1, A4-3, L-c, L-d):
//! - Strict F1 Host capability probe (`LoadLibraryExW("mfplat.dll", LOAD_LIBRARY_SEARCH_SYSTEM32)`
//!   -> `requires_mfp` BEFORE `GetProcAddress("MFTEnum2")` -> `requires_os_1703`).
//! - Adapter-owning D3D11 + DXGI Desktop Duplication + `ID3D11VideoProcessor` BGRA->NV12.
//! - `MFTEnum2` with `MFT_ENUM_ADAPTER_LUID` pinning + B-frame check + SW MFT fallback
//!   + runtime `GetProcAddress` loading (zero load-time `MFPlat.DLL` / `MF.DLL` imports).
//! - `SendInput` scancode + VK-only `VK_HANGUL`/`VK_HANJA` + virtual desktop mouse.
//! - Handle-based `WinPowerRequest` Drop guard (never `SetThreadExecutionState`).
//! - Win32 clipboard write with `CanIncludeInClipboardHistory=0` / `CanUploadToCloudClipboard=0`.

pub mod capture;
pub mod clipboard;
pub mod convert;
pub mod encode;
pub mod input;
pub mod monitors;
pub mod power;

#[cfg(target_os = "windows")]
use std::sync::Arc;

#[cfg(target_os = "windows")]
use crate::remote::backend::{InputInjector, PowerGuard, VideoSource};
use crate::remote::HostCapability;

/// Abstraction for the F1 Windows capability probe so strict probe order
/// (`mfplat.dll` BEFORE `MFTEnum2`) is unit-tested on both macOS and Windows.
pub trait MfProbeBackend {
    /// Step 1: check `LoadLibraryExW("mfplat.dll", LOAD_LIBRARY_SEARCH_SYSTEM32)`.
    fn load_mfplat_system32(&self) -> bool;
    /// Step 2: check `GetProcAddress(h_mfplat, "MFTEnum2")`.
    /// MUST ONLY be called when step 1 returned `true`.
    fn has_mft_enum2(&self) -> bool;
}

/// Strict F1 Host capability probe order (§3.3.3):
/// 1. Missing `mfplat.dll` -> `requires_mfp` (Windows N/KN Media Feature Pack).
/// 2. Present `mfplat.dll` + missing `MFTEnum2` -> `requires_os_1703`.
/// 3. Both present -> supported.
pub fn probe_host_capability<P: MfProbeBackend>(probe: &P) -> HostCapability {
    if !probe.load_mfplat_system32() {
        return HostCapability {
            supported: false,
            reason_code: Some("requires_mfp"),
        };
    }
    if !probe.has_mft_enum2() {
        return HostCapability {
            supported: false,
            reason_code: Some("requires_os_1703"),
        };
    }
    HostCapability {
        supported: true,
        reason_code: None,
    }
}

#[cfg(target_os = "windows")]
struct Win32MfProbe {
    handle: std::sync::Mutex<Option<windows::Win32::Foundation::HMODULE>>,
}

#[cfg(target_os = "windows")]
impl Win32MfProbe {
    fn new() -> Self {
        Self {
            handle: std::sync::Mutex::new(None),
        }
    }
}

#[cfg(target_os = "windows")]
impl Drop for Win32MfProbe {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.handle.lock() {
            if let Some(h) = guard.take() {
                unsafe {
                    let _ = windows::Win32::Foundation::FreeLibrary(h);
                }
            }
        }
    }
}

#[cfg(target_os = "windows")]
impl MfProbeBackend for Win32MfProbe {
    fn load_mfplat_system32(&self) -> bool {
        use windows::core::w;
        use windows::Win32::System::LibraryLoader::{
            LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
        };
        match unsafe { LoadLibraryExW(w!("mfplat.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32) } {
            Ok(h) if !h.is_invalid() => {
                *self.handle.lock().unwrap() = Some(h);
                true
            }
            _ => false,
        }
    }

    fn has_mft_enum2(&self) -> bool {
        use windows::core::s;
        use windows::Win32::System::LibraryLoader::GetProcAddress;
        let guard = self.handle.lock().unwrap();
        let Some(h) = *guard else {
            return false;
        };
        unsafe { GetProcAddress(h, s!("MFTEnum2")).is_some() }
    }
}

#[cfg(target_os = "windows")]
pub fn host_capability() -> HostCapability {
    let probe = Win32MfProbe::new();
    probe_host_capability(&probe)
}

#[cfg(target_os = "windows")]
pub fn create_video_source() -> Arc<dyn VideoSource> {
    Arc::new(capture::WinScreenSource::start())
}

#[cfg(target_os = "windows")]
pub fn create_input_injector() -> Arc<dyn InputInjector> {
    input::WinInputInjector::new()
}

#[cfg(target_os = "windows")]
pub fn acquire_power_guard() -> Box<dyn PowerGuard> {
    match power::WinPowerRequest::acquire_live() {
        Ok(guard) => Box::new(guard),
        Err(e) => {
            log::warn!("remote windows power: PowerCreateRequest failed: {e}");
            Box::new(crate::remote::backend::NoopPowerGuard)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct FakeProbe {
        has_mfplat: bool,
        has_mft_enum2: bool,
        mfplat_calls: AtomicUsize,
        enum2_calls: AtomicUsize,
        mfplat_checked_first: AtomicBool,
    }

    impl FakeProbe {
        fn new(has_mfplat: bool, has_mft_enum2: bool) -> Self {
            Self {
                has_mfplat,
                has_mft_enum2,
                mfplat_calls: AtomicUsize::new(0),
                enum2_calls: AtomicUsize::new(0),
                mfplat_checked_first: AtomicBool::new(false),
            }
        }
    }

    impl MfProbeBackend for FakeProbe {
        fn load_mfplat_system32(&self) -> bool {
            self.mfplat_calls.fetch_add(1, Ordering::SeqCst);
            if self.enum2_calls.load(Ordering::SeqCst) == 0 {
                self.mfplat_checked_first.store(true, Ordering::SeqCst);
            }
            self.has_mfplat
        }

        fn has_mft_enum2(&self) -> bool {
            self.enum2_calls.fetch_add(1, Ordering::SeqCst);
            self.has_mft_enum2
        }
    }

    #[test]
    fn f1_missing_mfplat_returns_requires_mfp_without_probing_mftenum2() {
        let probe = FakeProbe::new(false, true);
        let cap = probe_host_capability(&probe);
        assert!(!cap.supported);
        assert_eq!(cap.reason_code, Some("requires_mfp"));
        assert_eq!(probe.mfplat_calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            probe.enum2_calls.load(Ordering::SeqCst),
            0,
            "MFTEnum2 must NEVER be probed when mfplat.dll is missing"
        );
    }

    #[test]
    fn f1_present_mfplat_missing_mftenum2_returns_requires_os_1703() {
        let probe = FakeProbe::new(true, false);
        let cap = probe_host_capability(&probe);
        assert!(!cap.supported);
        assert_eq!(cap.reason_code, Some("requires_os_1703"));
        assert!(probe.mfplat_checked_first.load(Ordering::SeqCst));
        assert_eq!(probe.mfplat_calls.load(Ordering::SeqCst), 1);
        assert_eq!(probe.enum2_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn f1_both_mfplat_and_mftenum2_supported() {
        let probe = FakeProbe::new(true, true);
        let cap = probe_host_capability(&probe);
        assert!(cap.supported);
        assert_eq!(cap.reason_code, None);
        assert!(probe.mfplat_checked_first.load(Ordering::SeqCst));
    }
}
