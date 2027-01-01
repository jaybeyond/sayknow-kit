//! Windows Media Foundation H.264 encoder (F1 + A4-3 + L-c):
//! - Dynamically loads `mfplat.dll` via `LoadLibraryExW(..., LOAD_LIBRARY_SEARCH_SYSTEM32)`
//!   and resolves all 9 MF entry points via `GetProcAddress` so NEITHER `MFPlat.DLL`
//!   nor `MF.DLL` appears in regular load-time imports.
//! - Hardware MFT enumeration uses `MFTEnum2` with `MFT_ENUM_ADAPTER_LUID` pinned
//!   to the DXGI output's owning adapter LUID (`MFTEnumEx` is never used).
//! - Forces Constrained Baseline (`eAVEncH264VProfile_Base`), low-latency, B-frames = 0,
//!   CBR; checks `MFSampleExtension_VideoEncodePictureType` and drops to the Microsoft
//!   SW H.264 MFT if any B-frame appears.

use std::io;

pub const PIC_TYPE_IDR: u32 = 0;
pub const PIC_TYPE_P: u32 = 1;
pub const PIC_TYPE_B: u32 = 2;

/// Descriptor passed to `MftEnumerator` so unit tests and production
/// `MfH264Encoder::new_for_adapter` share the exact `MFT_ENUM_ADAPTER_LUID`
/// pinning and HW -> SW MFT fallback selection path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MftEnumRequest {
    pub adapter_luid: u64,
    pub hardware: bool,
}

pub trait MftEnumerator {
    type Candidate;
    fn enumerate(&self, req: MftEnumRequest) -> io::Result<Vec<Self::Candidate>>;
}

/// Select and initialize an H.264 encoder MFT pinned to `output_adapter_luid`
/// via `MFTEnum2`, falling back to Microsoft SW H.264 MFT if `force_sw` is set
/// or no hardware candidate on the owning adapter initializes cleanly.
/// Returns `(initialized_encoder, is_hardware)`.
pub fn select_encoder_for_adapter<E, T>(
    enumerator: &E,
    output_adapter_luid: u64,
    force_sw: bool,
    mut try_init: impl FnMut(E::Candidate, bool) -> io::Result<T>,
) -> io::Result<(T, bool)>
where
    E: MftEnumerator,
{
    let mut last_err = io::Error::new(
        io::ErrorKind::NotFound,
        "no Media Foundation H.264 encoder MFT found",
    );
    if !force_sw {
        match enumerator.enumerate(MftEnumRequest {
            adapter_luid: output_adapter_luid,
            hardware: true,
        }) {
            Ok(hw_candidates) => {
                for cand in hw_candidates {
                    match try_init(cand, true) {
                        Ok(enc) => return Ok((enc, true)),
                        Err(e) => last_err = e,
                    }
                }
            }
            Err(e) => last_err = e,
        }
    }
    let sw_candidates = enumerator.enumerate(MftEnumRequest {
        adapter_luid: 0,
        hardware: false,
    })?;
    for cand in sw_candidates {
        match try_init(cand, false) {
            Ok(enc) => return Ok((enc, false)),
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

/// Tracks picture types returned by a hardware MFT via
/// `MFSampleExtension_VideoEncodePictureType`. Returning `true` from
/// `observe_picture_type` signals a B-frame violation that must drop to SW MFT.
#[derive(Debug, Default)]
pub struct BFrameDetector {
    b_frames_seen: usize,
}

impl BFrameDetector {
    pub fn observe_picture_type(&mut self, pic_type: Option<u32>) -> bool {
        if pic_type == Some(PIC_TYPE_B) {
            self.b_frames_seen += 1;
            return true;
        }
        false
    }

    #[cfg(test)]
    pub fn b_frames_seen(&self) -> usize {
        self.b_frames_seen
    }
}

/// Output of a single synchronous or asynchronous Media Foundation encode call.
/// `submitted` is `false` when an async MFT times out waiting for
/// `METransformNeedInput` (or no retained surface exists), so callers restore
/// `need_idr` instead of assuming a forced IDR was accepted. `packets` keeps
/// every drained packet in emission order so earlier IDR/reference frames are
/// never silently overwritten.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub struct MfEncodeBatch<P> {
    pub submitted: bool,
    pub packets: Vec<P>,
}

impl<P> Default for MfEncodeBatch<P> {
    fn default() -> Self {
        Self {
            submitted: false,
            packets: Vec::new(),
        }
    }
}

#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
pub enum MfOutputPull<P> {
    Packet(P),
    NeedMoreInput,
    Continue,
}

/// Drain up to `max_pulls` synchronous MFT output packets in emission order
/// without overwriting earlier packets.
#[cfg_attr(not(any(test, target_os = "windows")), allow(dead_code))]
pub fn drain_sync_outputs<P, E>(
    max_pulls: usize,
    mut pull: impl FnMut() -> Result<MfOutputPull<P>, E>,
) -> Result<Vec<P>, E> {
    let mut packets = Vec::new();
    for _ in 0..max_pulls {
        match pull()? {
            MfOutputPull::Packet(pkt) => packets.push(pkt),
            MfOutputPull::NeedMoreInput => break,
            MfOutputPull::Continue => continue,
        }
    }
    Ok(packets)
}

#[cfg(target_os = "windows")]
mod imp {
    use std::ffi::c_void;
    use std::io;
    use std::mem::ManuallyDrop;
    use std::thread;
    use std::time::{Duration, Instant};

    use windows::core::{s, w, BOOL, GUID, HRESULT, Interface, PCSTR};
    use windows::Win32::Foundation::{FreeLibrary, HMODULE};
    use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11Texture2D};
    use windows::Win32::Media::MediaFoundation::{
        eAVEncCommonRateControlMode_CBR, eAVEncH264VProfile_Base,
        CODECAPI_AVEncCommonLowLatency, CODECAPI_AVEncCommonMeanBitRate,
        CODECAPI_AVEncCommonRateControlMode, CODECAPI_AVEncH264CABACEnable,
        CODECAPI_AVEncMPVDefaultBPictureCount, CODECAPI_AVEncVideoForceKeyFrame,
        ICodecAPI, IMFActivate, IMFAttributes, IMFDXGIDeviceManager, IMFMediaBuffer,
        IMFMediaEventGenerator, IMFMediaType, IMFSample, IMFTransform, METransformHaveOutput,
        METransformNeedInput, MFMediaType_Video, MFSampleExtension_CleanPoint,
        MFSampleExtension_VideoEncodePictureType, MFVideoFormat_H264, MFVideoFormat_NV12,
        MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_ADAPTER_LUID, MFT_ENUM_FLAG_HARDWARE,
        MFT_ENUM_FLAG_SORTANDFILTER, MFT_ENUM_FLAG_SYNCMFT, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING,
        MFT_MESSAGE_NOTIFY_END_OF_STREAM, MFT_MESSAGE_NOTIFY_END_STREAMING,
        MFT_MESSAGE_NOTIFY_START_OF_STREAM, MFT_MESSAGE_SET_D3D_MANAGER,
        MFT_OUTPUT_DATA_BUFFER, MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES,
        MFT_OUTPUT_STREAM_PROVIDES_SAMPLES, MFT_REGISTER_TYPE_INFO, MF_EVENT_FLAG_NO_WAIT,
        MF_E_NO_EVENTS_AVAILABLE, MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE,
        MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE, MF_MT_MPEG2_PROFILE, MF_MT_SUBTYPE,
        MF_TRANSFORM_ASYNC, MF_TRANSFORM_ASYNC_UNLOCK, MFSTARTUP_LITE, MF_VERSION,
    };
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::System::LibraryLoader::{
        GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
    };
    use windows::Win32::System::Variant::{
        VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_BOOL, VT_UI4,
    };

    use super::{
        drain_sync_outputs, select_encoder_for_adapter, BFrameDetector, MfEncodeBatch,
        MfOutputPull, MftEnumRequest, MftEnumerator, PIC_TYPE_B,
    };
    use crate::remote::flow::annexb_to_avcc;

    // Media Foundation HRESULTs not always re-exported under Foundation.
    const MF_E_TRANSFORM_NEED_MORE_INPUT: i32 = 0xC00D_6D72_u32 as i32;
    const MF_E_TRANSFORM_STREAM_CHANGE: i32 = 0xC00D_6D61_u32 as i32;
    const MF_VIDEO_INTERLACE_PROGRESSIVE: u32 = 2;

    type FnMFStartup = unsafe extern "system" fn(u32, u32) -> HRESULT;
    type FnMFShutdown = unsafe extern "system" fn() -> HRESULT;
    type FnMFCreateAttributes = unsafe extern "system" fn(*mut *mut c_void, u32) -> HRESULT;
    type FnMFCreateDXGIDeviceManager =
        unsafe extern "system" fn(*mut u32, *mut *mut c_void) -> HRESULT;
    type FnMFCreateDXGISurfaceBuffer =
        unsafe extern "system" fn(*const GUID, *mut c_void, u32, BOOL, *mut *mut c_void) -> HRESULT;
    type FnMFCreateMediaType = unsafe extern "system" fn(*mut *mut c_void) -> HRESULT;
    type FnMFCreateMemoryBuffer = unsafe extern "system" fn(u32, *mut *mut c_void) -> HRESULT;
    type FnMFCreateSample = unsafe extern "system" fn(*mut *mut c_void) -> HRESULT;
    type FnMFTEnum2 = unsafe extern "system" fn(
        GUID,
        u32,
        *const MFT_REGISTER_TYPE_INFO,
        *const MFT_REGISTER_TYPE_INFO,
        *mut c_void,
        *mut *mut *mut c_void,
        *mut u32,
    ) -> HRESULT;

    /// Dynamically loaded `mfplat.dll` function table (F1 + A4-3).
    /// Zero static `MFPlat.DLL` or `MF.DLL` imports are emitted in the PE binary.
    pub struct MfPlatApi {
        module: HMODULE,
        mf_shutdown: FnMFShutdown,
        mf_create_attributes: FnMFCreateAttributes,
        mf_create_dxgi_device_manager: FnMFCreateDXGIDeviceManager,
        mf_create_dxgi_surface_buffer: FnMFCreateDXGISurfaceBuffer,
        mf_create_media_type: FnMFCreateMediaType,
        mf_create_memory_buffer: FnMFCreateMemoryBuffer,
        mf_create_sample: FnMFCreateSample,
        mft_enum2: FnMFTEnum2,
    }

    unsafe fn resolve_sym<T: Copy>(h: HMODULE, name: PCSTR) -> io::Result<T> {
        let proc = GetProcAddress(h, name).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                format!("mfplat.dll missing symbol {:?}", name.to_string()),
            )
        })?;
        Ok(std::mem::transmute_copy(&proc))
    }

    impl MfPlatApi {
        pub fn load_and_startup() -> io::Result<Self> {
            let module = unsafe {
                LoadLibraryExW(w!("mfplat.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32)
            }
            .map_err(|e| io::Error::new(io::ErrorKind::NotFound, format!("requires_mfp: {e}")))?;

            let init_res = (|| -> io::Result<Self> {
                unsafe {
                    let mf_startup: FnMFStartup = resolve_sym(module, s!("MFStartup"))?;
                    let mf_shutdown: FnMFShutdown = resolve_sym(module, s!("MFShutdown"))?;
                    let mf_create_attributes: FnMFCreateAttributes =
                        resolve_sym(module, s!("MFCreateAttributes"))?;
                    let mf_create_dxgi_device_manager: FnMFCreateDXGIDeviceManager =
                        resolve_sym(module, s!("MFCreateDXGIDeviceManager"))?;
                    let mf_create_dxgi_surface_buffer: FnMFCreateDXGISurfaceBuffer =
                        resolve_sym(module, s!("MFCreateDXGISurfaceBuffer"))?;
                    let mf_create_media_type: FnMFCreateMediaType =
                        resolve_sym(module, s!("MFCreateMediaType"))?;
                    let mf_create_memory_buffer: FnMFCreateMemoryBuffer =
                        resolve_sym(module, s!("MFCreateMemoryBuffer"))?;
                    let mf_create_sample: FnMFCreateSample =
                        resolve_sym(module, s!("MFCreateSample"))?;
                    let mft_enum2: FnMFTEnum2 = resolve_sym(module, s!("MFTEnum2"))?;

                    mf_startup(MF_VERSION, MFSTARTUP_LITE)
                        .ok()
                        .map_err(|e| io::Error::other(format!("MFStartup: {e}")))?;

                    Ok(Self {
                        module,
                        mf_shutdown,
                        mf_create_attributes,
                        mf_create_dxgi_device_manager,
                        mf_create_dxgi_surface_buffer,
                        mf_create_media_type,
                        mf_create_memory_buffer,
                        mf_create_sample,
                        mft_enum2,
                    })
                }
            })();

            if init_res.is_err() {
                unsafe {
                    let _ = FreeLibrary(module);
                }
            }
            init_res
        }

        fn create_attributes(&self, initial_size: u32) -> io::Result<IMFAttributes> {
            let mut raw: *mut c_void = std::ptr::null_mut();
            unsafe { (self.mf_create_attributes)(&mut raw, initial_size) }
                .ok()
                .map_err(|e| io::Error::other(format!("MFCreateAttributes: {e}")))?;
            if raw.is_null() {
                return Err(io::Error::other("null IMFAttributes"));
            }
            Ok(unsafe { IMFAttributes::from_raw(raw) })
        }

        fn create_dxgi_device_manager(&self) -> io::Result<(u32, IMFDXGIDeviceManager)> {
            let mut token: u32 = 0;
            let mut raw: *mut c_void = std::ptr::null_mut();
            unsafe { (self.mf_create_dxgi_device_manager)(&mut token, &mut raw) }
                .ok()
                .map_err(|e| io::Error::other(format!("MFCreateDXGIDeviceManager: {e}")))?;
            if raw.is_null() {
                return Err(io::Error::other("null IMFDXGIDeviceManager"));
            }
            let mgr = unsafe { IMFDXGIDeviceManager::from_raw(raw) };
            Ok((token, mgr))
        }

        fn create_dxgi_surface_buffer(
            &self,
            tex: &ID3D11Texture2D,
        ) -> io::Result<IMFMediaBuffer> {
            let mut raw: *mut c_void = std::ptr::null_mut();
            unsafe {
                (self.mf_create_dxgi_surface_buffer)(
                    &ID3D11Texture2D::IID,
                    tex.as_raw(),
                    0,
                    BOOL(0),
                    &mut raw,
                )
            }
            .ok()
            .map_err(|e| io::Error::other(format!("MFCreateDXGISurfaceBuffer: {e}")))?;
            if raw.is_null() {
                return Err(io::Error::other("null DXGI surface buffer"));
            }
            Ok(unsafe { IMFMediaBuffer::from_raw(raw) })
        }

        fn create_media_type(&self) -> io::Result<IMFMediaType> {
            let mut raw: *mut c_void = std::ptr::null_mut();
            unsafe { (self.mf_create_media_type)(&mut raw) }
                .ok()
                .map_err(|e| io::Error::other(format!("MFCreateMediaType: {e}")))?;
            if raw.is_null() {
                return Err(io::Error::other("null IMFMediaType"));
            }
            Ok(unsafe { IMFMediaType::from_raw(raw) })
        }

        fn create_memory_buffer(&self, max_len: u32) -> io::Result<IMFMediaBuffer> {
            let mut raw: *mut c_void = std::ptr::null_mut();
            unsafe { (self.mf_create_memory_buffer)(max_len, &mut raw) }
                .ok()
                .map_err(|e| io::Error::other(format!("MFCreateMemoryBuffer: {e}")))?;
            if raw.is_null() {
                return Err(io::Error::other("null IMFMediaBuffer"));
            }
            Ok(unsafe { IMFMediaBuffer::from_raw(raw) })
        }

        fn create_sample(&self) -> io::Result<IMFSample> {
            let mut raw: *mut c_void = std::ptr::null_mut();
            unsafe { (self.mf_create_sample)(&mut raw) }
                .ok()
                .map_err(|e| io::Error::other(format!("MFCreateSample: {e}")))?;
            if raw.is_null() {
                return Err(io::Error::other("null IMFSample"));
            }
            Ok(unsafe { IMFSample::from_raw(raw) })
        }

        fn enum_h264_encoders(
            &self,
            adapter_luid: Option<u64>,
            hardware: bool,
        ) -> io::Result<Vec<IMFActivate>> {
            let in_type = MFT_REGISTER_TYPE_INFO {
                guidMajorType: MFMediaType_Video,
                guidSubtype: MFVideoFormat_NV12,
            };
            let out_type = MFT_REGISTER_TYPE_INFO {
                guidMajorType: MFMediaType_Video,
                guidSubtype: MFVideoFormat_H264,
            };
            let flags = if hardware {
                (MFT_ENUM_FLAG_HARDWARE.0 | MFT_ENUM_FLAG_SORTANDFILTER.0) as u32
            } else {
                (MFT_ENUM_FLAG_SYNCMFT.0 | MFT_ENUM_FLAG_SORTANDFILTER.0) as u32
            };

            let attrs = if let Some(luid) = adapter_luid {
                let a = self.create_attributes(1)?;
                unsafe { a.SetUINT64(&MFT_ENUM_ADAPTER_LUID, luid) }
                    .map_err(|e| io::Error::other(format!("SetUINT64(MFT_ENUM_ADAPTER_LUID): {e}")))?;
                Some(a)
            } else {
                None
            };

            let mut pp_activates: *mut *mut c_void = std::ptr::null_mut();
            let mut count: u32 = 0;
            let hr = unsafe {
                (self.mft_enum2)(
                    MFT_CATEGORY_VIDEO_ENCODER,
                    flags,
                    &in_type,
                    &out_type,
                    attrs.as_ref().map(|a| a.as_raw()).unwrap_or(std::ptr::null_mut()),
                    &mut pp_activates,
                    &mut count,
                )
            };
            hr.ok()
                .map_err(|e| io::Error::other(format!("MFTEnum2(hw={hardware}): {e}")))?;

            let mut out = Vec::with_capacity(count as usize);
            if !pp_activates.is_null() {
                for i in 0..count as usize {
                    let raw = unsafe { *pp_activates.add(i) };
                    if !raw.is_null() {
                        out.push(unsafe { IMFActivate::from_raw(raw) });
                    }
                }
                unsafe { CoTaskMemFree(Some(pp_activates as *const c_void)) };
            }
            Ok(out)
        }
    }

    impl MftEnumerator for MfPlatApi {
        type Candidate = IMFActivate;

        fn enumerate(&self, req: MftEnumRequest) -> io::Result<Vec<Self::Candidate>> {
            self.enum_h264_encoders(
                if req.hardware {
                    Some(req.adapter_luid)
                } else {
                    None
                },
                req.hardware,
            )
        }
    }

    impl Drop for MfPlatApi {
        fn drop(&mut self) {
            unsafe {
                let _ = (self.mf_shutdown)();
                let _ = FreeLibrary(self.module);
            }
        }
    }

    fn pack_u64(hi: u32, lo: u32) -> u64 {
        ((hi as u64) << 32) | (lo as u64)
    }

    fn variant_u32(val: u32) -> VARIANT {
        VARIANT {
            Anonymous: VARIANT_0 {
                Anonymous: ManuallyDrop::new(VARIANT_0_0 {
                    vt: VT_UI4,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: VARIANT_0_0_0 { ulVal: val },
                }),
            },
        }
    }

    fn variant_bool(val: bool) -> VARIANT {
        VARIANT {
            Anonymous: VARIANT_0 {
                Anonymous: ManuallyDrop::new(VARIANT_0_0 {
                    vt: VT_BOOL,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: VARIANT_0_0_0 {
                        boolVal: val.into(),
                    },
                }),
            },
        }
    }

    pub struct MfEncodedPacket {
        pub key: bool,
        pub sps: Vec<u8>,
        pub pps: Vec<u8>,
        pub avcc_data: Vec<u8>,
    }

    pub struct MfH264Encoder {
        // Field declaration order is load-bearing for COM lifetime safety:
        // all Media Foundation COM objects (`event_gen`, `transform`,
        // `codec_api`, `_dxgi_mgr`) MUST drop BEFORE `api: MfPlatApi` runs
        // `MFShutdown()` and `FreeLibrary(mfplat.dll)`.
        event_gen: Option<IMFMediaEventGenerator>,
        transform: IMFTransform,
        codec_api: Option<ICodecAPI>,
        _dxgi_mgr: Option<IMFDXGIDeviceManager>,
        hardware: bool,
        width: u16,
        height: u16,
        fps: u32,
        mft_provides_samples: bool,
        output_buf_size: u32,
        pending_need_input: usize,
        b_frame_detector: BFrameDetector,
        last_sps: Vec<u8>,
        last_pps: Vec<u8>,
        api: MfPlatApi,
    }

    type InitTransformOut = (
        IMFTransform,
        Option<IMFMediaEventGenerator>,
        Option<ICodecAPI>,
        bool,
        u32,
    );

    impl MfH264Encoder {
        /// Select and initialize an H.264 MFT through the shared
        /// `select_encoder_for_adapter` contract: tries HW MFTs pinned to
        /// `adapter_luid` via `MFTEnum2` when `!force_sw`, then transparently
        /// falls back to the Microsoft SW H.264 MFT.
        pub fn new_for_adapter(
            device: &ID3D11Device,
            adapter_luid: u64,
            force_sw: bool,
            width: u16,
            height: u16,
            fps: u32,
            bitrate_kbps: u32,
        ) -> io::Result<Self> {
            let api = MfPlatApi::load_and_startup()?;
            let dxgi_mgr_opt = if !force_sw {
                match api.create_dxgi_device_manager() {
                    Ok((token, mgr)) => match unsafe { mgr.ResetDevice(device, token) } {
                        Ok(()) => Some(mgr),
                        Err(e) => {
                            log::warn!(
                                "remote win encode: ResetDevice failed ({e}); falling back to SW MFT"
                            );
                            None
                        }
                    },
                    Err(e) => {
                        log::warn!(
                            "remote win encode: create_dxgi_device_manager failed ({e}); falling back to SW MFT"
                        );
                        None
                    }
                }
            } else {
                None
            };
            let effective_force_sw = force_sw || dxgi_mgr_opt.is_none();

            let ((transform, event_gen, codec_api, mft_provides_samples, output_buf_size), is_hw) =
                select_encoder_for_adapter(
                    &api,
                    adapter_luid,
                    effective_force_sw,
                    |act, want_hw| {
                        let mgr = if want_hw { dxgi_mgr_opt.as_ref() } else { None };
                        Self::init_transform(&api, &act, mgr, width, height, fps, bitrate_kbps)
                    },
                )?;

            Ok(Self {
                event_gen,
                transform,
                codec_api,
                _dxgi_mgr: if is_hw { dxgi_mgr_opt } else { None },
                hardware: is_hw,
                width,
                height,
                fps,
                mft_provides_samples,
                output_buf_size,
                pending_need_input: 0,
                b_frame_detector: BFrameDetector::default(),
                last_sps: Vec::new(),
                last_pps: Vec::new(),
                api,
            })
        }

        fn query_output_stream_info(transform: &IMFTransform) -> io::Result<(bool, u32)> {
            let stream_info = unsafe { transform.GetOutputStreamInfo(0) }
                .map_err(|e| io::Error::other(format!("GetOutputStreamInfo: {e}")))?;
            let flags = stream_info.dwFlags;
            let provides = (flags
                & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32
                    | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0 as u32))
                != 0;
            let buf_size = stream_info.cbSize.max(512 * 1024);
            Ok((provides, buf_size))
        }

        fn init_transform(
            api: &MfPlatApi,
            activate: &IMFActivate,
            dxgi_mgr: Option<&IMFDXGIDeviceManager>,
            width: u16,
            height: u16,
            fps: u32,
            bitrate_kbps: u32,
        ) -> io::Result<InitTransformOut> {
            let transform: IMFTransform = unsafe { activate.ActivateObject() }
                .map_err(|e| io::Error::other(format!("ActivateObject: {e}")))?;

            // Hardware H.264 MFTs on Windows (Intel/AMD/NVIDIA) are typically
            // asynchronous MFTs (`MF_TRANSFORM_ASYNC == 1`). Unlock them via
            // `MF_TRANSFORM_ASYNC_UNLOCK` before calling SetOutputType/ProcessInput
            // and retain `IMFMediaEventGenerator` for event-driven draining.
            let mut event_gen: Option<IMFMediaEventGenerator> = None;
            if let Ok(attrs) = unsafe { transform.GetAttributes() } {
                let is_async = unsafe { attrs.GetUINT32(&MF_TRANSFORM_ASYNC) }.unwrap_or(0) != 0;
                if is_async {
                    unsafe { attrs.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1) }.map_err(|e| {
                        io::Error::other(format!("MF_TRANSFORM_ASYNC_UNLOCK: {e}"))
                    })?;
                    let gen: IMFMediaEventGenerator = transform.cast().map_err(|e| {
                        io::Error::other(format!("QI IMFMediaEventGenerator: {e}"))
                    })?;
                    event_gen = Some(gen);
                }
            }

            if let Some(mgr) = dxgi_mgr {
                unsafe {
                    transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, mgr.as_raw() as usize)
                }
                .map_err(|e| io::Error::other(format!("MFT_MESSAGE_SET_D3D_MANAGER: {e}")))?;
            }

            // Configure ICodecAPI low-latency, Constrained Baseline / B=0, CBR.
            let codec_api: Option<ICodecAPI> = transform.cast().ok();
            if let Some(ref capi) = codec_api {
                unsafe {
                    let v_ll = variant_bool(true);
                    let _ = capi.SetValue(&CODECAPI_AVEncCommonLowLatency, &v_ll);
                    let v_b = variant_u32(0);
                    let _ = capi.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &v_b);
                    let v_cabac = variant_bool(false);
                    let _ = capi.SetValue(&CODECAPI_AVEncH264CABACEnable, &v_cabac);
                    let v_rc = variant_u32(eAVEncCommonRateControlMode_CBR.0 as u32);
                    let _ = capi.SetValue(&CODECAPI_AVEncCommonRateControlMode, &v_rc);
                    let v_br = variant_u32(bitrate_kbps.saturating_mul(1000));
                    let _ = capi.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &v_br);
                }
            }

            let out_type = api.create_media_type()?;
            unsafe {
                out_type
                    .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                    .map_err(|e| io::Error::other(format!("out major: {e}")))?;
                out_type
                    .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)
                    .map_err(|e| io::Error::other(format!("out subtype: {e}")))?;
                out_type
                    .SetUINT32(&MF_MT_AVG_BITRATE, bitrate_kbps.saturating_mul(1000))
                    .map_err(|e| io::Error::other(format!("out bitrate: {e}")))?;
                out_type
                    .SetUINT32(&MF_MT_INTERLACE_MODE, MF_VIDEO_INTERLACE_PROGRESSIVE)
                    .map_err(|e| io::Error::other(format!("out interlace: {e}")))?;
                out_type
                    .SetUINT64(&MF_MT_FRAME_SIZE, pack_u64(width as u32, height as u32))
                    .map_err(|e| io::Error::other(format!("out size: {e}")))?;
                out_type
                    .SetUINT64(&MF_MT_FRAME_RATE, pack_u64(fps.max(1), 1))
                    .map_err(|e| io::Error::other(format!("out fps: {e}")))?;
                let _ = out_type.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base.0 as u32);
                transform
                    .SetOutputType(0, &out_type, 0)
                    .map_err(|e| io::Error::other(format!("SetOutputType: {e}")))?;
            }

            let in_type = api.create_media_type()?;
            unsafe {
                in_type
                    .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                    .map_err(|e| io::Error::other(format!("in major: {e}")))?;
                in_type
                    .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)
                    .map_err(|e| io::Error::other(format!("in subtype: {e}")))?;
                in_type
                    .SetUINT32(&MF_MT_INTERLACE_MODE, MF_VIDEO_INTERLACE_PROGRESSIVE)
                    .map_err(|e| io::Error::other(format!("in interlace: {e}")))?;
                in_type
                    .SetUINT64(&MF_MT_FRAME_SIZE, pack_u64(width as u32, height as u32))
                    .map_err(|e| io::Error::other(format!("in size: {e}")))?;
                in_type
                    .SetUINT64(&MF_MT_FRAME_RATE, pack_u64(fps.max(1), 1))
                    .map_err(|e| io::Error::other(format!("in fps: {e}")))?;
                transform
                    .SetInputType(0, &in_type, 0)
                    .map_err(|e| io::Error::other(format!("SetInputType: {e}")))?;
            }

            unsafe {
                let _ = transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
                let _ = transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
            }

            let (provides, buf_size) = Self::query_output_stream_info(&transform)?;
            Ok((transform, event_gen, codec_api, provides, buf_size))
        }

        pub fn is_hardware(&self) -> bool {
            self.hardware
        }

        pub fn dims(&self) -> (u16, u16) {
            (self.width, self.height)
        }

        pub fn set_bitrate_kbps(&self, bitrate_kbps: u32) {
            if let Some(ref capi) = self.codec_api {
                let v = variant_u32(bitrate_kbps.clamp(500, 12_000).saturating_mul(1000));
                unsafe {
                    let _ = capi.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &v);
                }
            }
        }

        pub fn encode_hw_surface(
            &mut self,
            nv12_tex: &ID3D11Texture2D,
            pts_100ns: i64,
            force_keyframe: bool,
        ) -> io::Result<MfEncodeBatch<MfEncodedPacket>> {
            let buf = self.api.create_dxgi_surface_buffer(nv12_tex)?;
            self.submit_and_drain(buf, pts_100ns, force_keyframe)
        }

        pub fn encode_sw_nv12(
            &mut self,
            nv12: &[u8],
            pts_100ns: i64,
            force_keyframe: bool,
        ) -> io::Result<MfEncodeBatch<MfEncodedPacket>> {
            let buf = self.api.create_memory_buffer(nv12.len() as u32)?;
            unsafe {
                let mut ptr: *mut u8 = std::ptr::null_mut();
                buf.Lock(&mut ptr, None, None)
                    .map_err(|e| io::Error::other(format!("IMFMediaBuffer::Lock: {e}")))?;
                std::ptr::copy_nonoverlapping(nv12.as_ptr(), ptr, nv12.len());
                let _ = buf.Unlock();
                buf.SetCurrentLength(nv12.len() as u32)
                    .map_err(|e| io::Error::other(format!("SetCurrentLength: {e}")))?;
            }
            self.submit_and_drain(buf, pts_100ns, force_keyframe)
        }

        fn apply_force_keyframe(&self) {
            if let Some(ref capi) = self.codec_api {
                let v = variant_u32(1);
                unsafe {
                    let _ = capi.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &v);
                }
            }
        }

        fn submit_and_drain(
            &mut self,
            in_buf: IMFMediaBuffer,
            pts_100ns: i64,
            force_keyframe: bool,
        ) -> io::Result<MfEncodeBatch<MfEncodedPacket>> {
            let sample = self.api.create_sample()?;
            let dur_100ns = (10_000_000i64 / self.fps.max(1) as i64).max(1);
            unsafe {
                sample
                    .AddBuffer(&in_buf)
                    .map_err(|e| io::Error::other(format!("AddBuffer: {e}")))?;
                sample
                    .SetSampleTime(pts_100ns)
                    .map_err(|e| io::Error::other(format!("SetSampleTime: {e}")))?;
                sample
                    .SetSampleDuration(dur_100ns)
                    .map_err(|e| io::Error::other(format!("SetSampleDuration: {e}")))?;
            }

            if self.event_gen.is_some() {
                return self.submit_and_drain_async(&sample, force_keyframe);
            }

            if force_keyframe {
                self.apply_force_keyframe();
            }
            unsafe {
                self.transform
                    .ProcessInput(0, &sample, 0)
                    .map_err(|e| io::Error::other(format!("ProcessInput: {e}")))?;
            }

            let packets = drain_sync_outputs(4, || self.pull_one_output())?;
            Ok(MfEncodeBatch {
                submitted: true,
                packets,
            })
        }

        fn poll_async_event_type(&self, ctx: &str) -> io::Result<Option<u32>> {
            let Some(gen) = self.event_gen.as_ref() else {
                return Ok(None);
            };
            match unsafe { gen.GetEvent(MF_EVENT_FLAG_NO_WAIT) } {
                Ok(ev) => {
                    let ty = unsafe { ev.GetType() }
                        .map_err(|e| io::Error::other(format!("IMFMediaEvent::GetType({ctx}): {e}")))?;
                    Ok(Some(ty))
                }
                Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => Ok(None),
                Err(e) => Err(io::Error::other(format!("async GetEvent({ctx}): {e}"))),
            }
        }

        /// Pull one `METransformHaveOutput` event, retrying immediately on
        /// `Continue` (e.g. after `MF_E_TRANSFORM_STREAM_CHANGE` renegotiation).
        fn drain_have_output_event(&mut self) -> io::Result<Option<MfEncodedPacket>> {
            for _ in 0..4 {
                match self.pull_one_output()? {
                    MfOutputPull::Packet(pkt) => return Ok(Some(pkt)),
                    MfOutputPull::NeedMoreInput => return Ok(None),
                    MfOutputPull::Continue => continue,
                }
            }
            Ok(None)
        }

        fn submit_and_drain_async(
            &mut self,
            sample: &IMFSample,
            force_keyframe: bool,
        ) -> io::Result<MfEncodeBatch<MfEncodedPacket>> {
            let need_input_ev = METransformNeedInput.0 as u32;
            let have_output_ev = METransformHaveOutput.0 as u32;
            let mut packets: Vec<MfEncodedPacket> = Vec::new();

            // Wait (bounded) until the async MFT has signaled METransformNeedInput.
            // Do NOT set CODECAPI_AVEncVideoForceKeyFrame until we actually submit
            // the input sample, and preserve every earlier drained packet in order.
            let deadline = Instant::now() + Duration::from_millis(60);
            while self.pending_need_input == 0 {
                if let Some(ty) = self.poll_async_event_type("in")? {
                    if ty == need_input_ev {
                        self.pending_need_input += 1;
                    } else if ty == have_output_ev {
                        if let Some(pkt) = self.drain_have_output_event()? {
                            packets.push(pkt);
                        }
                    }
                } else {
                    if Instant::now() >= deadline {
                        return Ok(MfEncodeBatch {
                            submitted: false,
                            packets,
                        });
                    }
                    thread::sleep(Duration::from_millis(1));
                }
            }

            self.pending_need_input = self.pending_need_input.saturating_sub(1);
            if force_keyframe {
                self.apply_force_keyframe();
            }
            unsafe {
                self.transform
                    .ProcessInput(0, sample, 0)
                    .map_err(|e| io::Error::other(format!("async ProcessInput: {e}")))?;
            }

            // Drain METransformHaveOutput bounded to one frame interval so
            // capture teardown can never hang on a stalled GPU driver, keeping
            // every emitted packet in order.
            let out_deadline = Instant::now() + Duration::from_millis(40);
            let mut got_post_input_packet = false;
            let mut drained_after_input = 0usize;
            loop {
                if let Some(ty) = self.poll_async_event_type("out")? {
                    if ty == need_input_ev {
                        self.pending_need_input += 1;
                    } else if ty == have_output_ev {
                        if let Some(pkt) = self.drain_have_output_event()? {
                            packets.push(pkt);
                            got_post_input_packet = true;
                            drained_after_input += 1;
                            if drained_after_input >= 8 {
                                break;
                            }
                        }
                    }
                } else {
                    if got_post_input_packet || Instant::now() >= out_deadline {
                        break;
                    }
                    thread::sleep(Duration::from_millis(1));
                }
            }
            Ok(MfEncodeBatch {
                submitted: true,
                packets,
            })
        }

        fn pull_one_output(&mut self) -> io::Result<MfOutputPull<MfEncodedPacket>> {
            let pre_sample = if self.mft_provides_samples {
                None
            } else {
                let s = self.api.create_sample()?;
                let b = self.api.create_memory_buffer(self.output_buf_size)?;
                unsafe {
                    s.AddBuffer(&b)
                        .map_err(|e| io::Error::other(format!("out AddBuffer: {e}")))?;
                }
                Some(s)
            };

            let mut out_bufs = [MFT_OUTPUT_DATA_BUFFER {
                dwStreamID: 0,
                pSample: ManuallyDrop::new(pre_sample),
                dwStatus: 0,
                pEvents: ManuallyDrop::new(None),
            }];
            let mut status: u32 = 0;
            let res = unsafe { self.transform.ProcessOutput(0, &mut out_bufs, &mut status) };

            // Always reclaim ManuallyDrop COM handles so nothing leaks.
            let out_sample = unsafe { ManuallyDrop::take(&mut out_bufs[0].pSample) };
            let _out_events = unsafe { ManuallyDrop::take(&mut out_bufs[0].pEvents) };

            match res {
                Ok(()) => {
                    if let Some(s) = out_sample {
                        let pic_type = unsafe {
                            s.GetUINT32(&MFSampleExtension_VideoEncodePictureType).ok()
                        };
                        if self.hardware && self.b_frame_detector.observe_picture_type(pic_type) {
                            return Err(io::Error::new(
                                io::ErrorKind::Unsupported,
                                format!("hw_encoder_emitted_b_frame({PIC_TYPE_B})"),
                            ));
                        }
                        let clean_point = unsafe {
                            s.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) != 0
                        };
                        let contig = unsafe { s.ConvertToContiguousBuffer() }.map_err(|e| {
                            io::Error::other(format!("ConvertToContiguousBuffer: {e}"))
                        })?;
                        let annexb = unsafe {
                            let mut ptr: *mut u8 = std::ptr::null_mut();
                            let mut cur_len: u32 = 0;
                            contig
                                .Lock(&mut ptr, None, Some(&mut cur_len))
                                .map_err(|e| io::Error::other(format!("out Lock: {e}")))?;
                            let slice = if ptr.is_null() || cur_len == 0 {
                                Vec::new()
                            } else {
                                std::slice::from_raw_parts(ptr, cur_len as usize).to_vec()
                            };
                            let _ = contig.Unlock();
                            slice
                        };

                        let (sps_opt, pps_opt, avcc_data) = annexb_to_avcc(&annexb);
                        if let Some(sps) = sps_opt {
                            self.last_sps = sps;
                        }
                        if let Some(pps) = pps_opt {
                            self.last_pps = pps;
                        }
                        if !avcc_data.is_empty()
                            && !self.last_sps.is_empty()
                            && !self.last_pps.is_empty()
                        {
                            let has_idr = avcc_contains_idr(&avcc_data);
                            return Ok(MfOutputPull::Packet(MfEncodedPacket {
                                key: clean_point || has_idr,
                                sps: self.last_sps.clone(),
                                pps: self.last_pps.clone(),
                                avcc_data,
                            }));
                        }
                    }
                    Ok(MfOutputPull::Continue)
                }
                Err(e) if e.code().0 == MF_E_TRANSFORM_NEED_MORE_INPUT => {
                    Ok(MfOutputPull::NeedMoreInput)
                }
                Err(e) if e.code().0 == MF_E_TRANSFORM_STREAM_CHANGE => {
                    let new_out = unsafe { self.transform.GetOutputAvailableType(0, 0) }
                        .map_err(|e| io::Error::other(format!("GetOutputAvailableType: {e}")))?;
                    unsafe { self.transform.SetOutputType(0, &new_out, 0) }
                        .map_err(|e| io::Error::other(format!("SetOutputType(stream change): {e}")))?;
                    let (provides, buf_size) = Self::query_output_stream_info(&self.transform)?;
                    self.mft_provides_samples = provides;
                    self.output_buf_size = buf_size;
                    Ok(MfOutputPull::Continue)
                }
                Err(e) => Err(io::Error::other(format!("ProcessOutput: {e}"))),
            }
        }
    }

    impl Drop for MfH264Encoder {
        fn drop(&mut self) {
            unsafe {
                let _ = self.transform.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
                let _ = self.transform.ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            }
        }
    }

    fn avcc_contains_idr(avcc: &[u8]) -> bool {
        let mut i = 0;
        while i + 5 <= avcc.len() {
            let len = u32::from_be_bytes([avcc[i], avcc[i + 1], avcc[i + 2], avcc[i + 3]]) as usize;
            if i + 4 + len > avcc.len() {
                break;
            }
            if (avcc[i + 4] & 0x1F) == 5 {
                return true;
            }
            i += 4 + len;
        }
        false
    }
}

#[cfg(target_os = "windows")]
pub use imp::{MfEncodedPacket, MfH264Encoder};

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct FakeEnumerator {
        calls: Mutex<Vec<MftEnumRequest>>,
        hw_luid_match: Option<u64>,
        has_sw: bool,
    }

    impl MftEnumerator for FakeEnumerator {
        type Candidate = String;

        fn enumerate(&self, req: MftEnumRequest) -> io::Result<Vec<String>> {
            self.calls.lock().unwrap().push(req);
            if req.hardware {
                if self.hw_luid_match == Some(req.adapter_luid) {
                    Ok(vec![format!("HW-MFT-LUID-{:#x}", req.adapter_luid)])
                } else {
                    Ok(Vec::new())
                }
            } else if self.has_sw {
                Ok(vec!["Microsoft H264 Video Encoder MFT".to_string()])
            } else {
                Ok(Vec::new())
            }
        }
    }

    #[test]
    fn mft_enum2_request_pins_exact_output_adapter_luid() {
        let output_luid: u64 = 0x0000_0001_0001_A2B3;
        let enumerator = FakeEnumerator {
            calls: Mutex::new(Vec::new()),
            hw_luid_match: Some(output_luid),
            has_sw: true,
        };
        let (name, is_hw) =
            select_encoder_for_adapter(&enumerator, output_luid, false, |cand, _| Ok(cand))
                .unwrap();
        assert_eq!(name, format!("HW-MFT-LUID-{output_luid:#x}"));
        assert!(is_hw);
        let calls = enumerator.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0],
            MftEnumRequest {
                adapter_luid: output_luid,
                hardware: true,
            }
        );
    }

    #[test]
    fn missing_hw_mft_on_owning_adapter_falls_back_to_sw_mft() {
        let output_luid: u64 = 0x0000_0002_CAFE_BABE;
        let enumerator = FakeEnumerator {
            calls: Mutex::new(Vec::new()),
            hw_luid_match: Some(0x9999), // Only exists on a different GPU!
            has_sw: true,
        };
        let (name, is_hw) =
            select_encoder_for_adapter(&enumerator, output_luid, false, |cand, _| Ok(cand))
                .unwrap();
        assert_eq!(name, "Microsoft H264 Video Encoder MFT");
        assert!(!is_hw);
        let calls = enumerator.calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].adapter_luid, output_luid);
        assert!(calls[0].hardware);
        assert!(!calls[1].hardware);
    }

    #[test]
    fn hw_init_failure_such_as_d3d_manager_rejection_falls_back_to_sw_mft() {
        let output_luid: u64 = 0x0000_0003_1234_5678;
        let enumerator = FakeEnumerator {
            calls: Mutex::new(Vec::new()),
            hw_luid_match: Some(output_luid),
            has_sw: true,
        };
        let (name, is_hw) =
            select_encoder_for_adapter(&enumerator, output_luid, false, |cand, want_hw| {
                if want_hw {
                    Err(io::Error::other("MFT_MESSAGE_SET_D3D_MANAGER rejected"))
                } else {
                    Ok(cand)
                }
            })
            .unwrap();
        assert_eq!(name, "Microsoft H264 Video Encoder MFT");
        assert!(!is_hw);
    }

    #[test]
    fn b_frame_picture_type_triggers_sw_mft_fallback() {
        let mut det = BFrameDetector::default();
        assert!(!det.observe_picture_type(Some(PIC_TYPE_IDR)));
        assert!(!det.observe_picture_type(Some(PIC_TYPE_P)));
        assert!(!det.observe_picture_type(None));
        assert!(det.observe_picture_type(Some(PIC_TYPE_B)));
        assert_eq!(det.b_frames_seen(), 1);
    }

    #[test]
    fn drain_sync_outputs_preserves_all_packets_in_order_without_overwriting_idr() {
        let mut seq = std::collections::VecDeque::from([
            MfOutputPull::Packet("idr"),
            MfOutputPull::Continue,
            MfOutputPull::Packet("p1"),
            MfOutputPull::Packet("p2"),
            MfOutputPull::NeedMoreInput,
        ]);
        let drained = drain_sync_outputs(8, || -> io::Result<MfOutputPull<&'static str>> {
            Ok(seq.pop_front().unwrap_or(MfOutputPull::NeedMoreInput))
        })
        .unwrap();
        assert_eq!(
            drained,
            vec!["idr", "p1", "p2"],
            "multi-packet MFT drain must preserve IDR and subsequent delta packets in order"
        );
    }
}
