//! Authentication: SPAKE2 6-digit PIN pairing and `0x06 TokenAuth` mutual HMAC
//! over the TLS 1.3 exporter (Option A, Guard A4-2).

use std::io;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use ring::hkdf::{Salt, HKDF_SHA256};
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use spake2::{Ed25519Group, Identity, Password, Spake2};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::time::timeout;
use uuid::Uuid;
use zeroize::Zeroizing;

use super::protocol::{
    read_frame, transcript_hash, write_frame, ByeMsg, HelloMsg, MsgType, TokenAuthMsg,
    TokenAuthStatus, WireFrame, HANDSHAKE_DEADLINE, PROTO_VER,
};
use super::trusted::TrustedStore;

pub const PIN_TTL: Duration = Duration::from_secs(5 * 60);
pub const PIN_MIN_ATTEMPT_GAP: Duration = Duration::from_secs(2);
pub const PIN_MAX_FAILURES: u8 = 5;

const PAKE_VIEWER_ID: &[u8] = b"sayknow-viewer";
const PAKE_HOST_ID: &[u8] = b"sayknow-host";

/// Host PIN manager: single-use, 5-min TTL, 1 attempt / 2s rate limit, 5 wrong
/// attempts regenerate the PIN without disabling Host mode.
pub struct HostPinState {
    pin: Zeroizing<String>,
    issued_at: Instant,
    used: bool,
    failed_attempts: u8,
    last_attempt: Option<Instant>,
}

impl HostPinState {
    pub fn generate() -> io::Result<Self> {
        Ok(Self {
            pin: generate_six_digit_pin()?,
            issued_at: Instant::now(),
            used: false,
            failed_attempts: 0,
            last_attempt: None,
        })
    }

    pub fn pin_str(&self) -> &str {
        &self.pin
    }

    pub fn is_expired(&self, now: Instant) -> bool {
        self.used || now.saturating_duration_since(self.issued_at) >= PIN_TTL
    }

    pub fn refresh_if_expired(&mut self, now: Instant) -> io::Result<bool> {
        if self.is_expired(now) {
            self.regenerate(now)?;
            return Ok(true);
        }
        Ok(false)
    }

    pub fn regenerate(&mut self, now: Instant) -> io::Result<()> {
        self.pin = generate_six_digit_pin()?;
        self.issued_at = now;
        self.used = false;
        self.failed_attempts = 0;
        Ok(())
    }

    /// Enforce 1 PIN attempt per 2 s. Returns Err if called too rapidly.
    pub fn begin_attempt(&mut self, now: Instant) -> Result<Zeroizing<String>, &'static str> {
        if let Some(prev) = self.last_attempt {
            if now.saturating_duration_since(prev) < PIN_MIN_ATTEMPT_GAP {
                return Err("rate_limited");
            }
        }
        self.last_attempt = Some(now);
        if self.is_expired(now) {
            return Err("pin_expired");
        }
        Ok(self.pin.clone())
    }

    /// Record a failed PIN confirmation. Regenerates the PIN on the 5th failure
    /// while keeping Host mode enabled. Returns true if regenerated.
    pub fn record_failure(&mut self, now: Instant) -> io::Result<bool> {
        self.failed_attempts = self.failed_attempts.saturating_add(1);
        if self.failed_attempts >= PIN_MAX_FAILURES {
            self.regenerate(now)?;
            return Ok(true);
        }
        Ok(false)
    }

    /// Consume the single-use PIN after successful PAKE authentication.
    pub fn mark_used(&mut self, now: Instant) -> io::Result<()> {
        self.used = true;
        // Rotate immediately so any subsequent session sees a fresh PIN.
        self.regenerate(now)
    }
}

pub fn generate_six_digit_pin() -> io::Result<Zeroizing<String>> {
    let rng = SystemRandom::new();
    let mut buf = [0u8; 4];
    // Rejection sampling avoids modulo bias over 1_000_000.
    let limit = (u32::MAX / 1_000_000) * 1_000_000;
    loop {
        rng.fill(&mut buf)
            .map_err(|_| io::Error::other("system random failed"))?;
        let v = u32::from_be_bytes(buf);
        if v < limit {
            return Ok(Zeroizing::new(format!("{:06}", v % 1_000_000)));
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMethod {
    PinPake,
    TrustedToken,
}

#[derive(Debug, Clone)]
pub struct AuthenticatedPeer {
    pub peer_hello: HelloMsg,
    pub method: AuthMethod,
}

#[derive(Debug)]
pub enum ViewerAuthError {
    Busy,
    PinRequired { host_id: Uuid },
    WrongPin,
    RateLimited,
    Timeout,
    Protocol(String),
}

impl std::fmt::Display for ViewerAuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Busy => write!(f, "remote_session_busy"),
            Self::PinRequired { .. } => write!(f, "pin_required"),
            Self::WrongPin => write!(f, "wrong_pin"),
            Self::RateLimited => write!(f, "rate_limited"),
            Self::Timeout => write!(f, "handshake_timeout"),
            Self::Protocol(s) => write!(f, "protocol error: {s}"),
        }
    }
}

impl std::error::Error for ViewerAuthError {}

/// Derive directional PAKE confirmation keys via HKDF-SHA256(ikm=K, salt=E, info=label||transcript_hash).
fn derive_pake_confirm_tag(
    shared_k: &[u8],
    exporter: &[u8; 32],
    transcript: &[u8; 32],
    label: &[u8],
) -> [u8; 32] {
    let salt = Salt::new(HKDF_SHA256, exporter);
    let prk = salt.extract(shared_k);
    let info_slices = [label, transcript.as_slice()];
    let mut key_bytes = Zeroizing::new([0u8; 32]);
    let okm = prk
        .expand(&info_slices, HkdfLen32)
        .expect("32-byte HKDF expand");
    okm.fill(&mut *key_bytes).expect("fill 32 bytes");
    let hmac_key = hmac::Key::new(hmac::HMAC_SHA256, &*key_bytes);
    let tag = hmac::sign(&hmac_key, b"confirm");
    let mut out = [0u8; 32];
    out.copy_from_slice(tag.as_ref());
    out
}

struct HkdfLen32;
impl ring::hkdf::KeyType for HkdfLen32 {
    fn len(&self) -> usize {
        32
    }
}

/// Compute `HMAC-SHA256(pair_token, label || E || transcript_hash)` for `0x06 TokenAuth`.
pub fn compute_token_auth_tag(
    pair_token: &[u8; 32],
    exporter: &[u8; 32],
    transcript: &[u8; 32],
    label: &[u8],
) -> [u8; 32] {
    let key = hmac::Key::new(hmac::HMAC_SHA256, pair_token);
    let mut ctx = hmac::Context::with_key(&key);
    ctx.update(label);
    ctx.update(exporter);
    ctx.update(transcript);
    let tag = ctx.sign();
    let mut out = [0u8; 32];
    out.copy_from_slice(tag.as_ref());
    out
}

fn ct_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    bool::from(a.ct_eq(b))
}

/// Host-side pre-auth handshake (runs strictly AFTER `tls_acceptor.accept` + F2 busy check).
/// Enforces Guard A4-2: PAKE XOR TokenAuth lock, canonical length-prefixed Hello hash,
/// and `TokenAuth.device_id == peer Hello.device_id`.
pub async fn host_authenticate<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    exporter: &[u8; 32],
    host_hello: &HelloMsg,
    trusted: &TrustedStore,
    pin_state: &Mutex<HostPinState>,
) -> io::Result<AuthenticatedPeer> {
    timeout(HANDSHAKE_DEADLINE, async {
        // 1. Read Viewer Hello.
        let hello_v_frame = read_frame(stream, false).await?;
        if hello_v_frame.msg_type != MsgType::Hello {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "expected Hello",
            ));
        }
        let hello_v: HelloMsg = hello_v_frame.parse_json()?;
        if hello_v.proto_ver != PROTO_VER {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "protocol version mismatch",
            ));
        }

        // 2. Send Host Hello.
        let hello_h_frame = WireFrame::json(MsgType::Hello, host_hello)?;
        write_frame(stream, &hello_h_frame).await?;

        // 3. AuthPending: first message locks the lane to PAKE XOR TokenAuth (Guard A4-2).
        let auth_frame = read_frame(stream, false).await?;
        match auth_frame.msg_type {
            MsgType::TokenAuth => {
                let msg: TokenAuthMsg = auth_frame.parse_json()?;
                if msg.status != TokenAuthStatus::Prove {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "expected TokenAuth::Prove",
                    ));
                }
                // Guard A4-2: TokenAuth.device_id MUST equal peer Hello.device_id.
                if msg.device_id != hello_v.device_id {
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "TokenAuth device_id mismatch",
                    ));
                }
                let Some(peer_tag) = msg.tag else {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "missing TokenAuth tag",
                    ));
                };
                let Some(pair_token) = trusted.find_token(hello_v.device_id) else {
                    let reply = WireFrame::json(
                        MsgType::TokenAuth,
                        &TokenAuthMsg {
                            status: TokenAuthStatus::PinRequired,
                            device_id: host_hello.device_id,
                            tag: None,
                        },
                    )?;
                    let _ = write_frame(stream, &reply).await;
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "pin_required",
                    ));
                };

                // Canonical length-prefixed Hello_v || Hello_h transcript hash (Guard A4-2).
                let th = transcript_hash(&[&hello_v_frame.payload, &hello_h_frame.payload]);
                let expected_vh =
                    compute_token_auth_tag(&pair_token, exporter, &th, b"sayknow-remote-v1 token v->h");
                if !ct_eq_32(&peer_tag, &expected_vh) {
                    let reply = WireFrame::json(
                        MsgType::TokenAuth,
                        &TokenAuthMsg {
                            status: TokenAuthStatus::PinRequired,
                            device_id: host_hello.device_id,
                            tag: None,
                        },
                    )?;
                    let _ = write_frame(stream, &reply).await;
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "token_auth_mismatch",
                    ));
                }

                let tag_hv =
                    compute_token_auth_tag(&pair_token, exporter, &th, b"sayknow-remote-v1 token h->v");
                let ok_reply = WireFrame::json(
                    MsgType::TokenAuth,
                    &TokenAuthMsg {
                        status: TokenAuthStatus::Ok,
                        device_id: host_hello.device_id,
                        tag: Some(tag_hv),
                    },
                )?;
                write_frame(stream, &ok_reply).await?;
                Ok(AuthenticatedPeer {
                    peer_hello: hello_v,
                    method: AuthMethod::TrustedToken,
                })
            }
            MsgType::PakeMsg => {
                let now = Instant::now();
                let attempt = {
                    let mut guard = pin_state.lock().unwrap();
                    let _ = guard.refresh_if_expired(now);
                    guard.begin_attempt(now)
                };
                let pin = match attempt {
                    Ok(p) => p,
                    Err(reason) => {
                        let _ = write_frame(stream, &WireFrame::json(MsgType::Bye, &ByeMsg::new(reason))?).await;
                        return Err(io::Error::new(io::ErrorKind::PermissionDenied, reason));
                    }
                };
                let (state_b, pake_h_bytes) = Spake2::<Ed25519Group>::start_b(
                    &Password::new(pin.as_bytes()),
                    &Identity::new(PAKE_VIEWER_ID),
                    &Identity::new(PAKE_HOST_ID),
                );
                let pake_h_frame = WireFrame::new(MsgType::PakeMsg, pake_h_bytes.clone());
                write_frame(stream, &pake_h_frame).await?;

                let shared_k = Zeroizing::new(
                    state_b
                        .finish(&auth_frame.payload)
                        .map_err(|_| io::Error::new(io::ErrorKind::PermissionDenied, "pake finish failed"))?,
                );
                let th = transcript_hash(&[
                    &hello_v_frame.payload,
                    &hello_h_frame.payload,
                    &auth_frame.payload,
                    &pake_h_bytes,
                ]);

                // Viewer MUST confirm first; only PakeConfirm accepted (locked to PAKE).
                let confirm_v_frame = read_frame(stream, false).await?;
                if confirm_v_frame.msg_type != MsgType::PakeConfirm || confirm_v_frame.payload.len() != 32 {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "expected 32-byte PakeConfirm",
                    ));
                }
                let mut peer_tag = [0u8; 32];
                peer_tag.copy_from_slice(&confirm_v_frame.payload);
                let expected_vh =
                    derive_pake_confirm_tag(&shared_k, exporter, &th, b"sayknow-remote-v1 v->h");
                if !ct_eq_32(&peer_tag, &expected_vh) {
                    let _ = pin_state.lock().unwrap().record_failure(Instant::now());
                    let _ = write_frame(stream, &WireFrame::json(MsgType::Bye, &ByeMsg::new("wrong_pin"))?).await;
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "wrong_pin",
                    ));
                }

                let tag_hv =
                    derive_pake_confirm_tag(&shared_k, exporter, &th, b"sayknow-remote-v1 h->v");
                write_frame(stream, &WireFrame::new(MsgType::PakeConfirm, tag_hv.to_vec())).await?;
                pin_state.lock().unwrap().mark_used(Instant::now())?;
                Ok(AuthenticatedPeer {
                    peer_hello: hello_v,
                    method: AuthMethod::PinPake,
                })
            }
            other => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unexpected auth message {other:?}"),
            )),
        }
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "handshake deadline exceeded"))?
}

/// Viewer-side pre-auth handshake. Uses `0x06 TokenAuth` automatically when the
/// host's `device_id` is present in `trusted` and `pin` is `None`; otherwise
/// runs SPAKE2 PIN pairing. Cleanly handles F2 pre-auth `0x7F Bye{busy}`.
pub async fn viewer_authenticate<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    exporter: &[u8; 32],
    viewer_hello: &HelloMsg,
    trusted: &TrustedStore,
    pin: Option<&str>,
) -> Result<AuthenticatedPeer, ViewerAuthError> {
    let fut = async {
        // Send Viewer Hello first (Host may have already written F2 Bye{busy}
        // immediately after TLS accept; read_frame below handles it cleanly).
        let hello_v_frame = WireFrame::json(MsgType::Hello, viewer_hello)
            .map_err(|e| ViewerAuthError::Protocol(e.to_string()))?;
        let _ = write_frame(stream, &hello_v_frame).await;

        let first = read_frame(stream, false)
            .await
            .map_err(|e| ViewerAuthError::Protocol(e.to_string()))?;
        if first.msg_type == MsgType::Bye {
            let bye: ByeMsg = first
                .parse_json()
                .unwrap_or_else(|_| ByeMsg::new("disconnected"));
            return Err(match bye.reason.as_str() {
                "busy" => ViewerAuthError::Busy,
                "rate_limited" => ViewerAuthError::RateLimited,
                "wrong_pin" => ViewerAuthError::WrongPin,
                other => ViewerAuthError::Protocol(other.to_string()),
            });
        }
        if first.msg_type != MsgType::Hello {
            return Err(ViewerAuthError::Protocol("expected host Hello".into()));
        }
        let hello_h: HelloMsg = first
            .parse_json()
            .map_err(|e| ViewerAuthError::Protocol(e.to_string()))?;
        if hello_h.proto_ver != PROTO_VER {
            return Err(ViewerAuthError::Protocol("protocol version mismatch".into()));
        }

        // Choose Path 2 (TokenAuth) when host is trusted and no explicit PIN override.
        if pin.is_none() {
            if let Some(pair_token) = trusted.find_token(hello_h.device_id) {
                let th = transcript_hash(&[&hello_v_frame.payload, &first.payload]);
                let tag_vh = compute_token_auth_tag(
                    &pair_token,
                    exporter,
                    &th,
                    b"sayknow-remote-v1 token v->h",
                );
                let prove = WireFrame::json(
                    MsgType::TokenAuth,
                    &TokenAuthMsg {
                        status: TokenAuthStatus::Prove,
                        device_id: viewer_hello.device_id,
                        tag: Some(tag_vh),
                    },
                )
                .map_err(|e| ViewerAuthError::Protocol(e.to_string()))?;
                write_frame(stream, &prove)
                    .await
                    .map_err(|e| ViewerAuthError::Protocol(e.to_string()))?;

                let reply_frame = read_frame(stream, false)
                    .await
                    .map_err(|e| ViewerAuthError::Protocol(e.to_string()))?;
                if reply_frame.msg_type == MsgType::Bye {
                    let bye: ByeMsg = reply_frame
                        .parse_json()
                        .unwrap_or_else(|_| ByeMsg::new("disconnected"));
                    return Err(if bye.reason == "busy" {
                        ViewerAuthError::Busy
                    } else {
                        ViewerAuthError::Protocol(bye.reason)
                    });
                }
                if reply_frame.msg_type != MsgType::TokenAuth {
                    return Err(ViewerAuthError::Protocol("expected TokenAuth reply".into()));
                }
                let reply: TokenAuthMsg = reply_frame
                    .parse_json()
                    .map_err(|e| ViewerAuthError::Protocol(e.to_string()))?;
                if reply.status == TokenAuthStatus::PinRequired {
                    return Err(ViewerAuthError::PinRequired {
                        host_id: hello_h.device_id,
                    });
                }
                if reply.status != TokenAuthStatus::Ok || reply.device_id != hello_h.device_id {
                    return Err(ViewerAuthError::Protocol("invalid TokenAuth reply".into()));
                }
                let Some(host_tag) = reply.tag else {
                    return Err(ViewerAuthError::Protocol("missing host TokenAuth tag".into()));
                };
                let expected_hv = compute_token_auth_tag(
                    &pair_token,
                    exporter,
                    &th,
                    b"sayknow-remote-v1 token h->v",
                );
                if !ct_eq_32(&host_tag, &expected_hv) {
                    return Err(ViewerAuthError::Protocol("host TokenAuth verify failed".into()));
                }
                return Ok(AuthenticatedPeer {
                    peer_hello: hello_h,
                    method: AuthMethod::TrustedToken,
                });
            }
            return Err(ViewerAuthError::PinRequired {
                host_id: hello_h.device_id,
            });
        }

        // Path 1: SPAKE2 6-digit PIN pairing.
        let pin_str = pin.unwrap();
        let (state_a, pake_v_bytes) = Spake2::<Ed25519Group>::start_a(
            &Password::new(pin_str.as_bytes()),
            &Identity::new(PAKE_VIEWER_ID),
            &Identity::new(PAKE_HOST_ID),
        );
        write_frame(stream, &WireFrame::new(MsgType::PakeMsg, pake_v_bytes.clone()))
            .await
            .map_err(|e| ViewerAuthError::Protocol(e.to_string()))?;

        let pake_h_frame = read_frame(stream, false)
            .await
            .map_err(|e| ViewerAuthError::Protocol(e.to_string()))?;
        if pake_h_frame.msg_type == MsgType::Bye {
            let bye: ByeMsg = pake_h_frame
                .parse_json()
                .unwrap_or_else(|_| ByeMsg::new("disconnected"));
            return Err(match bye.reason.as_str() {
                "busy" => ViewerAuthError::Busy,
                "rate_limited" => ViewerAuthError::RateLimited,
                "wrong_pin" => ViewerAuthError::WrongPin,
                other => ViewerAuthError::Protocol(other.to_string()),
            });
        }
        if pake_h_frame.msg_type != MsgType::PakeMsg {
            return Err(ViewerAuthError::Protocol("expected host PakeMsg".into()));
        }

        let shared_k = Zeroizing::new(
            state_a
                .finish(&pake_h_frame.payload)
                .map_err(|_| ViewerAuthError::WrongPin)?,
        );
        let th = transcript_hash(&[
            &hello_v_frame.payload,
            &first.payload,
            &pake_v_bytes,
            &pake_h_frame.payload,
        ]);

        // Viewer confirms FIRST.
        let tag_vh = derive_pake_confirm_tag(&shared_k, exporter, &th, b"sayknow-remote-v1 v->h");
        write_frame(stream, &WireFrame::new(MsgType::PakeConfirm, tag_vh.to_vec()))
            .await
            .map_err(|e| ViewerAuthError::Protocol(e.to_string()))?;

        let confirm_h_frame = read_frame(stream, false)
            .await
            .map_err(|e| ViewerAuthError::Protocol(e.to_string()))?;
        if confirm_h_frame.msg_type == MsgType::Bye {
            let bye: ByeMsg = confirm_h_frame
                .parse_json()
                .unwrap_or_else(|_| ByeMsg::new("wrong_pin"));
            return Err(if bye.reason == "wrong_pin" {
                ViewerAuthError::WrongPin
            } else {
                ViewerAuthError::Protocol(bye.reason)
            });
        }
        if confirm_h_frame.msg_type != MsgType::PakeConfirm || confirm_h_frame.payload.len() != 32 {
            return Err(ViewerAuthError::Protocol("expected 32-byte host PakeConfirm".into()));
        }
        let mut host_tag = [0u8; 32];
        host_tag.copy_from_slice(&confirm_h_frame.payload);
        let expected_hv =
            derive_pake_confirm_tag(&shared_k, exporter, &th, b"sayknow-remote-v1 h->v");
        if !ct_eq_32(&host_tag, &expected_hv) {
            return Err(ViewerAuthError::WrongPin);
        }

        Ok(AuthenticatedPeer {
            peer_hello: hello_h,
            method: AuthMethod::PinPake,
        })
    };

    timeout(HANDSHAKE_DEADLINE, fut)
        .await
        .map_err(|_| ViewerAuthError::Timeout)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::trusted::{generate_pair_token, TRUSTED_FILE_NAME};

    fn temp_store(name: &str) -> TrustedStore {
        let p = std::env::temp_dir()
            .join(format!("sayknow-auth-{name}-{}", Uuid::new_v4()))
            .join(TRUSTED_FILE_NAME);
        TrustedStore::load_or_create(p)
    }

    #[tokio::test]
    async fn pake_right_pin_wrong_pin_mitm_and_5_fail_regen() {
        let host_store = temp_store("pake-h");
        let viewer_store = temp_store("pake-v");
        let pin_state = HostPinState::generate().unwrap();
        let pin = pin_state.pin_str().to_string();
        let exp = [0x42u8; 32];

        let host_hello = HelloMsg::new(host_store.self_device_id(), "Host", false);
        let viewer_hello = HelloMsg::new(viewer_store.self_device_id(), "Viewer", true);

        // Right PIN succeeds.
        let pin_state = Mutex::new(pin_state);
        let (mut s_host, mut s_viewer) = tokio::io::duplex(8192);
        let hh = host_hello.clone();
        let vh = viewer_hello.clone();
        let (h_res, v_res) = tokio::join!(
            host_authenticate(&mut s_host, &exp, &hh, &host_store, &pin_state),
            viewer_authenticate(&mut s_viewer, &exp, &vh, &viewer_store, Some(&pin))
        );
        assert_eq!(h_res.unwrap().method, AuthMethod::PinPake);
        assert_eq!(v_res.unwrap().method, AuthMethod::PinPake);
        // Single-use PIN rotated after success.
        assert_ne!(pin_state.lock().unwrap().pin_str(), pin);

        // MITM exporter mismatch fails even with right PIN.
        let pin_state_mitm = Mutex::new(HostPinState::generate().unwrap());
        let pin2 = pin_state_mitm.lock().unwrap().pin_str().to_string();
        let exp_mitm = [0x99u8; 32];
        let (mut s_host, mut s_viewer) = tokio::io::duplex(8192);
        let (h_res, v_res) = tokio::join!(
            host_authenticate(&mut s_host, &exp, &host_hello, &host_store, &pin_state_mitm),
            viewer_authenticate(&mut s_viewer, &exp_mitm, &viewer_hello, &viewer_store, Some(&pin2))
        );
        assert!(h_res.is_err());
        assert!(matches!(v_res, Err(ViewerAuthError::WrongPin)));

        // 5 wrong PIN failures regenerate PIN (Host stays enabled) + rate limit & TTL.
        let mut ps = HostPinState::generate().unwrap();
        let orig = ps.pin_str().to_string();
        let t0 = Instant::now();
        assert!(ps.begin_attempt(t0).is_ok());
        assert_eq!(ps.begin_attempt(t0 + Duration::from_secs(1)), Err("rate_limited"));
        assert!(ps.begin_attempt(t0 + Duration::from_secs(2)).is_ok());
        for i in 1..=4 {
            assert!(!ps.record_failure(t0 + Duration::from_secs(i * 3)).unwrap());
            assert_eq!(ps.pin_str(), orig);
        }
        assert!(ps.record_failure(t0 + Duration::from_secs(20)).unwrap());
        assert!(ps.is_expired(t0 + Duration::from_secs(20) + PIN_TTL));

        let _ = std::fs::remove_dir_all(host_store.path().parent().unwrap());
        let _ = std::fs::remove_dir_all(viewer_store.path().parent().unwrap());
    }

    #[tokio::test]
    async fn token_auth_valid_mitm_mismatch_and_revoked_pin_required() {
        let mut host_store = temp_store("tok-h");
        let mut viewer_store = temp_store("tok-v");
        let tok = generate_pair_token().unwrap();
        host_store
            .upsert_peer(viewer_store.self_device_id(), "Viewer", &tok)
            .unwrap();
        viewer_store
            .upsert_peer(host_store.self_device_id(), "Host", &tok)
            .unwrap();

        let exp = [0x11u8; 32];
        let host_hello = HelloMsg::new(host_store.self_device_id(), "Host", false);
        let viewer_hello = HelloMsg::new(viewer_store.self_device_id(), "Viewer", true);
        let pin_state = Mutex::new(HostPinState::generate().unwrap());

        // Valid TokenAuth succeeds with no PIN.
        let (mut s_host, mut s_viewer) = tokio::io::duplex(8192);
        let (h_res, v_res) = tokio::join!(
            host_authenticate(&mut s_host, &exp, &host_hello, &host_store, &pin_state),
            viewer_authenticate(&mut s_viewer, &exp, &viewer_hello, &viewer_store, None)
        );
        assert_eq!(h_res.unwrap().method, AuthMethod::TrustedToken);
        assert_eq!(v_res.unwrap().method, AuthMethod::TrustedToken);

        // MITM exporter mismatch fails TokenAuth.
        let (mut s_host, mut s_viewer) = tokio::io::duplex(8192);
        let (h_res, v_res) = tokio::join!(
            host_authenticate(&mut s_host, &exp, &host_hello, &host_store, &pin_state),
            viewer_authenticate(&mut s_viewer, &[0x22u8; 32], &viewer_hello, &viewer_store, None)
        );
        assert!(h_res.is_err());
        assert!(matches!(v_res, Err(ViewerAuthError::PinRequired { .. })));

        // Revoked on host -> viewer receives PinRequired.
        host_store.remove_peer(viewer_store.self_device_id()).unwrap();
        let (mut s_host, mut s_viewer) = tokio::io::duplex(8192);
        let (h_res, v_res) = tokio::join!(
            host_authenticate(&mut s_host, &exp, &host_hello, &host_store, &pin_state),
            viewer_authenticate(&mut s_viewer, &exp, &viewer_hello, &viewer_store, None)
        );
        assert!(h_res.is_err());
        assert!(matches!(v_res, Err(ViewerAuthError::PinRequired { .. })));

        let _ = std::fs::remove_dir_all(host_store.path().parent().unwrap());
        let _ = std::fs::remove_dir_all(viewer_store.path().parent().unwrap());
    }

    #[tokio::test]
    async fn guard_a4_2_rejects_token_device_id_mismatch_and_cross_lane_pake_token() {
        let mut host_store = temp_store("a42-h");
        let viewer_id = Uuid::new_v4();
        let spoof_id = Uuid::new_v4();
        let tok = generate_pair_token().unwrap();
        host_store.upsert_peer(spoof_id, "Spoofed", &tok).unwrap();

        let exp = [0x33u8; 32];
        let host_hello = HelloMsg::new(host_store.self_device_id(), "Host", false);
        let viewer_hello = HelloMsg::new(viewer_id, "Viewer", false);
        let pin_state = Mutex::new(HostPinState::generate().unwrap());

        // 1) TokenAuth.device_id != Hello.device_id must be rejected.
        let (mut s_host, mut s_viewer) = tokio::io::duplex(8192);
        let h_task = tokio::spawn({
            let hh = host_hello.clone();
            let hs_path = host_store.path().to_path_buf();
            async move {
                let st = TrustedStore::load_or_create(hs_path);
                let ps = Mutex::new(HostPinState::generate().unwrap());
                host_authenticate(&mut s_host, &exp, &hh, &st, &ps).await
            }
        });
        write_frame(&mut s_viewer, &WireFrame::json(MsgType::Hello, &viewer_hello).unwrap())
            .await
            .unwrap();
        let _ = read_frame(&mut s_viewer, false).await.unwrap();
        let bad_tok = WireFrame::json(
            MsgType::TokenAuth,
            &TokenAuthMsg {
                status: TokenAuthStatus::Prove,
                device_id: spoof_id, // does NOT match viewer_hello.device_id!
                tag: Some([0u8; 32]),
            },
        )
        .unwrap();
        write_frame(&mut s_viewer, &bad_tok).await.unwrap();
        assert!(h_task.await.unwrap().is_err());

        // 2) PAKE XOR TokenAuth lock: sending TokenAuth after PakeMsg must fail.
        let (mut s_host2, mut s_viewer2) = tokio::io::duplex(8192);
        let h_task2 = tokio::spawn({
            let hh = host_hello.clone();
            let hs_path = host_store.path().to_path_buf();
            async move {
                let st = TrustedStore::load_or_create(hs_path);
                host_authenticate(&mut s_host2, &exp, &hh, &st, &pin_state).await
            }
        });
        write_frame(&mut s_viewer2, &WireFrame::json(MsgType::Hello, &viewer_hello).unwrap())
            .await
            .unwrap();
        let _ = read_frame(&mut s_viewer2, false).await.unwrap();
        let (_sa, pake_v) = Spake2::<Ed25519Group>::start_a(
            &Password::new(b"000000"),
            &Identity::new(PAKE_VIEWER_ID),
            &Identity::new(PAKE_HOST_ID),
        );
        write_frame(&mut s_viewer2, &WireFrame::new(MsgType::PakeMsg, pake_v))
            .await
            .unwrap();
        let _ = read_frame(&mut s_viewer2, false).await.unwrap();
        // Now attempt to pivot to TokenAuth instead of PakeConfirm.
        let pivot = WireFrame::json(
            MsgType::TokenAuth,
            &TokenAuthMsg {
                status: TokenAuthStatus::Prove,
                device_id: viewer_id,
                tag: Some([0u8; 32]),
            },
        )
        .unwrap();
        write_frame(&mut s_viewer2, &pivot).await.unwrap();
        assert!(h_task2.await.unwrap().is_err());

        let _ = std::fs::remove_dir_all(host_store.path().parent().unwrap());
    }
}
