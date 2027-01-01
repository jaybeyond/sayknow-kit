//! macOS multi-monitor topology via CoreGraphics (thread-safe, preserves
//! negative origins for secondary displays left/above main, computes exact
//! Retina backing scale factors).

use std::ffi::c_void;

use objc2_core_graphics::CGDisplayBounds;

use crate::remote::protocol::{MonitorInfo, RectI32};

type CGDisplayModeRef = *const c_void;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGGetActiveDisplayList(
        max_displays: u32,
        active_displays: *mut u32,
        display_count: *mut u32,
    ) -> i32;
    fn CGDisplayIsMain(display: u32) -> u32;
    fn CGDisplayIsBuiltin(display: u32) -> u32;
    fn CGDisplayPixelsWide(display: u32) -> usize;
    fn CGDisplayPixelsHigh(display: u32) -> usize;
    fn CGDisplayCopyDisplayMode(display: u32) -> CGDisplayModeRef;
    fn CGDisplayModeGetPixelWidth(mode: CGDisplayModeRef) -> usize;
    fn CGDisplayModeGetPixelHeight(mode: CGDisplayModeRef) -> usize;
    fn CGDisplayModeRelease(mode: CGDisplayModeRef);
}

/// Enumerate all active macOS displays. Monitor `id` is the decimal
/// `CGDirectDisplayID` string. Logical bounds preserve negative origins.
pub fn enumerate_monitors() -> Vec<MonitorInfo> {
    let mut ids = [0u32; 32];
    let mut count: u32 = 0;
    let err = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
    if err != 0 || count == 0 {
        return Vec::new();
    }

    let mut out = Vec::with_capacity(count as usize);
    for (idx, &display_id) in ids[..count as usize].iter().enumerate() {
        let bounds = CGDisplayBounds(display_id);
        let logical_w = bounds.size.width.round().max(1.0) as u32;
        let logical_h = bounds.size.height.round().max(1.0) as u32;
        let (phys_w, phys_h) = unsafe {
            let mode = CGDisplayCopyDisplayMode(display_id);
            if !mode.is_null() {
                let pw = CGDisplayModeGetPixelWidth(mode).max(1) as u32;
                let ph = CGDisplayModeGetPixelHeight(mode).max(1) as u32;
                CGDisplayModeRelease(mode);
                (pw, ph)
            } else {
                (
                    CGDisplayPixelsWide(display_id).max(1) as u32,
                    CGDisplayPixelsHigh(display_id).max(1) as u32,
                )
            }
        };
        let scale = (phys_w as f64 / logical_w as f64).clamp(1.0, 4.0);
        let primary = unsafe { CGDisplayIsMain(display_id) != 0 };
        let builtin = unsafe { CGDisplayIsBuiltin(display_id) != 0 };
        let name = if builtin {
            "Built-in Display".to_string()
        } else {
            format!("Display {}", idx + 1)
        };
        let phys_x = (bounds.origin.x * scale).round() as i32;
        let phys_y = (bounds.origin.y * scale).round() as i32;
        out.push(MonitorInfo {
            id: display_id.to_string(),
            name,
            bounds_logical: RectI32 {
                x: bounds.origin.x.round() as i32,
                y: bounds.origin.y.round() as i32,
                w: logical_w,
                h: logical_h,
            },
            bounds_physical: RectI32 {
                x: phys_x,
                y: phys_y,
                w: phys_w,
                h: phys_h,
            },
            scale,
            primary,
        });
    }
    // Primary monitor first for deterministic defaults.
    out.sort_by(|a, b| b.primary.cmp(&a.primary).then_with(|| a.id.cmp(&b.id)));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_enumerate_monitors_is_well_formed() {
        let mons = enumerate_monitors();
        // Headless CI Mac runners may report 0 or >=1 displays; validate every entry.
        for m in &mons {
            assert!(m.id.parse::<u32>().is_ok(), "monitor id must be CGDirectDisplayID");
            assert!(m.bounds_logical.w >= 1 && m.bounds_logical.h >= 1);
            assert!(m.bounds_physical.w >= 1 && m.bounds_physical.h >= 1);
            assert!(m.scale >= 1.0 && m.scale <= 4.0);
        }
        if !mons.is_empty() {
            assert!(mons[0].primary, "primary display must sort first");
        }
    }
}
