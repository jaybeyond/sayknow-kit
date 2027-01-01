//! Windows Host power guard (L-d / §3.2.5): handle-based `PowerCreateRequest`
//! + `PowerSetRequest(DisplayRequired | SystemRequired)` + `Drop` guard
//!   (`PowerClearRequest` ×2 + `CloseHandle`).
//!
//! Thread-independent: unlike `SetThreadExecutionState`, a request created on
//! one Tokio/worker thread can be safely cleared and closed on any other thread.
//! `SetThreadExecutionState` is intentionally NEVER used.

use std::io;

use crate::remote::backend::PowerGuard;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PowerRequestKind {
    Display,
    System,
}

/// Testable backend abstraction for Windows `PowerCreateRequest` lifecycle.
pub trait PowerRequestBackend: Send + Sync {
    fn create_request(&self, reason: &str) -> io::Result<isize>;
    fn set_request(&self, handle: isize, kind: PowerRequestKind) -> io::Result<()>;
    fn clear_request(&self, handle: isize, kind: PowerRequestKind);
    fn close_handle(&self, handle: isize);
}

pub struct WinPowerRequest<B: PowerRequestBackend> {
    backend: B,
    handle: Option<isize>,
    display_set: bool,
    system_set: bool,
}

impl<B: PowerRequestBackend> WinPowerRequest<B> {
    pub fn acquire_with(backend: B, reason: &str) -> io::Result<Self> {
        let handle = backend.create_request(reason)?;
        let mut guard = Self {
            backend,
            handle: Some(handle),
            display_set: false,
            system_set: false,
        };
        guard.backend.set_request(handle, PowerRequestKind::Display)?;
        guard.display_set = true;
        guard.backend.set_request(handle, PowerRequestKind::System)?;
        guard.system_set = true;
        Ok(guard)
    }
}

impl<B: PowerRequestBackend> Drop for WinPowerRequest<B> {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            if self.display_set {
                self.backend.clear_request(handle, PowerRequestKind::Display);
                self.display_set = false;
            }
            if self.system_set {
                self.backend.clear_request(handle, PowerRequestKind::System);
                self.system_set = false;
            }
            self.backend.close_handle(handle);
        }
    }
}

impl<B: PowerRequestBackend> PowerGuard for WinPowerRequest<B> {}

#[cfg(target_os = "windows")]
pub struct Win32PowerBackend;

#[cfg(target_os = "windows")]
impl PowerRequestBackend for Win32PowerBackend {
    fn create_request(&self, reason: &str) -> io::Result<isize> {
        use windows::core::PWSTR;
        use windows::Win32::System::Power::PowerCreateRequest;
        use windows::Win32::System::Threading::{
            POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0,
        };
        const POWER_REQUEST_CONTEXT_VERSION: u32 = 0;

        let mut wide: Vec<u16> = reason.encode_utf16().chain(std::iter::once(0)).collect();
        let ctx = REASON_CONTEXT {
            Version: POWER_REQUEST_CONTEXT_VERSION,
            Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
            Reason: REASON_CONTEXT_0 {
                SimpleReasonString: PWSTR::from_raw(wide.as_mut_ptr()),
            },
        };
        let handle = unsafe { PowerCreateRequest(&ctx) }
            .map_err(|e| io::Error::other(format!("PowerCreateRequest failed: {e}")))?;
        Ok(handle.0 as isize)
    }

    fn set_request(&self, handle: isize, kind: PowerRequestKind) -> io::Result<()> {
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Power::{
            PowerRequestDisplayRequired, PowerRequestSystemRequired, PowerSetRequest,
        };
        let req_type = match kind {
            PowerRequestKind::Display => PowerRequestDisplayRequired,
            PowerRequestKind::System => PowerRequestSystemRequired,
        };
        unsafe { PowerSetRequest(HANDLE(handle as *mut core::ffi::c_void), req_type) }
            .map_err(|e| io::Error::other(format!("PowerSetRequest({kind:?}) failed: {e}")))
    }

    fn clear_request(&self, handle: isize, kind: PowerRequestKind) {
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Power::{
            PowerClearRequest, PowerRequestDisplayRequired, PowerRequestSystemRequired,
        };
        let req_type = match kind {
            PowerRequestKind::Display => PowerRequestDisplayRequired,
            PowerRequestKind::System => PowerRequestSystemRequired,
        };
        unsafe {
            let _ = PowerClearRequest(HANDLE(handle as *mut core::ffi::c_void), req_type);
        }
    }

    fn close_handle(&self, handle: isize) {
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        unsafe {
            let _ = CloseHandle(HANDLE(handle as *mut core::ffi::c_void));
        }
    }
}

#[cfg(target_os = "windows")]
impl WinPowerRequest<Win32PowerBackend> {
    pub fn acquire_live() -> io::Result<Self> {
        Self::acquire_with(Win32PowerBackend, "SayKnow Kit remote session")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Debug, PartialEq, Eq)]
    enum Op {
        Create(String),
        Set(isize, PowerRequestKind),
        Clear(isize, PowerRequestKind),
        Close(isize),
    }

    #[derive(Clone, Default)]
    struct FakePowerBackend {
        ops: Arc<Mutex<Vec<Op>>>,
        fail_system: bool,
    }

    impl PowerRequestBackend for FakePowerBackend {
        fn create_request(&self, reason: &str) -> io::Result<isize> {
            self.ops.lock().unwrap().push(Op::Create(reason.to_string()));
            Ok(0x1234)
        }

        fn set_request(&self, handle: isize, kind: PowerRequestKind) -> io::Result<()> {
            if self.fail_system && kind == PowerRequestKind::System {
                return Err(io::Error::other("injected system set failure"));
            }
            self.ops.lock().unwrap().push(Op::Set(handle, kind));
            Ok(())
        }

        fn clear_request(&self, handle: isize, kind: PowerRequestKind) {
            self.ops.lock().unwrap().push(Op::Clear(handle, kind));
        }

        fn close_handle(&self, handle: isize) {
            self.ops.lock().unwrap().push(Op::Close(handle));
        }
    }

    #[test]
    fn win_power_request_sets_clears_and_closes_across_threads() {
        let backend = FakePowerBackend::default();
        let ops = backend.ops.clone();
        let guard = WinPowerRequest::acquire_with(backend, "SayKnow Kit remote session").unwrap();
        // Move guard to a different thread before dropping (proves thread independence).
        std::thread::spawn(move || {
            drop(guard);
        })
        .join()
        .unwrap();

        assert_eq!(
            *ops.lock().unwrap(),
            vec![
                Op::Create("SayKnow Kit remote session".into()),
                Op::Set(0x1234, PowerRequestKind::Display),
                Op::Set(0x1234, PowerRequestKind::System),
                Op::Clear(0x1234, PowerRequestKind::Display),
                Op::Clear(0x1234, PowerRequestKind::System),
                Op::Close(0x1234),
            ]
        );
    }

    #[test]
    fn win_power_request_cleans_up_display_if_system_set_fails() {
        let backend = FakePowerBackend {
            ops: Arc::new(Mutex::new(Vec::new())),
            fail_system: true,
        };
        let ops = backend.ops.clone();
        assert!(WinPowerRequest::acquire_with(backend, "test").is_err());
        assert_eq!(
            *ops.lock().unwrap(),
            vec![
                Op::Create("test".into()),
                Op::Set(0x1234, PowerRequestKind::Display),
                Op::Clear(0x1234, PowerRequestKind::Display),
                Op::Close(0x1234),
            ]
        );
    }
}
