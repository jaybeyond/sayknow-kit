//! Windows DXGI Desktop Duplication capture + GPU/SW NV12 conversion +
//! Media Foundation H.264 encode (`WinScreenSource` implementing `VideoSource`)
//! + DXGI pointer position & shape conversion (§2(d), §3.1, §3.3.3).
//!
//! Key invariants (§3.3.3):
//! - D3D11 device is ALWAYS created on the exact `IDXGIAdapter1` owning the
//!   selected `IDXGIOutput` (never default adapter).
//! - Retries `DuplicateOutput` on owning adapter on `E_INVALIDARG`; surfaces
//!   `capture_unsupported_adapter` on `DXGI_ERROR_UNSUPPORTED`; re-initializes
//!   on `DXGI_ERROR_ACCESS_LOST`.
//! - Retains the last captured frame (`last_bgra_tex` on GPU or `last_cpu_bgra`
//!   in SW mode) so static-screen monitor switches, unpause, and `request_keyframe`
//!   emit an immediate IDR without waiting for screen motion.

use std::collections::VecDeque;
use std::sync::Mutex;

use crate::remote::coords::point_to_norm_in_rect;
use crate::remote::protocol::{CursorMsg, RectI32};

/// Bounded outbound frame queue helper used by `WinScreenSource`. Returns
/// `true` iff an already-encoded frame had to be dropped due to congestion so
/// the caller forces an immediate IDR and steps bitrate down (§3.1).
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
fn push_bounded_frame<T>(frames: &mut VecDeque<T>, cap: usize, item: T) -> bool {
    let mut dropped = false;
    while frames.len() >= cap {
        frames.pop_front();
        dropped = true;
    }
    frames.push_back(item);
    dropped
}

/// Decide whether `need_idr` must be restored after an encode attempt:
/// - No keyframe requested -> `false`.
/// - Input was not submitted (async MFT timed out waiting for input or no
///   retained surface existed) -> `true` so the forced IDR is never lost.
/// - On static-screen timeout retries (`DXGI_ERROR_WAIT_TIMEOUT`), retain
///   `need_idr` until an actual IDR packet is emitted so draining an older
///   buffered P-frame never clears the request and strands the IDR in the MFT.
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
fn should_restore_need_idr(
    force_idr: bool,
    submitted: bool,
    any_keyframe_emitted: bool,
    static_timeout_retry: bool,
) -> bool {
    if !force_idr {
        return false;
    }
    if !submitted {
        return true;
    }
    static_timeout_retry && !any_keyframe_emitted
}

/// DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME = 0x1
pub const DXGI_POINTER_MONOCHROME: u32 = 0x1;
/// DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR = 0x2
pub const DXGI_POINTER_COLOR: u32 = 0x2;
/// DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR = 0x4
pub const DXGI_POINTER_MASKED_COLOR: u32 = 0x4;

/// Tracks monitor-local DXGI pointer position and cached shape across capture
/// iterations. Resetting on monitor switch (`monitor_dirty`) or
/// `DXGI_ERROR_ACCESS_LOST` clears `last_ptr_xy` and `latest_cursor` so a
/// phantom cursor from Monitor A never renders or normalizes against Monitor B.
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
#[derive(Default)]
struct WinCursorTracker {
    cached_shape: Option<(u32, u16, u16, u16, u16, Vec<u8>)>,
    last_ptr_xy: Option<(i32, i32)>,
}

#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
struct PointerUpdate {
    mouse_updated: bool,
    visible: bool,
    pos_x: i32,
    pos_y: i32,
    src_w: u32,
    src_h: u32,
}

#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
impl WinCursorTracker {
    fn reset_for_reinit(&mut self, latest_cursor: &Mutex<Option<CursorMsg>>) {
        self.last_ptr_xy = None;
        *latest_cursor.lock().unwrap() = None;
    }

    fn update_position_and_publish(
        &mut self,
        latest_cursor: &Mutex<Option<CursorMsg>>,
        upd: PointerUpdate,
    ) {
        if upd.visible {
            if upd.mouse_updated {
                self.last_ptr_xy = Some((upd.pos_x, upd.pos_y));
            }
        } else if upd.mouse_updated {
            self.last_ptr_xy = None;
            *latest_cursor.lock().unwrap() = None;
            return;
        }
        let Some((px, py)) = self.last_ptr_xy else {
            return;
        };
        let bounds = RectI32 {
            x: 0,
            y: 0,
            w: upd.src_w,
            h: upd.src_h,
        };
        if let Some((x_norm, y_norm)) =
            point_to_norm_in_rect(f64::from(px), f64::from(py), bounds)
        {
            let msg = if let Some((sid, w, h, hx, hy, ref rgba)) = self.cached_shape {
                CursorMsg {
                    x_norm,
                    y_norm,
                    shape_id: sid,
                    width: w,
                    height: h,
                    hotspot_x: hx,
                    hotspot_y: hy,
                    rgba: Some(rgba.clone()),
                }
            } else {
                CursorMsg {
                    x_norm,
                    y_norm,
                    shape_id: 0,
                    width: 0,
                    height: 0,
                    hotspot_x: 0,
                    hotspot_y: 0,
                    rgba: None,
                }
            };
            *latest_cursor.lock().unwrap() = Some(msg);
        }
    }
}

/// Portable conversion of a DXGI Desktop Duplication pointer shape buffer
/// (monochrome AND/XOR mask, 32-bit BGRA color, or masked BGRA color) into
/// straight RGBA8 bytes for `0x15 Cursor` (§2(d), §3.1).
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
pub fn dxgi_pointer_shape_to_rgba(
    shape_type: u32,
    width: u32,
    height: u32,
    pitch: u32,
    data: &[u8],
) -> Option<(u32, u32, Vec<u8>)> {
    if width == 0 || height == 0 || pitch == 0 {
        return None;
    }
    match shape_type {
        DXGI_POINTER_MONOCHROME => {
            let real_h = height / 2;
            if real_h == 0 {
                return None;
            }
            let min_row_bytes = (width as usize).div_ceil(8);
            if (pitch as usize) < min_row_bytes
                || data.len() < (pitch as usize).saturating_mul(height as usize)
            {
                return None;
            }
            let mut out = vec![0u8; (width as usize) * (real_h as usize) * 4];
            let xor_base = (real_h as usize) * (pitch as usize);
            for y in 0..real_h as usize {
                let and_row = y * (pitch as usize);
                let xor_row = xor_base + y * (pitch as usize);
                for x in 0..width as usize {
                    let byte_idx = x / 8;
                    let mask = 0x80u8 >> (x % 8);
                    let and_bit = (data[and_row + byte_idx] & mask) != 0;
                    let xor_bit = (data[xor_row + byte_idx] & mask) != 0;
                    let px = match (and_bit, xor_bit) {
                        (true, false) => [0, 0, 0, 0],         // transparent
                        (false, false) => [0, 0, 0, 255],      // opaque black
                        (false, true) => [255, 255, 255, 255], // opaque white
                        (true, true) => [255, 255, 255, 220],  // inverted (I-beam) visible on dark/light
                    };
                    let di = (y * width as usize + x) * 4;
                    out[di..di + 4].copy_from_slice(&px);
                }
            }
            Some((width, real_h, out))
        }
        DXGI_POINTER_COLOR | DXGI_POINTER_MASKED_COLOR => {
            let min_row_bytes = (width as usize).saturating_mul(4);
            if (pitch as usize) < min_row_bytes
                || data.len() < (pitch as usize).saturating_mul(height as usize)
            {
                return None;
            }
            let mut out = vec![0u8; (width as usize) * (height as usize) * 4];
            for y in 0..height as usize {
                let row = y * (pitch as usize);
                for x in 0..width as usize {
                    let si = row + x * 4;
                    let b = data[si];
                    let g = data[si + 1];
                    let r = data[si + 2];
                    let a = data[si + 3];
                    let px = if shape_type == DXGI_POINTER_COLOR {
                        [r, g, b, a]
                    } else if a == 0 {
                        [r, g, b, 255]
                    } else if r == 0 && g == 0 && b == 0 {
                        [0, 0, 0, 0]
                    } else {
                        [255 - r, 255 - g, 255 - b, 255]
                    };
                    let di = (y * width as usize + x) * 4;
                    out[di..di + 4].copy_from_slice(&px);
                }
            }
            Some((width, height, out))
        }
        _ => None,
    }
}

#[cfg(target_os = "windows")]
mod imp {
    use std::collections::VecDeque;
    use std::ffi::c_void;
    use std::io;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::{Arc, Condvar, Mutex};
    use std::thread::{self, JoinHandle};
    use std::time::{Duration, Instant};

    use windows::core::Interface;
    use windows::Win32::Foundation::{E_INVALIDARG, HMODULE, POINT};
    use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Multithread,
        ID3D11Texture2D, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE,
        D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING,
    };
    use windows::Win32::Graphics::Dxgi::{
        IDXGIAdapter1, IDXGIOutputDuplication, IDXGIResource, DXGI_OUTDUPL_FRAME_INFO,
        DXGI_OUTDUPL_POINTER_SHAPE_INFO,
    };
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
    use windows::Win32::System::StationsAndDesktops::{
        CloseDesktop, OpenInputDesktop, DESKTOP_ACCESS_FLAGS, DESKTOP_CONTROL_FLAGS,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

    use super::{
        dxgi_pointer_shape_to_rgba, push_bounded_frame, should_restore_need_idr, PointerUpdate,
        WinCursorTracker,
    };
    use super::super::convert::{bgra_to_nv12_scale, D3D11Nv12Converter};
    use super::super::encode::{MfEncodeBatch, MfH264Encoder};
    use super::super::monitors::{find_output_and_adapter_luid, list_monitors};
    use crate::remote::backend::{EncodedFrame, VideoSource};
    use crate::remote::coords::{point_to_norm_in_rect, scale_dimensions_even};
    use crate::remote::protocol::{
        clamp_cursor_rgba, compute_cursor_shape_id, CursorMsg, MonitorInfo,
    };

    const DXGI_ERROR_WAIT_TIMEOUT: i32 = 0x887A_0027_u32 as i32;
    const DXGI_ERROR_ACCESS_LOST: i32 = 0x887A_0026_u32 as i32;
    const DXGI_ERROR_UNSUPPORTED: i32 = 0x887A_0004_u32 as i32;
    const MAX_LONG_EDGE: u32 = 1920;
    const TARGET_FPS: u32 = 30;
    const FRAME_QUEUE_CAP: usize = 4;

    struct QueueState {
        frames: VecDeque<EncodedFrame>,
        fatal_error: Option<String>,
        stopped: bool,
    }

    struct SharedControl {
        selected_monitor: Mutex<Option<String>>,
        monitor_dirty: AtomicBool,
        need_idr: AtomicBool,
        paused: AtomicBool,
        stopped: AtomicBool,
        bitrate_kbps: AtomicU32,
        bitrate_dirty: AtomicBool,
        latest_cursor: Mutex<Option<CursorMsg>>,
        queue: Mutex<QueueState>,
        queue_cv: Condvar,
    }

    pub struct WinScreenSource {
        ctrl: Arc<SharedControl>,
        worker: Mutex<Option<JoinHandle<()>>>,
    }

    impl WinScreenSource {
        pub fn start() -> Self {
            let initial_mon = list_monitors().into_iter().next().map(|m| m.id);
            let ctrl = Arc::new(SharedControl {
                selected_monitor: Mutex::new(initial_mon),
                monitor_dirty: AtomicBool::new(false),
                need_idr: AtomicBool::new(true),
                paused: AtomicBool::new(false),
                stopped: AtomicBool::new(false),
                bitrate_kbps: AtomicU32::new(4000),
                bitrate_dirty: AtomicBool::new(false),
                latest_cursor: Mutex::new(None),
                queue: Mutex::new(QueueState {
                    frames: VecDeque::with_capacity(FRAME_QUEUE_CAP),
                    fatal_error: None,
                    stopped: false,
                }),
                queue_cv: Condvar::new(),
            });
            let worker_ctrl = ctrl.clone();
            let handle = match thread::Builder::new()
                .name("remote-win-capture".into())
                .spawn(move || capture_loop(worker_ctrl))
            {
                Ok(h) => Some(h),
                Err(e) => {
                    set_fatal(&ctrl, format!("capture_failed: {e}"));
                    None
                }
            };
            Self {
                ctrl,
                worker: Mutex::new(handle),
            }
        }
    }

    impl VideoSource for WinScreenSource {
        fn topology(&self) -> Vec<MonitorInfo> {
            list_monitors()
        }

        fn select_monitor(&self, monitor_id: &str) -> io::Result<()> {
            let mons = list_monitors();
            if !mons.iter().any(|m| m.id.eq_ignore_ascii_case(monitor_id)) {
                return Err(io::Error::new(io::ErrorKind::NotFound, "unknown monitor"));
            }
            *self.ctrl.selected_monitor.lock().unwrap() = Some(monitor_id.to_string());
            *self.ctrl.latest_cursor.lock().unwrap() = None;
            self.ctrl.monitor_dirty.store(true, Ordering::SeqCst);
            self.ctrl.need_idr.store(true, Ordering::SeqCst);
            Ok(())
        }

        fn request_keyframe(&self) {
            self.ctrl.need_idr.store(true, Ordering::SeqCst);
        }

        fn set_paused(&self, paused: bool) {
            self.ctrl.paused.store(paused, Ordering::SeqCst);
            if !paused {
                self.ctrl.need_idr.store(true, Ordering::SeqCst);
            }
        }

        fn set_bitrate_kbps(&self, bitrate_kbps: u32) {
            self.ctrl
                .bitrate_kbps
                .store(bitrate_kbps.clamp(500, 12_000), Ordering::Relaxed);
            self.ctrl.bitrate_dirty.store(true, Ordering::SeqCst);
        }

        fn next_frame(&self, timeout: Duration) -> io::Result<Option<EncodedFrame>> {
            let mut guard = self.ctrl.queue.lock().unwrap();
            if let Some(frame) = guard.frames.pop_front() {
                return Ok(Some(frame));
            }
            if let Some(err) = guard.fatal_error.clone() {
                return Err(io::Error::other(err));
            }
            if guard.stopped {
                return Ok(None);
            }
            let (mut guard, _) = self.ctrl.queue_cv.wait_timeout(guard, timeout).unwrap();
            if let Some(frame) = guard.frames.pop_front() {
                return Ok(Some(frame));
            }
            if let Some(err) = guard.fatal_error.clone() {
                return Err(io::Error::other(err));
            }
            Ok(None)
        }

        fn poll_cursor(&self, active_monitor: &MonitorInfo) -> Option<CursorMsg> {
            if self.ctrl.stopped.load(Ordering::SeqCst) {
                return None;
            }
            if let Some(cur) = self.ctrl.latest_cursor.lock().unwrap().clone() {
                return Some(cur);
            }
            // Fallback before first DXGI mouse event: query Win32 cursor position.
            let mut pt = POINT::default();
            if unsafe { GetCursorPos(&mut pt) }.is_ok() {
                let (x_norm, y_norm) = point_to_norm_in_rect(
                    f64::from(pt.x),
                    f64::from(pt.y),
                    active_monitor.bounds_physical,
                )?;
                return Some(CursorMsg {
                    x_norm,
                    y_norm,
                    shape_id: 0,
                    width: 0,
                    height: 0,
                    hotspot_x: 0,
                    hotspot_y: 0,
                    rgba: None,
                });
            }
            None
        }

        fn stop(&self) {
            self.ctrl.stopped.store(true, Ordering::SeqCst);
            {
                let mut q = self.ctrl.queue.lock().unwrap();
                q.stopped = true;
            }
            self.ctrl.queue_cv.notify_all();
            if let Some(h) = self.worker.lock().unwrap().take() {
                let _ = h.join();
            }
        }
    }

    impl Drop for WinScreenSource {
        fn drop(&mut self) {
            self.stop();
        }
    }

    fn is_secure_desktop() -> bool {
        // DESKTOP_READOBJECTS = 0x0001. Fails with ACCESS_DENIED on UAC / lock screen.
        match unsafe {
            OpenInputDesktop(
                DESKTOP_CONTROL_FLAGS(0),
                false,
                DESKTOP_ACCESS_FLAGS(0x0001),
            )
        } {
            Ok(hdesk) => {
                unsafe {
                    let _ = CloseDesktop(hdesk);
                }
                false
            }
            Err(_) => true,
        }
    }

    struct Pipeline {
        device: ID3D11Device,
        context: ID3D11DeviceContext,
        dupl: IDXGIOutputDuplication,
        monitor_id: String,
        src_w: u32,
        src_h: u32,
        dst_w: u16,
        dst_h: u16,
        converter: Option<D3D11Nv12Converter>,
        staging: Option<ID3D11Texture2D>,
        last_bgra_tex: Option<ID3D11Texture2D>,
        last_cpu_bgra: Option<(Vec<u8>, usize)>,
        encoder: MfH264Encoder,
        is_sw: bool,
    }

    fn create_device_on_adapter(
        adapter: &IDXGIAdapter1,
    ) -> io::Result<(ID3D11Device, ID3D11DeviceContext)> {
        let mut device = None;
        let mut context = None;
        let flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT;
        unsafe {
            D3D11CreateDevice(
                adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                flags,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
        }
        .map_err(|e| io::Error::other(format!("D3D11CreateDevice on owning adapter: {e}")))?;
        let device = device.ok_or_else(|| io::Error::other("null ID3D11Device"))?;
        let context = context.ok_or_else(|| io::Error::other("null ID3D11DeviceContext"))?;
        if let Ok(mt) = device.cast::<ID3D11Multithread>() {
            unsafe {
                let _ = mt.SetMultithreadProtected(true);
            }
        }
        Ok((device, context))
    }

    fn init_pipeline(
        target_mon: Option<&str>,
        bitrate_kbps: u32,
        force_sw: bool,
    ) -> io::Result<Pipeline> {
        let mut target = find_output_and_adapter_luid(target_mon)?;
        let (mut device, mut context) = create_device_on_adapter(&target.adapter)?;

        let dupl = match unsafe { target.output.DuplicateOutput(&device) } {
            Ok(d) => d,
            Err(e) if e.code() == E_INVALIDARG => {
                // Retry once on owning adapter per §3.3.3.
                target = find_output_and_adapter_luid(Some(&target.device_name))?;
                let pair = create_device_on_adapter(&target.adapter)?;
                device = pair.0;
                context = pair.1;
                unsafe { target.output.DuplicateOutput(&device) }
                    .map_err(|e2| io::Error::other(format!("DuplicateOutput retry: {e2}")))?
            }
            Err(e) if e.code().0 == DXGI_ERROR_UNSUPPORTED => {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "capture_unsupported_adapter",
                ));
            }
            Err(e) => return Err(io::Error::other(format!("DuplicateOutput: {e}"))),
        };

        let (dst_w, dst_h) = scale_dimensions_even(target.width, target.height, MAX_LONG_EDGE);

        let hw_conv = if !force_sw {
            match D3D11Nv12Converter::new(&device, &context, target.width, target.height, dst_w, dst_h) {
                Ok(conv) => Some(conv),
                Err(e) => {
                    log::warn!(
                        "remote win capture: D3D11 NV12 converter unavailable ({e}); falling back to SW MFT"
                    );
                    None
                }
            }
        } else {
            None
        };
        let encoder = MfH264Encoder::new_for_adapter(
            &device,
            target.adapter_luid,
            force_sw || hw_conv.is_none(),
            dst_w,
            dst_h,
            TARGET_FPS,
            bitrate_kbps,
        )?;
        let actual_sw = !encoder.is_hardware();
        let converter = if actual_sw { None } else { hw_conv };

        Ok(Pipeline {
            device,
            context,
            dupl,
            monitor_id: target.device_name,
            src_w: target.width,
            src_h: target.height,
            dst_w,
            dst_h,
            converter,
            staging: None,
            last_bgra_tex: None,
            last_cpu_bgra: None,
            encoder,
            is_sw: actual_sw,
        })
    }

    impl Pipeline {
        fn ensure_last_bgra_tex(&mut self, src: &ID3D11Texture2D) -> io::Result<&ID3D11Texture2D> {
            if self.last_bgra_tex.is_none() {
                let mut desc = D3D11_TEXTURE2D_DESC::default();
                unsafe { src.GetDesc(&mut desc) };
                desc.Usage = D3D11_USAGE_DEFAULT;
                desc.BindFlags = 0;
                desc.CPUAccessFlags = 0;
                desc.MiscFlags = 0;
                let mut tex = None;
                unsafe { self.device.CreateTexture2D(&desc, None, Some(&mut tex)) }
                    .map_err(|e| io::Error::other(format!("CreateTexture2D(retain): {e}")))?;
                self.last_bgra_tex = tex;
            }
            let retain = self
                .last_bgra_tex
                .as_ref()
                .ok_or_else(|| io::Error::other("missing retain texture"))?;
            unsafe { self.context.CopyResource(retain, src) };
            Ok(retain)
        }

        fn readback_bgra(&mut self, src: &ID3D11Texture2D) -> io::Result<(Vec<u8>, usize)> {
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            unsafe { src.GetDesc(&mut desc) };
            if self.staging.is_none() {
                let mut sdesc = desc;
                sdesc.Usage = D3D11_USAGE_STAGING;
                sdesc.BindFlags = 0;
                sdesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
                sdesc.MiscFlags = 0;
                let mut tex = None;
                unsafe { self.device.CreateTexture2D(&sdesc, None, Some(&mut tex)) }
                    .map_err(|e| io::Error::other(format!("CreateTexture2D(staging): {e}")))?;
                self.staging = tex;
            }
            let staging = self
                .staging
                .as_ref()
                .ok_or_else(|| io::Error::other("missing staging texture"))?;
            unsafe { self.context.CopyResource(staging, src) };
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            unsafe { self.context.Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped)) }
                .map_err(|e| io::Error::other(format!("Map staging: {e}")))?;
            let stride = mapped.RowPitch as usize;
            let total = stride * desc.Height as usize;
            let bytes = if mapped.pData.is_null() || total == 0 {
                Vec::new()
            } else {
                unsafe { std::slice::from_raw_parts(mapped.pData as *const u8, total) }.to_vec()
            };
            unsafe { self.context.Unmap(staging, 0) };
            self.last_cpu_bgra = Some((bytes.clone(), stride));
            Ok((bytes, stride))
        }

        fn encode_from_retained(
            &mut self,
            pts_us: u64,
            force_keyframe: bool,
        ) -> io::Result<MfEncodeBatch<EncodedFrame>> {
            let pts_100ns = (pts_us as i64).saturating_mul(10);
            let batch = if !self.is_sw && self.encoder.is_hardware() {
                let (Some(ref conv), Some(ref tex)) = (&self.converter, &self.last_bgra_tex) else {
                    return Ok(MfEncodeBatch::default());
                };
                let nv12_tex = conv.convert(tex)?;
                self.encoder
                    .encode_hw_surface(nv12_tex, pts_100ns, force_keyframe)?
            } else {
                let Some((ref bgra, stride)) = self.last_cpu_bgra else {
                    return Ok(MfEncodeBatch::default());
                };
                let nv12 = bgra_to_nv12_scale(
                    bgra,
                    self.src_w as usize,
                    self.src_h as usize,
                    stride,
                    self.dst_w as usize,
                    self.dst_h as usize,
                );
                self.encoder
                    .encode_sw_nv12(&nv12, pts_100ns, force_keyframe)?
            };
            let (w, h) = self.encoder.dims();
            let monitor_id = self.monitor_id.clone();
            let packets = batch
                .packets
                .into_iter()
                .map(|p| EncodedFrame {
                    monitor_id: monitor_id.clone(),
                    width: w,
                    height: h,
                    key: p.key,
                    pts_us,
                    sps: p.sps,
                    pps: p.pps,
                    avcc_data: p.avcc_data,
                })
                .collect();
            Ok(MfEncodeBatch {
                submitted: batch.submitted,
                packets,
            })
        }
    }

    fn push_frame(ctrl: &SharedControl, frame: EncodedFrame) {
        let dropped = {
            let mut q = ctrl.queue.lock().unwrap();
            push_bounded_frame(&mut q.frames, FRAME_QUEUE_CAP, frame)
        };
        if dropped {
            // §3.1: dropping an already-encoded frame invalidates downstream
            // P-frame references -> force immediate IDR and step bitrate down.
            ctrl.need_idr.store(true, Ordering::SeqCst);
            let cur = ctrl.bitrate_kbps.load(Ordering::Relaxed);
            let next = ((f64::from(cur) * 0.85).round() as u32).max(1_000);
            if next != cur {
                ctrl.bitrate_kbps.store(next, Ordering::Relaxed);
                ctrl.bitrate_dirty.store(true, Ordering::SeqCst);
            }
        }
        ctrl.queue_cv.notify_one();
    }

    fn set_fatal(ctrl: &SharedControl, msg: String) {
        let mut q = ctrl.queue.lock().unwrap();
        q.fatal_error = Some(msg);
        ctrl.queue_cv.notify_all();
    }

    /// Wait up to `dur`, waking immediately when `stop()` sets `stopped = true`.
    fn sleep_interruptible(ctrl: &SharedControl, dur: Duration) {
        let q = ctrl.queue.lock().unwrap();
        if q.stopped || ctrl.stopped.load(Ordering::SeqCst) {
            return;
        }
        let _ = ctrl.queue_cv.wait_timeout(q, dur);
    }

    fn capture_loop(ctrl: Arc<SharedControl>) {
        let com_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() };
        let start = Instant::now();
        let mut force_sw = false;
        let mut pipe: Option<Pipeline> = None;
        let mut shape_buf: Vec<u8> = Vec::new();
        let mut cursor_tracker = WinCursorTracker::default();

        while !ctrl.stopped.load(Ordering::SeqCst) {
            if ctrl.paused.load(Ordering::SeqCst) {
                sleep_interruptible(&ctrl, Duration::from_millis(20));
                continue;
            }
            if is_secure_desktop() {
                sleep_interruptible(&ctrl, Duration::from_millis(120));
                continue;
            }

            if ctrl.monitor_dirty.swap(false, Ordering::SeqCst) {
                // Drop previous DXGI duplication + D3D11 + MF encoder COM
                // handles BEFORE creating the replacement pipeline so GPU HW
                // encoder session limits and same-output DuplicateOutput never
                // overlap, and clear stale monitor-local cursor coordinates.
                pipe = None;
                cursor_tracker.reset_for_reinit(&ctrl.latest_cursor);
            }
            if pipe.is_none() {
                let target = ctrl.selected_monitor.lock().unwrap().clone();
                let bitrate = ctrl.bitrate_kbps.load(Ordering::Relaxed);
                match init_pipeline(target.as_deref(), bitrate, force_sw) {
                    Ok(p) => {
                        pipe = Some(p);
                        ctrl.need_idr.store(true, Ordering::SeqCst);
                    }
                    Err(e) => {
                        if e.kind() == io::ErrorKind::Unsupported
                            && e.to_string().contains("capture_unsupported_adapter")
                        {
                            set_fatal(&ctrl, "capture_unsupported_adapter".to_string());
                            break;
                        }
                        log::warn!("remote win capture init retry: {e}");
                        sleep_interruptible(&ctrl, Duration::from_millis(150));
                        continue;
                    }
                }
            }

            let Some(ref mut p) = pipe else {
                continue;
            };

            if ctrl.bitrate_dirty.swap(false, Ordering::SeqCst) {
                p.encoder
                    .set_bitrate_kbps(ctrl.bitrate_kbps.load(Ordering::Relaxed));
            }

            let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource: Option<IDXGIResource> = None;
            let acq = unsafe { p.dupl.AcquireNextFrame(33, &mut frame_info, &mut resource) };
            let pts_us = start.elapsed().as_micros() as u64;

            match acq {
                Ok(()) => {
                    // Extract DXGI hardware/software pointer shape & position
                    // BEFORE ReleaseFrame (§2(d), §3.1).
                    if frame_info.PointerShapeBufferSize > 0 {
                        let req_size = frame_info.PointerShapeBufferSize as usize;
                        if req_size <= 256 * 1024 {
                            shape_buf.resize(req_size, 0);
                            let mut required: u32 = 0;
                            let mut info = DXGI_OUTDUPL_POINTER_SHAPE_INFO::default();
                            if unsafe {
                                p.dupl.GetFramePointerShape(
                                    frame_info.PointerShapeBufferSize,
                                    shape_buf.as_mut_ptr().cast::<c_void>(),
                                    &mut required,
                                    &mut info,
                                )
                            }
                            .is_ok()
                            {
                                let actual_len = (required as usize).min(shape_buf.len());
                                if let Some((rw, rh, rgba)) = dxgi_pointer_shape_to_rgba(
                                    info.Type,
                                    info.Width,
                                    info.Height,
                                    info.Pitch,
                                    &shape_buf[..actual_len],
                                ) {
                                    let (w, h, hx, hy, clamped) = clamp_cursor_rgba(
                                        rw,
                                        rh,
                                        info.HotSpot.x.max(0) as u32,
                                        info.HotSpot.y.max(0) as u32,
                                        &rgba,
                                    );
                                    if w > 0 && h > 0 {
                                        let sid = compute_cursor_shape_id(w, h, hx, hy, &clamped);
                                        cursor_tracker.cached_shape =
                                            Some((sid, w, h, hx, hy, clamped));
                                    }
                                }
                            }
                        }
                    }
                    if frame_info.LastMouseUpdateTime != 0 || frame_info.PointerShapeBufferSize > 0
                    {
                        cursor_tracker.update_position_and_publish(
                            &ctrl.latest_cursor,
                            PointerUpdate {
                                mouse_updated: frame_info.LastMouseUpdateTime != 0,
                                visible: frame_info.PointerPosition.Visible.as_bool(),
                                pos_x: frame_info.PointerPosition.Position.x,
                                pos_y: frame_info.PointerPosition.Position.y,
                                src_w: p.src_w,
                                src_h: p.src_h,
                            },
                        );
                    }

                    let res_outcome = (|| -> io::Result<MfEncodeBatch<EncodedFrame>> {
                        let Some(res) = resource else {
                            return Ok(MfEncodeBatch::default());
                        };
                        let has_retained = p.last_bgra_tex.is_some() || p.last_cpu_bgra.is_some();
                        if frame_info.LastPresentTime == 0
                            && has_retained
                            && !ctrl.need_idr.load(Ordering::SeqCst)
                        {
                            return Ok(MfEncodeBatch::default());
                        }
                        let tex: ID3D11Texture2D = res
                            .cast()
                            .map_err(|e| io::Error::other(format!("IDXGIResource->Tex2D: {e}")))?;
                        if !p.is_sw && p.encoder.is_hardware() {
                            let _ = p.ensure_last_bgra_tex(&tex)?;
                        } else {
                            let _ = p.readback_bgra(&tex)?;
                        }
                        let force_idr = ctrl.need_idr.swap(false, Ordering::SeqCst);
                        // §3.1: gate BEFORE encoding when outbound queue is already
                        // backed up (still keeping retained BGRA texture fresh).
                        if !force_idr && ctrl.queue.lock().unwrap().frames.len() >= FRAME_QUEUE_CAP {
                            return Ok(MfEncodeBatch::default());
                        }
                        let batch = p.encode_from_retained(pts_us, force_idr)?;
                        let any_key = batch.packets.iter().any(|f| f.key);
                        if should_restore_need_idr(force_idr, batch.submitted, any_key, false) {
                            ctrl.need_idr.store(true, Ordering::SeqCst);
                        }
                        Ok(batch)
                    })();
                    unsafe {
                        let _ = p.dupl.ReleaseFrame();
                    }

                    match res_outcome {
                        Ok(batch) => {
                            for frame in batch.packets {
                                push_frame(&ctrl, frame);
                            }
                        }
                        Err(e) if e.kind() == io::ErrorKind::Unsupported => {
                            // B-frame detected on HW MFT -> drop cleanly to SW MFT!
                            log::warn!("remote win capture: {e}; switching to SW MFT");
                            force_sw = true;
                            pipe = None;
                        }
                        Err(e) => {
                            log::warn!("remote win capture frame error: {e}");
                            pipe = None;
                        }
                    }
                }
                Err(e) if e.code().0 == DXGI_ERROR_WAIT_TIMEOUT => {
                    // Static screen + pending keyframe request -> encode retained surface immediately.
                    // Consume atomically before encoding so concurrent request_keyframe() or
                    // push_frame() eviction signals are never clobbered.
                    if ctrl.need_idr.swap(false, Ordering::SeqCst) {
                        match p.encode_from_retained(pts_us, true) {
                            Ok(batch) => {
                                let any_key = batch.packets.iter().any(|f| f.key);
                                if should_restore_need_idr(true, batch.submitted, any_key, true) {
                                    ctrl.need_idr.store(true, Ordering::SeqCst);
                                }
                                for frame in batch.packets {
                                    push_frame(&ctrl, frame);
                                }
                            }
                            Err(err) if err.kind() == io::ErrorKind::Unsupported => {
                                log::warn!(
                                    "remote win capture (static retry): {err}; switching to SW MFT"
                                );
                                ctrl.need_idr.store(true, Ordering::SeqCst);
                                force_sw = true;
                                pipe = None;
                            }
                            Err(err) => {
                                log::warn!("remote win capture static retry error: {err}");
                                ctrl.need_idr.store(true, Ordering::SeqCst);
                                pipe = None;
                            }
                        }
                    }
                }
                Err(e) if e.code().0 == DXGI_ERROR_ACCESS_LOST => {
                    log::info!("remote win capture: DXGI_ERROR_ACCESS_LOST, reinitializing");
                    pipe = None;
                    cursor_tracker.reset_for_reinit(&ctrl.latest_cursor);
                }
                Err(e) => {
                    log::warn!("remote win capture AcquireNextFrame: {e}");
                    pipe = None;
                    cursor_tracker.reset_for_reinit(&ctrl.latest_cursor);
                    sleep_interruptible(&ctrl, Duration::from_millis(50));
                }
            }
        }

        drop(pipe);
        if com_ok {
            unsafe { CoUninitialize() };
        }
    }
}

#[cfg(target_os = "windows")]
pub use imp::WinScreenSource;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dxgi_pointer_shape_color_bgra_converts_to_rgba() {
        // 2x1 BGRA: blue=(255,0,0,255), red=(0,0,255,128)
        let bgra = [255, 0, 0, 255, 0, 0, 255, 128];
        let (w, h, rgba) = dxgi_pointer_shape_to_rgba(DXGI_POINTER_COLOR, 2, 1, 8, &bgra).unwrap();
        assert_eq!((w, h), (2, 1));
        assert_eq!(rgba, vec![0, 0, 255, 255, 255, 0, 0, 128]);
    }

    #[test]
    fn dxgi_pointer_shape_monochrome_decodes_and_xor_masks() {
        // 4x2 monochrome (height=4: 2 rows AND + 2 rows XOR, pitch=1 byte/row).
        // Row 0: AND=1001_0000 (px0=1,px1=0,px2=0,px3=1), XOR=0011_0000 (px0=0,px1=0,px2=1,px3=1)
        // -> px0=transparent, px1=black, px2=white, px3=inverted-visible
        let data = [0b1001_0000u8, 0b1111_0000u8, 0b0011_0000u8, 0b0000_0000u8];
        let (w, h, rgba) =
            dxgi_pointer_shape_to_rgba(DXGI_POINTER_MONOCHROME, 4, 4, 1, &data).unwrap();
        assert_eq!((w, h), (4, 2));
        assert_eq!(&rgba[0..4], &[0, 0, 0, 0]);
        assert_eq!(&rgba[4..8], &[0, 0, 0, 255]);
        assert_eq!(&rgba[8..12], &[255, 255, 255, 255]);
        assert_eq!(&rgba[12..16], &[255, 255, 255, 220]);
    }

    #[test]
    fn dxgi_pointer_shape_masked_color_handles_opaque_and_transparent_mask() {
        // px0: a=0 (opaque BGR=10,20,30 -> RGBA=30,20,10,255); px1: a=255, rgb=0 -> transparent
        let data = [10, 20, 30, 0, 0, 0, 0, 255];
        let (w, h, rgba) =
            dxgi_pointer_shape_to_rgba(DXGI_POINTER_MASKED_COLOR, 2, 1, 8, &data).unwrap();
        assert_eq!((w, h), (2, 1));
        assert_eq!(rgba, vec![30, 20, 10, 255, 0, 0, 0, 0]);
    }

    #[test]
    fn win_cursor_tracker_clears_stale_position_on_monitor_switch_and_access_lost() {
        let latest = Mutex::new(None);
        let mut tracker = WinCursorTracker {
            cached_shape: Some((9, 2, 2, 0, 0, vec![255; 16])),
            ..Default::default()
        };

        // Monitor A (1920x1080) reports mouse at (960, 540).
        tracker.update_position_and_publish(
            &latest,
            PointerUpdate {
                mouse_updated: true,
                visible: true,
                pos_x: 960,
                pos_y: 540,
                src_w: 1920,
                src_h: 1080,
            },
        );
        assert!(latest.lock().unwrap().is_some());

        // Switching to Monitor B or DXGI_ERROR_ACCESS_LOST resets stale coords & published cursor.
        tracker.reset_for_reinit(&latest);
        assert!(tracker.last_ptr_xy.is_none());
        assert!(latest.lock().unwrap().is_none());

        // Shape-only update on Monitor B (mouse_updated=false) must NOT publish Monitor A's coords!
        tracker.update_position_and_publish(
            &latest,
            PointerUpdate {
                mouse_updated: false,
                visible: true,
                pos_x: 0,
                pos_y: 0,
                src_w: 2560,
                src_h: 1440,
            },
        );
        assert!(
            latest.lock().unwrap().is_none(),
            "shape-only update after reinit must not publish stale Monitor A position"
        );

        // Fresh mouse update on Monitor B publishes cleanly.
        tracker.update_position_and_publish(
            &latest,
            PointerUpdate {
                mouse_updated: true,
                visible: true,
                pos_x: 1280,
                pos_y: 720,
                src_w: 2560,
                src_h: 1440,
            },
        );
        let cur = latest.lock().unwrap().clone().expect("fresh Monitor B cursor");
        assert_eq!(cur.shape_id, 9);
    }

    #[test]
    fn bounded_frame_queue_reports_drop_so_encoder_forces_idr() {
        let mut q = VecDeque::new();
        assert!(!push_bounded_frame(&mut q, 2, 1));
        assert!(!push_bounded_frame(&mut q, 2, 2));
        assert!(
            push_bounded_frame(&mut q, 2, 3),
            "evicting an encoded frame must signal drop to trigger immediate IDR"
        );
        assert_eq!(q.into_iter().collect::<Vec<_>>(), vec![2, 3]);
    }

    #[test]
    fn need_idr_is_retained_on_async_timeout_and_non_key_static_drain() {
        assert!(!should_restore_need_idr(false, false, false, false));
        assert!(
            should_restore_need_idr(true, false, false, false),
            "unsubmitted async MFT timeout must restore need_idr"
        );
        assert!(
            should_restore_need_idr(true, false, false, true),
            "unsubmitted static-screen retry must restore need_idr even if older P-frame drained"
        );
        assert!(
            should_restore_need_idr(true, true, false, true),
            "static-screen retry that drained only non-key packets must keep need_idr set"
        );
        assert!(
            !should_restore_need_idr(true, true, true, true),
            "static-screen retry emitting a real IDR satisfies need_idr"
        );
        assert!(
            !should_restore_need_idr(true, true, false, false),
            "active frame submitted with ForceKeyFrame=1 clears need_idr"
        );
    }
}
