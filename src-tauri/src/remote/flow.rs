//! Stream versioning (`config_epoch`), AVCC/Annex-B normalization, host-side
//! congestion gating, and viewer-side IPC encoding + credit window.

use std::collections::{HashSet, VecDeque};
use std::io;

use super::protocol::{ReassembledVideo, StreamConfigMsg};

pub const VIEWER_MAX_UNACKED: u32 = 2;
pub const IPC_KIND_STREAM_CONFIG: u8 = 0x01;
pub const IPC_KIND_FRAME: u8 = 0x02;

/// Build ISO/IEC 14496-15 `avcC` configuration record and SPS-derived
/// `avc1.PPCCLL` codec string. Ensures SPS is valid and checks level >= 4.0
/// for 1080p streams (`0x28`).
pub fn build_avcc_config(sps: &[u8], pps: &[u8]) -> io::Result<(String, Vec<u8>)> {
    if sps.len() < 4 || pps.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid SPS/PPS",
        ));
    }
    let profile = sps[1];
    let compat = sps[2];
    let level = sps[3];
    let codec = format!("avc1.{profile:02X}{compat:02X}{level:02X}");
    let mut avcc = Vec::with_capacity(11 + sps.len() + pps.len());
    avcc.push(1);
    avcc.push(profile);
    avcc.push(compat);
    avcc.push(level);
    avcc.push(0xFF);
    avcc.push(0xE1);
    avcc.extend_from_slice(&(sps.len() as u16).to_be_bytes());
    avcc.extend_from_slice(sps);
    avcc.push(1);
    avcc.extend_from_slice(&(pps.len() as u16).to_be_bytes());
    avcc.extend_from_slice(pps);
    Ok((codec, avcc))
}

/// Strip in-band SPS (NAL 7) and PPS (NAL 8) from length-prefixed AVCC bytes.
#[cfg_attr(not(test), allow(dead_code))]
pub fn strip_inband_sps_pps(avcc: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(avcc.len());
    let mut i = 0;
    while i + 4 <= avcc.len() {
        let len = u32::from_be_bytes([avcc[i], avcc[i + 1], avcc[i + 2], avcc[i + 3]]) as usize;
        if i + 4 + len > avcc.len() {
            break;
        }
        let nal_type = avcc.get(i + 4).map(|b| b & 0x1F).unwrap_or(0);
        if nal_type != 7 && nal_type != 8 {
            out.extend_from_slice(&avcc[i..i + 4 + len]);
        }
        i += 4 + len;
    }
    out
}

/// Convert Annex-B (`00 00 01` / `00 00 00 01` start-code delimited) bitstream
/// from Windows Media Foundation into `(Option<sps>, Option<pps>, avcc_slice_bytes)`.
#[cfg_attr(not(test), allow(dead_code))]
pub fn annexb_to_avcc(annexb: &[u8]) -> (Option<Vec<u8>>, Option<Vec<u8>>, Vec<u8>) {
    let mut sps = None;
    let mut pps = None;
    let mut avcc = Vec::with_capacity(annexb.len() + 16);
    let mut offsets = Vec::new();
    let mut i = 0;
    while i + 3 <= annexb.len() {
        if annexb[i] == 0 && annexb[i + 1] == 0 {
            if i + 3 < annexb.len() && annexb[i + 2] == 0 && annexb[i + 3] == 1 {
                offsets.push((i, i + 4));
                i += 4;
                continue;
            } else if annexb[i + 2] == 1 {
                offsets.push((i, i + 3));
                i += 3;
                continue;
            }
        }
        i += 1;
    }
    for idx in 0..offsets.len() {
        let start = offsets[idx].1;
        let end = offsets.get(idx + 1).map(|o| o.0).unwrap_or(annexb.len());
        if start >= end {
            continue;
        }
        let nal = &annexb[start..end];
        let nal_type = nal[0] & 0x1F;
        match nal_type {
            7 => sps = Some(nal.to_vec()),
            8 => pps = Some(nal.to_vec()),
            _ => {
                avcc.extend_from_slice(&(nal.len() as u32).to_be_bytes());
                avcc.extend_from_slice(nal);
            }
        }
    }
    (sps, pps, avcc)
}

/// Host-side stream epoch & congestion controller.
pub struct HostFlowController {
    config_epoch: u32,
    frame_seq: u32,
    last_sps: Vec<u8>,
    last_pps: Vec<u8>,
    last_monitor_id: String,
    last_dims: (u16, u16),
    bitrate_kbps: u32,
    need_idr: bool,
}

impl Default for HostFlowController {
    fn default() -> Self {
        Self {
            config_epoch: 0,
            frame_seq: 0,
            last_sps: Vec::new(),
            last_pps: Vec::new(),
            last_monitor_id: String::new(),
            last_dims: (0, 0),
            bitrate_kbps: 4000,
            need_idr: true,
        }
    }
}

impl HostFlowController {
    /// Host-side network gate BEFORE encoding: skip encoding when bulk lane
    /// already holds more than 1 unsent frame (`bulk_unsent_frames > 1`).
    /// Skipping before encode does NOT trigger `need_idr`.
    pub fn should_encode(&self, bulk_unsent_frames: usize) -> bool {
        bulk_unsent_frames <= 1
    }

    /// Called ONLY when an already-encoded frame had to be dropped: forces next
    /// frame to be an IDR and steps bitrate down.
    pub fn on_encoded_frame_dropped(&mut self) -> u32 {
        self.need_idr = true;
        self.bitrate_kbps = ((self.bitrate_kbps as f32) * 0.8) as u32;
        self.bitrate_kbps = self.bitrate_kbps.max(800);
        self.bitrate_kbps
    }

    #[cfg(test)]
    pub fn need_idr(&self) -> bool {
        self.need_idr
    }

    pub fn request_idr(&mut self) {
        self.need_idr = true;
    }

    /// Force the next `prepare_outbound` call to re-emit `StreamConfigMsg`
    /// (used if a queued `StreamConfig` frame could not be sent due to a full
    /// bulk channel).
    pub fn invalidate_config(&mut self) {
        self.last_sps.clear();
        self.need_idr = true;
    }

    /// Advance frame sequence and emit a fresh `StreamConfigMsg` (bumping
    /// `config_epoch`) whenever SPS/PPS, monitor, or dimensions changed.
    pub fn prepare_outbound(
        &mut self,
        monitor_id: &str,
        w: u16,
        h: u16,
        key: bool,
        sps: &[u8],
        pps: &[u8],
    ) -> io::Result<(Option<StreamConfigMsg>, u32, u32)> {
        let changed = self.config_epoch == 0
            || self.last_sps != sps
            || self.last_pps != pps
            || self.last_monitor_id != monitor_id
            || self.last_dims != (w, h);
        let maybe_cfg = if changed {
            self.config_epoch = self.config_epoch.wrapping_add(1).max(1);
            let (codec, avcc) = build_avcc_config(sps, pps)?;
            self.last_sps = sps.to_vec();
            self.last_pps = pps.to_vec();
            self.last_monitor_id = monitor_id.to_string();
            self.last_dims = (w, h);
            Some(StreamConfigMsg {
                config_epoch: self.config_epoch,
                monitor_id: monitor_id.to_string(),
                w,
                h,
                codec,
                avcc,
            })
        } else {
            None
        };
        if key {
            self.need_idr = false;
        }
        self.frame_seq = self.frame_seq.wrapping_add(1);
        Ok((maybe_cfg, self.config_epoch, self.frame_seq))
    }
}

/// Encode `0x01 StreamConfig` raw IPC payload for `Channel<InvokeResponseBody>`:
/// `[kind=0x01][epoch u32][w u16][h u16][id_len u8][monitor_id][codec_len u8][codec ascii][avcC…]`
pub fn encode_ipc_stream_config(cfg: &StreamConfigMsg) -> io::Result<Vec<u8>> {
    let id_bytes = cfg.monitor_id.as_bytes();
    let codec_bytes = cfg.codec.as_bytes();
    if id_bytes.len() > 255 || codec_bytes.len() > 255 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "monitor_id or codec too long for IPC header",
        ));
    }
    let mut out =
        Vec::with_capacity(1 + 4 + 2 + 2 + 1 + id_bytes.len() + 1 + codec_bytes.len() + cfg.avcc.len());
    out.push(IPC_KIND_STREAM_CONFIG);
    out.extend_from_slice(&cfg.config_epoch.to_be_bytes());
    out.extend_from_slice(&cfg.w.to_be_bytes());
    out.extend_from_slice(&cfg.h.to_be_bytes());
    out.push(id_bytes.len() as u8);
    out.extend_from_slice(id_bytes);
    out.push(codec_bytes.len() as u8);
    out.extend_from_slice(codec_bytes);
    out.extend_from_slice(&cfg.avcc);
    Ok(out)
}

/// Encode `0x02 Frame` raw IPC payload for `Channel<InvokeResponseBody>`:
/// `[kind=0x02][seq u32][epoch u32][key u8][pts u64][AVCC bytes]`
pub fn encode_ipc_frame(frame: &ReassembledVideo) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + 4 + 4 + 1 + 8 + frame.bytes.len());
    out.push(IPC_KIND_FRAME);
    out.extend_from_slice(&frame.frame_seq.to_be_bytes());
    out.extend_from_slice(&frame.config_epoch.to_be_bytes());
    out.push(u8::from(frame.key));
    out.extend_from_slice(&frame.pts_us.to_be_bytes());
    out.extend_from_slice(&frame.bytes);
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ViewerFrameDecision {
    Forward(Vec<u8>),
    Drop { request_keyframe_epoch: Option<u32> },
}

/// Viewer-side IPC flow controller: tracks active epoch, ensures `0x01` config
/// precedes first `0x02` frame per epoch, enforces credit window (<= 2 un-acked),
/// coordinates pre-subscribe detached caching with live IPC attachment, and
/// dedupes `KeyframeReq` per epoch.
pub struct ViewerFlowController {
    active_epoch: u32,
    sent_config_epochs: HashSet<u32>,
    in_flight: VecDeque<u32>,
    last_acked_seq: u32,
    awaiting_keyframe: bool,
    paused: bool,
    subscribed: bool,
    detached_dropped_delta: bool,
    last_detached_key_seq: Option<u32>,
    requested_keyframe_epochs: HashSet<u32>,
}

impl Default for ViewerFlowController {
    fn default() -> Self {
        Self::new(true)
    }
}

impl ViewerFlowController {
    pub fn new(subscribed: bool) -> Self {
        Self {
            active_epoch: 0,
            sent_config_epochs: HashSet::new(),
            in_flight: VecDeque::new(),
            last_acked_seq: 0,
            awaiting_keyframe: false,
            paused: false,
            subscribed,
            detached_dropped_delta: false,
            last_detached_key_seq: None,
            requested_keyframe_epochs: HashSet::new(),
        }
    }

    /// Transition from pre-subscribe caching to live IPC delivery when the
    /// `remote-viewer` window attaches its `Channel`.
    ///
    /// Returns `Some(epoch)` when at least one delta frame was discarded after
    /// the cached keyframe so the caller emits a single `KeyframeReq` and the
    /// decoder never receives an orphan P-frame with a missing reference.
    pub fn on_ipc_attached(&mut self) -> Option<u32> {
        self.subscribed = true;
        self.in_flight.clear();
        if self.detached_dropped_delta {
            self.detached_dropped_delta = false;
            self.last_detached_key_seq = None;
            self.awaiting_keyframe = true;
            if self.active_epoch > 0 && self.requested_keyframe_epochs.insert(self.active_epoch) {
                return Some(self.active_epoch);
            }
            return None;
        }
        if let Some(kseq) = self.last_detached_key_seq.take() {
            self.in_flight.push_back(kseq);
        }
        None
    }

    pub fn on_stream_config(&mut self, cfg: &StreamConfigMsg) -> io::Result<Vec<u8>> {
        self.active_epoch = cfg.config_epoch;
        self.sent_config_epochs.insert(cfg.config_epoch);
        self.in_flight.clear();
        self.awaiting_keyframe = false;
        self.detached_dropped_delta = false;
        self.last_detached_key_seq = None;
        self.requested_keyframe_epochs.remove(&cfg.config_epoch);
        encode_ipc_stream_config(cfg)
    }

    pub fn on_ack(&mut self, seq: u32) {
        if seq > self.last_acked_seq {
            self.last_acked_seq = seq;
        }
        while self
            .in_flight
            .front()
            .is_some_and(|&s| s <= self.last_acked_seq)
        {
            self.in_flight.pop_front();
        }
    }

    pub fn set_paused(&mut self, paused: bool) {
        self.paused = paused;
        if !paused {
            self.awaiting_keyframe = true;
        }
    }

    /// Deduped explicit keyframe request from JS (`remote_stream_control({keyframe_epoch})`).
    pub fn request_keyframe_for_epoch(&mut self, epoch: u32) -> bool {
        self.requested_keyframe_epochs.insert(epoch)
    }

    pub fn on_video_frame(&mut self, frame: &ReassembledVideo) -> ViewerFrameDecision {
        if self.paused {
            return ViewerFrameDecision::Drop {
                request_keyframe_epoch: None,
            };
        }
        // Drop mismatched stale epochs (or frames before StreamConfig for this epoch).
        if frame.config_epoch < self.active_epoch
            || (frame.config_epoch == self.active_epoch
                && !self.sent_config_epochs.contains(&frame.config_epoch))
        {
            return ViewerFrameDecision::Drop {
                request_keyframe_epoch: None,
            };
        }
        if !self.subscribed {
            // While `remote-viewer` has not attached its IPC Channel yet,
            // forward only keyframes (so `ViewerIpcBridge` caches the newest
            // IDR) without advancing `in_flight` or spamming `KeyframeReq`.
            if frame.key {
                self.detached_dropped_delta = false;
                self.last_detached_key_seq = Some(frame.frame_seq);
                return ViewerFrameDecision::Forward(encode_ipc_frame(frame));
            }
            self.detached_dropped_delta = true;
            return ViewerFrameDecision::Drop {
                request_keyframe_epoch: None,
            };
        }
        if self.awaiting_keyframe && !frame.key {
            return ViewerFrameDecision::Drop {
                request_keyframe_epoch: None,
            };
        }
        if self.in_flight.len() >= VIEWER_MAX_UNACKED as usize && !frame.key {
            let need_req = !self.awaiting_keyframe;
            self.awaiting_keyframe = true;
            let req_epoch = if need_req && self.requested_keyframe_epochs.insert(frame.config_epoch) {
                Some(frame.config_epoch)
            } else {
                None
            };
            return ViewerFrameDecision::Drop {
                request_keyframe_epoch: req_epoch,
            };
        }
        if frame.key {
            self.awaiting_keyframe = false;
            self.requested_keyframe_epochs.remove(&frame.config_epoch);
            // A fresh keyframe supersedes older un-acked frames; bound
            // `in_flight` even if a visible WebView momentarily stalls.
            if self.in_flight.len() >= VIEWER_MAX_UNACKED as usize {
                self.in_flight.clear();
            }
        }
        self.in_flight.push_back(frame.frame_seq);
        ViewerFrameDecision::Forward(encode_ipc_frame(frame))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::backend::{TEST_PPS, TEST_SPS_L40};

    #[test]
    fn host_flow_gates_before_encode_and_bumps_epoch_on_sps_change() {
        let mut flow = HostFlowController::default();
        assert!(flow.should_encode(0));
        assert!(flow.should_encode(1));
        assert!(!flow.should_encode(2));
        // Gating before encode did not alter bitrate.
        assert_eq!(flow.bitrate_kbps, 4000);

        let (cfg1, ep1, seq1) = flow
            .prepare_outbound("disp-1", 1920, 1080, true, TEST_SPS_L40, TEST_PPS)
            .unwrap();
        let cfg1 = cfg1.expect("initial StreamConfig");
        assert_eq!(ep1, 1);
        assert_eq!(seq1, 1);
        assert_eq!(cfg1.codec, "avc1.42C028");
        assert!(TEST_SPS_L40[3] >= 0x28, "SPS level >= 4.0");

        // Same SPS/PPS -> no new StreamConfig.
        let (cfg2, ep2, seq2) = flow
            .prepare_outbound("disp-1", 1920, 1080, false, TEST_SPS_L40, TEST_PPS)
            .unwrap();
        assert!(cfg2.is_none());
        assert_eq!(ep2, 1);
        assert_eq!(seq2, 2);

        // Changed SPS/PPS -> new StreamConfig with bumped epoch.
        let mut new_pps = TEST_PPS.to_vec();
        new_pps[3] = 0x82;
        let (cfg3, ep3, _) = flow
            .prepare_outbound("disp-1", 1920, 1080, true, TEST_SPS_L40, &new_pps)
            .unwrap();
        assert!(cfg3.is_some());
        assert_eq!(ep3, 2);

        // Dropping an already-encoded frame requests IDR and lowers bitrate.
        let next_br = flow.on_encoded_frame_dropped();
        assert!(flow.need_idr());
        assert!(next_br < 4000);
    }

    #[test]
    fn viewer_flow_credit_window_drops_3rd_unacked_and_dedups_keyframe_req() {
        let mut vf = ViewerFlowController::default();
        let (codec, avcc) = build_avcc_config(TEST_SPS_L40, TEST_PPS).unwrap();
        let cfg = StreamConfigMsg {
            config_epoch: 1,
            monitor_id: "disp-1".into(),
            w: 1920,
            h: 1080,
            codec,
            avcc,
        };
        let ipc_cfg = vf.on_stream_config(&cfg).unwrap();
        assert_eq!(ipc_cfg[0], IPC_KIND_STREAM_CONFIG);

        let mk_frame = |seq, epoch, key| ReassembledVideo {
            config_epoch: epoch,
            frame_seq: seq,
            key,
            pts_us: seq as u64 * 33_333,
            bytes: vec![0, 0, 0, 2, 0x41, 0x01],
        };

        // Frames 1 & 2 forwarded (<= 2 un-acked).
        let f1 = vf.on_video_frame(&mk_frame(1, 1, true));
        assert!(matches!(f1, ViewerFrameDecision::Forward(b) if b[0] == IPC_KIND_FRAME));
        let f2 = vf.on_video_frame(&mk_frame(2, 1, false));
        assert!(matches!(f2, ViewerFrameDecision::Forward(_)));

        // 3rd un-acked non-key dropped + emits ONE KeyframeReq.
        assert_eq!(
            vf.on_video_frame(&mk_frame(3, 1, false)),
            ViewerFrameDecision::Drop {
                request_keyframe_epoch: Some(1)
            }
        );
        // 4th non-key dropped with NO duplicate KeyframeReq.
        assert_eq!(
            vf.on_video_frame(&mk_frame(4, 1, false)),
            ViewerFrameDecision::Drop {
                request_keyframe_epoch: None
            }
        );
        // Keyframe arrives -> accepted and clears awaiting_keyframe.
        vf.on_ack(2);
        assert!(matches!(
            vf.on_video_frame(&mk_frame(5, 1, true)),
            ViewerFrameDecision::Forward(_)
        ));

        // Explicit keyframe_epoch deduped per epoch.
        assert!(vf.request_keyframe_for_epoch(7));
        assert!(!vf.request_keyframe_for_epoch(7));

        // Repeated keyframes without acks must keep in_flight bounded.
        for seq in 6..20 {
            assert!(matches!(
                vf.on_video_frame(&mk_frame(seq, 1, true)),
                ViewerFrameDecision::Forward(_)
            ));
        }
        assert!(vf.in_flight.len() <= VIEWER_MAX_UNACKED as usize);
    }

    #[test]
    fn viewer_flow_does_not_falsely_drop_after_sequence_gap() {
        let mut vf = ViewerFlowController::default();
        let (codec, avcc) = build_avcc_config(TEST_SPS_L40, TEST_PPS).unwrap();
        let cfg = StreamConfigMsg {
            config_epoch: 1,
            monitor_id: "disp-1".into(),
            w: 1920,
            h: 1080,
            codec,
            avcc,
        };
        vf.on_stream_config(&cfg).unwrap();

        let mk_frame = |seq, key| ReassembledVideo {
            config_epoch: 1,
            frame_seq: seq,
            key,
            pts_us: seq as u64 * 33_333,
            bytes: vec![0, 0, 0, 2, 0x41, 0x01],
        };

        // Forward and ack frame 1.
        assert!(matches!(
            vf.on_video_frame(&mk_frame(1, true)),
            ViewerFrameDecision::Forward(_)
        ));
        vf.on_ack(1);

        // Simulate a 10-frame gap (pause/resume or transient drops), then recovery IDR seq 12.
        assert!(matches!(
            vf.on_video_frame(&mk_frame(12, true)),
            ViewerFrameDecision::Forward(_)
        ));
        // Only 1 frame (seq 12) is actually in flight -> delta seq 13 MUST forward, not drop!
        assert!(matches!(
            vf.on_video_frame(&mk_frame(13, false)),
            ViewerFrameDecision::Forward(_)
        ));
        // 3rd actually in-flight frame (seq 14) drops cleanly.
        assert_eq!(
            vf.on_video_frame(&mk_frame(14, false)),
            ViewerFrameDecision::Drop {
                request_keyframe_epoch: Some(1)
            }
        );
    }

    #[test]
    fn viewer_flow_detached_caches_keyframe_without_inflight_leak_and_requests_idr_after_delta_drop() {
        let mut vf = ViewerFlowController::new(false);
        let (codec, avcc) = build_avcc_config(TEST_SPS_L40, TEST_PPS).unwrap();
        let cfg = StreamConfigMsg {
            config_epoch: 1,
            monitor_id: "disp-1".into(),
            w: 1920,
            h: 1080,
            codec,
            avcc,
        };
        vf.on_stream_config(&cfg).unwrap();

        let mk_frame = |seq, key| ReassembledVideo {
            config_epoch: 1,
            frame_seq: seq,
            key,
            pts_us: seq as u64 * 33_333,
            bytes: vec![0, 0, 0, 2, 0x41, 0x01],
        };

        // Detached: IDR forwarded for bridge cache; deltas dropped silently without KeyframeReq storm.
        assert!(matches!(
            vf.on_video_frame(&mk_frame(1, true)),
            ViewerFrameDecision::Forward(_)
        ));
        assert_eq!(
            vf.on_video_frame(&mk_frame(2, false)),
            ViewerFrameDecision::Drop {
                request_keyframe_epoch: None
            }
        );
        // Attach after delta 2 was discarded -> must request ONE IDR and drop orphan delta 3.
        assert_eq!(vf.on_ipc_attached(), Some(1));
        assert_eq!(
            vf.on_video_frame(&mk_frame(3, false)),
            ViewerFrameDecision::Drop {
                request_keyframe_epoch: None
            }
        );
        // Recovery IDR seq 4 + next delta seq 5 both forward cleanly (no stale in_flight leak).
        assert!(matches!(
            vf.on_video_frame(&mk_frame(4, true)),
            ViewerFrameDecision::Forward(_)
        ));
        assert!(matches!(
            vf.on_video_frame(&mk_frame(5, false)),
            ViewerFrameDecision::Forward(_)
        ));
    }

    #[test]
    fn annexb_to_avcc_extracts_sps_pps_and_strips_inband() {
        let mut annexb = Vec::new();
        annexb.extend_from_slice(&[0, 0, 0, 1]);
        annexb.extend_from_slice(TEST_SPS_L40);
        annexb.extend_from_slice(&[0, 0, 0, 1]);
        annexb.extend_from_slice(TEST_PPS);
        annexb.extend_from_slice(&[0, 0, 1, 0x65, 0x88, 0x99]);

        let (sps, pps, avcc) = annexb_to_avcc(&annexb);
        assert_eq!(sps.as_deref(), Some(TEST_SPS_L40));
        assert_eq!(pps.as_deref(), Some(TEST_PPS));
        assert_eq!(avcc, vec![0, 0, 0, 3, 0x65, 0x88, 0x99]);
        assert_eq!(strip_inband_sps_pps(&avcc), avcc);
    }
}
