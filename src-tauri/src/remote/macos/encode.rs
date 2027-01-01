//! macOS VideoToolbox RealTime H.264 encoder (§3.3.1):
//! - Constrained Baseline auto-level (level >= 4.0 at 1080p)
//! - `AllowFrameReordering = false`, `RealTime = true`
//! - Post-11.0 `kVTVideoEncoderSpecification_EnableLowLatencyRateControl` resolved
//!   via `dlsym(RTLD_DEFAULT, ...)` (safe on macOS 11.0 floor)
//! - Normalizes output to AVCC with in-band SPS/PPS stripped.

use std::ffi::{c_char, c_int, c_void};
use std::io;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use core_foundation::array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef};
use core_foundation::base::{CFAllocatorRef, CFRelease, CFTypeRef, TCFType};
use core_foundation::boolean::{kCFBooleanFalse, kCFBooleanTrue};
use core_foundation::dictionary::{
    kCFTypeDictionaryKeyCallBacks, kCFTypeDictionaryValueCallBacks, CFDictionaryContainsKey,
    CFDictionaryCreateMutable, CFDictionaryGetValue, CFDictionaryRef, CFDictionarySetValue,
};
use core_foundation::number::CFNumberCreate;
use core_foundation::string::{CFString, CFStringRef};

use crate::remote::backend::EncodedFrame;
use crate::remote::flow::strip_inband_sps_pps;

type OSStatus = i32;
pub type CVPixelBufferRef = *mut c_void;
type VTCompressionSessionRef = *mut c_void;
type CMSampleBufferRef = *const c_void;
type CMFormatDescriptionRef = *const c_void;
type CMBlockBufferRef = *const c_void;

#[repr(C)]
#[derive(Clone, Copy)]
struct CMTime {
    value: i64,
    timescale: i32,
    flags: u32,
    epoch: i64,
}

const K_CF_NUMBER_SINT32_TYPE: u32 = 3;

#[link(name = "CoreMedia", kind = "framework")]
extern "C" {
    fn CMSampleBufferGetFormatDescription(sbuf: CMSampleBufferRef) -> CMFormatDescriptionRef;
    fn CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        video_desc: CMFormatDescriptionRef,
        parameter_set_index: usize,
        parameter_set_pointer_out: *mut *const u8,
        parameter_set_size_out: *mut usize,
        parameter_set_count_out: *mut usize,
        nal_unit_header_length_out: *mut c_int,
    ) -> OSStatus;
    fn CMSampleBufferGetDataBuffer(sbuf: CMSampleBufferRef) -> CMBlockBufferRef;
    fn CMBlockBufferGetDataLength(buf: CMBlockBufferRef) -> usize;
    fn CMBlockBufferCopyDataBytes(
        buf: CMBlockBufferRef,
        offset: usize,
        len: usize,
        dest: *mut u8,
    ) -> OSStatus;
    fn CMSampleBufferGetSampleAttachmentsArray(
        sbuf: CMSampleBufferRef,
        create_if_needed: u8,
    ) -> CFTypeRef;
    fn CMSampleBufferGetPresentationTimeStamp(sbuf: CMSampleBufferRef) -> CMTime;
    static kCMSampleAttachmentKey_NotSync: CFStringRef;
}

type VTCompressionOutputCallback = extern "C" fn(
    output_callback_ref_con: *mut c_void,
    source_frame_ref_con: *mut c_void,
    status: OSStatus,
    info_flags: u32,
    sample_buffer: CMSampleBufferRef,
);

#[link(name = "VideoToolbox", kind = "framework")]
extern "C" {
    static kVTEncodeFrameOptionKey_ForceKeyFrame: CFStringRef;
    fn VTCompressionSessionCreate(
        allocator: CFAllocatorRef,
        width: i32,
        height: i32,
        codec_type: u32,
        encoder_specification: CFDictionaryRef,
        source_image_buffer_attributes: CFDictionaryRef,
        compressed_data_allocator: CFAllocatorRef,
        output_callback: Option<VTCompressionOutputCallback>,
        output_callback_ref_con: *mut c_void,
        compression_session_out: *mut VTCompressionSessionRef,
    ) -> OSStatus;
    fn VTSessionSetProperty(
        session: VTCompressionSessionRef,
        property_key: CFStringRef,
        value: CFTypeRef,
    ) -> OSStatus;
    fn VTCompressionSessionPrepareToEncodeFrames(session: VTCompressionSessionRef) -> OSStatus;
    fn VTCompressionSessionEncodeFrame(
        session: VTCompressionSessionRef,
        image_buffer: CVPixelBufferRef,
        pts: CMTime,
        duration: CMTime,
        frame_properties: CFDictionaryRef,
        source_frame_ref_con: *mut c_void,
        info_flags_out: *mut u32,
    ) -> OSStatus;
    fn VTCompressionSessionCompleteFrames(
        session: VTCompressionSessionRef,
        until_pts: CMTime,
    ) -> OSStatus;
    fn VTCompressionSessionInvalidate(session: VTCompressionSessionRef);
}

fn cf_str(s: &str) -> CFString {
    CFString::new(s)
}

/// Resolve a post-11.0 `CFStringRef` extern symbol dynamically via `dlsym`.
unsafe fn dlsym_cfstring(sym_name: &[u8]) -> Option<CFStringRef> {
    let p = libc::dlsym(libc::RTLD_DEFAULT, sym_name.as_ptr().cast::<c_char>());
    if p.is_null() {
        return None;
    }
    let val = *(p as *const CFStringRef);
    if val.is_null() {
        None
    } else {
        Some(val)
    }
}

const VT_OUTPUT_QUEUE_CAP: usize = 8;
/// Skip encoding new non-key input frames before submitting to VideoToolbox
/// when at least this many encoded frames are already queued (§3.1).
const VT_PRE_ENCODE_GATE_HIGH_WATER: usize = 4;

struct CallbackState {
    monitor_id: String,
    width: u16,
    height: u16,
    sps: Vec<u8>,
    pps: Vec<u8>,
    tx: SyncSender<EncodedFrame>,
    queued: Arc<AtomicUsize>,
    need_idr: Arc<AtomicBool>,
}

extern "C" fn vt_output_callback(
    ref_con: *mut c_void,
    _frame_ref: *mut c_void,
    status: OSStatus,
    _info_flags: u32,
    sbuf: CMSampleBufferRef,
) {
    if ref_con.is_null() {
        return;
    }
    unsafe {
        let state_arc = &*(ref_con as *const Mutex<CallbackState>);
        let Ok(mut st) = state_arc.lock() else {
            return;
        };
        if status != 0 || sbuf.is_null() {
            log::warn!(
                "remote macos vt_output_callback error status={status} sbuf_null={}",
                sbuf.is_null()
            );
            st.need_idr.store(true, Ordering::SeqCst);
            return;
        }
        let is_key = {
            let arr = CMSampleBufferGetSampleAttachmentsArray(sbuf, 0) as CFArrayRef;
            if arr.is_null() || CFArrayGetCount(arr) == 0 {
                true
            } else {
                let dict = CFArrayGetValueAtIndex(arr, 0) as CFDictionaryRef;
                if CFDictionaryContainsKey(dict, kCMSampleAttachmentKey_NotSync as CFTypeRef) != 0 {
                    CFDictionaryGetValue(dict, kCMSampleAttachmentKey_NotSync as CFTypeRef)
                        != kCFBooleanTrue as CFTypeRef
                } else {
                    true
                }
            }
        };

        if is_key || st.sps.is_empty() || st.pps.is_empty() {
            let desc = CMSampleBufferGetFormatDescription(sbuf);
            if !desc.is_null() {
                let mut sps_ptr: *const u8 = ptr::null();
                let mut sps_len: usize = 0;
                let mut pps_ptr: *const u8 = ptr::null();
                let mut pps_len: usize = 0;
                if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                    desc,
                    0,
                    &mut sps_ptr,
                    &mut sps_len,
                    ptr::null_mut(),
                    ptr::null_mut(),
                ) == 0
                    && CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                        desc,
                        1,
                        &mut pps_ptr,
                        &mut pps_len,
                        ptr::null_mut(),
                        ptr::null_mut(),
                    ) == 0
                    && !sps_ptr.is_null()
                    && !pps_ptr.is_null()
                {
                    st.sps = std::slice::from_raw_parts(sps_ptr, sps_len).to_vec();
                    st.pps = std::slice::from_raw_parts(pps_ptr, pps_len).to_vec();
                }
            }
        }

        if st.sps.is_empty() || st.pps.is_empty() {
            return;
        }
        let block = CMSampleBufferGetDataBuffer(sbuf);
        if block.is_null() {
            return;
        }
        let len = CMBlockBufferGetDataLength(block);
        if len == 0 {
            return;
        }
        let mut raw = vec![0u8; len];
        if CMBlockBufferCopyDataBytes(block, 0, len, raw.as_mut_ptr()) != 0 {
            return;
        }
        let avcc_data = strip_inband_sps_pps(&raw);
        let pts_cm = CMSampleBufferGetPresentationTimeStamp(sbuf);
        let pts_us = if pts_cm.timescale > 0 && pts_cm.value >= 0 {
            ((pts_cm.value as u128) * 1_000_000 / (pts_cm.timescale as u128)) as u64
        } else {
            0
        };
        let frame = EncodedFrame {
            monitor_id: st.monitor_id.clone(),
            width: st.width,
            height: st.height,
            key: is_key,
            pts_us,
            sps: st.sps.clone(),
            pps: st.pps.clone(),
            avcc_data,
        };
        match st.tx.try_send(frame) {
            Ok(()) => {
                st.queued.fetch_add(1, Ordering::AcqRel);
            }
            Err(TrySendError::Full(_)) => {
                // §3.1: dropping an already-encoded frame invalidates downstream
                // P-frame references -> immediately force an IDR on next encode.
                st.need_idr.store(true, Ordering::SeqCst);
            }
            Err(TrySendError::Disconnected(_)) => {}
        }
    }
}

pub struct VtH264Encoder {
    session: VTCompressionSessionRef,
    width: u16,
    height: u16,
    // Keep callback state alive until Drop invalidates the VT session.
    cb_state: Arc<Mutex<CallbackState>>,
    rx: Mutex<Receiver<EncodedFrame>>,
    queued: Arc<AtomicUsize>,
    need_idr: Arc<AtomicBool>,
}

unsafe impl Send for VtH264Encoder {}
unsafe impl Sync for VtH264Encoder {}

impl VtH264Encoder {
    pub fn new(
        monitor_id: String,
        width: u16,
        height: u16,
        fps: u32,
        bitrate_kbps: u32,
    ) -> io::Result<Self> {
        let (tx, rx) = mpsc::sync_channel(VT_OUTPUT_QUEUE_CAP);
        let queued = Arc::new(AtomicUsize::new(0));
        let need_idr = Arc::new(AtomicBool::new(false));
        let cb_state = Arc::new(Mutex::new(CallbackState {
            monitor_id,
            width,
            height,
            sps: Vec::new(),
            pps: Vec::new(),
            tx,
            queued: queued.clone(),
            need_idr: need_idr.clone(),
        }));
        let ref_con = Arc::as_ptr(&cb_state) as *mut c_void;

        let mut session: VTCompressionSessionRef = ptr::null_mut();
        let h264_codec = u32::from_be_bytes(*b"avc1");

        unsafe {
            // Post-11.0 low-latency rate control specification via dlsym.
            let enc_spec = CFDictionaryCreateMutable(
                ptr::null(),
                2,
                &kCFTypeDictionaryKeyCallBacks,
                &kCFTypeDictionaryValueCallBacks,
            );
            if let Some(low_lat_key) =
                dlsym_cfstring(b"kVTVideoEncoderSpecification_EnableLowLatencyRateControl\0")
            {
                CFDictionarySetValue(enc_spec, low_lat_key as CFTypeRef, kCFBooleanTrue as CFTypeRef);
            }

            let rc = VTCompressionSessionCreate(
                ptr::null(),
                width as i32,
                height as i32,
                h264_codec,
                enc_spec as CFDictionaryRef,
                ptr::null(),
                ptr::null(),
                Some(vt_output_callback),
                ref_con,
                &mut session,
            );
            CFRelease(enc_spec as CFTypeRef);
            if rc != 0 || session.is_null() {
                return Err(io::Error::other(format!(
                    "VTCompressionSessionCreate failed (OSStatus {rc})"
                )));
            }

            let set_bool = |name: &str, val: bool| {
                let k = cf_str(name);
                let _ = VTSessionSetProperty(
                    session,
                    k.as_concrete_TypeRef(),
                    if val {
                        kCFBooleanTrue as CFTypeRef
                    } else {
                        kCFBooleanFalse as CFTypeRef
                    },
                );
            };
            let set_i32 = |name: &str, val: i32| {
                let k = cf_str(name);
                let n = CFNumberCreate(
                    ptr::null(),
                    K_CF_NUMBER_SINT32_TYPE,
                    (&val as *const i32).cast(),
                );
                let _ = VTSessionSetProperty(session, k.as_concrete_TypeRef(), n as CFTypeRef);
                CFRelease(n as CFTypeRef);
            };

            set_bool("RealTime", true);
            set_bool("AllowFrameReordering", false);
            set_i32("ExpectedFrameRate", fps.clamp(15, 60) as i32);
            set_i32("MaxKeyFrameInterval", (fps.clamp(15, 60) * 2) as i32);
            set_i32("AverageBitRate", (bitrate_kbps.clamp(500, 20_000) * 1000) as i32);

            let k_profile = cf_str("ProfileLevel");
            let v_profile = cf_str("H264_ConstrainedBaseline_AutoLevel");
            let _ = VTSessionSetProperty(
                session,
                k_profile.as_concrete_TypeRef(),
                v_profile.as_concrete_TypeRef() as CFTypeRef,
            );

            let prep = VTCompressionSessionPrepareToEncodeFrames(session);
            if prep != 0 {
                VTCompressionSessionInvalidate(session);
                CFRelease(session as CFTypeRef);
                return Err(io::Error::other(format!(
                    "VTCompressionSessionPrepareToEncodeFrames failed (OSStatus {prep})"
                )));
            }
        }

        Ok(Self {
            session,
            width,
            height,
            cb_state,
            rx: Mutex::new(rx),
            queued,
            need_idr,
        })
    }

    pub fn is_congested(&self) -> bool {
        self.queued.load(Ordering::Acquire) >= VT_PRE_ENCODE_GATE_HIGH_WATER
    }

    pub fn dims(&self) -> (u16, u16) {
        (self.width, self.height)
    }

    pub fn set_monitor_id(&self, monitor_id: String) {
        if let Ok(mut st) = self.cb_state.lock() {
            st.monitor_id = monitor_id;
        }
    }

    pub fn set_bitrate_kbps(&self, bitrate_kbps: u32) {
        let bps = (bitrate_kbps.clamp(500, 20_000) * 1000) as i32;
        unsafe {
            let k = cf_str("AverageBitRate");
            let n = CFNumberCreate(
                ptr::null(),
                K_CF_NUMBER_SINT32_TYPE,
                (&bps as *const i32).cast(),
            );
            let _ = VTSessionSetProperty(self.session, k.as_concrete_TypeRef(), n as CFTypeRef);
            CFRelease(n as CFTypeRef);
        }
    }

    /// Encode one `CVPixelBufferRef` (typically IOSurface-backed NV12 from SCStream).
    pub fn encode(
        &self,
        pixel_buffer: CVPixelBufferRef,
        pts_us: u64,
        force_keyframe: bool,
    ) -> io::Result<()> {
        if pixel_buffer.is_null() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "null pixel buffer"));
        }
        let pts = CMTime {
            value: pts_us as i64,
            timescale: 1_000_000,
            flags: 1,
            epoch: 0,
        };
        let dur = CMTime {
            value: 33_333,
            timescale: 1_000_000,
            flags: 1,
            epoch: 0,
        };
        let force_idr = force_keyframe || self.need_idr.swap(false, Ordering::SeqCst);
        unsafe {
            let frame_props = if force_idr {
                let d = CFDictionaryCreateMutable(
                    ptr::null(),
                    1,
                    &kCFTypeDictionaryKeyCallBacks,
                    &kCFTypeDictionaryValueCallBacks,
                );
                CFDictionarySetValue(
                    d,
                    kVTEncodeFrameOptionKey_ForceKeyFrame as CFTypeRef,
                    kCFBooleanTrue as CFTypeRef,
                );
                d as CFDictionaryRef
            } else {
                ptr::null()
            };
            let mut info_flags: u32 = 0;
            let rc = VTCompressionSessionEncodeFrame(
                self.session,
                pixel_buffer,
                pts,
                dur,
                frame_props,
                ptr::null_mut(),
                &mut info_flags,
            );
            if !frame_props.is_null() {
                CFRelease(frame_props as CFTypeRef);
            }
            if rc != 0 {
                return Err(io::Error::other(format!(
                    "VTCompressionSessionEncodeFrame failed (OSStatus {rc})"
                )));
            }
        }
        Ok(())
    }

    pub fn flush(&self) {
        let invalid = CMTime {
            value: 0,
            timescale: 0,
            flags: 0,
            epoch: 0,
        };
        unsafe {
            let _ = VTCompressionSessionCompleteFrames(self.session, invalid);
        }
    }

    pub fn recv_frame(&self, timeout: Duration) -> Option<EncodedFrame> {
        let frame = self.rx.lock().ok()?.recv_timeout(timeout).ok()?;
        let _ = self
            .queued
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| Some(n.saturating_sub(1)));
        Some(frame)
    }
}

impl Drop for VtH264Encoder {
    fn drop(&mut self) {
        self.flush();
        unsafe {
            VTCompressionSessionInvalidate(self.session);
            CFRelease(self.session as CFTypeRef);
        }
        // `cb_state` is dropped AFTER `VTCompressionSessionInvalidate` ensures
        // no further callbacks can fire.
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::flow::build_avcc_config;

    #[link(name = "CoreVideo", kind = "framework")]
    extern "C" {
        fn CVPixelBufferCreate(
            allocator: CFAllocatorRef,
            width: usize,
            height: usize,
            pixel_format_type: u32,
            pixel_buffer_attributes: CFDictionaryRef,
            pixel_buffer_out: *mut CVPixelBufferRef,
        ) -> i32;
        fn CVPixelBufferLockBaseAddress(pb: CVPixelBufferRef, flags: u64) -> i32;
        fn CVPixelBufferUnlockBaseAddress(pb: CVPixelBufferRef, flags: u64) -> i32;
        fn CVPixelBufferGetBaseAddressOfPlane(pb: CVPixelBufferRef, plane: usize) -> *mut u8;
        fn CVPixelBufferGetBytesPerRowOfPlane(pb: CVPixelBufferRef, plane: usize) -> usize;
        fn CVPixelBufferRelease(pb: CVPixelBufferRef);
    }

    #[test]
    fn vt_encodes_1080p_nv12_avcc_level_40_and_honors_force_keyframe() {
        let enc = VtH264Encoder::new("disp-1".into(), 1920, 1080, 30, 4000).unwrap();
        let nv12 = u32::from_be_bytes(*b"420v");
        let mut pb: CVPixelBufferRef = ptr::null_mut();
        assert_eq!(
            unsafe { CVPixelBufferCreate(ptr::null(), 1920, 1080, nv12, ptr::null(), &mut pb) },
            0
        );
        unsafe {
            CVPixelBufferLockBaseAddress(pb, 0);
            let y_ptr = CVPixelBufferGetBaseAddressOfPlane(pb, 0);
            let y_stride = CVPixelBufferGetBytesPerRowOfPlane(pb, 0);
            for r in 0..1080usize {
                std::slice::from_raw_parts_mut(y_ptr.add(r * y_stride), 1920).fill((r % 200 + 20) as u8);
            }
            let uv_ptr = CVPixelBufferGetBaseAddressOfPlane(pb, 1);
            let uv_stride = CVPixelBufferGetBytesPerRowOfPlane(pb, 1);
            for r in 0..540usize {
                std::slice::from_raw_parts_mut(uv_ptr.add(r * uv_stride), 1920).fill(128);
            }
            CVPixelBufferUnlockBaseAddress(pb, 0);
        }

        enc.encode(pb, 0, true).unwrap();
        enc.encode(pb, 33_333, false).unwrap();
        enc.encode(pb, 66_666, true).unwrap();
        enc.flush();
        unsafe { CVPixelBufferRelease(pb) };

        let f0 = enc.recv_frame(Duration::from_secs(2)).expect("frame 0");
        assert!(f0.key);
        let (codec, avcc) = build_avcc_config(&f0.sps, &f0.pps).unwrap();
        assert!(codec.starts_with("avc1.42"), "Constrained Baseline expected: {codec}");
        assert!(f0.sps[3] >= 0x28, "Level >= 4.0 required at 1080p, got 0x{:02X}", f0.sps[3]);
        assert!(!avcc.is_empty());
        assert!(!f0.avcc_data.is_empty());

        let _f1 = enc.recv_frame(Duration::from_secs(2)).expect("frame 1");
        let f2 = enc.recv_frame(Duration::from_secs(2)).expect("frame 2 forced IDR");
        assert!(f2.key, "forced keyframe must emit IDR");
        assert!(!enc.is_congested());

        // Overflowing the bounded VT output channel must set `need_idr` so the
        // next frame recovers the reference chain cleanly (§3.1).
        let mut pb2: CVPixelBufferRef = ptr::null_mut();
        assert_eq!(
            unsafe { CVPixelBufferCreate(ptr::null(), 1920, 1080, nv12, ptr::null(), &mut pb2) },
            0
        );
        for i in 0..(VT_OUTPUT_QUEUE_CAP + 2) {
            enc.encode(pb2, (i as u64 + 10) * 33_333, i == 0).unwrap();
        }
        enc.flush();
        assert!(enc.is_congested());
        assert!(
            enc.need_idr.load(Ordering::SeqCst),
            "dropping an encoded VT frame on full channel must set need_idr"
        );
        // Drain queued frames, then encode one non-forced frame -> must emit IDR!
        while enc.recv_frame(Duration::from_millis(20)).is_some() {}
        enc.encode(pb2, 1_000_000, false).unwrap();
        enc.flush();
        unsafe { CVPixelBufferRelease(pb2) };
        let recovered = enc.recv_frame(Duration::from_secs(2)).expect("recovery frame");
        assert!(recovered.key, "first frame after VT drop must be an IDR");
    }
}
