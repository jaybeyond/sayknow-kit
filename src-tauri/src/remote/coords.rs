//! Pure coordinate mapping between normalized viewer `(nx, ny)` in `0..=65535`
//! and macOS logical points / Windows physical virtual desktop coordinates.

use super::protocol::RectI32;

/// Map normalized `(nx, ny)` in `0..=65535` onto a macOS logical-point display
/// rect (preserving negative origins for secondary displays left/above main).
#[cfg_attr(not(test), allow(dead_code))]
pub fn norm_to_macos_point(nx: u16, ny: u16, bounds_logical: RectI32) -> (f64, f64) {
    let w = bounds_logical.w.max(1) as f64;
    let h = bounds_logical.h.max(1) as f64;
    let x = bounds_logical.x as f64 + (nx as f64 / 65535.0) * (w - 1.0).max(0.0);
    let y = bounds_logical.y as f64 + (ny as f64 / 65535.0) * (h - 1.0).max(0.0);
    (x, y)
}

/// Map normalized `(nx, ny)` in `0..=65535` on a selected Windows monitor
/// (physical pixel bounds) into Win32 `MOUSEEVENTF_ABSOLUTE | VIRTUALDESK`
/// coordinates in `0..=65535` over the combined virtual desktop bounds.
#[cfg_attr(not(test), allow(dead_code))]
pub fn norm_to_windows_virtual_desk(
    nx: u16,
    ny: u16,
    monitor_physical: RectI32,
    virtual_desktop: RectI32,
) -> (i32, i32) {
    let mw = monitor_physical.w.max(1) as f64;
    let mh = monitor_physical.h.max(1) as f64;
    let px = monitor_physical.x as f64 + (nx as f64 / 65535.0) * (mw - 1.0).max(0.0);
    let py = monitor_physical.y as f64 + (ny as f64 / 65535.0) * (mh - 1.0).max(0.0);

    let vw = (virtual_desktop.w.saturating_sub(1)).max(1) as f64;
    let vh = (virtual_desktop.h.saturating_sub(1)).max(1) as f64;
    let abs_x = (((px - virtual_desktop.x as f64) * 65535.0) / vw)
        .round()
        .clamp(0.0, 65535.0) as i32;
    let abs_y = (((py - virtual_desktop.y as f64) * 65535.0) / vh)
        .round()
        .clamp(0.0, 65535.0) as i32;
    (abs_x, abs_y)
}

/// Compute the combined bounding rectangle of all monitors in physical pixels.
#[cfg_attr(not(test), allow(dead_code))]
pub fn virtual_desktop_bounds(monitors: &[RectI32]) -> RectI32 {
    if monitors.is_empty() {
        return RectI32 {
            x: 0,
            y: 0,
            w: 1920,
            h: 1080,
        };
    }
    let min_x = monitors.iter().map(|m| m.x).min().unwrap_or(0);
    let min_y = monitors.iter().map(|m| m.y).min().unwrap_or(0);
    let max_x = monitors
        .iter()
        .map(|m| m.x.saturating_add(m.w as i32))
        .max()
        .unwrap_or(1920);
    let max_y = monitors
        .iter()
        .map(|m| m.y.saturating_add(m.h as i32))
        .max()
        .unwrap_or(1080);
    RectI32 {
        x: min_x,
        y: min_y,
        w: max_x.saturating_sub(min_x).max(1) as u32,
        h: max_y.saturating_sub(min_y).max(1) as u32,
    }
}

/// Map a host pointer position `(x, y)` in the same coordinate space as
/// `bounds` (logical points on macOS, physical pixels on Windows) onto
/// normalized `(nx, ny)` in `0..=65535`. Returns `None` if outside `bounds`.
#[cfg_attr(not(test), allow(dead_code))]
pub fn point_to_norm_in_rect(x: f64, y: f64, bounds: RectI32) -> Option<(u16, u16)> {
    if bounds.w == 0 || bounds.h == 0 || !x.is_finite() || !y.is_finite() {
        return None;
    }
    let min_x = bounds.x as f64;
    let min_y = bounds.y as f64;
    let max_x = min_x + bounds.w as f64;
    let max_y = min_y + bounds.h as f64;
    if x < min_x || x > max_x || y < min_y || y > max_y {
        return None;
    }
    let span_x = (bounds.w as f64 - 1.0).max(1.0);
    let span_y = (bounds.h as f64 - 1.0).max(1.0);
    let nx = (((x - min_x) / span_x) * 65535.0).round().clamp(0.0, 65535.0) as u16;
    let ny = (((y - min_y) / span_y) * 65535.0).round().clamp(0.0, 65535.0) as u16;
    Some((nx, ny))
}

/// Clamp `(w, h)` so the long edge does not exceed `max_long_edge` and both
/// dimensions are even >= 2 (required for NV12 4:2:0 subsampling on macOS and Windows).
pub fn scale_dimensions_even(w: u32, h: u32, max_long_edge: u32) -> (u16, u16) {
    let w = w.max(2);
    let h = h.max(2);
    let long = w.max(h);
    let (sw, sh) = if long > max_long_edge && max_long_edge >= 2 {
        let ratio = max_long_edge as f64 / long as f64;
        (
            ((w as f64 * ratio).round() as u32).max(2),
            ((h as f64 * ratio).round() as u32).max(2),
        )
    } else {
        (w, h)
    };
    let ew = (sw & !1).clamp(2, u16::MAX as u32) as u16;
    let eh = (sh & !1).clamp(2, u16::MAX as u32) as u16;
    (ew, eh)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_negative_origin_corners_and_center() {
        let left = RectI32 {
            x: -1920,
            y: 441,
            w: 1920,
            h: 1080,
        };
        assert_eq!(norm_to_macos_point(0, 0, left), (-1920.0, 441.0));
        let (rx, ry) = norm_to_macos_point(65535, 65535, left);
        assert!((rx - (-1.0)).abs() < 0.01);
        assert!((ry - (441.0 + 1079.0)).abs() < 0.01);
        let (cx, cy) = norm_to_macos_point(32768, 32768, left);
        assert!((cx - (-960.5)).abs() < 1.0);
        assert!((cy - (441.0 + 539.5)).abs() < 1.0);

        // Inverse point_to_norm_in_rect on negative-origin display + out-of-bounds rejection.
        assert_eq!(point_to_norm_in_rect(-1920.0, 441.0, left), Some((0, 0)));
        assert_eq!(
            point_to_norm_in_rect(-1.0, 441.0 + 1079.0, left),
            Some((65535, 65535))
        );
        assert_eq!(point_to_norm_in_rect(100.0, 500.0, left), None);
    }

    #[test]
    fn windows_mixed_dpi_negative_x_virtual_desktop_within_2px() {
        // Left 1080p at 100% (-1920..0), Right 4K at 150% (0..3840).
        let left = RectI32 {
            x: -1920,
            y: 0,
            w: 1920,
            h: 1080,
        };
        let right = RectI32 {
            x: 0,
            y: 0,
            w: 3840,
            h: 2160,
        };
        let vd = virtual_desktop_bounds(&[left, right]);
        assert_eq!(
            vd,
            RectI32 {
                x: -1920,
                y: 0,
                w: 5760,
                h: 2160
            }
        );

        // Top-left of left monitor maps to (0, 0) in virtual desktop.
        assert_eq!(norm_to_windows_virtual_desk(0, 0, left, vd), (0, 0));

        // Bottom-right of right monitor maps to (65535, 65535).
        assert_eq!(
            norm_to_windows_virtual_desk(65535, 65535, right, vd),
            (65535, 65535)
        );

        // Center of left monitor: physical (-960.5, 539.5) -> back-project within <= 2 physical px.
        let (ax, ay) = norm_to_windows_virtual_desk(32768, 32768, left, vd);
        let back_x = vd.x as f64 + (ax as f64 / 65535.0) * (vd.w - 1) as f64;
        let back_y = vd.y as f64 + (ay as f64 / 65535.0) * (vd.h - 1) as f64;
        assert!((back_x - (-960.5)).abs() <= 2.0);
        assert!((back_y - 539.5).abs() <= 2.0);
    }

    #[test]
    fn scale_dimensions_even_clamps_long_edge_and_enforces_even() {
        assert_eq!(scale_dimensions_even(3840, 2160, 1920), (1920, 1080));
        assert_eq!(scale_dimensions_even(3024, 1964, 1920), (1920, 1246));
        assert_eq!(scale_dimensions_even(2560, 1440, 1920), (1920, 1080));
        assert_eq!(scale_dimensions_even(1920, 1080, 1920), (1920, 1080));
        assert_eq!(scale_dimensions_even(1366, 768, 1920), (1366, 768));
        assert_eq!(scale_dimensions_even(1365, 767, 1920), (1364, 766));
    }
}
