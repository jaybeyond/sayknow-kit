//! Remote clipboard sync gate: single `clipboard_sync` flag on both sides,
//! sensitive-item filtering, 256 KiB cap, and SHA-256 echo prevention.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;

use sha2::{Digest, Sha256};

use super::protocol::MAX_CLIPBOARD_BYTES;

/// Delegates directly to `crate::clipboard::looks_sensitive` so remote
/// clipboard sync and local history share one single sensitivity rule.
pub fn looks_sensitive_remote(s: &str) -> bool {
    crate::clipboard::looks_sensitive(s)
}

fn sha256_bytes(text: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(text.as_bytes());
    h.finalize().into()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutboundClipDecision {
    Send { seq: u32 },
    SkipDisabled,
    SkipSensitive,
    SkipEcho,
    SkipTooLarge,
}

pub struct ClipboardSyncGate {
    enabled: AtomicBool,
    seq: AtomicU32,
    last_remote_hash: Mutex<Option<[u8; 32]>>,
}

impl ClipboardSyncGate {
    pub fn new(initial_enabled: bool) -> Self {
        Self {
            enabled: AtomicBool::new(initial_enabled),
            seq: AtomicU32::new(0),
            last_remote_hash: Mutex::new(None),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::SeqCst);
        if !enabled {
            *self.last_remote_hash.lock().unwrap() = None;
        }
    }

    /// Evaluate a local clipboard change for outbound `0x30 Clipboard`.
    pub fn evaluate_local_copy(&self, text: &str) -> OutboundClipDecision {
        if !self.is_enabled() {
            return OutboundClipDecision::SkipDisabled;
        }
        if text.len() > MAX_CLIPBOARD_BYTES {
            return OutboundClipDecision::SkipTooLarge;
        }
        if looks_sensitive_remote(text) {
            return OutboundClipDecision::SkipSensitive;
        }
        let hash = sha256_bytes(text);
        {
            let mut last = self.last_remote_hash.lock().unwrap();
            if last.as_ref() == Some(&hash) {
                // Consume once so a subsequent intentional user copy of the same
                // text later is not permanently suppressed.
                *last = None;
                return OutboundClipDecision::SkipEcho;
            }
        }
        let seq = self.seq.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
        OutboundClipDecision::Send { seq }
    }

    /// Evaluate an inbound `0x30 Clipboard`. Returns `true` iff it should be
    /// applied to the local OS pasteboard (and records its hash for echo suppression).
    pub fn accept_remote_copy(&self, text: &str) -> bool {
        if !self.is_enabled() {
            return false;
        }
        if text.is_empty() || text.len() > MAX_CLIPBOARD_BYTES {
            return false;
        }
        let hash = sha256_bytes(text);
        *self.last_remote_hash.lock().unwrap() = Some(hash);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_blocks_both_directions_and_echo_is_suppressed() {
        let gate = ClipboardSyncGate::new(false);
        assert_eq!(
            gate.evaluate_local_copy("hello world"),
            OutboundClipDecision::SkipDisabled
        );
        assert!(!gate.accept_remote_copy("hello world"));

        gate.set_enabled(true);
        // Sensitive items blocked (<2 chars, 6-digit OTP, private key).
        assert_eq!(gate.evaluate_local_copy("a"), OutboundClipDecision::SkipSensitive);
        assert_eq!(gate.evaluate_local_copy("123456"), OutboundClipDecision::SkipSensitive);
        assert_eq!(
            gate.evaluate_local_copy("-----BEGIN PRIVATE KEY-----\nabc"),
            OutboundClipDecision::SkipSensitive
        );
        // 256 KiB boundary: exact cap allowed, +1 rejected.
        let exact = "x".repeat(MAX_CLIPBOARD_BYTES);
        assert!(matches!(
            gate.evaluate_local_copy(&exact),
            OutboundClipDecision::Send { .. }
        ));
        let over = "x".repeat(MAX_CLIPBOARD_BYTES + 1);
        assert_eq!(gate.evaluate_local_copy(&over), OutboundClipDecision::SkipTooLarge);

        // Echo prevention: remote write followed by poller seeing same text is skipped.
        assert!(gate.accept_remote_copy("from peer"));
        assert_eq!(gate.evaluate_local_copy("from peer"), OutboundClipDecision::SkipEcho);
        // Subsequent copy of same text is sent once echo marker was consumed.
        assert!(matches!(
            gate.evaluate_local_copy("from peer"),
            OutboundClipDecision::Send { .. }
        ));
    }
}
