//! Wire protocol, bounded framing, fragment reassembly, and two-lane writer
//! for SayKnow Kit LAN screen sharing & remote control.

use std::collections::HashMap;
use std::io;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;
use uuid::Uuid;

pub const PROTO_VER: u16 = 1;
pub const DEFAULT_TCP_PORT: u16 = 47831;
pub const DISCOVERY_UDP_PORT: u16 = 47830;

pub const PRE_AUTH_MAX_FRAME: usize = 4 * 1024;
pub const POST_AUTH_MAX_FRAME: usize = 64 * 1024;
pub const MAX_VIDEO_AU_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_CLIPBOARD_BYTES: usize = 256 * 1024;
pub const MAX_CURSOR_DIM: u16 = 128;
pub const MAX_DEVICE_NAME_CHARS: usize = 64;
pub const VIDEO_FRAG_PAYLOAD_MAX: usize = 32 * 1024;
pub const CLIPBOARD_FRAG_PAYLOAD_MAX: usize = 32 * 1024;

pub const HANDSHAKE_DEADLINE: Duration = Duration::from_secs(10);
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(1);
pub const HEARTBEAT_DEADMAN: Duration = Duration::from_secs(3);
pub const CONSENT_TIMEOUT: Duration = Duration::from_secs(30);
pub const HOST_IDLE_AUTO_OFF: Duration = Duration::from_secs(10 * 60);

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MsgType {
    Hello = 0x01,
    PakeMsg = 0x02,
    PakeConfirm = 0x03,
    Consent = 0x04,
    SetClipboardSync = 0x05,
    TokenAuth = 0x06,
    PairEnroll = 0x07,
    Topology = 0x10,
    SelectMonitor = 0x11,
    StreamConfig = 0x12,
    VideoFrag = 0x13,
    KeyframeReq = 0x14,
    Cursor = 0x15,
    StreamControl = 0x16,
    Input = 0x20,
    ReleaseAll = 0x21,
    Clipboard = 0x30,
    Heartbeat = 0x40,
    Bye = 0x7F,
}

impl MsgType {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0x01 => Some(Self::Hello),
            0x02 => Some(Self::PakeMsg),
            0x03 => Some(Self::PakeConfirm),
            0x04 => Some(Self::Consent),
            0x05 => Some(Self::SetClipboardSync),
            0x06 => Some(Self::TokenAuth),
            0x07 => Some(Self::PairEnroll),
            0x10 => Some(Self::Topology),
            0x11 => Some(Self::SelectMonitor),
            0x12 => Some(Self::StreamConfig),
            0x13 => Some(Self::VideoFrag),
            0x14 => Some(Self::KeyframeReq),
            0x15 => Some(Self::Cursor),
            0x16 => Some(Self::StreamControl),
            0x20 => Some(Self::Input),
            0x21 => Some(Self::ReleaseAll),
            0x30 => Some(Self::Clipboard),
            0x40 => Some(Self::Heartbeat),
            0x7F => Some(Self::Bye),
            _ => None,
        }
    }

    /// Strict pre-auth allowlist: Hello, PakeMsg, PakeConfirm, TokenAuth, Bye.
    pub fn allowed_pre_auth(self) -> bool {
        matches!(
            self,
            Self::Hello | Self::PakeMsg | Self::PakeConfirm | Self::TokenAuth | Self::Bye
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireFrame {
    pub msg_type: MsgType,
    pub flags: u8,
    pub payload: Vec<u8>,
}

impl WireFrame {
    pub fn new(msg_type: MsgType, payload: Vec<u8>) -> Self {
        Self {
            msg_type,
            flags: 0,
            payload,
        }
    }

    pub fn json<T: Serialize>(msg_type: MsgType, value: &T) -> io::Result<Self> {
        let payload = serde_json::to_vec(value)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
        Ok(Self::new(msg_type, payload))
    }

    pub fn parse_json<T: for<'de> Deserialize<'de>>(&self) -> io::Result<T> {
        serde_json::from_slice(&self.payload)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))
    }
}

pub fn sanitize_device_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_DEVICE_NAME_CHARS)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "SayKnow Device".to_string()
    } else {
        trimmed.to_string()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PeerOs {
    Macos,
    Windows,
    Other,
}

impl PeerOs {
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::Macos
        } else if cfg!(target_os = "windows") {
            Self::Windows
        } else {
            Self::Other
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HelloMsg {
    pub proto_ver: u16,
    pub os: PeerOs,
    pub device_id: Uuid,
    pub device_name: String,
    pub remember_device: bool,
    pub decoder_caps: Vec<String>,
}

impl HelloMsg {
    pub fn new(device_id: Uuid, device_name: &str, remember_device: bool) -> Self {
        Self {
            proto_ver: PROTO_VER,
            os: PeerOs::current(),
            device_id,
            device_name: sanitize_device_name(device_name),
            remember_device,
            decoder_caps: vec!["h264-avcc".to_string()],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConsentState {
    Pending,
    Granted,
    Denied,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ControlMode {
    View,
    Control,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConsentMsg {
    pub state: ConsentState,
    pub mode: ControlMode,
    pub clipboard_sync: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetClipboardSyncMsg {
    pub enabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenAuthStatus {
    Prove,
    Ok,
    PinRequired,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenAuthMsg {
    pub status: TokenAuthStatus,
    pub device_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag: Option<[u8; 32]>,
}

impl std::fmt::Debug for TokenAuthMsg {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TokenAuthMsg")
            .field("status", &self.status)
            .field("device_id", &self.device_id)
            .field("has_tag", &self.tag.is_some())
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairEnrollMsg {
    pub device_id: Uuid,
    pub device_name: String,
    pub pair_token: [u8; 32],
}

impl std::fmt::Debug for PairEnrollMsg {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PairEnrollMsg")
            .field("device_id", &self.device_id)
            .field("device_name", &self.device_name)
            .field("pair_token", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RectI32 {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MonitorInfo {
    pub id: String,
    pub name: String,
    pub bounds_logical: RectI32,
    pub bounds_physical: RectI32,
    pub scale: f64,
    pub primary: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TopologyMsg {
    pub monitors: Vec<MonitorInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SelectMonitorMsg {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamConfigMsg {
    pub config_epoch: u32,
    pub monitor_id: String,
    pub w: u16,
    pub h: u16,
    pub codec: String,
    pub avcc: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoFragMsg {
    pub config_epoch: u32,
    pub frame_seq: u32,
    pub frag_idx: u16,
    pub frag_count: u16,
    pub key: bool,
    pub pts_us: u64,
    pub bytes: Vec<u8>,
}

impl VideoFragMsg {
    const HEADER_LEN: usize = 4 + 4 + 2 + 2 + 1 + 8;

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(Self::HEADER_LEN + self.bytes.len());
        out.extend_from_slice(&self.config_epoch.to_be_bytes());
        out.extend_from_slice(&self.frame_seq.to_be_bytes());
        out.extend_from_slice(&self.frag_idx.to_be_bytes());
        out.extend_from_slice(&self.frag_count.to_be_bytes());
        out.push(u8::from(self.key));
        out.extend_from_slice(&self.pts_us.to_be_bytes());
        out.extend_from_slice(&self.bytes);
        out
    }

    pub fn decode(data: &[u8]) -> io::Result<Self> {
        if data.len() < Self::HEADER_LEN {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "video frag too short",
            ));
        }
        let config_epoch = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
        let frame_seq = u32::from_be_bytes([data[4], data[5], data[6], data[7]]);
        let frag_idx = u16::from_be_bytes([data[8], data[9]]);
        let frag_count = u16::from_be_bytes([data[10], data[11]]);
        let key = data[12] != 0;
        let pts_us = u64::from_be_bytes([
            data[13], data[14], data[15], data[16], data[17], data[18], data[19], data[20],
        ]);
        if frag_count == 0 || frag_idx >= frag_count {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid video frag index/count",
            ));
        }
        Ok(Self {
            config_epoch,
            frame_seq,
            frag_idx,
            frag_count,
            key,
            pts_us,
            bytes: data[Self::HEADER_LEN..].to_vec(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyframeReqMsg {
    pub config_epoch: u32,
}

pub const CURSOR_WIRE_HEADER_LEN: usize = 17;

/// Deterministic non-zero 32-bit FNV-1a hash for cursor shape deduplication.
pub fn compute_cursor_shape_id(
    width: u16,
    height: u16,
    hotspot_x: u16,
    hotspot_y: u16,
    rgba: &[u8],
) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    let mut feed = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= u32::from(b);
            hash = hash.wrapping_mul(0x0100_0193);
        }
    };
    feed(&width.to_be_bytes());
    feed(&height.to_be_bytes());
    feed(&hotspot_x.to_be_bytes());
    feed(&hotspot_y.to_be_bytes());
    feed(rgba);
    if hash == 0 {
        1
    } else {
        hash
    }
}

/// Clamp cursor RGBA to `<= 128×128` AND fit within `POST_AUTH_MAX_FRAME`
/// (`64 KiB` including the 17-byte `CursorMsg` wire header) using nearest-
/// neighbor downscaling when oversized, preserving hotspot proportions.
pub fn clamp_cursor_rgba(
    width: u32,
    height: u32,
    hotspot_x: u32,
    hotspot_y: u32,
    rgba: &[u8],
) -> (u16, u16, u16, u16, Vec<u8>) {
    let expected = (width as usize).saturating_mul(height as usize).saturating_mul(4);
    if width == 0 || height == 0 || rgba.len() < expected {
        return (0, 0, 0, 0, Vec::new());
    }
    let max_pixels = (POST_AUTH_MAX_FRAME - CURSOR_WIRE_HEADER_LEN) / 4;
    let max_dim = u32::from(MAX_CURSOR_DIM);
    let mut dst_w = width;
    let mut dst_h = height;
    if dst_w > max_dim || dst_h > max_dim {
        let scale = (max_dim as f64 / dst_w as f64).min(max_dim as f64 / dst_h as f64);
        dst_w = ((dst_w as f64 * scale).floor() as u32).clamp(1, max_dim);
        dst_h = ((dst_h as f64 * scale).floor() as u32).clamp(1, max_dim);
    }
    while (dst_w as usize).saturating_mul(dst_h as usize) > max_pixels && (dst_w > 1 || dst_h > 1) {
        if dst_w >= dst_h && dst_w > 1 {
            dst_w -= 1;
        } else if dst_h > 1 {
            dst_h -= 1;
        }
    }
    let hx = (((hotspot_x as f64) * (dst_w as f64) / (width as f64)).round() as u32)
        .min(dst_w.saturating_sub(1)) as u16;
    let hy = (((hotspot_y as f64) * (dst_h as f64) / (height as f64)).round() as u32)
        .min(dst_h.saturating_sub(1)) as u16;

    if dst_w == width && dst_h == height {
        return (
            dst_w as u16,
            dst_h as u16,
            hx,
            hy,
            rgba[..expected].to_vec(),
        );
    }
    let mut out = vec![0u8; (dst_w as usize) * (dst_h as usize) * 4];
    for y in 0..dst_h {
        let sy = ((y as u64 * height as u64) / dst_h as u64).min(height as u64 - 1) as usize;
        for x in 0..dst_w {
            let sx = ((x as u64 * width as u64) / dst_w as u64).min(width as u64 - 1) as usize;
            let src_i = (sy * width as usize + sx) * 4;
            let dst_i = (y as usize * dst_w as usize + x as usize) * 4;
            out[dst_i..dst_i + 4].copy_from_slice(&rgba[src_i..src_i + 4]);
        }
    }
    (dst_w as u16, dst_h as u16, hx, hy, out)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CursorMsg {
    pub x_norm: u16,
    pub y_norm: u16,
    pub shape_id: u32,
    pub width: u16,
    pub height: u16,
    pub hotspot_x: u16,
    pub hotspot_y: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rgba: Option<Vec<u8>>,
}

impl CursorMsg {
    pub fn validate(&self) -> io::Result<()> {
        if self.width > MAX_CURSOR_DIM || self.height > MAX_CURSOR_DIM {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "cursor dimensions exceed 128x128",
            ));
        }
        if let Some(rgba) = &self.rgba {
            let expected = (self.width as usize) * (self.height as usize) * 4;
            if rgba.len() != expected || rgba.len() > (MAX_CURSOR_DIM as usize) * (MAX_CURSOR_DIM as usize) * 4 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "cursor rgba length mismatch",
                ));
            }
        }
        Ok(())
    }

    /// Host-side defensive clamp (§3.1): guarantees `width/height <= 128` and
    /// encoded wire length `<= POST_AUTH_MAX_FRAME`.
    pub fn clamp_in_place(&mut self) {
        if let Some(rgba) = self.rgba.take() {
            let (w, h, hx, hy, clamped) = clamp_cursor_rgba(
                u32::from(self.width),
                u32::from(self.height),
                u32::from(self.hotspot_x),
                u32::from(self.hotspot_y),
                &rgba,
            );
            self.width = w;
            self.height = h;
            self.hotspot_x = hx;
            self.hotspot_y = hy;
            if w > 0 && h > 0 {
                if self.shape_id == 0 {
                    self.shape_id = compute_cursor_shape_id(w, h, hx, hy, &clamped);
                }
                self.rgba = Some(clamped);
            } else {
                self.shape_id = 0;
            }
        } else {
            self.width = self.width.min(MAX_CURSOR_DIM);
            self.height = self.height.min(MAX_CURSOR_DIM);
            if self.width > 0 {
                self.hotspot_x = self.hotspot_x.min(self.width - 1);
            } else {
                self.hotspot_x = 0;
            }
            if self.height > 0 {
                self.hotspot_y = self.hotspot_y.min(self.height - 1);
            } else {
                self.hotspot_y = 0;
            }
        }
    }

    /// Compact binary wire encoding (17-byte header + optional raw RGBA bytes).
    /// Keeps cursor movement updates at 17 bytes and lets shape updates up to
    /// 127×127 fit cleanly inside `POST_AUTH_MAX_FRAME` (64 KiB).
    pub fn encode_wire(&self) -> io::Result<Vec<u8>> {
        self.validate()?;
        let rgba_len = self.rgba.as_ref().map_or(0, Vec::len);
        let total = CURSOR_WIRE_HEADER_LEN + rgba_len;
        if total > POST_AUTH_MAX_FRAME {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "cursor frame exceeds 64 KiB cap",
            ));
        }
        let mut out = Vec::with_capacity(total);
        out.extend_from_slice(&self.x_norm.to_be_bytes());
        out.extend_from_slice(&self.y_norm.to_be_bytes());
        out.extend_from_slice(&self.shape_id.to_be_bytes());
        out.extend_from_slice(&self.width.to_be_bytes());
        out.extend_from_slice(&self.height.to_be_bytes());
        out.extend_from_slice(&self.hotspot_x.to_be_bytes());
        out.extend_from_slice(&self.hotspot_y.to_be_bytes());
        if let Some(rgba) = &self.rgba {
            out.push(1);
            out.extend_from_slice(rgba);
        } else {
            out.push(0);
        }
        Ok(out)
    }

    pub fn decode_wire(data: &[u8]) -> io::Result<Self> {
        if data.len() < CURSOR_WIRE_HEADER_LEN {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "cursor frame too short",
            ));
        }
        let x_norm = u16::from_be_bytes([data[0], data[1]]);
        let y_norm = u16::from_be_bytes([data[2], data[3]]);
        let shape_id = u32::from_be_bytes([data[4], data[5], data[6], data[7]]);
        let width = u16::from_be_bytes([data[8], data[9]]);
        let height = u16::from_be_bytes([data[10], data[11]]);
        let hotspot_x = u16::from_be_bytes([data[12], data[13]]);
        let hotspot_y = u16::from_be_bytes([data[14], data[15]]);
        let has_rgba = data[16];
        let rgba = match has_rgba {
            0 => {
                if data.len() != CURSOR_WIRE_HEADER_LEN {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "unexpected trailing bytes on position-only cursor frame",
                    ));
                }
                None
            }
            1 => Some(data[CURSOR_WIRE_HEADER_LEN..].to_vec()),
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "invalid cursor rgba flag",
                ));
            }
        };
        let msg = Self {
            x_norm,
            y_norm,
            shape_id,
            width,
            height,
            hotspot_x,
            hotspot_y,
            rgba,
        };
        msg.validate()?;
        Ok(msg)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamControlMsg {
    pub paused: bool,
}

/// Compact binary input event (8..12 bytes on the wire).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InputEvent {
    MouseMove { nx: u16, ny: u16 },
    MouseButton { button: u8, down: bool, nx: u16, ny: u16 },
    MouseWheel { dx: i16, dy: i16 },
    Key { hid: u16, down: bool, modifiers: u8 },
}

impl InputEvent {
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(12);
        match *self {
            Self::MouseMove { nx, ny } => {
                out.push(1);
                out.extend_from_slice(&nx.to_be_bytes());
                out.extend_from_slice(&ny.to_be_bytes());
                out.extend_from_slice(&[0, 0, 0]);
            }
            Self::MouseButton { button, down, nx, ny } => {
                out.push(2);
                out.push(button);
                out.push(u8::from(down));
                out.extend_from_slice(&nx.to_be_bytes());
                out.extend_from_slice(&ny.to_be_bytes());
                out.push(0);
            }
            Self::MouseWheel { dx, dy } => {
                out.push(3);
                out.extend_from_slice(&dx.to_be_bytes());
                out.extend_from_slice(&dy.to_be_bytes());
                out.extend_from_slice(&[0, 0, 0]);
            }
            Self::Key { hid, down, modifiers } => {
                out.push(4);
                out.extend_from_slice(&hid.to_be_bytes());
                out.push(u8::from(down));
                out.push(modifiers);
                out.extend_from_slice(&[0, 0, 0]);
            }
        }
        out
    }

    pub fn decode(data: &[u8]) -> io::Result<Self> {
        if data.len() < 8 || data.len() > 12 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid binary input size",
            ));
        }
        match data[0] {
            1 => Ok(Self::MouseMove {
                nx: u16::from_be_bytes([data[1], data[2]]),
                ny: u16::from_be_bytes([data[3], data[4]]),
            }),
            2 => Ok(Self::MouseButton {
                button: data[1],
                down: data[2] != 0,
                nx: u16::from_be_bytes([data[3], data[4]]),
                ny: u16::from_be_bytes([data[5], data[6]]),
            }),
            3 => Ok(Self::MouseWheel {
                dx: i16::from_be_bytes([data[1], data[2]]),
                dy: i16::from_be_bytes([data[3], data[4]]),
            }),
            4 => Ok(Self::Key {
                hid: u16::from_be_bytes([data[1], data[2]]),
                down: data[3] != 0,
                modifiers: data[4],
            }),
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "unknown input kind",
            )),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardFragMsg {
    pub seq: u32,
    pub frag_idx: u16,
    pub frag_count: u16,
    pub bytes: Vec<u8>,
}

impl ClipboardFragMsg {
    const HEADER_LEN: usize = 4 + 2 + 2;

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(Self::HEADER_LEN + self.bytes.len());
        out.extend_from_slice(&self.seq.to_be_bytes());
        out.extend_from_slice(&self.frag_idx.to_be_bytes());
        out.extend_from_slice(&self.frag_count.to_be_bytes());
        out.extend_from_slice(&self.bytes);
        out
    }

    pub fn decode(data: &[u8]) -> io::Result<Self> {
        if data.len() < Self::HEADER_LEN {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "clipboard frag too short",
            ));
        }
        let seq = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
        let frag_idx = u16::from_be_bytes([data[4], data[5]]);
        let frag_count = u16::from_be_bytes([data[6], data[7]]);
        if frag_count == 0 || frag_idx >= frag_count {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid clipboard frag index/count",
            ));
        }
        Ok(Self {
            seq,
            frag_idx,
            frag_count,
            bytes: data[Self::HEADER_LEN..].to_vec(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeartbeatMsg {
    pub ts_ms: u64,
    #[serde(default)]
    pub fps_x10: u16,
    #[serde(default)]
    pub bitrate_kbps: u32,
    #[serde(default)]
    pub rtt_ms: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ByeMsg {
    pub reason: String,
}

impl ByeMsg {
    pub fn new(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
        }
    }
}

/// Write `[type u8][flags u8][len u32 BE][payload]` atomically to stream.
pub async fn write_frame<W: AsyncWrite + Unpin>(w: &mut W, frame: &WireFrame) -> io::Result<()> {
    if frame.payload.len() > POST_AUTH_MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "wire frame exceeds 64 KiB cap",
        ));
    }
    let mut header = [0u8; 6];
    header[0] = frame.msg_type as u8;
    header[1] = frame.flags;
    header[2..6].copy_from_slice(&(frame.payload.len() as u32).to_be_bytes());
    w.write_all(&header).await?;
    if !frame.payload.is_empty() {
        w.write_all(&frame.payload).await?;
    }
    w.flush().await
}

/// Cancel-safe incremental wire-frame reader for use inside `tokio::select!`.
/// Persists partial header and payload progress across future cancellations
/// so concurrent timer/control branches never discard bytes from the TLS stream.
pub struct FrameReader<R> {
    reader: R,
    header: [u8; 6],
    header_read: usize,
    parsed: Option<(MsgType, u8, Vec<u8>)>,
    payload_read: usize,
}

impl<R: AsyncRead + Unpin> FrameReader<R> {
    pub fn new(reader: R) -> Self {
        Self {
            reader,
            header: [0u8; 6],
            header_read: 0,
            parsed: None,
            payload_read: 0,
        }
    }

    pub async fn read_frame(&mut self, authenticated: bool) -> io::Result<WireFrame> {
        if self.parsed.is_none() {
            while self.header_read < 6 {
                let n = self.reader.read(&mut self.header[self.header_read..]).await?;
                if n == 0 {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "peer closed stream while reading frame header",
                    ));
                }
                self.header_read += n;
            }
            let Some(msg_type) = MsgType::from_u8(self.header[0]) else {
                self.header_read = 0;
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unknown wire message type 0x{:02X}", self.header[0]),
                ));
            };
            let flags = self.header[1];
            let len = u32::from_be_bytes([
                self.header[2],
                self.header[3],
                self.header[4],
                self.header[5],
            ]) as usize;
            let cap = if authenticated {
                POST_AUTH_MAX_FRAME
            } else {
                if !msg_type.allowed_pre_auth() {
                    self.header_read = 0;
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        format!("message {msg_type:?} rejected before auth"),
                    ));
                }
                PRE_AUTH_MAX_FRAME
            };
            if len > cap {
                self.header_read = 0;
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("frame len {len} exceeds cap {cap}"),
                ));
            }
            self.parsed = Some((msg_type, flags, vec![0u8; len]));
            self.payload_read = 0;
        }

        let target_len = self.parsed.as_ref().map(|(_, _, p)| p.len()).unwrap_or(0);
        while self.payload_read < target_len {
            let payload = &mut self.parsed.as_mut().unwrap().2;
            let n = self.reader.read(&mut payload[self.payload_read..]).await?;
            if n == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "peer closed stream while reading frame payload",
                ));
            }
            self.payload_read += n;
        }

        let (msg_type, flags, payload) = self.parsed.take().unwrap();
        self.header_read = 0;
        self.payload_read = 0;
        Ok(WireFrame {
            msg_type,
            flags,
            payload,
        })
    }
}

/// Read `[type u8][flags u8][len u32 BE][payload]` enforcing auth-state allowlist and size caps.
pub async fn read_frame<R: AsyncRead + Unpin>(
    r: &mut R,
    authenticated: bool,
) -> io::Result<WireFrame> {
    FrameReader::new(r).read_frame(authenticated).await
}

/// Canonical length-prefixed transcript hash (Guard A4-2):
/// SHA-256 over `(u32 BE len || bytes)` for every slice in order.
pub fn transcript_hash(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update((part.len() as u32).to_be_bytes());
        hasher.update(part);
    }
    hasher.finalize().into()
}

pub fn fragment_video(
    config_epoch: u32,
    frame_seq: u32,
    key: bool,
    pts_us: u64,
    avcc: &[u8],
) -> io::Result<Vec<WireFrame>> {
    if avcc.len() > MAX_VIDEO_AU_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "video access unit exceeds 4 MiB",
        ));
    }
    let chunks: Vec<&[u8]> = if avcc.is_empty() {
        vec![&[]]
    } else {
        avcc.chunks(VIDEO_FRAG_PAYLOAD_MAX).collect()
    };
    let frag_count = u16::try_from(chunks.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "too many video fragments"))?;
    let mut out = Vec::with_capacity(chunks.len());
    for (idx, chunk) in chunks.into_iter().enumerate() {
        let msg = VideoFragMsg {
            config_epoch,
            frame_seq,
            frag_idx: idx as u16,
            frag_count,
            key,
            pts_us,
            bytes: chunk.to_vec(),
        };
        out.push(WireFrame::new(MsgType::VideoFrag, msg.encode()));
    }
    Ok(out)
}

pub fn fragment_clipboard(seq: u32, text: &str) -> io::Result<Vec<WireFrame>> {
    let raw = text.as_bytes();
    if raw.len() > MAX_CLIPBOARD_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "clipboard payload exceeds 256 KiB",
        ));
    }
    let chunks: Vec<&[u8]> = if raw.is_empty() {
        vec![&[]]
    } else {
        raw.chunks(CLIPBOARD_FRAG_PAYLOAD_MAX).collect()
    };
    let frag_count = u16::try_from(chunks.len()).map_err(|_| {
        io::Error::new(io::ErrorKind::InvalidInput, "too many clipboard fragments")
    })?;
    let mut out = Vec::with_capacity(chunks.len());
    for (idx, chunk) in chunks.into_iter().enumerate() {
        let msg = ClipboardFragMsg {
            seq,
            frag_idx: idx as u16,
            frag_count,
            bytes: chunk.to_vec(),
        };
        out.push(WireFrame::new(MsgType::Clipboard, msg.encode()));
    }
    Ok(out)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReassembledVideo {
    pub config_epoch: u32,
    pub frame_seq: u32,
    pub key: bool,
    pub pts_us: u64,
    pub bytes: Vec<u8>,
}

struct PendingVideo {
    config_epoch: u32,
    key: bool,
    pts_us: u64,
    frag_count: u16,
    received: u16,
    total_bytes: usize,
    parts: Vec<Option<Vec<u8>>>,
}

#[derive(Default)]
pub struct VideoReassembler {
    in_flight: HashMap<u32, PendingVideo>,
}

impl VideoReassembler {
    pub fn push(&mut self, frag: VideoFragMsg) -> io::Result<Option<ReassembledVideo>> {
        if frag.frag_count == 0 || frag.frag_idx >= frag.frag_count {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid fragment bounds",
            ));
        }
        // Bound concurrent partial frames to prevent memory buildup.
        if self.in_flight.len() >= 4 && !self.in_flight.contains_key(&frag.frame_seq) {
            if let Some(oldest) = self.in_flight.keys().min().copied() {
                self.in_flight.remove(&oldest);
            }
        }
        let entry = self.in_flight.entry(frag.frame_seq).or_insert_with(|| PendingVideo {
            config_epoch: frag.config_epoch,
            key: frag.key,
            pts_us: frag.pts_us,
            frag_count: frag.frag_count,
            received: 0,
            total_bytes: 0,
            parts: vec![None; frag.frag_count as usize],
        });
        if entry.frag_count != frag.frag_count || entry.config_epoch != frag.config_epoch {
            self.in_flight.remove(&frag.frame_seq);
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "fragment metadata mismatch",
            ));
        }
        let idx = frag.frag_idx as usize;
        if entry.parts[idx].is_none() {
            let new_total = entry.total_bytes.saturating_add(frag.bytes.len());
            if new_total > MAX_VIDEO_AU_BYTES {
                self.in_flight.remove(&frag.frame_seq);
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "reassembled video access unit exceeds 4 MiB",
                ));
            }
            entry.total_bytes = new_total;
            entry.parts[idx] = Some(frag.bytes);
            entry.received += 1;
        }
        if entry.received == entry.frag_count {
            let done = self.in_flight.remove(&frag.frame_seq).unwrap();
            let mut bytes = Vec::with_capacity(done.total_bytes);
            for part in done.parts {
                bytes.extend_from_slice(&part.unwrap_or_default());
            }
            return Ok(Some(ReassembledVideo {
                config_epoch: done.config_epoch,
                frame_seq: frag.frame_seq,
                key: done.key,
                pts_us: done.pts_us,
                bytes,
            }));
        }
        Ok(None)
    }

    pub fn clear(&mut self) {
        self.in_flight.clear();
    }
}

struct PendingClipboard {
    frag_count: u16,
    received: u16,
    total_bytes: usize,
    parts: Vec<Option<Vec<u8>>>,
}

#[derive(Default)]
pub struct ClipboardReassembler {
    in_flight: HashMap<u32, PendingClipboard>,
}

impl ClipboardReassembler {
    pub fn push(&mut self, frag: ClipboardFragMsg) -> io::Result<Option<(u32, String)>> {
        if frag.frag_count == 0 || frag.frag_idx >= frag.frag_count {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid clipboard fragment bounds",
            ));
        }
        if self.in_flight.len() >= 2 && !self.in_flight.contains_key(&frag.seq) {
            if let Some(oldest) = self.in_flight.keys().min().copied() {
                self.in_flight.remove(&oldest);
            }
        }
        let entry = self.in_flight.entry(frag.seq).or_insert_with(|| PendingClipboard {
            frag_count: frag.frag_count,
            received: 0,
            total_bytes: 0,
            parts: vec![None; frag.frag_count as usize],
        });
        if entry.frag_count != frag.frag_count {
            self.in_flight.remove(&frag.seq);
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "clipboard fragment count mismatch",
            ));
        }
        let idx = frag.frag_idx as usize;
        if entry.parts[idx].is_none() {
            let new_total = entry.total_bytes.saturating_add(frag.bytes.len());
            if new_total > MAX_CLIPBOARD_BYTES {
                self.in_flight.remove(&frag.seq);
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "clipboard payload exceeds 256 KiB",
                ));
            }
            entry.total_bytes = new_total;
            entry.parts[idx] = Some(frag.bytes);
            entry.received += 1;
        }
        if entry.received == entry.frag_count {
            let done = self.in_flight.remove(&frag.seq).unwrap();
            let mut raw = Vec::with_capacity(done.total_bytes);
            for part in done.parts {
                raw.extend_from_slice(&part.unwrap_or_default());
            }
            let text = String::from_utf8(raw)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
            return Ok(Some((frag.seq, text)));
        }
        Ok(None)
    }
}

/// Two-lane writer handle: control messages always preempt bulk fragments at
/// fragment boundaries.
#[derive(Clone)]
pub struct TwoLaneSender {
    pub control: mpsc::Sender<WireFrame>,
    pub bulk: mpsc::Sender<WireFrame>,
}

impl TwoLaneSender {
    pub async fn send_control(&self, frame: WireFrame) -> io::Result<()> {
        self.control
            .send(frame)
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "control lane closed"))
    }

    pub async fn send_bulk(&self, frame: WireFrame) -> io::Result<()> {
        self.bulk
            .send(frame)
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "bulk lane closed"))
    }

    pub fn try_send_control(&self, frame: WireFrame) -> Result<(), mpsc::error::TrySendError<WireFrame>> {
        self.control.try_send(frame)
    }

    /// Number of queued bulk frames waiting to be drained.
    pub fn bulk_queued(&self) -> usize {
        self.bulk.max_capacity().saturating_sub(self.bulk.capacity())
    }
}

pub fn spawn_two_lane_writer<W: AsyncWrite + Unpin + Send + 'static>(
    mut writer: W,
) -> (TwoLaneSender, tokio::task::JoinHandle<io::Result<()>>) {
    let (ctrl_tx, mut ctrl_rx) = mpsc::channel::<WireFrame>(128);
    let (bulk_tx, mut bulk_rx) = mpsc::channel::<WireFrame>(256);
    let task = tokio::spawn(async move {
        loop {
            // Drain all pending control frames before taking a bulk fragment.
            while let Ok(frame) = ctrl_rx.try_recv() {
                write_frame(&mut writer, &frame).await?;
            }
            tokio::select! {
                biased;
                maybe_ctrl = ctrl_rx.recv() => {
                    match maybe_ctrl {
                        Some(frame) => write_frame(&mut writer, &frame).await?,
                        None => break,
                    }
                }
                maybe_bulk = bulk_rx.recv() => {
                    match maybe_bulk {
                        Some(frame) => write_frame(&mut writer, &frame).await?,
                        None => {
                            while let Some(frame) = ctrl_rx.recv().await {
                                write_frame(&mut writer, &frame).await?;
                            }
                            break;
                        }
                    }
                }
            }
        }
        Ok(())
    });
    (
        TwoLaneSender {
            control: ctrl_tx,
            bulk: bulk_tx,
        },
        task,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn frame_roundtrip_and_pre_auth_caps() {
        let (mut a, mut b) = tokio::io::duplex(16 * 1024);
        let hello = WireFrame::json(
            MsgType::Hello,
            &HelloMsg::new(Uuid::new_v4(), "MacBook\x07Pro", true),
        )
        .unwrap();
        write_frame(&mut a, &hello).await.unwrap();
        let read = read_frame(&mut b, false).await.unwrap();
        assert_eq!(read, hello);

        // Pre-auth Bye <= 4 KiB accepted (F2).
        let bye = WireFrame::json(MsgType::Bye, &ByeMsg::new("busy")).unwrap();
        write_frame(&mut a, &bye).await.unwrap();
        let read_bye = read_frame(&mut b, false).await.unwrap();
        assert_eq!(read_bye.msg_type, MsgType::Bye);

        // Pre-auth non-handshake type rejected.
        let inp = WireFrame::new(MsgType::Input, InputEvent::MouseMove { nx: 1, ny: 2 }.encode());
        write_frame(&mut a, &inp).await.unwrap();
        let err = read_frame(&mut b, false).await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);

        // Pre-auth frame > 4 KiB (5 KiB) rejected.
        let big = WireFrame::new(MsgType::Hello, vec![0x41; 5 * 1024]);
        write_frame(&mut a, &big).await.unwrap();
        let err = read_frame(&mut b, false).await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn video_fragment_reassembly_and_bounds() {
        let au = vec![0xAB; 100 * 1024];
        let frags = fragment_video(2, 7, true, 123_456, &au).unwrap();
        assert_eq!(frags.len(), 4);
        let mut r = VideoReassembler::default();
        let mut out = None;
        for f in frags {
            let decoded = VideoFragMsg::decode(&f.payload).unwrap();
            out = r.push(decoded).unwrap();
        }
        let assembled = out.expect("reassembled");
        assert_eq!(assembled.config_epoch, 2);
        assert_eq!(assembled.frame_seq, 7);
        assert!(assembled.key);
        assert_eq!(assembled.bytes, au);

        // Reject > 4 MiB access unit.
        assert!(fragment_video(1, 1, true, 0, &vec![0u8; MAX_VIDEO_AU_BYTES + 1]).is_err());

        // Reject reassembly overflow > 4 MiB even from valid individual frames.
        let mut r2 = VideoReassembler::default();
        let mut hit_err = false;
        let frag_count = 130u16; // 130 * 32 KiB > 4 MiB
        for idx in 0..frag_count {
            let res = r2.push(VideoFragMsg {
                config_epoch: 1,
                frame_seq: 99,
                frag_idx: idx,
                frag_count,
                key: true,
                pts_us: 0,
                bytes: vec![0u8; 32 * 1024],
            });
            if res.is_err() {
                hit_err = true;
                break;
            }
        }
        assert!(hit_err, "reassembler must reject > 4 MiB total AU");
    }

    #[tokio::test]
    async fn control_lane_preempts_4mib_idr_fragments() {
        let (tx_stream, mut rx_stream) = tokio::io::duplex(256 * 1024);
        let (sender, handle) = spawn_two_lane_writer(tx_stream);

        let idr = vec![0x55; MAX_VIDEO_AU_BYTES];
        let frags = fragment_video(1, 1, true, 0, &idr).unwrap();
        assert_eq!(frags.len(), 128);

        let producer = tokio::spawn(async move {
            for (i, frag) in frags.into_iter().enumerate() {
                sender.send_bulk(frag).await.unwrap();
                if i == 5 {
                    sender
                        .send_control(WireFrame::new(
                            MsgType::Input,
                            InputEvent::Key {
                                hid: 4,
                                down: true,
                                modifiers: 0,
                            }
                            .encode(),
                        ))
                        .await
                        .unwrap();
                }
            }
            drop(sender);
        });

        let mut seen = Vec::new();
        while let Ok(frame) = read_frame(&mut rx_stream, true).await {
            seen.push(frame.msg_type);
        }
        producer.await.unwrap();
        handle.await.unwrap().unwrap();

        let input_pos = seen
            .iter()
            .position(|&t| t == MsgType::Input)
            .expect("control input received");
        assert!(
            input_pos < 128,
            "control frame must interleave before end of 4 MiB IDR (pos={input_pos})"
        );
    }

    #[test]
    fn binary_input_roundtrip() {
        for ev in [
            InputEvent::MouseMove { nx: 12345, ny: 54321 },
            InputEvent::MouseButton {
                button: 1,
                down: true,
                nx: 100,
                ny: 200,
            },
            InputEvent::MouseWheel { dx: -120, dy: 240 },
            InputEvent::Key {
                hid: 0x90,
                down: true,
                modifiers: 0x05,
            },
        ] {
            let enc = ev.encode();
            assert!((8..=12).contains(&enc.len()));
            assert_eq!(InputEvent::decode(&enc).unwrap(), ev);
        }
    }

    #[test]
    fn cursor_dims_clamped_to_128x128() {
        let ok = CursorMsg {
            x_norm: 10,
            y_norm: 20,
            shape_id: 1,
            width: 32,
            height: 32,
            hotspot_x: 0,
            hotspot_y: 0,
            rgba: Some(vec![0u8; 32 * 32 * 4]),
        };
        assert!(ok.validate().is_ok());

        let oversized = CursorMsg {
            width: 129,
            height: 32,
            rgba: Some(vec![0u8; 129 * 32 * 4]),
            ..ok.clone()
        };
        assert!(oversized.validate().is_err());

        // Compact binary wire roundtrip: 17-byte move + RGBA shape + clamp under 64 KiB cap.
        let pos_only = CursorMsg {
            rgba: None,
            ..ok.clone()
        };
        let pos_wire = pos_only.encode_wire().unwrap();
        assert_eq!(pos_wire.len(), CURSOR_WIRE_HEADER_LEN);
        assert_eq!(CursorMsg::decode_wire(&pos_wire).unwrap(), pos_only);

        let shape_wire = ok.encode_wire().unwrap();
        assert_eq!(shape_wire.len(), CURSOR_WIRE_HEADER_LEN + 32 * 32 * 4);
        assert_eq!(CursorMsg::decode_wire(&shape_wire).unwrap(), ok);

        let mut huge = CursorMsg {
            x_norm: 100,
            y_norm: 200,
            shape_id: 0,
            width: 256,
            height: 256,
            hotspot_x: 128,
            hotspot_y: 64,
            rgba: Some(vec![0xAA; 256 * 256 * 4]),
        };
        huge.clamp_in_place();
        assert!(huge.width <= MAX_CURSOR_DIM && huge.height <= MAX_CURSOR_DIM);
        assert!(huge.shape_id != 0);
        let huge_wire = huge.encode_wire().unwrap();
        assert!(huge_wire.len() <= POST_AUTH_MAX_FRAME);
        assert_eq!(CursorMsg::decode_wire(&huge_wire).unwrap(), huge);

        // Viewer wire decode rejects raw oversized (>128) dimensions.
        let mut forged = pos_wire;
        forged[8..10].copy_from_slice(&129u16.to_be_bytes());
        assert!(CursorMsg::decode_wire(&forged).is_err());
    }

    #[test]
    fn input_event_json_matches_ts_remote_input_contract() {
        let cases = [
            (
                r#"{"kind":"mouse_move","nx":500,"ny":600}"#,
                InputEvent::MouseMove { nx: 500, ny: 600 },
            ),
            (
                r#"{"kind":"mouse_button","button":0,"down":true,"nx":100,"ny":200}"#,
                InputEvent::MouseButton {
                    button: 0,
                    down: true,
                    nx: 100,
                    ny: 200,
                },
            ),
            (
                r#"{"kind":"mouse_wheel","dx":0,"dy":-120}"#,
                InputEvent::MouseWheel { dx: 0, dy: -120 },
            ),
            (
                r#"{"kind":"key","hid":144,"down":true,"modifiers":0}"#,
                InputEvent::Key {
                    hid: 144,
                    down: true,
                    modifiers: 0,
                },
            ),
        ];
        for (json, expected) in cases {
            let parsed: InputEvent = serde_json::from_str(json).expect("TS payload must parse");
            assert_eq!(parsed, expected);
        }
    }

    #[tokio::test]
    async fn frame_reader_is_cancel_safe_across_partial_header_and_payload_reads() {
        let (mut tx, rx) = tokio::io::duplex(256);
        let mut reader = FrameReader::new(rx);

        let payload = b"hello-cancel-safe-frame-payload".to_vec();
        let mut raw = Vec::with_capacity(6 + payload.len());
        raw.push(MsgType::Input as u8);
        raw.push(0);
        raw.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        raw.extend_from_slice(&payload);

        // Deliver only 3 header bytes, cancel read_frame mid-header.
        tx.write_all(&raw[..3]).await.unwrap();
        let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
        cancel_tx.send(()).unwrap();
        let cancelled_header = tokio::select! {
            biased;
            _ = &mut cancel_rx => true,
            _ = reader.read_frame(true) => panic!("must not complete on partial header"),
        };
        assert!(cancelled_header);

        // Deliver remaining 3 header bytes + half payload, cancel mid-payload.
        tx.write_all(&raw[3..15]).await.unwrap();
        let (cancel_tx2, cancel_rx2) = tokio::sync::oneshot::channel::<()>();
        let cancelled_payload = tokio::select! {
            _ = async {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                let _ = cancel_tx2.send(());
                let _ = cancel_rx2.await;
            } => true,
            _ = reader.read_frame(true) => panic!("must not complete on partial payload"),
        };
        assert!(cancelled_payload);

        // Deliver remainder of payload -> intact WireFrame decoded with zero dropped bytes.
        tx.write_all(&raw[15..]).await.unwrap();
        let frame = reader.read_frame(true).await.unwrap();
        assert_eq!(frame.msg_type, MsgType::Input);
        assert_eq!(frame.payload, payload);
    }
}
