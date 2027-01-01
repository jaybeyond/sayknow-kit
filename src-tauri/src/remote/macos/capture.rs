//! macOS ScreenCaptureKit per-display NV12 IOSurface capture fused with
//! `VtH264Encoder` (§3.3.1).
//!
//! All ScreenCaptureKit class access is strictly guarded by
//! `objc2::available!(macos = 12.3)` and weak-linked via `build.rs` so the app
//! launches cleanly on macOS 11.0–12.2.

use std::ffi::c_void;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use block2::RcBlock;
use core_foundation::base::{CFRelease, CFRetain};
use dispatch2::DispatchQueue;
use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::{AnyClass, AnyObject, ProtocolObject};
use objc2::{define_class, msg_send, AnyThread, DefinedClass};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_core_graphics::CGEvent;
use objc2_core_media::{CMSampleBuffer, CMTime, CMTimeFlags};
use objc2_foundation::{NSArray, NSError, NSObject, NSObjectProtocol};
use objc2_screen_capture_kit::{
    SCContentFilter, SCDisplay, SCShareableContent, SCStream, SCStreamConfiguration,
    SCStreamOutput, SCStreamOutputType,
};
use tauri::AppHandle;

use super::encode::{CVPixelBufferRef, VtH264Encoder};
use super::monitors::enumerate_monitors;
use crate::remote::backend::{EncodedFrame, VideoSource};
use crate::remote::coords::{point_to_norm_in_rect, scale_dimensions_even};
use crate::remote::protocol::{
    clamp_cursor_rgba, compute_cursor_shape_id, CursorMsg, MonitorInfo,
};

const MAX_LONG_EDGE: u32 = 1920;
const DEFAULT_FPS: u32 = 30;
const DEFAULT_BITRATE_KBPS: u32 = 4000;

#[link(name = "CoreMedia", kind = "framework")]
extern "C" {
    fn CMSampleBufferGetImageBuffer(sbuf: *const c_void) -> CVPixelBufferRef;
}

#[link(name = "CoreVideo", kind = "framework")]
extern "C" {
    fn CVPixelBufferGetWidth(pb: CVPixelBufferRef) -> usize;
    fn CVPixelBufferGetHeight(pb: CVPixelBufferRef) -> usize;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGImageGetWidth(image: *const c_void) -> usize;
    fn CGImageGetHeight(image: *const c_void) -> usize;
    fn CGColorSpaceCreateDeviceRGB() -> *mut c_void;
    fn CGColorSpaceRelease(space: *mut c_void);
    fn CGBitmapContextCreate(
        data: *mut c_void,
        width: usize,
        height: usize,
        bits_per_component: usize,
        bytes_per_row: usize,
        space: *const c_void,
        bitmap_info: u32,
    ) -> *mut c_void;
    fn CGContextClearRect(ctx: *mut c_void, rect: CGRect);
    fn CGContextDrawImage(ctx: *mut c_void, rect: CGRect, image: *const c_void);
    fn CGContextRelease(ctx: *mut c_void);
}

#[derive(Clone)]
struct CachedCursorShape {
    shape_id: u32,
    width: u16,
    height: u16,
    hotspot_x: u16,
    hotspot_y: u16,
    rgba: Vec<u8>,
}

/// Thread-safe global mouse position in Quartz top-left logical display points.
fn current_cg_mouse_location() -> Option<CGPoint> {
    let ev = CGEvent::new(None)?;
    Some(CGEvent::location(Some(&ev)))
}

/// Render a `CGImageRef` into unpremultiplied RGBA8 (`<= 127×127` to fit within
/// the 64 KiB wire frame cap).
unsafe fn rasterize_cg_image_rgba(
    cg_img: *const c_void,
    hotspot_x: u32,
    hotspot_y: u32,
) -> Option<CachedCursorShape> {
    if cg_img.is_null() {
        return None;
    }
    let src_w = CGImageGetWidth(cg_img) as u32;
    let src_h = CGImageGetHeight(cg_img) as u32;
    if src_w == 0 || src_h == 0 {
        return None;
    }
    // Cap target bitmap at 127x127 before rasterizing so huge HiDPI cursors
    // never allocate large temporary buffers.
    let max_dim = 127u32;
    let (dst_w, dst_h) = if src_w > max_dim || src_h > max_dim {
        let scale = (max_dim as f64 / src_w as f64).min(max_dim as f64 / src_h as f64);
        (
            ((src_w as f64 * scale).floor() as u32).clamp(1, max_dim),
            ((src_h as f64 * scale).floor() as u32).clamp(1, max_dim),
        )
    } else {
        (src_w, src_h)
    };
    let mut buf = vec![0u8; (dst_w as usize) * (dst_h as usize) * 4];
    let cs = CGColorSpaceCreateDeviceRGB();
    if cs.is_null() {
        return None;
    }
    // kCGBitmapByteOrder32Big (4 << 12) | kCGImageAlphaPremultipliedLast (1)
    // yields [R, G, B, A] byte order on little-endian macOS.
    let bitmap_info: u32 = (4 << 12) | 1;
    let ctx = CGBitmapContextCreate(
        buf.as_mut_ptr().cast(),
        dst_w as usize,
        dst_h as usize,
        8,
        (dst_w as usize) * 4,
        cs,
        bitmap_info,
    );
    if ctx.is_null() {
        CGColorSpaceRelease(cs);
        return None;
    }
    let rect = CGRect::new(
        CGPoint::new(0.0, 0.0),
        CGSize::new(dst_w as f64, dst_h as f64),
    );
    CGContextClearRect(ctx, rect);
    CGContextDrawImage(ctx, rect, cg_img);
    CGContextRelease(ctx);
    CGColorSpaceRelease(cs);

    // Unpremultiply alpha for HTML Canvas ImageData.
    for px in buf.chunks_exact_mut(4) {
        let a = u16::from(px[3]);
        if a > 0 && a < 255 {
            px[0] = ((u16::from(px[0]) * 255 + a / 2) / a).min(255) as u8;
            px[1] = ((u16::from(px[1]) * 255 + a / 2) / a).min(255) as u8;
            px[2] = ((u16::from(px[2]) * 255 + a / 2) / a).min(255) as u8;
        }
    }

    let scaled_hx =
        (((hotspot_x as f64) * (dst_w as f64) / (src_w as f64)).round() as u32).min(dst_w - 1);
    let scaled_hy =
        (((hotspot_y as f64) * (dst_h as f64) / (src_h as f64)).round() as u32).min(dst_h - 1);
    let (w, h, hx, hy, rgba) = clamp_cursor_rgba(dst_w, dst_h, scaled_hx, scaled_hy, &buf);
    if w == 0 || h == 0 {
        return None;
    }
    let shape_id = compute_cursor_shape_id(w, h, hx, hy, &rgba);
    Some(CachedCursorShape {
        shape_id,
        width: w,
        height: h,
        hotspot_x: hx,
        hotspot_y: hy,
        rgba,
    })
}

/// Must run on the AppKit main thread (`AppHandle::run_on_main_thread`).
fn capture_current_system_cursor_on_main() -> Option<CachedCursorShape> {
    autoreleasepool(|_| unsafe {
        let cls = AnyClass::get(c"NSCursor")?;
        let cursor: *mut AnyObject = msg_send![cls, currentSystemCursor];
        if cursor.is_null() {
            return None;
        }
        let hot: CGPoint = msg_send![cursor, hotSpot];
        let img: *mut AnyObject = msg_send![cursor, image];
        if img.is_null() {
            return None;
        }
        let size: CGSize = msg_send![img, size];
        let cg_img: *mut c_void = msg_send![
            img,
            CGImageForProposedRect: std::ptr::null_mut::<c_void>(),
            context: std::ptr::null_mut::<c_void>(),
            hints: std::ptr::null_mut::<c_void>()
        ];
        if cg_img.is_null() {
            return None;
        }
        let px_w = CGImageGetWidth(cg_img) as f64;
        let px_h = CGImageGetHeight(cg_img) as f64;
        let scale_x = if size.width > 0.0 {
            px_w / size.width
        } else {
            1.0
        };
        let scale_y = if size.height > 0.0 {
            px_h / size.height
        } else {
            1.0
        };
        let hx = (hot.x * scale_x).round().max(0.0) as u32;
        let hy = (hot.y * scale_y).round().max(0.0) as u32;
        rasterize_cg_image_rgba(cg_img, hx, hy)
    })
}

struct SendRetained<T: objc2::Message>(Retained<T>);
unsafe impl<T: objc2::Message> Send for SendRetained<T> {}
unsafe impl<T: objc2::Message> Sync for SendRetained<T> {}

/// Holds an owned, retained `CVPixelBufferRef` (IOSurface-backed NV12) so
/// `KeyframeReq` or resume on a static screen can re-encode immediately.
struct RetainedPixelBuffer {
    ptr: CVPixelBufferRef,
    width: u16,
    height: u16,
}

unsafe impl Send for RetainedPixelBuffer {}
unsafe impl Sync for RetainedPixelBuffer {}

impl Drop for RetainedPixelBuffer {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe { CFRelease(self.ptr.cast()) };
            self.ptr = std::ptr::null_mut();
        }
    }
}

struct CaptureShared {
    selected_monitor_id: Mutex<String>,
    /// Serializes `VTCompressionSessionEncodeFrame`, `VTSessionSetProperty`,
    /// encoder recreation, and PTS assignment across the SCStream dispatch
    /// queue and Tokio control calls (`request_keyframe` / `set_paused` /
    /// `set_bitrate_kbps` / `select_monitor`), while leaving `next_frame`
    /// (`recv_frame`) and `stop` completely lock-free.
    encode_mu: Mutex<()>,
    encoder: Mutex<Option<Arc<VtH264Encoder>>>,
    retained_pb: Mutex<Option<RetainedPixelBuffer>>,
    need_idr: AtomicBool,
    paused: AtomicBool,
    stopped: AtomicBool,
    bitrate_kbps: AtomicU32,
    frame_counter: AtomicU64,
    cursor_shape: Mutex<Option<CachedCursorShape>>,
    cursor_shape_inflight: AtomicBool,
    last_cursor_shape_refresh: Mutex<Option<Instant>>,
}

impl CaptureShared {
    fn encode_pixel_buffer(&self, pb: CVPixelBufferRef, w: u16, h: u16, force_idr: bool) {
        if self.stopped.load(Ordering::SeqCst) || pb.is_null() || w < 2 || h < 2 {
            return;
        }
        let _encode_guard = self.encode_mu.lock().unwrap();
        if self.stopped.load(Ordering::SeqCst) {
            return;
        }
        let mon_id = self.selected_monitor_id.lock().unwrap().clone();
        // Hold `self.encoder` only long enough to clone or swap the `Arc` so
        // `next_frame` / `stop` never contend on encode.
        let enc = {
            let mut enc_guard = self.encoder.lock().unwrap();
            let need_new = enc_guard.as_ref().is_none_or(|e| e.dims() != (w, h));
            if need_new {
                let br = self.bitrate_kbps.load(Ordering::Relaxed);
                match VtH264Encoder::new(mon_id.clone(), w, h, DEFAULT_FPS, br) {
                    Ok(created) => {
                        let arc = Arc::new(created);
                        *enc_guard = Some(arc.clone());
                        arc
                    }
                    Err(e) => {
                        log::warn!("remote macos encode: recreate failed: {e}");
                        return;
                    }
                }
            } else {
                let arc = enc_guard.as_ref().unwrap().clone();
                arc.set_monitor_id(mon_id);
                arc
            }
        };
        let idr = force_idr || self.need_idr.swap(false, Ordering::SeqCst);
        // §3.1: gate BEFORE encoding when the outbound VT queue is backed up
        // unless an explicit IDR was requested.
        if !idr && enc.is_congested() {
            return;
        }
        let idx = self.frame_counter.fetch_add(1, Ordering::Relaxed);
        let pts_us = idx * (1_000_000 / DEFAULT_FPS as u64);
        if let Err(e) = enc.encode(pb, pts_us, idr) {
            log::warn!("remote macos encode: frame encode failed: {e}");
            self.need_idr.store(true, Ordering::SeqCst);
        }
    }

    fn reencode_retained_idr(&self) {
        if self.stopped.load(Ordering::SeqCst) || self.paused.load(Ordering::SeqCst) {
            return;
        }
        let retained_copy = {
            let guard = self.retained_pb.lock().unwrap();
            guard.as_ref().map(|r| {
                unsafe { CFRetain(r.ptr.cast()) };
                RetainedPixelBuffer {
                    ptr: r.ptr,
                    width: r.width,
                    height: r.height,
                }
            })
        };
        if let Some(pb) = retained_copy {
            self.encode_pixel_buffer(pb.ptr, pb.width, pb.height, true);
        }
    }
}

struct StreamOutputIvars {
    shared: Arc<CaptureShared>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "SayKnowRemoteStreamOutput"]
    #[ivars = StreamOutputIvars]
    struct RemoteStreamOutput;

    unsafe impl NSObjectProtocol for RemoteStreamOutput {}

    unsafe impl SCStreamOutput for RemoteStreamOutput {
        #[allow(non_snake_case)]
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        unsafe fn stream_didOutputSampleBuffer_ofType(
            &self,
            _stream: &SCStream,
            sample_buffer: &CMSampleBuffer,
            r#type: SCStreamOutputType,
        ) {
            if r#type != SCStreamOutputType::Screen {
                return;
            }
            let shared = &self.ivars().shared;
            if shared.stopped.load(Ordering::SeqCst) || shared.paused.load(Ordering::SeqCst) {
                return;
            }
            let sbuf_ptr = (sample_buffer as *const CMSampleBuffer).cast::<c_void>();
            let img = CMSampleBufferGetImageBuffer(sbuf_ptr);
            if img.is_null() {
                return;
            }
            let w = (CVPixelBufferGetWidth(img) as u16) & !1;
            let h = (CVPixelBufferGetHeight(img) as u16) & !1;
            if w < 2 || h < 2 {
                return;
            }
            // Retain the IOSurface-backed NV12 pixel buffer so static-screen
            // KeyframeReq / pause-resume / monitor-switch can re-encode immediately.
            CFRetain(img.cast());
            let new_retained = RetainedPixelBuffer {
                ptr: img,
                width: w,
                height: h,
            };
            {
                let mut slot = shared.retained_pb.lock().unwrap();
                *slot = Some(new_retained);
            }
            shared.encode_pixel_buffer(img, w, h, false);
        }
    }
);

impl RemoteStreamOutput {
    fn new(shared: Arc<CaptureShared>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(StreamOutputIvars { shared });
        unsafe { msg_send![super(this), init] }
    }
}

fn fetch_shareable_content() -> io::Result<Retained<SCShareableContent>> {
    let (tx, rx) = mpsc::sync_channel::<Result<SendRetained<SCShareableContent>, String>>(1);
    let block = RcBlock::new(
        move |content: *mut SCShareableContent, err: *mut NSError| {
            let res = if !err.is_null() {
                Err(format!("SCShareableContent error: {:?}", unsafe { &*err }))
            } else if content.is_null() {
                Err("SCShareableContent returned null".to_string())
            } else {
                match unsafe { Retained::retain(content) } {
                    Some(r) => Ok(SendRetained(r)),
                    None => Err("failed to retain SCShareableContent".to_string()),
                }
            };
            let _ = tx.try_send(res);
        },
    );
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            false,
            true,
            &block,
        );
    }
    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok(SendRetained(c))) => Ok(c),
        Ok(Err(e)) => Err(io::Error::new(io::ErrorKind::PermissionDenied, e)),
        Err(_) => Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "SCShareableContent timed out",
        )),
    }
}

fn pick_display_index(
    available_ids: &[u32],
    target_id: Option<u32>,
    preferred_primary_id: Option<u32>,
) -> io::Result<usize> {
    if available_ids.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "no shareable displays available",
        ));
    }
    match target_id {
        Some(id) => available_ids
            .iter()
            .position(|&d| d == id)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("unknown monitor {id}"))),
        None => {
            if let Some(primary_id) = preferred_primary_id {
                if let Some(pos) = available_ids.iter().position(|&d| d == primary_id) {
                    return Ok(pos);
                }
            }
            Ok(0)
        }
    }
}

fn find_sc_display(
    content: &SCShareableContent,
    target_id: Option<u32>,
) -> io::Result<Retained<SCDisplay>> {
    let displays = unsafe { content.displays() };
    let ids: Vec<u32> = displays.iter().map(|d| unsafe { d.displayID() }).collect();
    let preferred_primary = if target_id.is_none() {
        enumerate_monitors()
            .into_iter()
            .find(|m| m.primary)
            .and_then(|m| m.id.parse::<u32>().ok())
    } else {
        None
    };
    let idx = pick_display_index(&ids, target_id, preferred_primary)?;
    Ok(displays.objectAtIndex(idx))
}

fn build_stream_config(display: &SCDisplay, fps: u32) -> (Retained<SCStreamConfiguration>, u16, u16) {
    let raw_w = unsafe { display.width() }.max(2) as u32;
    let raw_h = unsafe { display.height() }.max(2) as u32;
    let (w, h) = scale_dimensions_even(raw_w, raw_h, MAX_LONG_EDGE);
    unsafe {
        let cfg = SCStreamConfiguration::new();
        cfg.setWidth(w as usize);
        cfg.setHeight(h as usize);
        cfg.setPixelFormat(u32::from_be_bytes(*b"420v"));
        cfg.setShowsCursor(false);
        cfg.setQueueDepth(3);
        cfg.setMinimumFrameInterval(CMTime {
            value: 1,
            timescale: fps.clamp(15, 60) as i32,
            flags: CMTimeFlags::Valid,
            epoch: 0,
        });
        (cfg, w, h)
    }
}

struct RunningStream {
    stream: SendRetained<SCStream>,
    output: SendRetained<RemoteStreamOutput>,
    _queue: dispatch2::DispatchRetained<DispatchQueue>,
}

/// Real macOS ScreenCaptureKit + VideoToolbox `VideoSource`.
pub struct MacScreenSource {
    app: Option<AppHandle>,
    shared: Arc<CaptureShared>,
    running: Mutex<Option<RunningStream>>,
    init_error: Option<String>,
}

impl MacScreenSource {
    pub fn start(app: Option<AppHandle>) -> Self {
        let shared = Arc::new(CaptureShared {
            selected_monitor_id: Mutex::new(String::new()),
            encode_mu: Mutex::new(()),
            encoder: Mutex::new(None),
            retained_pb: Mutex::new(None),
            need_idr: AtomicBool::new(true),
            paused: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            bitrate_kbps: AtomicU32::new(DEFAULT_BITRATE_KBPS),
            frame_counter: AtomicU64::new(0),
            cursor_shape: Mutex::new(None),
            cursor_shape_inflight: AtomicBool::new(false),
            last_cursor_shape_refresh: Mutex::new(None),
        });

        if !objc2::available!(macos = 12.3) {
            return Self {
                app,
                shared,
                running: Mutex::new(None),
                init_error: Some("requires_os_12_3".to_string()),
            };
        }
        if !unsafe { CGPreflightScreenCaptureAccess() } {
            return Self {
                app,
                shared,
                running: Mutex::new(None),
                init_error: Some("screen_recording_denied".to_string()),
            };
        }

        match Self::start_stream(&shared, None) {
            Ok(running) => Self {
                app,
                shared,
                running: Mutex::new(Some(running)),
                init_error: None,
            },
            Err(e) => {
                log::warn!("remote macos capture: start failed: {e}");
                Self {
                    app,
                    shared,
                    running: Mutex::new(None),
                    init_error: Some(e.to_string()),
                }
            }
        }
    }

    fn start_stream(
        shared: &Arc<CaptureShared>,
        target_display: Option<u32>,
    ) -> io::Result<RunningStream> {
        let content = fetch_shareable_content()?;
        let display = find_sc_display(&content, target_display)?;
        let disp_id = unsafe { display.displayID() };
        *shared.selected_monitor_id.lock().unwrap() = disp_id.to_string();

        let (cfg, w, h) = build_stream_config(&display, DEFAULT_FPS);
        let br = shared.bitrate_kbps.load(Ordering::Relaxed);
        let enc = Arc::new(VtH264Encoder::new(disp_id.to_string(), w, h, DEFAULT_FPS, br)?);
        *shared.encoder.lock().unwrap() = Some(enc);

        let empty_windows = NSArray::new();
        let filter = unsafe {
            SCContentFilter::initWithDisplay_excludingWindows(
                SCContentFilter::alloc(),
                &display,
                &empty_windows,
            )
        };
        let stream = unsafe {
            SCStream::initWithFilter_configuration_delegate(
                SCStream::alloc(),
                &filter,
                &cfg,
                None,
            )
        };
        let output = RemoteStreamOutput::new(shared.clone());
        let queue = DispatchQueue::new("com.sayknow.remote.sck", None);
        let output_proto: &ProtocolObject<dyn SCStreamOutput> = ProtocolObject::from_ref(&*output);
        unsafe {
            stream
                .addStreamOutput_type_sampleHandlerQueue_error(
                    output_proto,
                    SCStreamOutputType::Screen,
                    Some(&queue),
                )
                .map_err(|e| io::Error::other(format!("addStreamOutput failed: {e:?}")))?;
        }

        let (tx, rx) = mpsc::sync_channel::<Result<(), String>>(1);
        let block = RcBlock::new(move |err: *mut NSError| {
            let res = if err.is_null() {
                Ok(())
            } else {
                Err(format!("startCapture failed: {:?}", unsafe { &*err }))
            };
            let _ = tx.try_send(res);
        });
        unsafe {
            stream.startCaptureWithCompletionHandler(Some(&block));
        }
        match rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(())) => Ok(RunningStream {
                stream: SendRetained(stream),
                output: SendRetained(output),
                _queue: queue,
            }),
            Ok(Err(e)) => Err(io::Error::other(e)),
            Err(_) => Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "SCStream startCapture timed out",
            )),
        }
    }
}

impl VideoSource for MacScreenSource {
    fn topology(&self) -> Vec<MonitorInfo> {
        enumerate_monitors()
    }

    fn select_monitor(&self, monitor_id: &str) -> io::Result<()> {
        if !objc2::available!(macos = 12.3) {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "requires_os_12_3",
            ));
        }
        let target_id: u32 = monitor_id
            .parse()
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid CGDirectDisplayID"))?;
        let content = fetch_shareable_content()?;
        let display = find_sc_display(&content, Some(target_id))?;
        let (cfg, w, h) = build_stream_config(&display, DEFAULT_FPS);
        let empty_windows = NSArray::new();
        let filter = unsafe {
            SCContentFilter::initWithDisplay_excludingWindows(
                SCContentFilter::alloc(),
                &display,
                &empty_windows,
            )
        };

        let guard = self.running.lock().unwrap();
        let Some(running) = guard.as_ref() else {
            return Err(io::Error::new(
                io::ErrorKind::NotConnected,
                "capture stream not active",
            ));
        };

        // Update filter & configuration live on the running SCStream.
        let (tx1, rx1) = mpsc::sync_channel::<Result<(), String>>(1);
        let b1 = RcBlock::new(move |err: *mut NSError| {
            let _ = tx1.try_send(if err.is_null() {
                Ok(())
            } else {
                Err(format!("{:?}", unsafe { &*err }))
            });
        });
        unsafe {
            running
                .stream
                .0
                .updateContentFilter_completionHandler(&filter, Some(&b1));
        }
        match rx1.recv_timeout(Duration::from_secs(2)) {
            Ok(Ok(())) => {}
            Ok(Err(msg)) => {
                return Err(io::Error::other(format!(
                    "SCStream updateContentFilter failed: {msg}"
                )));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "SCStream updateContentFilter timed out",
                ));
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err(io::Error::other("SCStream updateContentFilter channel closed"));
            }
        }

        let (tx2, rx2) = mpsc::sync_channel::<Result<(), String>>(1);
        let b2 = RcBlock::new(move |err: *mut NSError| {
            let _ = tx2.try_send(if err.is_null() {
                Ok(())
            } else {
                Err(format!("{:?}", unsafe { &*err }))
            });
        });
        unsafe {
            running
                .stream
                .0
                .updateConfiguration_completionHandler(&cfg, Some(&b2));
        }
        match rx2.recv_timeout(Duration::from_secs(2)) {
            Ok(Ok(())) => {}
            Ok(Err(msg)) => {
                return Err(io::Error::other(format!(
                    "SCStream updateConfiguration failed: {msg}"
                )));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "SCStream updateConfiguration timed out",
                ));
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err(io::Error::other("SCStream updateConfiguration channel closed"));
            }
        }

        *self.shared.selected_monitor_id.lock().unwrap() = target_id.to_string();
        *self.shared.retained_pb.lock().unwrap() = None;
        let _encode_guard = self.shared.encode_mu.lock().unwrap();
        let br = self.shared.bitrate_kbps.load(Ordering::Relaxed);
        let enc = Arc::new(VtH264Encoder::new(target_id.to_string(), w, h, DEFAULT_FPS, br)?);
        *self.shared.encoder.lock().unwrap() = Some(enc);
        self.shared.need_idr.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn request_keyframe(&self) {
        self.shared.need_idr.store(true, Ordering::SeqCst);
        self.shared.reencode_retained_idr();
    }

    fn set_paused(&self, paused: bool) {
        self.shared.paused.store(paused, Ordering::SeqCst);
        if !paused {
            self.shared.need_idr.store(true, Ordering::SeqCst);
            self.shared.reencode_retained_idr();
        }
    }

    fn set_bitrate_kbps(&self, bitrate_kbps: u32) {
        self.shared.bitrate_kbps.store(bitrate_kbps, Ordering::Relaxed);
        let _encode_guard = self.shared.encode_mu.lock().unwrap();
        let enc = self.shared.encoder.lock().ok().and_then(|g| g.clone());
        if let Some(enc) = enc {
            enc.set_bitrate_kbps(bitrate_kbps);
        }
    }

    fn next_frame(&self, timeout: Duration) -> io::Result<Option<EncodedFrame>> {
        if let Some(err) = &self.init_error {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, err.clone()));
        }
        if self.shared.stopped.load(Ordering::SeqCst) {
            return Ok(None);
        }
        if self.shared.paused.load(Ordering::SeqCst) {
            std::thread::sleep(timeout.min(Duration::from_millis(20)));
            return Ok(None);
        }
        let enc = self.shared.encoder.lock().unwrap().clone();
        if let Some(enc) = enc {
            Ok(enc.recv_frame(timeout))
        } else {
            std::thread::sleep(timeout.min(Duration::from_millis(20)));
            Ok(None)
        }
    }

    fn poll_cursor(&self, active_monitor: &MonitorInfo) -> Option<CursorMsg> {
        if self.shared.stopped.load(Ordering::SeqCst) {
            return None;
        }
        // Refresh NSCursor RGBA shape asynchronously on the main thread every
        // ~120 ms without ever blocking the Tokio session loop.
        if let Some(app) = &self.app {
            let should_refresh = {
                let mut last = self.shared.last_cursor_shape_refresh.lock().unwrap();
                let due = last.is_none_or(|t| t.elapsed() >= Duration::from_millis(120));
                if due && !self.shared.cursor_shape_inflight.swap(true, Ordering::SeqCst) {
                    *last = Some(Instant::now());
                    true
                } else {
                    false
                }
            };
            if should_refresh {
                let shared = self.shared.clone();
                if app
                    .run_on_main_thread(move || {
                        if !shared.stopped.load(Ordering::SeqCst) {
                            if let Some(shape) = capture_current_system_cursor_on_main() {
                                *shared.cursor_shape.lock().unwrap() = Some(shape);
                            }
                        }
                        shared.cursor_shape_inflight.store(false, Ordering::SeqCst);
                    })
                    .is_err()
                {
                    self.shared
                        .cursor_shape_inflight
                        .store(false, Ordering::SeqCst);
                }
            }
        }

        let pt = current_cg_mouse_location()?;
        let (x_norm, y_norm) = point_to_norm_in_rect(pt.x, pt.y, active_monitor.bounds_logical)?;
        if let Some(shape) = self.shared.cursor_shape.lock().unwrap().clone() {
            Some(CursorMsg {
                x_norm,
                y_norm,
                shape_id: shape.shape_id,
                width: shape.width,
                height: shape.height,
                hotspot_x: shape.hotspot_x,
                hotspot_y: shape.hotspot_y,
                rgba: Some(shape.rgba),
            })
        } else {
            Some(CursorMsg {
                x_norm,
                y_norm,
                shape_id: 0,
                width: 0,
                height: 0,
                hotspot_x: 0,
                hotspot_y: 0,
                rgba: None,
            })
        }
    }

    fn stop(&self) {
        self.shared.stopped.store(true, Ordering::SeqCst);
        if let Some(running) = self.running.lock().unwrap().take() {
            let (tx, rx) = mpsc::sync_channel::<()>(1);
            let block = RcBlock::new(move |_err: *mut NSError| {
                let _ = tx.try_send(());
            });
            unsafe {
                running.stream.0.stopCaptureWithCompletionHandler(Some(&block));
                let output_proto: &ProtocolObject<dyn SCStreamOutput> =
                    ProtocolObject::from_ref(&*running.output.0);
                let _ = running
                    .stream
                    .0
                    .removeStreamOutput_type_error(output_proto, SCStreamOutputType::Screen);
            }
            let _ = rx.recv_timeout(Duration::from_millis(300));
        }
        *self.shared.retained_pb.lock().unwrap() = None;
        *self.shared.encoder.lock().unwrap() = None;
    }
}

impl Drop for MacScreenSource {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cg_mouse_location_reads_finite_coordinates() {
        if let Some(pt) = current_cg_mouse_location() {
            assert!(pt.x.is_finite() && pt.y.is_finite());
        }
    }

    #[test]
    fn pick_display_index_prefers_primary_on_startup_and_rejects_unknown_explicit_id() {
        assert_eq!(
            pick_display_index(&[], None, None).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
        // Startup capture (`target_id == None`) prefers primary display even when
        // `SCShareableContent.displays[0]` is a non-primary built-in panel.
        assert_eq!(pick_display_index(&[10, 20, 30], None, Some(20)).unwrap(), 1);
        // Falls back to index 0 when preferred primary ID is absent or unavailable.
        assert_eq!(pick_display_index(&[10, 20, 30], None, Some(99)).unwrap(), 0);
        assert_eq!(pick_display_index(&[10, 20, 30], None, None).unwrap(), 0);
        // Explicit `SelectMonitor` target overrides preferred primary and strictly rejects unknown IDs.
        assert_eq!(
            pick_display_index(&[10, 20, 30], Some(30), Some(20)).unwrap(),
            2
        );
        assert_eq!(
            pick_display_index(&[10, 20, 30], Some(99), Some(20))
                .unwrap_err()
                .kind(),
            io::ErrorKind::NotFound
        );
    }
}
