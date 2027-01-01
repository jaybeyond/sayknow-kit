//! Windows BGRA -> NV12 conversion & downscaling (long edge <= 1920, even dims):
//! - GPU path (`#[cfg(target_os = "windows")]`): `ID3D11VideoDevice` +
//!   `ID3D11VideoProcessor` on the SAME adapter that owns the DXGI output.
//! - Portable CPU fallback (`bgra_to_nv12_scale`) used for the Microsoft SW
//!   H.264 MFT fallback when hardware encoding is unavailable or emits B-frames.

/// CPU nearest-neighbor BGRA (`B,G,R,A`) -> NV12 (`Y` plane followed by
/// interleaved `UV` plane, BT.601 studio range) with optional downscale.
/// Used by the software MFT fallback path.
pub fn bgra_to_nv12_scale(
    bgra: &[u8],
    src_w: usize,
    src_h: usize,
    src_stride: usize,
    dst_w: usize,
    dst_h: usize,
) -> Vec<u8> {
    let dst_w = (dst_w & !1).max(2);
    let dst_h = (dst_h & !1).max(2);
    let y_size = dst_w * dst_h;
    let uv_size = y_size / 2;
    let mut out = vec![0u8; y_size + uv_size];
    if src_w == 0 || src_h == 0 || src_stride < src_w * 4 || bgra.len() < src_stride * src_h {
        return out;
    }

    for dy in 0..dst_h {
        let sy = (dy * src_h) / dst_h;
        let row_off = sy * src_stride;
        for dx in 0..dst_w {
            let sx = (dx * src_w) / dst_w;
            let px = row_off + sx * 4;
            let b = bgra[px] as i32;
            let g = bgra[px + 1] as i32;
            let r = bgra[px + 2] as i32;
            let y = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
            out[dy * dst_w + dx] = y.clamp(16, 235) as u8;
            if (dy & 1) == 0 && (dx & 1) == 0 {
                let u = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
                let v = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
                let uv_idx = y_size + (dy / 2) * dst_w + dx;
                out[uv_idx] = u.clamp(16, 240) as u8;
                out[uv_idx + 1] = v.clamp(16, 240) as u8;
            }
        }
    }
    out
}

#[cfg(target_os = "windows")]
pub struct D3D11Nv12Converter {
    video_device: windows::Win32::Graphics::Direct3D11::ID3D11VideoDevice,
    video_ctx: windows::Win32::Graphics::Direct3D11::ID3D11VideoContext,
    enumerator: windows::Win32::Graphics::Direct3D11::ID3D11VideoProcessorEnumerator,
    processor: windows::Win32::Graphics::Direct3D11::ID3D11VideoProcessor,
    nv12_tex: windows::Win32::Graphics::Direct3D11::ID3D11Texture2D,
    out_view: windows::Win32::Graphics::Direct3D11::ID3D11VideoProcessorOutputView,
}

#[cfg(target_os = "windows")]
impl D3D11Nv12Converter {
    pub fn new(
        device: &windows::Win32::Graphics::Direct3D11::ID3D11Device,
        context: &windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
        src_w: u32,
        src_h: u32,
        dst_w: u16,
        dst_h: u16,
    ) -> std::io::Result<Self> {
        use std::io;
        use windows::core::Interface;
        use windows::Win32::Graphics::Direct3D11::{
            ID3D11Texture2D, ID3D11VideoContext, ID3D11VideoDevice,
            D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE, D3D11_TEXTURE2D_DESC,
            D3D11_USAGE_DEFAULT, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            D3D11_VIDEO_PROCESSOR_CONTENT_DESC, D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC,
            D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0, D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
            D3D11_VPOV_DIMENSION_TEXTURE2D, D3D11_TEX2D_VPOV,
        };
        use windows::Win32::Graphics::Dxgi::Common::{
            DXGI_FORMAT_NV12, DXGI_RATIONAL, DXGI_SAMPLE_DESC,
        };

        let video_device: ID3D11VideoDevice = device
            .cast()
            .map_err(|e| io::Error::other(format!("ID3D11VideoDevice cast: {e}")))?;
        let video_ctx: ID3D11VideoContext = context
            .cast()
            .map_err(|e| io::Error::other(format!("ID3D11VideoContext cast: {e}")))?;

        let content_desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
            InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            InputFrameRate: DXGI_RATIONAL { Numerator: 30, Denominator: 1 },
            InputWidth: src_w,
            InputHeight: src_h,
            OutputFrameRate: DXGI_RATIONAL { Numerator: 30, Denominator: 1 },
            OutputWidth: dst_w as u32,
            OutputHeight: dst_h as u32,
            Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
        };
        let enumerator = unsafe { video_device.CreateVideoProcessorEnumerator(&content_desc) }
            .map_err(|e| io::Error::other(format!("CreateVideoProcessorEnumerator: {e}")))?;
        let processor = unsafe { video_device.CreateVideoProcessor(&enumerator, 0) }
            .map_err(|e| io::Error::other(format!("CreateVideoProcessor: {e}")))?;

        let tex_desc = D3D11_TEXTURE2D_DESC {
            Width: dst_w as u32,
            Height: dst_h as u32,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let mut nv12_tex: Option<ID3D11Texture2D> = None;
        unsafe { device.CreateTexture2D(&tex_desc, None, Some(&mut nv12_tex)) }
            .map_err(|e| io::Error::other(format!("CreateTexture2D(NV12): {e}")))?;
        let nv12_tex = nv12_tex.ok_or_else(|| io::Error::other("null NV12 texture"))?;

        let vpov_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
            ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
            Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 {
                Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 },
            },
        };
        let mut out_view = None;
        unsafe {
            video_device.CreateVideoProcessorOutputView(
                &nv12_tex,
                &enumerator,
                &vpov_desc,
                Some(&mut out_view),
            )
        }
        .map_err(|e| io::Error::other(format!("CreateVideoProcessorOutputView: {e}")))?;
        let out_view = out_view.ok_or_else(|| io::Error::other("null VPOV"))?;

        Ok(Self {
            video_device,
            video_ctx,
            enumerator,
            processor,
            nv12_tex,
            out_view,
        })
    }

    /// Convert a BGRA texture into the internal NV12 `ID3D11Texture2D`.
    pub fn convert(
        &self,
        bgra_tex: &windows::Win32::Graphics::Direct3D11::ID3D11Texture2D,
    ) -> std::io::Result<&windows::Win32::Graphics::Direct3D11::ID3D11Texture2D> {
        use std::io;
        use std::mem::ManuallyDrop;
        use windows::Win32::Graphics::Direct3D11::{
            D3D11_TEX2D_VPIV, D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC,
            D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0, D3D11_VIDEO_PROCESSOR_STREAM,
            D3D11_VPIV_DIMENSION_TEXTURE2D,
        };

        let vpiv_desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
            FourCC: 0,
            ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
            Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                Texture2D: D3D11_TEX2D_VPIV {
                    MipSlice: 0,
                    ArraySlice: 0,
                },
            },
        };
        let mut in_view = None;
        unsafe {
            self.video_device.CreateVideoProcessorInputView(
                bgra_tex,
                &self.enumerator,
                &vpiv_desc,
                Some(&mut in_view),
            )
        }
        .map_err(|e| io::Error::other(format!("CreateVideoProcessorInputView: {e}")))?;

        let mut streams = [D3D11_VIDEO_PROCESSOR_STREAM {
            Enable: true.into(),
            OutputIndex: 0,
            InputFrameOrField: 0,
            PastFrames: 0,
            FutureFrames: 0,
            ppPastSurfaces: std::ptr::null_mut(),
            pInputSurface: ManuallyDrop::new(in_view),
            ppFutureSurfaces: std::ptr::null_mut(),
            ppPastSurfacesRight: std::ptr::null_mut(),
            pInputSurfaceRight: ManuallyDrop::new(None),
            ppFutureSurfacesRight: std::ptr::null_mut(),
        }];
        let res = unsafe {
            self.video_ctx
                .VideoProcessorBlt(&self.processor, &self.out_view, 0, &streams)
        };
        // Release the temporary input view cleanly (ManuallyDrop inside stream).
        let _ = unsafe { ManuallyDrop::take(&mut streams[0].pInputSurface) };
        res.map_err(|e| io::Error::other(format!("VideoProcessorBlt: {e}")))?;
        Ok(&self.nv12_tex)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_bgra_to_nv12_produces_exact_420_size_and_neutral_gray() {
        // 4x4 mid-gray BGRA (128, 128, 128, 255) -> 4x4 NV12 (16 Y + 8 UV = 24 bytes).
        let mut bgra = Vec::with_capacity(4 * 4 * 4);
        for _ in 0..16 {
            bgra.extend_from_slice(&[128, 128, 128, 255]);
        }
        let nv12 = bgra_to_nv12_scale(&bgra, 4, 4, 16, 4, 4);
        assert_eq!(nv12.len(), 24);
        // Chroma U/V for neutral gray should be 128.
        for &c in &nv12[16..] {
            assert!((c as i32 - 128).abs() <= 1, "expected neutral chroma ~128, got {c}");
        }
    }
}
