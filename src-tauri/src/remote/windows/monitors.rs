//! Windows monitor enumeration (`EnumDisplayMonitors` + `GetMonitorInfoW` +
//! `GetDpiForMonitor` Per-Monitor-V2) and DXGI output -> owning `IDXGIAdapter1`
//! LUID resolution.

/// Pack a Win32 `LUID { LowPart, HighPart }` into the `u64` layout expected by
/// `IMFAttributes::SetUINT64(&MFT_ENUM_ADAPTER_LUID, luid)`.
pub fn pack_luid(low_part: u32, high_part: i32) -> u64 {
    ((high_part as u32 as u64) << 32) | (low_part as u64)
}

#[cfg(target_os = "windows")]
mod imp {
    use std::io;

    use windows::core::{Interface, BOOL};
    use windows::Win32::Foundation::{LPARAM, RECT};
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput1,
    };
    use windows::Win32::Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW,
    };
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
    use windows::Win32::UI::WindowsAndMessaging::MONITORINFOF_PRIMARY;

    use super::pack_luid;
    use crate::remote::protocol::{MonitorInfo, RectI32};

    fn utf16_cstr_to_string(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len])
    }

    unsafe extern "system" fn enum_monitor_proc(
        hmon: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        data: LPARAM,
    ) -> BOOL {
        let out = &mut *(data.0 as *mut Vec<MonitorInfo>);
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        if !GetMonitorInfoW(hmon, &mut info as *mut MONITORINFOEXW as *mut MONITORINFO).as_bool() {
            return BOOL(1);
        }

        let r = info.monitorInfo.rcMonitor;
        let phys_w = (r.right - r.left).max(1) as u32;
        let phys_h = (r.bottom - r.top).max(1) as u32;

        let mut dpi_x: u32 = 96;
        let mut dpi_y: u32 = 96;
        let scale = if GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y).is_ok()
            && dpi_x >= 48
        {
            dpi_x as f32 / 96.0
        } else {
            1.0
        };

        let device_name = utf16_cstr_to_string(&info.szDevice);
        let primary = (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;
        let short_name = device_name
            .trim_start_matches(r"\\.\")
            .to_string();
        let display_name = if short_name.is_empty() {
            format!("Display {}", out.len() + 1)
        } else if primary {
            format!("{short_name} (Primary)")
        } else {
            short_name
        };

        out.push(MonitorInfo {
            id: device_name,
            name: display_name,
            bounds_logical: RectI32 {
                x: (r.left as f32 / scale).round() as i32,
                y: (r.top as f32 / scale).round() as i32,
                w: ((phys_w as f32 / scale).round() as u32).max(1),
                h: ((phys_h as f32 / scale).round() as u32).max(1),
            },
            bounds_physical: RectI32 {
                x: r.left,
                y: r.top,
                w: phys_w,
                h: phys_h,
            },
            scale: scale as f64,
            primary,
        });
        BOOL(1)
    }

    pub fn list_monitors() -> Vec<MonitorInfo> {
        let mut out: Vec<MonitorInfo> = Vec::new();
        let ptr = &mut out as *mut Vec<MonitorInfo> as isize;
        unsafe {
            let _ = EnumDisplayMonitors(None, None, Some(enum_monitor_proc), LPARAM(ptr));
        }
        out.sort_by(|a, b| b.primary.cmp(&a.primary).then_with(|| a.id.cmp(&b.id)));
        out
    }

    pub struct DxgiOutputTarget {
        pub adapter: IDXGIAdapter1,
        pub output: IDXGIOutput1,
        pub adapter_luid: u64,
        pub device_name: String,
        pub width: u32,
        pub height: u32,
    }

    /// Locate the DXGI output matching `target_device` (e.g. `\\.\DISPLAY1`)
    /// along with its owning `IDXGIAdapter1` and adapter LUID. If `target_device`
    /// is `None` or no longer attached, falls back to the first attached output.
    pub fn find_output_and_adapter_luid(
        target_device: Option<&str>,
    ) -> io::Result<DxgiOutputTarget> {
        let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }
            .map_err(|e| io::Error::other(format!("CreateDXGIFactory1: {e}")))?;

        let mut fallback: Option<DxgiOutputTarget> = None;
        let mut adapter_idx = 0u32;
        loop {
            let adapter = match unsafe { factory.EnumAdapters1(adapter_idx) } {
                Ok(a) => a,
                Err(_) => break,
            };
            adapter_idx += 1;

            let adapter_desc = match unsafe { adapter.GetDesc1() } {
                Ok(d) => d,
                Err(_) => continue,
            };
            let luid = pack_luid(adapter_desc.AdapterLuid.LowPart, adapter_desc.AdapterLuid.HighPart);

            let mut out_idx = 0u32;
            loop {
                let output = match unsafe { adapter.EnumOutputs(out_idx) } {
                    Ok(o) => o,
                    Err(_) => break,
                };
                out_idx += 1;

                let desc = match unsafe { output.GetDesc() } {
                    Ok(d) => d,
                    Err(_) => continue,
                };
                if !desc.AttachedToDesktop.as_bool() {
                    continue;
                }
                let output1: IDXGIOutput1 = match output.cast() {
                    Ok(o) => o,
                    Err(_) => continue,
                };
                let dev_name = utf16_cstr_to_string(&desc.DeviceName);
                let rect = desc.DesktopCoordinates;
                let width = (rect.right - rect.left).max(1) as u32;
                let height = (rect.bottom - rect.top).max(1) as u32;

                let candidate = DxgiOutputTarget {
                    adapter: adapter.clone(),
                    output: output1,
                    adapter_luid: luid,
                    device_name: dev_name.clone(),
                    width,
                    height,
                };

                if let Some(wanted) = target_device {
                    if dev_name.eq_ignore_ascii_case(wanted) {
                        return Ok(candidate);
                    }
                    if fallback.is_none() {
                        fallback = Some(candidate);
                    }
                } else {
                    return Ok(candidate);
                }
            }
        }

        fallback.ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "no attached DXGI desktop output found",
            )
        })
    }
}

#[cfg(target_os = "windows")]
pub use imp::{find_output_and_adapter_luid, list_monitors, DxgiOutputTarget};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pack_luid_preserves_low_and_signed_high_parts() {
        assert_eq!(pack_luid(0x1234_5678, 0x0000_0001), 0x0000_0001_1234_5678);
        assert_eq!(pack_luid(0xDEAD_BEEF, -1), 0xFFFF_FFFF_DEAD_BEEF);
        assert_eq!(pack_luid(0, 0), 0);
    }
}
