//! macOS Host power & App Nap guard (§3.2.5): holds both an IOKit
//! `PreventUserIdleDisplaySleep` assertion and an `NSProcessInfo` activity
//! token while a Host session is Active, releasing both deterministically on Drop.

use core_foundation::base::TCFType;
use core_foundation::string::{CFString, CFStringRef};
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_foundation::{NSActivityOptions, NSObjectProtocol, NSProcessInfo, NSString};

use crate::remote::backend::PowerGuard;

type IOPMAssertionID = u32;
type IOPMAssertionLevel = u32;
const K_IOPM_ASSERTION_LEVEL_ON: IOPMAssertionLevel = 255;

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOPMAssertionCreateWithName(
        assertion_type: CFStringRef,
        assertion_level: IOPMAssertionLevel,
        assertion_name: CFStringRef,
        assertion_id: *mut IOPMAssertionID,
    ) -> i32;
    fn IOPMAssertionRelease(assertion_id: IOPMAssertionID) -> i32;
}

/// Wrapper marking the `NSProcessInfo` activity token `Send + Sync`.
/// Apple documents `NSProcessInfo.endActivity:` as safe to call from any thread.
struct ActivityToken(Retained<ProtocolObject<dyn NSObjectProtocol>>);
unsafe impl Send for ActivityToken {}
unsafe impl Sync for ActivityToken {}

pub struct MacPowerGuard {
    assertion_id: Option<IOPMAssertionID>,
    activity: Option<ActivityToken>,
}

impl MacPowerGuard {
    pub fn acquire() -> Self {
        let assertion_type = CFString::new("PreventUserIdleDisplaySleep");
        let reason = CFString::new("SayKnow Kit remote session");
        let mut id: IOPMAssertionID = 0;
        let rc = unsafe {
            IOPMAssertionCreateWithName(
                assertion_type.as_concrete_TypeRef(),
                K_IOPM_ASSERTION_LEVEL_ON,
                reason.as_concrete_TypeRef(),
                &mut id,
            )
        };
        let assertion_id = if rc == 0 {
            Some(id)
        } else {
            log::warn!("remote macos power: IOPMAssertionCreateWithName failed rc={rc}");
            None
        };

        let activity = objc2::rc::autoreleasepool(|_| {
            let info = NSProcessInfo::processInfo();
            let opts = NSActivityOptions::UserInitiated
                | NSActivityOptions::IdleDisplaySleepDisabled;
            let token = info.beginActivityWithOptions_reason(
                opts,
                &NSString::from_str("SayKnow Kit remote session"),
            );
            Some(ActivityToken(token))
        });

        Self {
            assertion_id,
            activity,
        }
    }

    #[cfg(test)]
    fn has_iopm_assertion(&self) -> bool {
        self.assertion_id.is_some()
    }
}

impl Drop for MacPowerGuard {
    fn drop(&mut self) {
        if let Some(id) = self.assertion_id.take() {
            unsafe {
                let _ = IOPMAssertionRelease(id);
            }
        }
        if let Some(token) = self.activity.take() {
            objc2::rc::autoreleasepool(|_| {
                let info = NSProcessInfo::processInfo();
                unsafe {
                    info.endActivity(&token.0);
                }
            });
        }
    }
}

impl PowerGuard for MacPowerGuard {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mac_power_guard_acquires_and_drops_cleanly() {
        let guard = MacPowerGuard::acquire();
        assert!(guard.has_iopm_assertion());
        assert!(guard.activity.is_some());
        drop(guard);
    }
}
