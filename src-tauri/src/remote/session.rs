//! Host and Viewer session engines over TLS 1.3 RPK, TwoLaneWriter, auth,
//! trusted devices, flow control, clipboard sync, and heartbeat dead-man.
//!
//! Enforces Pass-4 Guards A4-1 (PairEnroll only upon entering Active after Host
//! approves Consent) and A4-2 (F2 Bye{busy} immediately after TLS accept before
//! Hello; PAKE XOR TokenAuth; canonical length-prefixed Hello hash).

use std::io;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, watch, Semaphore};
use tokio::time::timeout;
use tokio_rustls::{TlsAcceptor, TlsConnector};
use uuid::Uuid;

use super::auth::{
    host_authenticate, viewer_authenticate, AuthMethod, HostPinState, ViewerAuthError,
};
use super::backend::{InputInjector, NoopPowerGuard, PowerGuard, VideoSource};
use super::clipboard_sync::{ClipboardSyncGate, OutboundClipDecision};
use super::flow::{
    HostFlowController, ViewerFlowController, ViewerFrameDecision,
};
use super::protocol::{
    fragment_clipboard, fragment_video, sanitize_device_name, spawn_two_lane_writer, write_frame,
    ByeMsg, ClipboardFragMsg, ClipboardReassembler, ConsentMsg, ConsentState, ControlMode,
    CursorMsg, FrameReader, HeartbeatMsg, HelloMsg, InputEvent, KeyframeReqMsg, MonitorInfo,
    MsgType, PairEnrollMsg, SelectMonitorMsg, SetClipboardSyncMsg, StreamConfigMsg,
    StreamControlMsg, TopologyMsg, TwoLaneSender, VideoFragMsg, VideoReassembler, WireFrame,
    CONSENT_TIMEOUT, HEARTBEAT_DEADMAN, HEARTBEAT_INTERVAL,
};
#[cfg(test)]
use super::protocol::read_frame;
use super::tls::{export_channel_binding, server_name, tune_tcp_socket};
use super::trusted::{generate_pair_token, short_id, TrustedStore};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActiveSlotKind {
    Host,
    Viewer,
}

#[derive(Debug, Clone)]
pub struct ActiveSlotInfo {
    pub session_id: Uuid,
    pub kind: ActiveSlotKind,
}

/// Shared single-active-session slot per app instance (§3.2.3).
#[derive(Default)]
pub struct ActiveSessionSlot {
    inner: Mutex<Option<ActiveSlotInfo>>,
}

impl ActiveSessionSlot {
    pub fn is_busy(&self) -> bool {
        self.inner.lock().unwrap().is_some()
    }

    pub fn try_claim(&self, session_id: Uuid, kind: ActiveSlotKind) -> bool {
        let mut guard = self.inner.lock().unwrap();
        if guard.is_some() {
            return false;
        }
        *guard = Some(ActiveSlotInfo { session_id, kind });
        true
    }

    pub fn release(&self, session_id: Uuid) {
        let mut guard = self.inner.lock().unwrap();
        if guard.as_ref().is_some_and(|s| s.session_id == session_id) {
            *guard = None;
        }
    }

    pub fn current(&self) -> Option<ActiveSlotInfo> {
        self.inner.lock().unwrap().clone()
    }

    pub fn owns(&self, session_id: Uuid, kind: ActiveSlotKind) -> bool {
        self.inner
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|s| s.session_id == session_id && s.kind == kind)
    }
}

/// Ensures `ActiveSessionSlot` is ALWAYS released on normal return, early
/// error, task abort, or panic.
struct SlotGuard {
    slot: Arc<ActiveSessionSlot>,
    id: Uuid,
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        self.slot.release(self.id);
    }
}

/// Ensures the spawned two-lane writer task is ALWAYS aborted if the owning
/// session task is aborted or exits unexpectedly.
struct WriterAbortGuard(Option<tokio::task::JoinHandle<io::Result<()>>>);

impl WriterAbortGuard {
    async fn drain_and_abort(&mut self, wait: Duration) {
        if let Some(mut handle) = self.0.take() {
            let _ = timeout(wait, &mut handle).await;
            handle.abort();
        }
    }
}

impl Drop for WriterAbortGuard {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

#[derive(Debug, Clone)]
pub struct ConsentDecision {
    pub granted: bool,
    pub mode: ControlMode,
    pub clipboard_sync: bool,
    pub remember_device: bool,
}

#[derive(Debug, Clone)]
pub struct ConsentRequest {
    pub session_id: Uuid,
    pub peer_device_id: Uuid,
    pub peer_name: String,
    pub is_trusted: bool,
    pub viewer_wants_remember: bool,
    pub default_clipboard_sync: bool,
}

/// Cancellation signal owned by the active Host listener and shared with every
/// accepted TCP connection so `remote_stop_host` / `shutdown` immediately
/// aborts in-flight TLS/auth/consent handshakes and prevents any detached
/// connection from entering Active after Host mode is turned OFF (§3.2.5).
#[derive(Debug, Clone, Default)]
pub struct HostStopSignal {
    stopped: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
}

impl HostStopSignal {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn trigger(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    pub fn same_instance(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.stopped, &other.stopped)
    }

    pub async fn cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            if self.is_stopped() {
                return;
            }
            notified.await;
            if self.is_stopped() {
                return;
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct HostSessionOptions {
    pub device_name: String,
    pub clipboard_sync: bool,
    pub auto_approve_trusted: bool,
    pub trusted_auto_mode: ControlMode,
    pub heartbeat_deadman: Duration,
    pub topology_poll_interval: Duration,
    pub cursor_poll_interval: Duration,
    pub host_stop: HostStopSignal,
}

impl Default for HostSessionOptions {
    fn default() -> Self {
        Self {
            device_name: "SayKnow Host".to_string(),
            clipboard_sync: false,
            auto_approve_trusted: false,
            trusted_auto_mode: ControlMode::Control,
            heartbeat_deadman: HEARTBEAT_DEADMAN,
            topology_poll_interval: Duration::from_secs(2),
            cursor_poll_interval: Duration::from_millis(33),
            host_stop: HostStopSignal::new(),
        }
    }
}

/// Host lifecycle hooks invoked by `session.rs` so Tauri UI / indicator /
/// shortcut / tray / clipboard tap stay decoupled from pure transport logic.
pub trait HostSessionHooks: Send + Sync {
    fn request_consent(
        &self,
        req: ConsentRequest,
    ) -> oneshot::Receiver<ConsentDecision>;
    /// Whether this Host currently holds OS input-injection permission
    /// (e.g. macOS Accessibility trust). When `false`, the session engine
    /// degrades approved/auto-approved sessions to `ControlMode::View`
    /// authoritatively before emitting `0x04 Consent{Granted}` (§3.3.1, §9-4).
    fn can_inject_control(&self) -> bool {
        true
    }
    fn acquire_power_guard(&self) -> Box<dyn PowerGuard> {
        Box::new(NoopPowerGuard)
    }
    fn on_session_active(
        &self,
        _session_id: Uuid,
        _peer_name: &str,
        _peer_os: super::protocol::PeerOs,
        _mode: ControlMode,
        _clipboard_sync: bool,
        _auto_approved: bool,
    ) {
    }
    fn on_clipboard_sync_changed(&self, _session_id: Uuid, _enabled: bool) {}
    fn on_remote_clipboard_received(&self, _session_id: Uuid, _text: String) {}
    fn on_clipboard_too_large(&self, _session_id: Uuid, _bytes: usize) {}
    fn on_session_ended(&self, _session_id: Uuid, _reason: &str) {}
}

/// Handle to control/kill a running Host session (never blocks on UI).
#[derive(Clone)]
pub struct HostSessionControl {
    pub session_id: Uuid,
    input_allowed: Arc<AtomicBool>,
    injector: Arc<dyn InputInjector>,
    source: Arc<dyn VideoSource>,
    clipboard_gate: Arc<ClipboardSyncGate>,
    kill_tx: watch::Sender<Option<String>>,
    local_clip_tx: mpsc::Sender<String>,
    cmd_tx: mpsc::Sender<HostLocalCommand>,
}

enum HostLocalCommand {
    SetClipboardSync(bool),
}

impl HostSessionControl {
    /// Instant kill path (§3.2.5): atomic input gate off -> release_all -> stop
    /// capture -> signal Bye & socket teardown. Never awaits UI.
    pub fn kill(&self, reason: &str) {
        self.input_allowed.store(false, Ordering::SeqCst);
        self.injector.release_all();
        self.source.stop();
        let _ = self.kill_tx.send(Some(reason.to_string()));
    }

    pub fn set_clipboard_sync(&self, enabled: bool) {
        self.clipboard_gate.set_enabled(enabled);
        let _ = self.cmd_tx.try_send(HostLocalCommand::SetClipboardSync(enabled));
    }

    pub fn local_clipboard_sender(&self) -> mpsc::Sender<String> {
        self.local_clip_tx.clone()
    }

    #[cfg(test)]
    pub(crate) fn clipboard_enabled_for_test(&self) -> bool {
        self.clipboard_gate.is_enabled()
    }

    #[cfg(test)]
    pub(crate) fn new_for_test(session_id: Uuid) -> Self {
        let (kill_tx, _) = watch::channel(None);
        let (local_clip_tx, _) = mpsc::channel(1);
        let (cmd_tx, _) = mpsc::channel(1);
        Self {
            session_id,
            input_allowed: Arc::new(AtomicBool::new(false)),
            injector: crate::remote::backend::RecordingInjector::new(false),
            source: Arc::new(crate::remote::backend::FakeSource::new(
                30,
                Duration::from_millis(33),
            )),
            clipboard_gate: Arc::new(ClipboardSyncGate::new(false)),
            kill_tx,
            local_clip_tx,
            cmd_tx,
        }
    }
}

struct PreparedCursor {
    frame: WireFrame,
    state_key: (u16, u16, u32),
    committed_shape_id: Option<u32>,
}

/// Tracks Host `0x15 Cursor` deduplication state and ensures `last_sent_shape_id`
/// is ONLY committed AFTER `try_send_control` succeeds for a frame carrying RGBA,
/// so a temporarily full control lane retries the bitmap on the next tick.
#[derive(Default)]
struct CursorSendState {
    last_cursor_state: Option<(u16, u16, u32)>,
    last_sent_shape_id: Option<u32>,
}

impl CursorSendState {
    fn prepare(&self, mut cur: CursorMsg) -> Option<PreparedCursor> {
        cur.clamp_in_place();
        let state_key = (cur.x_norm, cur.y_norm, cur.shape_id);
        if self.last_cursor_state == Some(state_key) {
            return None;
        }
        if self.last_sent_shape_id == Some(cur.shape_id) {
            cur.rgba = None;
        }
        let committed_shape_id = if cur.rgba.is_some() && cur.shape_id != 0 {
            Some(cur.shape_id)
        } else {
            None
        };
        let bytes = cur.encode_wire().ok()?;
        Some(PreparedCursor {
            frame: WireFrame::new(MsgType::Cursor, bytes),
            state_key,
            committed_shape_id,
        })
    }

    fn commit(&mut self, state_key: (u16, u16, u32), committed_shape_id: Option<u32>) {
        self.last_cursor_state = Some(state_key);
        if let Some(sid) = committed_shape_id {
            self.last_sent_shape_id = Some(sid);
        }
    }
}

/// Reconcile Host `active_monitor` with the actual `frame.monitor_id` emitted
/// by `VideoSource::next_frame()` so input injection and cursor polling always
/// use the captured display's bounds even when startup capture falls back to a
/// non-primary output (e.g. macOS SCK ordering or Windows output fallback).
fn reconcile_active_monitor(
    active_monitor: &Mutex<Option<MonitorInfo>>,
    all_monitors: &Mutex<Vec<MonitorInfo>>,
    frame_monitor_id: &str,
) -> bool {
    if frame_monitor_id.is_empty() {
        return false;
    }
    if active_monitor
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|m| m.id.eq_ignore_ascii_case(frame_monitor_id))
    {
        return false;
    }
    let matched = {
        let all = all_monitors.lock().unwrap();
        all.iter()
            .find(|m| m.id == frame_monitor_id)
            .or_else(|| {
                all.iter()
                    .find(|m| m.id.eq_ignore_ascii_case(frame_monitor_id))
            })
            .cloned()
    };
    if let Some(m) = matched {
        *active_monitor.lock().unwrap() = Some(m);
        true
    } else {
        false
    }
}

/// Process a single accepted Host TCP connection through TLS 1.3 -> F2 busy
/// check -> auth -> consent -> active streaming/input/clipboard loop.
#[allow(clippy::too_many_arguments)]
pub async fn handle_host_connection(
    tcp: TcpStream,
    acceptor: TlsAcceptor,
    handshake_gate: Arc<Semaphore>,
    slot: Arc<ActiveSessionSlot>,
    trusted: Arc<Mutex<TrustedStore>>,
    pin_state: Arc<Mutex<HostPinState>>,
    opts: HostSessionOptions,
    source_factory: Arc<dyn Fn() -> Arc<dyn VideoSource> + Send + Sync>,
    injector_factory: Arc<dyn Fn() -> Arc<dyn InputInjector> + Send + Sync>,
    hooks: Arc<dyn HostSessionHooks>,
    on_control_ready: Arc<dyn Fn(HostSessionControl) -> bool + Send + Sync>,
) -> io::Result<String> {
    tune_tcp_socket(&tcp);
    if opts.host_stop.is_stopped() {
        return Ok("host_stopped".to_string());
    }
    // At most 1 in-flight handshake per host (§3.2.1). Dropped immediately once
    // pre-auth finishes so active sessions never block F2 Bye{busy} replies.
    let Ok(hs_permit) = handshake_gate.try_acquire_owned() else {
        return Ok("handshake_limit".to_string());
    };

    // Guard A4-2: TLS accept completes FIRST, then F2 busy check writes framed
    // `0x7F Bye{busy}` over TLS BEFORE reading Hello. Cancel immediately if
    // Host mode is turned OFF while waiting on client TLS handshake.
    let mut tls = tokio::select! {
        _ = opts.host_stop.cancelled() => {
            return Ok("host_stopped".to_string());
        }
        res = timeout(Duration::from_secs(10), acceptor.accept(tcp)) => {
            res.map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "tls accept timeout"))??
        }
    };

    if opts.host_stop.is_stopped() {
        let _ = write_frame(
            &mut tls,
            &WireFrame::json(MsgType::Bye, &ByeMsg::new("host_stopped"))?,
        )
        .await;
        return Ok("host_stopped".to_string());
    }

    if slot.is_busy() {
        let bye = WireFrame::json(MsgType::Bye, &ByeMsg::new("busy"))?;
        let _ = write_frame(&mut tls, &bye).await;
        return Ok("busy".to_string());
    }

    let exporter = export_channel_binding(tls.get_ref().1)?;
    let self_id = trusted.lock().unwrap().self_device_id();
    let host_hello = HelloMsg::new(self_id, &opts.device_name, false);

    // Run pre-auth handshake without holding any Mutex across `.await` or
    // touching disk (`TrustedStore::clone` takes an in-memory snapshot).
    let auth_peer = {
        let store_snapshot = trusted.lock().unwrap().clone();
        tokio::select! {
            _ = opts.host_stop.cancelled() => {
                return Ok("host_stopped".to_string());
            }
            res = host_authenticate(&mut tls, &exporter, &host_hello, &store_snapshot, &pin_state) => res?,
        }
    };

    let session_id = Uuid::new_v4();
    // Atomic ActiveSession claim backstop (Guard A4-2).
    if !slot.try_claim(session_id, ActiveSlotKind::Host) {
        let bye = WireFrame::json(MsgType::Bye, &ByeMsg::new("busy"))?;
        let _ = write_frame(&mut tls, &bye).await;
        return Ok("busy".to_string());
    }
    // Handshake is done; release the pre-auth concurrency permit.
    drop(hs_permit);

    // Ensure slot is ALWAYS released on every exit path.
    let _slot_guard = SlotGuard {
        slot: slot.clone(),
        id: session_id,
    };

    // Linearization barrier against `remote_stop_host` / `shutdown`:
    // Stop triggers `host_stop` (SeqCst store) BEFORE inspecting `slot` /
    // calling `kill_active`. Checking `is_stopped()` AFTER `slot.try_claim`
    // guarantees an in-flight connection can never enter Consent or Active
    // after Host mode is turned OFF.
    if opts.host_stop.is_stopped() {
        let _ = write_frame(
            &mut tls,
            &WireFrame::json(MsgType::Bye, &ByeMsg::new("host_stopped"))?,
        )
        .await;
        return Ok("host_stopped".to_string());
    }

    let is_trusted = auth_peer.method == AuthMethod::TrustedToken;
    log::info!(
        "remote host: authenticated session={} peer={} method={:?}",
        short_id(session_id),
        short_id(auth_peer.peer_hello.device_id),
        auth_peer.method
    );

    // Consent or auto-approve trusted (§3.2.3).
    let (decision, auto_approved) = if is_trusted && opts.auto_approve_trusted {
        (
            ConsentDecision {
                granted: true,
                mode: opts.trusted_auto_mode,
                clipboard_sync: opts.clipboard_sync,
                remember_device: false,
            },
            true,
        )
    } else {
        if !slot.owns(session_id, ActiveSlotKind::Host) || opts.host_stop.is_stopped() {
            let _ = write_frame(&mut tls, &WireFrame::json(MsgType::Bye, &ByeMsg::new("host_stopped"))?).await;
            drop(_slot_guard);
            hooks.on_session_ended(session_id, "host_stopped");
            return Ok("host_stopped".to_string());
        }
        let pending = WireFrame::json(
            MsgType::Consent,
            &ConsentMsg {
                state: ConsentState::Pending,
                mode: ControlMode::View,
                clipboard_sync: opts.clipboard_sync,
            },
        )?;
        write_frame(&mut tls, &pending).await?;
        let rx = hooks.request_consent(ConsentRequest {
            session_id,
            peer_device_id: auth_peer.peer_hello.device_id,
            peer_name: sanitize_device_name(&auth_peer.peer_hello.device_name),
            is_trusted,
            viewer_wants_remember: auth_peer.peer_hello.remember_device,
            default_clipboard_sync: opts.clipboard_sync,
        });
        let consent_outcome = tokio::select! {
            _ = opts.host_stop.cancelled() => Err("host_stopped"),
            res = timeout(CONSENT_TIMEOUT, rx) => match res {
                Ok(Ok(d)) => Ok(d),
                Ok(Err(_)) | Err(_) => Err("timeout"),
            },
        };
        match consent_outcome {
            Ok(d) => (d, false),
            Err(reason) => {
                let denied = WireFrame::json(
                    MsgType::Consent,
                    &ConsentMsg {
                        state: ConsentState::Denied,
                        mode: ControlMode::View,
                        clipboard_sync: false,
                    },
                )?;
                let _ = write_frame(&mut tls, &denied).await;
                let _ = write_frame(&mut tls, &WireFrame::json(MsgType::Bye, &ByeMsg::new(reason))?).await;
                drop(_slot_guard);
                hooks.on_session_ended(session_id, reason);
                return Ok(reason.to_string());
            }
        }
    };

    if !slot.owns(session_id, ActiveSlotKind::Host) || opts.host_stop.is_stopped() {
        let _ = write_frame(&mut tls, &WireFrame::json(MsgType::Bye, &ByeMsg::new("host_stopped"))?).await;
        drop(_slot_guard);
        hooks.on_session_ended(session_id, "host_stopped");
        return Ok("host_stopped".to_string());
    }

    if !decision.granted {
        // Guard A4-1: NEVER emit PairEnroll on Deny!
        let denied = WireFrame::json(
            MsgType::Consent,
            &ConsentMsg {
                state: ConsentState::Denied,
                mode: ControlMode::View,
                clipboard_sync: false,
            },
        )?;
        let _ = write_frame(&mut tls, &denied).await;
        let _ = write_frame(&mut tls, &WireFrame::json(MsgType::Bye, &ByeMsg::new("denied"))?).await;
        drop(_slot_guard);
        hooks.on_session_ended(session_id, "denied");
        return Ok("denied".to_string());
    }

    // Authoritative view-only degradation (§3.3.1, §9-4): when the Host lacks
    // OS input-injection permission (e.g. macOS Accessibility trust), clamp
    // Control -> View BEFORE emitting `0x04 Consent{Granted}` so protocol,
    // Host indicator, and Viewer toolbar all agree on View-only mode.
    let mut decision = decision;
    if decision.mode == ControlMode::Control && !hooks.can_inject_control() {
        decision.mode = ControlMode::View;
    }

    // Entering Active!
    let _power_guard = hooks.acquire_power_guard();

    let (reader, writer) = tokio::io::split(tls);
    let mut frame_reader = FrameReader::new(reader);
    let (sender, writer_task) = spawn_two_lane_writer(writer);
    let mut writer_guard = WriterAbortGuard(Some(writer_task));

    // Re-check ownership right before emitting Consent{Granted} / PairEnroll
    // (Guard A4-1 + pre-active stop safety).
    if !slot.owns(session_id, ActiveSlotKind::Host) || opts.host_stop.is_stopped() {
        if let Ok(bye) = WireFrame::json(MsgType::Bye, &ByeMsg::new("host_stopped")) {
            let _ = sender.try_send_control(bye);
        }
        drop(sender);
        writer_guard.drain_and_abort(Duration::from_millis(250)).await;
        drop(_power_guard);
        drop(_slot_guard);
        hooks.on_session_ended(session_id, "host_stopped");
        return Ok("host_stopped".to_string());
    }

    // Send Consent{Granted}.
    let consent_sent = match WireFrame::json(
        MsgType::Consent,
        &ConsentMsg {
            state: ConsentState::Granted,
            mode: decision.mode,
            clipboard_sync: decision.clipboard_sync,
        },
    ) {
        Ok(wf) => sender.send_control(wf).await.is_ok(),
        Err(_) => false,
    };
    if !consent_sent {
        drop(sender);
        writer_guard.drain_and_abort(Duration::from_millis(250)).await;
        drop(_power_guard);
        drop(_slot_guard);
        hooks.on_session_ended(session_id, "connection_lost");
        return Ok("connection_lost".to_string());
    }

    // Guard A4-1: Emit 0x07 PairEnroll ONLY upon entering Active after Host approves
    // Consent, in a PIN session where both viewer & host opted to remember device.
    if auth_peer.method == AuthMethod::PinPake
        && auth_peer.peer_hello.remember_device
        && decision.remember_device
    {
        let pair_token = generate_pair_token()?;
        {
            let mut store = trusted.lock().unwrap();
            let _ = store.upsert_peer(
                auth_peer.peer_hello.device_id,
                &auth_peer.peer_hello.device_name,
                &pair_token,
            );
        }
        let enroll_sent = match WireFrame::json(
            MsgType::PairEnroll,
            &PairEnrollMsg {
                device_id: self_id,
                device_name: sanitize_device_name(&opts.device_name),
                pair_token: *pair_token,
            },
        ) {
            Ok(wf) => sender.send_control(wf).await.is_ok(),
            Err(_) => false,
        };
        if !enroll_sent {
            drop(sender);
            writer_guard.drain_and_abort(Duration::from_millis(250)).await;
            drop(_power_guard);
            drop(_slot_guard);
            hooks.on_session_ended(session_id, "connection_lost");
            return Ok("connection_lost".to_string());
        }
    } else if is_trusted {
        let mut store = trusted.lock().unwrap();
        let _ = store.touch_last_seen(
            auth_peer.peer_hello.device_id,
            Some(&auth_peer.peer_hello.device_name),
        );
    }

    if opts.host_stop.is_stopped() || !slot.owns(session_id, ActiveSlotKind::Host) {
        if let Ok(bye) = WireFrame::json(MsgType::Bye, &ByeMsg::new("host_stopped")) {
            let _ = sender.try_send_control(bye);
        }
        drop(sender);
        writer_guard.drain_and_abort(Duration::from_millis(250)).await;
        drop(_power_guard);
        drop(_slot_guard);
        hooks.on_session_ended(session_id, "host_stopped");
        return Ok("host_stopped".to_string());
    }

    let source = source_factory();
    let injector = injector_factory();
    let input_allowed = Arc::new(AtomicBool::new(decision.mode == ControlMode::Control));
    let capture_stop = Arc::new(AtomicBool::new(false));
    struct HostTeardownGuard {
        input_allowed: Arc<AtomicBool>,
        injector: Arc<dyn InputInjector>,
        capture_stop: Arc<AtomicBool>,
        source: Arc<dyn VideoSource>,
    }
    impl Drop for HostTeardownGuard {
        fn drop(&mut self) {
            self.input_allowed.store(false, Ordering::SeqCst);
            self.injector.release_all();
            self.capture_stop.store(true, Ordering::SeqCst);
            self.source.stop();
        }
    }
    // Guard `source` and `injector` IMMEDIATELY upon creation so any early
    // error (including `Topology` send failure) or task abort ALWAYS stops OS
    // screen capture and releases held keys.
    let _teardown_guard = HostTeardownGuard {
        input_allowed: input_allowed.clone(),
        injector: injector.clone(),
        capture_stop: capture_stop.clone(),
        source: source.clone(),
    };

    let topology = source.topology();
    let active_monitor = Arc::new(Mutex::new(
        topology
            .iter()
            .find(|m| m.primary)
            .or_else(|| topology.first())
            .cloned(),
    ));
    let all_monitors = Arc::new(Mutex::new(topology.clone()));

    let clipboard_gate = Arc::new(ClipboardSyncGate::new(decision.clipboard_sync));
    let (kill_tx, mut kill_rx) = watch::channel::<Option<String>>(None);
    let (local_clip_tx, mut local_clip_rx) = mpsc::channel::<String>(32);
    let (cmd_tx, mut cmd_rx) = mpsc::channel::<HostLocalCommand>(16);

    let control = HostSessionControl {
        session_id,
        input_allowed: input_allowed.clone(),
        injector: injector.clone(),
        source: source.clone(),
        clipboard_gate: clipboard_gate.clone(),
        kill_tx: kill_tx.clone(),
        local_clip_tx,
        cmd_tx,
    };

    // Atomically publish `HostSessionControl` only if Host mode is still ON and
    // we STILL own the Host slot after `source_factory()` (which may take seconds on macOS SCK).
    if opts.host_stop.is_stopped()
        || !on_control_ready(control.clone())
        || !slot.owns(session_id, ActiveSlotKind::Host)
    {
        if let Ok(bye) = WireFrame::json(MsgType::Bye, &ByeMsg::new("host_stopped")) {
            let _ = sender.try_send_control(bye);
        }
        drop(sender);
        writer_guard.drain_and_abort(Duration::from_millis(250)).await;
        drop(_teardown_guard);
        drop(_power_guard);
        drop(_slot_guard);
        hooks.on_session_ended(session_id, "host_stopped");
        return Ok("host_stopped".to_string());
    }

    let topology_sent = match WireFrame::json(
        MsgType::Topology,
        &TopologyMsg {
            monitors: topology,
        },
    ) {
        Ok(wf) => sender.send_control(wf).await.is_ok(),
        Err(_) => false,
    };
    if !topology_sent {
        drop(sender);
        writer_guard.drain_and_abort(Duration::from_millis(250)).await;
        drop(_teardown_guard);
        drop(_power_guard);
        drop(_slot_guard);
        hooks.on_session_ended(session_id, "connection_lost");
        return Ok("connection_lost".to_string());
    }

    if opts.host_stop.is_stopped() || !slot.owns(session_id, ActiveSlotKind::Host) {
        if let Ok(bye) = WireFrame::json(MsgType::Bye, &ByeMsg::new("host_stopped")) {
            let _ = sender.try_send_control(bye);
        }
        drop(sender);
        writer_guard.drain_and_abort(Duration::from_millis(250)).await;
        drop(_teardown_guard);
        drop(_power_guard);
        drop(_slot_guard);
        hooks.on_session_ended(session_id, "host_stopped");
        return Ok("host_stopped".to_string());
    }

    hooks.on_session_active(
        session_id,
        &auth_peer.peer_hello.device_name,
        auth_peer.peer_hello.os,
        decision.mode,
        decision.clipboard_sync,
        auto_approved,
    );
    hooks.on_clipboard_sync_changed(session_id, decision.clipboard_sync);

    // Register injector for panic emergency release.
    let _panic_guard = super::register_emergency_injector(injector.clone());

    // Capture & encode loop on dedicated blocking thread so OS capture/encode
    // never starves the Tokio control loop.
    let cap_stop_clone = capture_stop.clone();
    let cap_source = source.clone();
    let cap_sender = sender.clone();
    let cap_kill_tx = kill_tx.clone();
    let cap_active_monitor = active_monitor.clone();
    let cap_all_monitors = all_monitors.clone();
    let cap_flow = Arc::new(Mutex::new(HostFlowController::default()));
    let cap_flow_loop = cap_flow.clone();
    let capture_task = tokio::task::spawn_blocking(move || {
        while !cap_stop_clone.load(Ordering::SeqCst) {
            // Host-side network gate BEFORE encode (§3.1).
            let bulk_q = cap_sender.bulk_queued();
            if !cap_flow_loop.lock().unwrap().should_encode(bulk_q / 4) {
                std::thread::sleep(Duration::from_millis(5));
                continue;
            }
            match cap_source.next_frame(Duration::from_millis(40)) {
                Ok(Some(frame)) => {
                    reconcile_active_monitor(
                        &cap_active_monitor,
                        &cap_all_monitors,
                        &frame.monitor_id,
                    );
                    let prepared = cap_flow_loop.lock().unwrap().prepare_outbound(
                        &frame.monitor_id,
                        frame.width,
                        frame.height,
                        frame.key,
                        &frame.sps,
                        &frame.pps,
                    );
                    let Ok((maybe_cfg, epoch, seq)) = prepared else {
                        continue;
                    };
                    if let Some(cfg) = maybe_cfg {
                        if let Ok(wf) = WireFrame::json(MsgType::StreamConfig, &cfg) {
                            match cap_sender.bulk.try_send(wf) {
                                Ok(()) => {}
                                Err(mpsc::error::TrySendError::Full(_)) => {
                                    cap_flow_loop.lock().unwrap().invalidate_config();
                                    cap_source.request_keyframe();
                                    continue;
                                }
                                Err(mpsc::error::TrySendError::Closed(_)) => break,
                            }
                        }
                    }
                    if let Ok(frags) =
                        fragment_video(epoch, seq, frame.key, frame.pts_us, &frame.avcc_data)
                    {
                        for frag in frags {
                            match cap_sender.bulk.try_send(frag) {
                                Ok(()) => {}
                                Err(mpsc::error::TrySendError::Full(_)) => {
                                    let next_br =
                                        cap_flow_loop.lock().unwrap().on_encoded_frame_dropped();
                                    cap_source.set_bitrate_kbps(next_br);
                                    cap_source.request_keyframe();
                                    break;
                                }
                                Err(mpsc::error::TrySendError::Closed(_)) => break,
                            }
                        }
                    }
                }
                Ok(None) => continue,
                Err(e) => {
                    if !cap_stop_clone.load(Ordering::SeqCst) {
                        let msg = e.to_string();
                        let reason = if msg.contains("screen_recording_denied") {
                            "screen_recording_denied"
                        } else if msg.contains("capture_unsupported_adapter") {
                            "capture_unsupported_adapter"
                        } else if msg.contains("requires_os_12_3") {
                            "requires_os_12_3"
                        } else {
                            "capture_failed"
                        };
                        log::warn!("remote host capture fatal error: {e} (reason={reason})");
                        let _ = cap_kill_tx.send(Some(reason.to_string()));
                    }
                    break;
                }
            }
        }
    });

    // Main Host control loop: inbound frames + local clipboard + cursor + heartbeat + topology hotplug + dead-man + kill.
    let mut hb_interval = tokio::time::interval(HEARTBEAT_INTERVAL);
    let mut deadman_check = tokio::time::interval(Duration::from_millis(250));
    let mut topology_check = tokio::time::interval(opts.topology_poll_interval.max(Duration::from_millis(10)));
    topology_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut cursor_check = tokio::time::interval(opts.cursor_poll_interval.max(Duration::from_millis(10)));
    cursor_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut cursor_state = CursorSendState::default();
    let mut last_peer_activity = Instant::now();
    let mut clip_reassembler = ClipboardReassembler::default();
    let current_mode = decision.mode;
    let end_reason: String = loop {
        if let Some(r) = kill_rx.borrow().clone() {
            break r;
        }
        if opts.host_stop.is_stopped() {
            break "host_stopped".to_string();
        }
        tokio::select! {
            _ = kill_rx.changed() => {
                if let Some(r) = kill_rx.borrow().clone() {
                    break r;
                }
            }
            _ = opts.host_stop.cancelled() => {
                break "host_stopped".to_string();
            }
            maybe_frame = frame_reader.read_frame(true) => {
                match maybe_frame {
                    Ok(frame) => {
                        last_peer_activity = Instant::now();
                        match frame.msg_type {
                            MsgType::Input if input_allowed.load(Ordering::SeqCst) => {
                                if let Ok(ev) = InputEvent::decode(&frame.payload) {
                                    let mon = active_monitor.lock().unwrap().clone();
                                    let all = all_monitors.lock().unwrap().clone();
                                    if let Some(m) = mon {
                                        injector.inject(ev, &m, &all);
                                    }
                                }
                            }
                            MsgType::ReleaseAll if input_allowed.load(Ordering::SeqCst) => {
                                injector.release_all();
                            }
                            MsgType::SelectMonitor => {
                                if let Ok(req) = frame.parse_json::<SelectMonitorMsg>() {
                                    if source.select_monitor(&req.id).is_ok() {
                                        let all = source.topology();
                                        let picked = all.iter().find(|m| m.id == req.id).cloned();
                                        *all_monitors.lock().unwrap() = all;
                                        if let Some(p) = picked {
                                            *active_monitor.lock().unwrap() = Some(p);
                                        }
                                        cap_flow.lock().unwrap().request_idr();
                                    }
                                }
                            }
                            MsgType::KeyframeReq
                                if frame.parse_json::<KeyframeReqMsg>().is_ok() =>
                            {
                                source.request_keyframe();
                                cap_flow.lock().unwrap().request_idr();
                            }
                            MsgType::StreamControl => {
                                if let Ok(sc) = frame.parse_json::<StreamControlMsg>() {
                                    source.set_paused(sc.paused);
                                }
                            }
                            MsgType::SetClipboardSync => {
                                if let Ok(req) = frame.parse_json::<SetClipboardSyncMsg>() {
                                    clipboard_gate.set_enabled(req.enabled);
                                    hooks.on_clipboard_sync_changed(session_id, req.enabled);
                                    if let Ok(wf) = WireFrame::json(
                                        MsgType::Consent,
                                        &ConsentMsg {
                                            state: ConsentState::Granted,
                                            mode: current_mode,
                                            clipboard_sync: req.enabled,
                                        },
                                    ) {
                                        let _ = sender.send_control(wf).await;
                                    }
                                }
                            }
                            MsgType::Clipboard if clipboard_gate.is_enabled() => {
                                if let Ok(frag) = ClipboardFragMsg::decode(&frame.payload) {
                                    if let Ok(Some((_seq, text))) = clip_reassembler.push(frag) {
                                        if clipboard_gate.accept_remote_copy(&text) {
                                            hooks.on_remote_clipboard_received(session_id, text);
                                        }
                                    }
                                }
                            }
                            MsgType::Heartbeat => {}
                            MsgType::Bye => {
                                let reason = frame
                                    .parse_json::<ByeMsg>()
                                    .map(|b| b.reason)
                                    .unwrap_or_else(|_| "viewer_disconnect".to_string());
                                break reason;
                            }
                            _ => {}
                        }
                    }
                    Err(_) => break "viewer_disconnect".to_string(),
                }
            }
            Some(cmd) = cmd_rx.recv() => {
                match cmd {
                    HostLocalCommand::SetClipboardSync(enabled) => {
                        clipboard_gate.set_enabled(enabled);
                        hooks.on_clipboard_sync_changed(session_id, enabled);
                        if let Ok(wf) = WireFrame::json(
                            MsgType::Consent,
                            &ConsentMsg {
                                state: ConsentState::Granted,
                                mode: current_mode,
                                clipboard_sync: enabled,
                            },
                        ) {
                            let _ = sender.send_control(wf).await;
                        }
                    }
                }
            }
            Some(local_text) = local_clip_rx.recv() => {
                match clipboard_gate.evaluate_local_copy(&local_text) {
                    OutboundClipDecision::Send { seq } => {
                        if let Ok(frags) = fragment_clipboard(seq, &local_text) {
                            for frag in frags {
                                if sender.send_bulk(frag).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    OutboundClipDecision::SkipTooLarge => {
                        hooks.on_clipboard_too_large(session_id, local_text.len());
                    }
                    _ => {}
                }
            }
            _ = cursor_check.tick() => {
                let mon = active_monitor.lock().unwrap().clone();
                if let Some(m) = mon {
                    if let Some(cur) = source.poll_cursor(&m) {
                        if let Some(prep) = cursor_state.prepare(cur) {
                            if sender.try_send_control(prep.frame).is_ok() {
                                cursor_state.commit(prep.state_key, prep.committed_shape_id);
                            }
                        }
                    }
                }
            }
            _ = hb_interval.tick() => {
                let hb = HeartbeatMsg {
                    ts_ms: now_ms(),
                    fps_x10: 300,
                    bitrate_kbps: 4000,
                    rtt_ms: 0,
                };
                if let Ok(wf) = WireFrame::json(MsgType::Heartbeat, &hb) {
                    if sender.send_control(wf).await.is_err() {
                        break "connection_lost".to_string();
                    }
                }
            }
            _ = deadman_check.tick() => {
                if last_peer_activity.elapsed() >= opts.heartbeat_deadman {
                    break "heartbeat_lost".to_string();
                }
            }
            _ = topology_check.tick() => {
                let latest = source.topology();
                if latest.is_empty() {
                    continue;
                }
                let changed = {
                    let mut all = all_monitors.lock().unwrap();
                    if *all != latest {
                        *all = latest.clone();
                        true
                    } else {
                        false
                    }
                };
                if changed {
                    let fallback_id = {
                        let mut active = active_monitor.lock().unwrap();
                        if let Some(cur) = active.as_ref() {
                            if let Some(updated) = latest.iter().find(|m| m.id == cur.id).cloned() {
                                *active = Some(updated);
                                None
                            } else {
                                // Selected monitor disappeared (§3.1 / AC-E2E5): switch to primary.
                                let primary = latest
                                    .iter()
                                    .find(|m| m.primary)
                                    .or_else(|| latest.first())
                                    .cloned();
                                let id = primary.as_ref().map(|m| m.id.clone());
                                *active = primary;
                                id
                            }
                        } else {
                            let primary = latest
                                .iter()
                                .find(|m| m.primary)
                                .or_else(|| latest.first())
                                .cloned();
                            *active = primary;
                            None
                        }
                    };
                    if let Some(id) = fallback_id {
                        let _ = source.select_monitor(&id);
                        source.request_keyframe();
                        cap_flow.lock().unwrap().request_idr();
                    }
                    if let Ok(wf) = WireFrame::json(
                        MsgType::Topology,
                        &TopologyMsg { monitors: latest },
                    ) {
                        if sender.send_control(wf).await.is_err() {
                            break "connection_lost".to_string();
                        }
                    }
                }
            }
        }
    };

    // Strict kill/teardown order (§3.2.5): gate off -> release_all -> stop capture -> Bye -> close.
    input_allowed.store(false, Ordering::SeqCst);
    injector.release_all();
    capture_stop.store(true, Ordering::SeqCst);
    source.stop();
    hooks.on_clipboard_sync_changed(session_id, false);
    if let Ok(bye) = WireFrame::json(MsgType::Bye, &ByeMsg::new(&end_reason)) {
        let _ = sender.try_send_control(bye);
    }
    drop(sender);
    writer_guard.drain_and_abort(Duration::from_millis(250)).await;
    let _ = timeout(Duration::from_millis(300), capture_task).await;
    drop(_teardown_guard);
    drop(_power_guard);
    drop(_slot_guard);
    hooks.on_session_ended(session_id, &end_reason);
    Ok(end_reason)
}

/// Viewer-side callbacks to decouple pure protocol session from Tauri Channels/events.
pub trait ViewerSessionHooks: Send + Sync {
    /// Whether the IPC sink is already attached when the session loop starts.
    /// Tauri overrides this to `false` until `remote_subscribe` attaches the
    /// viewer window's `Channel` so detached delta drops never desync flow control.
    fn starts_ipc_subscribed(&self) -> bool {
        true
    }
    /// Invoked synchronously after authentication completes and BEFORE the
    /// Viewer event loop task is spawned so hooks hold the real `session_id`,
    /// `peer_name`, `peer_os`, and `local_clip_tx` prior to any `on_consent`
    /// or `on_ended` callback.
    fn on_authenticated(
        &self,
        _session_id: Uuid,
        _peer_name: &str,
        _peer_os: super::protocol::PeerOs,
        _local_clip_tx: mpsc::Sender<String>,
    ) {
    }
    fn on_ipc_raw(&self, bytes: Vec<u8>);
    fn on_consent(&self, consent: ConsentMsg) {
        let _ = consent;
    }
    fn on_topology(&self, monitors: Vec<MonitorInfo>) {
        let _ = monitors;
    }
    fn on_cursor(&self, cursor: CursorMsg) {
        let _ = cursor;
    }
    fn on_remote_clipboard_received(&self, text: String) {
        let _ = text;
    }
    fn on_clipboard_too_large(&self, bytes: usize) {
        let _ = bytes;
    }
    fn on_clipboard_sync_changed(&self, enabled: bool) {
        let _ = enabled;
    }
    fn on_ended(&self, reason: &str) {
        let _ = reason;
    }
}

#[derive(Clone)]
pub struct ViewerSessionControl {
    pub session_id: Uuid,
    pub peer_name: String,
    pub peer_os: super::protocol::PeerOs,
    sender: TwoLaneSender,
    flow: Arc<Mutex<ViewerFlowController>>,
    clipboard_gate: Arc<ClipboardSyncGate>,
    kill_tx: watch::Sender<Option<String>>,
    local_clip_tx: mpsc::Sender<String>,
    hooks: Arc<dyn ViewerSessionHooks>,
}

impl ViewerSessionControl {
    pub fn send_input(&self, ev: InputEvent) {
        let _ = self
            .sender
            .try_send_control(WireFrame::new(MsgType::Input, ev.encode()));
    }

    pub fn send_release_all(&self) {
        let _ = self
            .sender
            .try_send_control(WireFrame::new(MsgType::ReleaseAll, Vec::new()));
    }

    pub fn select_monitor(&self, monitor_id: String) {
        if let Ok(wf) = WireFrame::json(MsgType::SelectMonitor, &SelectMonitorMsg { id: monitor_id }) {
            let _ = self.sender.try_send_control(wf);
        }
    }

    /// Live clipboard toggle (§3.2.3): disabling immediately detaches local gate
    /// without waiting for host round-trip.
    pub fn set_clipboard_sync(&self, enabled: bool) {
        if !enabled {
            self.clipboard_gate.set_enabled(false);
            self.hooks.on_clipboard_sync_changed(false);
        }
        if let Ok(wf) = WireFrame::json(
            MsgType::SetClipboardSync,
            &SetClipboardSyncMsg { enabled },
        ) {
            let _ = self.sender.try_send_control(wf);
        }
    }

    pub fn ack_frame(&self, seq: u32) {
        self.flow.lock().unwrap().on_ack(seq);
    }

    /// Notify flow control that the viewer IPC `Channel` is attached and
    /// ready to receive live frames, emitting a single `KeyframeReq` if any
    /// detached delta frame was discarded after the cached keyframe.
    pub fn attach_ipc_channel(&self) {
        let req_epoch = self.flow.lock().unwrap().on_ipc_attached();
        if let Some(epoch) = req_epoch {
            if let Ok(wf) = WireFrame::json(
                MsgType::KeyframeReq,
                &KeyframeReqMsg {
                    config_epoch: epoch,
                },
            ) {
                let _ = self.sender.try_send_control(wf);
            }
        }
    }

    pub fn set_paused(&self, paused: bool) {
        self.flow.lock().unwrap().set_paused(paused);
        if let Ok(wf) = WireFrame::json(MsgType::StreamControl, &StreamControlMsg { paused }) {
            let _ = self.sender.try_send_control(wf);
        }
    }

    pub fn request_keyframe_epoch(&self, epoch: u32) {
        if self.flow.lock().unwrap().request_keyframe_for_epoch(epoch) {
            if let Ok(wf) =
                WireFrame::json(MsgType::KeyframeReq, &KeyframeReqMsg { config_epoch: epoch })
            {
                let _ = self.sender.try_send_control(wf);
            }
        }
    }

    pub fn local_clipboard_sender(&self) -> mpsc::Sender<String> {
        self.local_clip_tx.clone()
    }

    #[cfg(test)]
    pub(crate) fn new_for_test(session_id: Uuid) -> Self {
        struct DummyViewerHooks;
        impl ViewerSessionHooks for DummyViewerHooks {
            fn on_ipc_raw(&self, _bytes: Vec<u8>) {}
        }
        let (control, _) = mpsc::channel(1);
        let (bulk, _) = mpsc::channel(1);
        let (kill_tx, _) = watch::channel(None);
        let (local_clip_tx, _) = mpsc::channel(1);
        Self {
            session_id,
            peer_name: "Test Host".to_string(),
            peer_os: super::protocol::PeerOs::Macos,
            sender: TwoLaneSender { control, bulk },
            flow: Arc::new(Mutex::new(ViewerFlowController::new(false))),
            clipboard_gate: Arc::new(ClipboardSyncGate::new(false)),
            kill_tx,
            local_clip_tx,
            hooks: Arc::new(DummyViewerHooks),
        }
    }

    pub fn disconnect(&self, reason: &str) {
        self.send_release_all();
        if let Ok(bye) = WireFrame::json(MsgType::Bye, &ByeMsg::new(reason)) {
            let _ = self.sender.try_send_control(bye);
        }
        let _ = self.kill_tx.send(Some(reason.to_string()));
    }
}

pub struct ViewerConnectOptions {
    pub session_id: Option<Uuid>,
    pub addr: SocketAddr,
    pub device_name: String,
    pub pin: Option<String>,
    pub remember_device: bool,
    pub heartbeat_deadman: Duration,
}

/// Connect Viewer to Host over TLS 1.3 RPK, authenticate via `TokenAuth` or
/// `SPAKE2`, and spawn the Viewer session loop.
pub async fn connect_viewer(
    opts: ViewerConnectOptions,
    connector: TlsConnector,
    slot: Arc<ActiveSessionSlot>,
    trusted: Arc<Mutex<TrustedStore>>,
    hooks: Arc<dyn ViewerSessionHooks>,
) -> Result<(ViewerSessionControl, tokio::task::JoinHandle<String>), ViewerAuthError> {
    let session_id = opts.session_id.unwrap_or_else(Uuid::new_v4);
    if !slot.try_claim(session_id, ActiveSlotKind::Viewer) {
        return Err(ViewerAuthError::Busy);
    }
    // Moved into the spawned viewer loop once connected so EVERY exit path —
    // early error, normal disconnect, task abort, or panic — releases the slot.
    let slot_guard = SlotGuard {
        slot: slot.clone(),
        id: session_id,
    };

    let tcp = match timeout(Duration::from_secs(10), TcpStream::connect(opts.addr)).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => return Err(ViewerAuthError::Protocol(e.to_string())),
        Err(_) => return Err(ViewerAuthError::Timeout),
    };
    tune_tcp_socket(&tcp);

    let mut tls = match timeout(
        Duration::from_secs(10),
        connector.connect(server_name(), tcp),
    )
    .await
    {
        Ok(Ok(t)) => t,
        Ok(Err(e)) => return Err(ViewerAuthError::Protocol(e.to_string())),
        Err(_) => return Err(ViewerAuthError::Timeout),
    };

    let exporter = export_channel_binding(tls.get_ref().1)
        .map_err(|e| ViewerAuthError::Protocol(e.to_string()))?;

    let store_snapshot = trusted.lock().unwrap().clone();
    let self_id = store_snapshot.self_device_id();
    let viewer_hello = HelloMsg::new(self_id, &opts.device_name, opts.remember_device);

    let auth_peer = match viewer_authenticate(
        &mut tls,
        &exporter,
        &viewer_hello,
        &store_snapshot,
        opts.pin.as_deref(),
    )
    .await
    {
        Ok(p) => p,
        Err(err) => {
            if let ViewerAuthError::PinRequired { host_id } = err {
                // Remove any stale local trust record so next attempt prompts for PIN.
                let _ = trusted.lock().unwrap().remove_peer(host_id);
            }
            return Err(err);
        }
    };

    let (reader, writer) = tokio::io::split(tls);
    let mut frame_reader = FrameReader::new(reader);
    let (sender, writer_task) = spawn_two_lane_writer(writer);
    let flow = Arc::new(Mutex::new(ViewerFlowController::new(
        hooks.starts_ipc_subscribed(),
    )));
    let clipboard_gate = Arc::new(ClipboardSyncGate::new(false));
    let (kill_tx, mut kill_rx) = watch::channel::<Option<String>>(None);
    let (local_clip_tx, mut local_clip_rx) = mpsc::channel::<String>(32);

    let control = ViewerSessionControl {
        session_id,
        peer_name: sanitize_device_name(&auth_peer.peer_hello.device_name),
        peer_os: auth_peer.peer_hello.os,
        sender: sender.clone(),
        flow: flow.clone(),
        clipboard_gate: clipboard_gate.clone(),
        kill_tx,
        local_clip_tx: local_clip_tx.clone(),
        hooks: hooks.clone(),
    };
    hooks.on_authenticated(
        session_id,
        &control.peer_name,
        control.peer_os,
        local_clip_tx,
    );

    let allow_pair_enroll = auth_peer.method == AuthMethod::PinPake && opts.remember_device;
    let host_device_id = auth_peer.peer_hello.device_id;
    let deadman = opts.heartbeat_deadman;
    let task = tokio::spawn(async move {
        let _slot_guard = slot_guard;
        let mut writer_guard = WriterAbortGuard(Some(writer_task));
        let mut enrolled_once = false;
        let mut video_reassembler = VideoReassembler::default();
        let mut clip_reassembler = ClipboardReassembler::default();
        let mut hb_interval = tokio::time::interval(HEARTBEAT_INTERVAL);
        let mut deadman_check = tokio::time::interval(Duration::from_millis(250));
        let mut last_peer_activity = Instant::now();

        let reason: String = loop {
            if let Some(r) = kill_rx.borrow().clone() {
                break r;
            }
            tokio::select! {
                _ = kill_rx.changed() => {
                    if let Some(r) = kill_rx.borrow().clone() {
                        break r;
                    }
                }
                maybe_frame = frame_reader.read_frame(true) => {
                    match maybe_frame {
                        Ok(frame) => {
                            last_peer_activity = Instant::now();
                            match frame.msg_type {
                                MsgType::Consent => {
                                    if let Ok(c) = frame.parse_json::<ConsentMsg>() {
                                        if c.state == ConsentState::Denied {
                                            hooks.on_consent(c);
                                            break "denied".to_string();
                                        }
                                        if c.state == ConsentState::Granted {
                                            clipboard_gate.set_enabled(c.clipboard_sync);
                                            hooks.on_clipboard_sync_changed(c.clipboard_sync);
                                        }
                                        hooks.on_consent(c);
                                    }
                                }
                                // Guard A4-1: accept PairEnroll at most once post-Confirmed
                                // in a PIN session with remember_device=true.
                                MsgType::PairEnroll if allow_pair_enroll && !enrolled_once => {
                                    if let Ok(pe) = frame.parse_json::<PairEnrollMsg>() {
                                        if pe.device_id == host_device_id {
                                            enrolled_once = true;
                                            let _ = trusted.lock().unwrap().upsert_peer(
                                                pe.device_id,
                                                &pe.device_name,
                                                &pe.pair_token,
                                            );
                                        }
                                    }
                                }
                                MsgType::Topology => {
                                    if let Ok(top) = frame.parse_json::<TopologyMsg>() {
                                        hooks.on_topology(top.monitors);
                                    }
                                }
                                MsgType::StreamConfig => {
                                    if let Ok(cfg) = frame.parse_json::<StreamConfigMsg>() {
                                        video_reassembler.clear();
                                        if let Ok(ipc) = flow.lock().unwrap().on_stream_config(&cfg) {
                                            hooks.on_ipc_raw(ipc);
                                        }
                                    }
                                }
                                MsgType::VideoFrag => {
                                    if let Ok(frag) = VideoFragMsg::decode(&frame.payload) {
                                        if let Ok(Some(au)) = video_reassembler.push(frag) {
                                            let dec = flow.lock().unwrap().on_video_frame(&au);
                                            match dec {
                                                ViewerFrameDecision::Forward(ipc) => {
                                                    hooks.on_ipc_raw(ipc);
                                                }
                                                ViewerFrameDecision::Drop {
                                                    request_keyframe_epoch: Some(ep),
                                                } => {
                                                    if let Ok(wf) = WireFrame::json(
                                                        MsgType::KeyframeReq,
                                                        &KeyframeReqMsg { config_epoch: ep },
                                                    ) {
                                                        let _ = sender.send_control(wf).await;
                                                    }
                                                }
                                                ViewerFrameDecision::Drop {
                                                    request_keyframe_epoch: None,
                                                } => {}
                                            }
                                        }
                                    }
                                }
                                MsgType::Cursor => {
                                    if let Ok(cur) = CursorMsg::decode_wire(&frame.payload) {
                                        hooks.on_cursor(cur);
                                    }
                                }
                                MsgType::Clipboard if clipboard_gate.is_enabled() => {
                                    if let Ok(frag) = ClipboardFragMsg::decode(&frame.payload) {
                                        if let Ok(Some((_seq, text))) = clip_reassembler.push(frag) {
                                            if clipboard_gate.accept_remote_copy(&text) {
                                                hooks.on_remote_clipboard_received(text);
                                            }
                                        }
                                    }
                                }
                                MsgType::Heartbeat => {}
                                MsgType::Bye => {
                                    let r = frame
                                        .parse_json::<ByeMsg>()
                                        .map(|b| b.reason)
                                        .unwrap_or_else(|_| "host_disconnect".to_string());
                                    break r;
                                }
                                _ => {}
                            }
                        }
                        Err(_) => break "host_disconnect".to_string(),
                    }
                }
                Some(local_text) = local_clip_rx.recv() => {
                    match clipboard_gate.evaluate_local_copy(&local_text) {
                        OutboundClipDecision::Send { seq } => {
                            if let Ok(frags) = fragment_clipboard(seq, &local_text) {
                                for frag in frags {
                                    if sender.send_bulk(frag).await.is_err() {
                                        break;
                                    }
                                }
                            }
                        }
                        OutboundClipDecision::SkipTooLarge => {
                            hooks.on_clipboard_too_large(local_text.len());
                        }
                        _ => {}
                    }
                }
                _ = hb_interval.tick() => {
                    let hb = HeartbeatMsg {
                        ts_ms: now_ms(),
                        fps_x10: 0,
                        bitrate_kbps: 0,
                        rtt_ms: 0,
                    };
                    if let Ok(wf) = WireFrame::json(MsgType::Heartbeat, &hb) {
                        if sender.send_control(wf).await.is_err() {
                            break "connection_lost".to_string();
                        }
                    }
                }
                _ = deadman_check.tick() => {
                    if last_peer_activity.elapsed() >= deadman {
                        break "heartbeat_lost".to_string();
                    }
                }
            }
        };

        hooks.on_clipboard_sync_changed(false);
        drop(sender);
        writer_guard.drain_and_abort(Duration::from_millis(250)).await;
        drop(_slot_guard);
        hooks.on_ended(&reason);
        reason
    });

    Ok((control, task))
}

/// Bind TCP listener on `preferred_port`, falling back to ephemeral port 0 if busy.
pub async fn bind_host_tcp(preferred_port: u16) -> io::Result<(TcpListener, u16)> {
    match TcpListener::bind(("0.0.0.0", preferred_port)).await {
        Ok(l) => {
            let port = l.local_addr()?.port();
            Ok((l, port))
        }
        Err(e) => {
            log::warn!(
                "remote host tcp bind on preferred port {preferred_port} failed ({e}); falling back to ephemeral port"
            );
            let l = TcpListener::bind(("0.0.0.0", 0)).await?;
            let port = l.local_addr()?.port();
            Ok((l, port))
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::backend::{FakeSource, RecordingInjector};
    use crate::remote::flow::{IPC_KIND_FRAME, IPC_KIND_STREAM_CONFIG};
    use crate::remote::tls::{build_client_connector, build_server_acceptor};
    use crate::remote::trusted::TRUSTED_FILE_NAME;

    struct TestHostHooks {
        decision: Mutex<ConsentDecision>,
        received_clips: Mutex<Vec<String>>,
        consent_prompts: Mutex<usize>,
        active_auto_approved: Mutex<Option<bool>>,
        active_mode: Mutex<Option<ControlMode>>,
        can_inject: AtomicBool,
    }

    impl TestHostHooks {
        fn new(decision: ConsentDecision) -> Arc<Self> {
            Arc::new(Self {
                decision: Mutex::new(decision),
                received_clips: Mutex::new(Vec::new()),
                consent_prompts: Mutex::new(0),
                active_auto_approved: Mutex::new(None),
                active_mode: Mutex::new(None),
                can_inject: AtomicBool::new(true),
            })
        }
    }

    impl HostSessionHooks for TestHostHooks {
        fn request_consent(&self, _req: ConsentRequest) -> oneshot::Receiver<ConsentDecision> {
            *self.consent_prompts.lock().unwrap() += 1;
            let (tx, rx) = oneshot::channel();
            let _ = tx.send(self.decision.lock().unwrap().clone());
            rx
        }

        fn can_inject_control(&self) -> bool {
            self.can_inject.load(Ordering::SeqCst)
        }

        fn on_session_active(
            &self,
            _session_id: Uuid,
            _peer_name: &str,
            _peer_os: super::super::protocol::PeerOs,
            mode: ControlMode,
            _clipboard_sync: bool,
            auto_approved: bool,
        ) {
            *self.active_auto_approved.lock().unwrap() = Some(auto_approved);
            *self.active_mode.lock().unwrap() = Some(mode);
        }

        fn on_remote_clipboard_received(&self, _session_id: Uuid, text: String) {
            self.received_clips.lock().unwrap().push(text);
        }
    }

    struct TestViewerHooks {
        ipc_tx: mpsc::UnboundedSender<Vec<u8>>,
        received_clips: Mutex<Vec<String>>,
        topologies: Mutex<Vec<Vec<MonitorInfo>>>,
        consents: Mutex<Vec<ConsentMsg>>,
    }

    impl TestViewerHooks {
        fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<Vec<u8>>) {
            let (tx, rx) = mpsc::unbounded_channel();
            (
                Arc::new(Self {
                    ipc_tx: tx,
                    received_clips: Mutex::new(Vec::new()),
                    topologies: Mutex::new(Vec::new()),
                    consents: Mutex::new(Vec::new()),
                }),
                rx,
            )
        }
    }

    impl ViewerSessionHooks for TestViewerHooks {
        fn on_ipc_raw(&self, bytes: Vec<u8>) {
            let _ = self.ipc_tx.send(bytes);
        }
        fn on_consent(&self, consent: ConsentMsg) {
            self.consents.lock().unwrap().push(consent);
        }
        fn on_topology(&self, monitors: Vec<MonitorInfo>) {
            self.topologies.lock().unwrap().push(monitors);
        }
        fn on_remote_clipboard_received(&self, text: String) {
            self.received_clips.lock().unwrap().push(text);
        }
    }

    fn temp_store(label: &str) -> Arc<Mutex<TrustedStore>> {
        let p = std::env::temp_dir()
            .join(format!("sayknow-int-{label}-{}", Uuid::new_v4()))
            .join(TRUSTED_FILE_NAME);
        Arc::new(Mutex::new(TrustedStore::load_or_create(p)))
    }

    /// §8 Integration Scenarios 1, 2, and 3 over real 127.0.0.1 TLS 1.3 RPK:
    /// 1) Initial PIN pairing + PairEnroll -> Consent{control, clip=true} ->
    ///    Topology -> StreamConfig -> 100 frames with acks -> SelectMonitor (GOP=300,
    ///    new-epoch keyframe <= 200ms) -> Input -> Clipboard both ways -> live
    ///    SetClipboardSync{false} (zero further 0x30) -> concurrent 2nd viewer F2
    ///    Bye{busy} without spending PIN -> kill -> release_all asserted.
    /// 2) Trusted reconnect with autoApproveTrusted=true (no PIN, no consent prompt)
    ///    -> revoke on host -> next connect gets PinRequired.
    #[tokio::test]
    async fn full_tls13_integration_pin_enroll_busy_trusted_reconnect_and_revoke() {
        let host_store = temp_store("host");
        let viewer_store = temp_store("viewer");
        let viewer2_store = temp_store("viewer2");
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let viewer_slot = Arc::new(ActiveSessionSlot::default());
        let viewer2_slot = Arc::new(ActiveSessionSlot::default());
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin1 = pin_state.lock().unwrap().pin_str().to_string();

        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let injector = RecordingInjector::new(false);
        let inj_clone = injector.clone();
        let host_hooks = TestHostHooks::new(ConsentDecision {
            granted: true,
            mode: ControlMode::Control,
            clipboard_sync: true,
            remember_device: true,
        });
        let host_ctrl_slot: Arc<Mutex<Option<HostSessionControl>>> = Arc::new(Mutex::new(None));
        let host_ctrl_set = host_ctrl_slot.clone();

        // Spawn Host accept loop handling multiple sequential/concurrent TCP peers.
        let hs_gate = Arc::new(Semaphore::new(1));
        let opts_shared = Arc::new(Mutex::new(HostSessionOptions {
            device_name: "Host Mac".into(),
            clipboard_sync: true,
            auto_approve_trusted: false,
            trusted_auto_mode: ControlMode::Control,
            heartbeat_deadman: Duration::from_secs(3),
            ..Default::default()
        }));
        let opts_srv = opts_shared.clone();
        let hs_slot_srv = host_slot.clone();
        let hs_store_srv = host_store.clone();
        let hs_pin_srv = pin_state.clone();
        let hs_hooks_srv = host_hooks.clone();
        let accept_task = tokio::spawn(async move {
            loop {
                let Ok((tcp, _)) = listener.accept().await else {
                    break;
                };
                let acceptor = acceptor.clone();
                let hs_gate = hs_gate.clone();
                let slot = hs_slot_srv.clone();
                let store = hs_store_srv.clone();
                let pin_st = hs_pin_srv.clone();
                let opts = opts_srv.lock().unwrap().clone();
                let inj = inj_clone.clone();
                let hooks = hs_hooks_srv.clone();
                let ctrl_set = host_ctrl_set.clone();
                tokio::spawn(async move {
                    let _ = handle_host_connection(
                        tcp,
                        acceptor,
                        hs_gate,
                        slot,
                        store,
                        pin_st,
                        opts,
                        Arc::new(|| Arc::new(FakeSource::new(300, Duration::from_millis(2)))),
                        Arc::new(move || inj.clone()),
                        hooks,
                        Arc::new(move |c| {
                            *ctrl_set.lock().unwrap() = Some(c);
                            true
                        }),
                    )
                    .await;
                });
            }
        });

        // === Scenario 1: Initial PIN pairing + PairEnroll ===
        let (v_hooks, mut ipc_rx) = TestViewerHooks::new();
        let (v_ctrl, v_task) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "Viewer Mac".into(),
                pin: Some(pin1),
                remember_device: true,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector.clone(),
            viewer_slot.clone(),
            viewer_store.clone(),
            v_hooks.clone(),
        )
        .await
        .expect("Scenario 1 viewer connect");

        // Receive StreamConfig + 100 frames with acks.
        let mut got_config = false;
        let mut frames_received = 0u32;
        let deadline = Instant::now() + Duration::from_secs(5);
        while frames_received < 100 && Instant::now() < deadline {
            if let Ok(Some(pkt)) = timeout(Duration::from_millis(200), ipc_rx.recv()).await {
                match pkt[0] {
                    IPC_KIND_STREAM_CONFIG => got_config = true,
                    IPC_KIND_FRAME => {
                        let seq = u32::from_be_bytes([pkt[1], pkt[2], pkt[3], pkt[4]]);
                        v_ctrl.ack_frame(seq);
                        frames_received += 1;
                    }
                    _ => {}
                }
            }
        }
        assert!(got_config, "StreamConfig must arrive before frames");
        assert!(frames_received >= 100, "received {frames_received} frames");

        // SelectMonitor("disp-2") with GOP=300: new-epoch keyframe MUST arrive <= 200ms!
        let switch_t0 = Instant::now();
        v_ctrl.select_monitor("disp-2".into());
        let mut switched_key_epoch2 = false;
        while switch_t0.elapsed() < Duration::from_millis(400) {
            if let Ok(Some(pkt)) = timeout(Duration::from_millis(50), ipc_rx.recv()).await {
                if pkt[0] == IPC_KIND_FRAME {
                    let seq = u32::from_be_bytes([pkt[1], pkt[2], pkt[3], pkt[4]]);
                    let epoch = u32::from_be_bytes([pkt[5], pkt[6], pkt[7], pkt[8]]);
                    let key = pkt[9] != 0;
                    v_ctrl.ack_frame(seq);
                    if epoch >= 2 && key {
                        assert!(
                            switch_t0.elapsed() <= Duration::from_millis(200),
                            "monitor switch IDR took {:?}",
                            switch_t0.elapsed()
                        );
                        switched_key_epoch2 = true;
                        break;
                    }
                }
            }
        }
        assert!(switched_key_epoch2, "new-epoch IDR on monitor switch");

        // Send Input (hold KeyA) and verify RecordingInjector receives it.
        v_ctrl.send_input(InputEvent::Key {
            hid: 4,
            down: true,
            modifiers: 0,
        });
        let input_deadline = Instant::now() + Duration::from_secs(2);
        while injector.held_count() != 1 && Instant::now() < input_deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(injector.held_count(), 1);

        // Clipboard sync both ways.
        v_ctrl
            .local_clipboard_sender()
            .send("viewer-to-host-clip".into())
            .await
            .unwrap();
        let host_ctrl = host_ctrl_slot.lock().unwrap().clone().expect("host ctrl");
        host_ctrl
            .local_clipboard_sender()
            .send("host-to-viewer-clip".into())
            .await
            .unwrap();
        let clip_deadline = Instant::now() + Duration::from_secs(2);
        while (host_hooks.received_clips.lock().unwrap().is_empty()
            || v_hooks.received_clips.lock().unwrap().is_empty())
            && Instant::now() < clip_deadline
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            *host_hooks.received_clips.lock().unwrap(),
            vec!["viewer-to-host-clip".to_string()]
        );
        assert_eq!(
            *v_hooks.received_clips.lock().unwrap(),
            vec!["host-to-viewer-clip".to_string()]
        );

        // Live SetClipboardSync{false}: zero further 0x30 in either direction.
        v_ctrl.set_clipboard_sync(false);
        tokio::time::sleep(Duration::from_millis(60)).await;
        v_ctrl
            .local_clipboard_sender()
            .send("blocked-v2h".into())
            .await
            .unwrap();
        host_ctrl
            .local_clipboard_sender()
            .send("blocked-h2v".into())
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(host_hooks.received_clips.lock().unwrap().len(), 1);
        assert_eq!(v_hooks.received_clips.lock().unwrap().len(), 1);

        // === Scenario 3: Concurrent 2nd viewer gets F2 pre-auth Bye{busy} ===
        let pin_before_busy = pin_state.lock().unwrap().pin_str().to_string();
        let (v2_hooks, _) = TestViewerHooks::new();
        let v2_res = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "Second Viewer".into(),
                pin: Some("000000".into()),
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector.clone(),
            viewer2_slot.clone(),
            viewer2_store.clone(),
            v2_hooks,
        )
        .await;
        assert!(
            matches!(v2_res, Err(ViewerAuthError::Busy)),
            "2nd concurrent viewer must get F2 Bye{{busy}}"
        );
        // Host PIN untouched & active session undisturbed.
        assert_eq!(pin_state.lock().unwrap().pin_str(), pin_before_busy);
        assert!(host_slot.is_busy());

        // Host kill -> release_all asserted, 0 keys held, viewer ends cleanly.
        host_ctrl.kill("host_kill");
        let end_r = timeout(Duration::from_secs(2), v_task).await.unwrap().unwrap();
        assert_eq!(end_r, "host_kill");
        assert_eq!(injector.held_count(), 0);
        assert!(injector.release_call_count() >= 1);
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert!(!host_slot.is_busy());

        // Verify PairEnroll persisted trust on BOTH host and viewer!
        let host_id = host_store.lock().unwrap().self_device_id();
        let viewer_id = viewer_store.lock().unwrap().self_device_id();
        assert!(host_store.lock().unwrap().is_trusted(viewer_id));
        assert!(viewer_store.lock().unwrap().is_trusted(host_id));

        // === Scenario 2: Trusted reconnect with autoApproveTrusted=true (no PIN) ===
        opts_shared.lock().unwrap().auto_approve_trusted = true;
        let prompts_before = *host_hooks.consent_prompts.lock().unwrap();
        let (v_hooks2, mut ipc_rx2) = TestViewerHooks::new();
        let (v_ctrl2, v_task2) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "Viewer Mac".into(),
                pin: None,
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector.clone(),
            viewer_slot.clone(),
            viewer_store.clone(),
            v_hooks2,
        )
        .await
        .expect("Scenario 2 trusted reconnect without PIN");

        // Wait for first frame; consent_prompts must NOT have incremented!
        let mut got_frame2 = false;
        let t2 = Instant::now();
        while t2.elapsed() < Duration::from_secs(2) {
            if let Ok(Some(pkt)) = timeout(Duration::from_millis(100), ipc_rx2.recv()).await {
                if pkt[0] == IPC_KIND_FRAME {
                    got_frame2 = true;
                    break;
                }
            }
        }
        assert!(got_frame2);
        assert_eq!(*host_hooks.consent_prompts.lock().unwrap(), prompts_before);
        assert_eq!(*host_hooks.active_auto_approved.lock().unwrap(), Some(true));

        v_ctrl2.disconnect("viewer_disconnect");
        let _ = timeout(Duration::from_secs(2), v_task2).await;
        tokio::time::sleep(Duration::from_millis(60)).await;

        // Revoke peer on host -> next connect gets PinRequired and clears stale viewer entry.
        assert!(host_store.lock().unwrap().remove_peer(viewer_id).unwrap());
        let (v_hooks3, _) = TestViewerHooks::new();
        let v3_res = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "Viewer Mac".into(),
                pin: None,
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector,
            viewer_slot,
            viewer_store.clone(),
            v_hooks3,
        )
        .await;
        assert!(matches!(v3_res, Err(ViewerAuthError::PinRequired { .. })));
        assert!(
            !viewer_store.lock().unwrap().is_trusted(host_id),
            "stale viewer trust entry must be purged on PinRequired"
        );

        accept_task.abort();
        let _ = std::fs::remove_dir_all(host_store.lock().unwrap().path().parent().unwrap());
        let _ = std::fs::remove_dir_all(viewer_store.lock().unwrap().path().parent().unwrap());
        let _ = std::fs::remove_dir_all(viewer2_store.lock().unwrap().path().parent().unwrap());
    }

    #[tokio::test]
    async fn denied_consent_never_enrolls_pair_token_and_view_only_drops_input() {
        let host_store = temp_store("deny-h");
        let viewer_store = temp_store("deny-v");
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let viewer_slot = Arc::new(ActiveSessionSlot::default());
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin = pin_state.lock().unwrap().pin_str().to_string();

        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        // Deny consent -> Guard A4-1: PairEnroll MUST NOT be emitted!
        let deny_hooks = TestHostHooks::new(ConsentDecision {
            granted: false,
            mode: ControlMode::View,
            clipboard_sync: false,
            remember_device: true,
        });
        let hs_gate = Arc::new(Semaphore::new(1));
        let srv_slot = host_slot.clone();
        let srv_store = host_store.clone();
        let srv_pin = pin_state.clone();
        let srv_acc = acceptor.clone();
        let h_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            handle_host_connection(
                tcp,
                srv_acc,
                hs_gate,
                srv_slot,
                srv_store,
                srv_pin,
                HostSessionOptions::default(),
                Arc::new(|| Arc::new(FakeSource::new(60, Duration::from_millis(5)))),
                Arc::new(|| RecordingInjector::new(false)),
                deny_hooks,
                Arc::new(|_| true),
            )
            .await
            .unwrap()
        });

        let (v_hooks, _) = TestViewerHooks::new();
        let (_v_ctrl, v_task) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "Denied Viewer".into(),
                pin: Some(pin),
                remember_device: true,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector.clone(),
            viewer_slot.clone(),
            viewer_store.clone(),
            v_hooks,
        )
        .await
        .unwrap();

        assert_eq!(h_task.await.unwrap(), "denied");
        assert_eq!(v_task.await.unwrap(), "denied");
        assert!(host_store.lock().unwrap().list_summaries().is_empty());
        assert!(viewer_store.lock().unwrap().list_summaries().is_empty());

        // View-only mode drops all input events (fresh PIN state to stay outside the 2s rate-limit window).
        let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let pin_state2 = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin2 = pin_state2.lock().unwrap().pin_str().to_string();
        let inj = RecordingInjector::new(false);
        let inj_srv = inj.clone();
        let view_hooks = TestHostHooks::new(ConsentDecision {
            granted: true,
            mode: ControlMode::View,
            clipboard_sync: false,
            remember_device: false,
        });
        let h_task2 = tokio::spawn(async move {
            let (tcp, _) = listener2.accept().await.unwrap();
            handle_host_connection(
                tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                host_slot,
                host_store.clone(),
                pin_state2,
                HostSessionOptions::default(),
                Arc::new(|| Arc::new(FakeSource::new(60, Duration::from_millis(5)))),
                Arc::new(move || inj_srv.clone()),
                view_hooks,
                Arc::new(|_| true),
            )
            .await
            .unwrap()
        });

        let (v_hooks2, _) = TestViewerHooks::new();
        let (v_ctrl2, v_task2) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr: addr2,
                device_name: "ViewOnly Viewer".into(),
                pin: Some(pin2),
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector,
            viewer_slot,
            viewer_store.clone(),
            v_hooks2,
        )
        .await
        .unwrap();

        tokio::time::sleep(Duration::from_millis(40)).await;
        v_ctrl2.send_input(InputEvent::Key {
            hid: 4,
            down: true,
            modifiers: 0,
        });
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(inj.held_count(), 0, "view-only must drop all input");
        v_ctrl2.disconnect("viewer_disconnect");
        let _ = h_task2.await;
        let _ = v_task2.await;

        let _ = std::fs::remove_dir_all(viewer_store.lock().unwrap().path().parent().unwrap());
    }

    #[tokio::test]
    async fn heartbeat_deadman_releases_all_keys() {
        let host_store = temp_store("hb-h");
        let viewer_store = temp_store("hb-v");
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin = pin_state.lock().unwrap().pin_str().to_string();

        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let inj = RecordingInjector::new(false);
        let inj_srv = inj.clone();
        let hooks = TestHostHooks::new(ConsentDecision {
            granted: true,
            mode: ControlMode::Control,
            clipboard_sync: false,
            remember_device: false,
        });
        let h_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            handle_host_connection(
                tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                host_slot,
                host_store.clone(),
                pin_state,
                HostSessionOptions {
                    heartbeat_deadman: Duration::from_millis(450),
                    ..Default::default()
                },
                Arc::new(|| Arc::new(FakeSource::new(60, Duration::from_millis(10)))),
                Arc::new(move || inj_srv.clone()),
                hooks,
                Arc::new(|_| true),
            )
            .await
            .unwrap()
        });

        // Raw silent viewer: authenticate, hold a key, then stop sending heartbeats.
        let tcp = TcpStream::connect(addr).await.unwrap();
        let mut tls = connector.connect(server_name(), tcp).await.unwrap();
        let exp = export_channel_binding(tls.get_ref().1).unwrap();
        let v_hello = HelloMsg::new(viewer_store.lock().unwrap().self_device_id(), "Silent", false);
        let store_snap = TrustedStore::load_or_create(viewer_store.lock().unwrap().path().to_path_buf());
        let _ = viewer_authenticate(&mut tls, &exp, &v_hello, &store_snap, Some(&pin))
            .await
            .unwrap();
        // Wait for Consent{Granted}.
        loop {
            let f = read_frame(&mut tls, true).await.unwrap();
            if f.msg_type == MsgType::Consent {
                let c: ConsentMsg = f.parse_json().unwrap();
                if c.state == ConsentState::Granted {
                    break;
                }
            }
        }
        write_frame(
            &mut tls,
            &WireFrame::new(
                MsgType::Input,
                InputEvent::Key {
                    hid: 4,
                    down: true,
                    modifiers: 0,
                }
                .encode(),
            ),
        )
        .await
        .unwrap();
        // Hold socket open silently past dead-man deadline.
        let reason = timeout(Duration::from_secs(2), h_task).await.unwrap().unwrap();
        assert_eq!(reason, "heartbeat_lost");
        assert_eq!(inj.held_count(), 0, "dead-man must release all held keys");
        assert!(inj.release_call_count() >= 1);

        let _ = std::fs::remove_dir_all(viewer_store.lock().unwrap().path().parent().unwrap());
    }

    #[tokio::test]
    async fn viewer_task_abort_releases_slot_for_immediate_reconnect() {
        let host_store = temp_store("abort-h");
        let viewer_store = temp_store("abort-v");
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let viewer_slot = Arc::new(ActiveSessionSlot::default());
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin = pin_state.lock().unwrap().pin_str().to_string();

        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let hooks = TestHostHooks::new(ConsentDecision {
            granted: true,
            mode: ControlMode::Control,
            clipboard_sync: false,
            remember_device: false,
        });
        let hs = host_slot.clone();
        let h_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            handle_host_connection(
                tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                hs,
                host_store.clone(),
                pin_state,
                HostSessionOptions {
                    heartbeat_deadman: Duration::from_millis(400),
                    ..Default::default()
                },
                Arc::new(|| Arc::new(FakeSource::new(60, Duration::from_millis(10)))),
                Arc::new(|| RecordingInjector::new(false)),
                hooks,
                Arc::new(|_| true),
            )
            .await
            .unwrap()
        });

        let (v_hooks, _) = TestViewerHooks::new();
        let (v_ctrl, v_task) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "AbortViewer".into(),
                pin: Some(pin),
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector,
            viewer_slot.clone(),
            viewer_store.clone(),
            v_hooks,
        )
        .await
        .unwrap();

        assert!(viewer_slot.is_busy());
        v_task.abort();
        let _ = v_task.await;
        drop(v_ctrl);
        assert!(
            !viewer_slot.is_busy(),
            "SlotGuard must release viewer slot even when viewer task is aborted"
        );
        // Immediate re-claim must succeed.
        let next_id = Uuid::new_v4();
        assert!(viewer_slot.try_claim(next_id, ActiveSlotKind::Viewer));
        viewer_slot.release(next_id);

        let _ = timeout(Duration::from_secs(2), h_task).await;
        let _ = std::fs::remove_dir_all(viewer_store.lock().unwrap().path().parent().unwrap());
    }

    #[tokio::test]
    async fn host_hotplug_resends_topology_and_falls_back_to_primary_when_selected_removed() {
        use crate::remote::backend::{EncodedFrame, TEST_PPS, TEST_SPS_L40};
        use crate::remote::protocol::RectI32;

        struct DynamicTopologySource {
            monitors: Mutex<Vec<MonitorInfo>>,
            selected: Mutex<String>,
            stopped: AtomicBool,
            seq: Mutex<u64>,
        }

        impl VideoSource for DynamicTopologySource {
            fn topology(&self) -> Vec<MonitorInfo> {
                self.monitors.lock().unwrap().clone()
            }
            fn select_monitor(&self, monitor_id: &str) -> io::Result<()> {
                *self.selected.lock().unwrap() = monitor_id.to_string();
                Ok(())
            }
            fn request_keyframe(&self) {}
            fn set_paused(&self, _paused: bool) {}
            fn set_bitrate_kbps(&self, _bitrate_kbps: u32) {}
            fn next_frame(&self, timeout_dur: Duration) -> io::Result<Option<EncodedFrame>> {
                if self.stopped.load(Ordering::SeqCst) {
                    return Ok(None);
                }
                std::thread::sleep(timeout_dur.min(Duration::from_millis(12)));
                let mut n = self.seq.lock().unwrap();
                *n += 1;
                let mon = self.selected.lock().unwrap().clone();
                Ok(Some(EncodedFrame {
                    monitor_id: mon,
                    width: 1920,
                    height: 1080,
                    key: true,
                    pts_us: *n * 16_000,
                    sps: TEST_SPS_L40.to_vec(),
                    pps: TEST_PPS.to_vec(),
                    avcc_data: vec![0, 0, 0, 2, 0x65, 0x88],
                }))
            }
            fn stop(&self) {
                self.stopped.store(true, Ordering::SeqCst);
            }
        }

        let mon1 = MonitorInfo {
            id: "mon-primary".into(),
            name: "Primary".into(),
            bounds_logical: RectI32 { x: 0, y: 0, w: 1920, h: 1080 },
            bounds_physical: RectI32 { x: 0, y: 0, w: 1920, h: 1080 },
            scale: 1.0,
            primary: true,
        };
        let mon2 = MonitorInfo {
            id: "mon-ext".into(),
            name: "External".into(),
            bounds_logical: RectI32 { x: 1920, y: 0, w: 1920, h: 1080 },
            bounds_physical: RectI32 { x: 1920, y: 0, w: 1920, h: 1080 },
            scale: 1.0,
            primary: false,
        };
        let dyn_source = Arc::new(DynamicTopologySource {
            monitors: Mutex::new(vec![mon1.clone(), mon2.clone()]),
            selected: Mutex::new("mon-primary".into()),
            stopped: AtomicBool::new(false),
            seq: Mutex::new(0),
        });

        let host_store = temp_store("hotplug-h");
        let viewer_store = temp_store("hotplug-v");
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let viewer_slot = Arc::new(ActiveSessionSlot::default());
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin = pin_state.lock().unwrap().pin_str().to_string();

        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let hooks = TestHostHooks::new(ConsentDecision {
            granted: true,
            mode: ControlMode::Control,
            clipboard_sync: false,
            remember_device: false,
        });
        let src_for_host = dyn_source.clone();
        let h_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            handle_host_connection(
                tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                host_slot,
                host_store.clone(),
                pin_state,
                HostSessionOptions {
                    topology_poll_interval: Duration::from_millis(20),
                    ..Default::default()
                },
                Arc::new(move || src_for_host.clone()),
                Arc::new(|| RecordingInjector::new(false)),
                hooks,
                Arc::new(|_| true),
            )
            .await
            .unwrap()
        });

        let topo_events: Arc<Mutex<Vec<Vec<MonitorInfo>>>> = Arc::new(Mutex::new(Vec::new()));
        let cfg_epochs: Arc<Mutex<Vec<u32>>> = Arc::new(Mutex::new(Vec::new()));
        struct HotplugViewerHooks {
            topos: Arc<Mutex<Vec<Vec<MonitorInfo>>>>,
            epochs: Arc<Mutex<Vec<u32>>>,
        }
        impl ViewerSessionHooks for HotplugViewerHooks {
            fn on_ipc_raw(&self, bytes: Vec<u8>) {
                if bytes.first() == Some(&crate::remote::flow::IPC_KIND_STREAM_CONFIG)
                    && bytes.len() >= 5
                {
                    let ep = u32::from_be_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]);
                    self.epochs.lock().unwrap().push(ep);
                }
            }
            fn on_topology(&self, monitors: Vec<MonitorInfo>) {
                self.topos.lock().unwrap().push(monitors);
            }
        }

        let (v_ctrl, v_task) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "HotplugViewer".into(),
                pin: Some(pin),
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector,
            viewer_slot,
            viewer_store.clone(),
            Arc::new(HotplugViewerHooks {
                topos: topo_events.clone(),
                epochs: cfg_epochs.clone(),
            }),
        )
        .await
        .unwrap();

        // Wait for initial StreamConfig (epoch 1 on mon-primary) before switching.
        let wait_epoch = |target: u32| {
            let epochs = cfg_epochs.clone();
            async move {
                let deadline = Instant::now() + Duration::from_secs(2);
                while Instant::now() < deadline {
                    if epochs.lock().unwrap().last().copied().unwrap_or(0) >= target {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(15)).await;
                }
            }
        };
        wait_epoch(1).await;

        // Select secondary monitor -> epoch 2.
        v_ctrl.select_monitor("mon-ext".into());
        wait_epoch(2).await;
        assert_eq!(*dyn_source.selected.lock().unwrap(), "mon-ext");

        // Unplug external monitor -> Host must resend Topology and fall back to mon-primary + epoch 3.
        *dyn_source.monitors.lock().unwrap() = vec![mon1.clone()];
        wait_epoch(3).await;

        assert_eq!(
            *dyn_source.selected.lock().unwrap(),
            "mon-primary",
            "Host must fall back to primary when active monitor disappears"
        );
        let topos = topo_events.lock().unwrap().clone();
        assert!(
            topos.last().is_some_and(|m| m.len() == 1 && m[0].id == "mon-primary"),
            "Viewer must receive updated Topology after monitor unplug; got {topos:?}"
        );
        let epochs = cfg_epochs.lock().unwrap().clone();
        assert!(
            epochs.last().copied().unwrap_or(0) >= 3,
            "Epoch must bump on switch and fallback; got {epochs:?}"
        );

        v_ctrl.disconnect("done");
        let _ = timeout(Duration::from_secs(2), h_task).await;
        let _ = timeout(Duration::from_secs(2), v_task).await;
        let _ = std::fs::remove_dir_all(viewer_store.lock().unwrap().path().parent().unwrap());
    }

    #[tokio::test]
    async fn host_on_session_ended_observes_released_slot_and_viewer_uses_caller_session_id() {
        let host_store = temp_store("slot-order-h");
        let viewer_store = temp_store("slot-order-v");
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let viewer_slot = Arc::new(ActiveSessionSlot::default());
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));

        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        struct SlotCheckHostHooks {
            slot: Arc<ActiveSessionSlot>,
            decision: ConsentDecision,
            slot_busy_at_end: Arc<Mutex<Vec<bool>>>,
        }
        impl HostSessionHooks for SlotCheckHostHooks {
            fn request_consent(&self, _req: ConsentRequest) -> oneshot::Receiver<ConsentDecision> {
                let (tx, rx) = oneshot::channel();
                let _ = tx.send(self.decision.clone());
                rx
            }
            fn on_session_ended(&self, _session_id: Uuid, _reason: &str) {
                self.slot_busy_at_end
                    .lock()
                    .unwrap()
                    .push(self.slot.is_busy());
            }
        }

        // Case 1: Denied consent path must release Host slot BEFORE on_session_ended.
        let pin1 = pin_state.lock().unwrap().pin_str().to_string();
        let busy_log_1 = Arc::new(Mutex::new(Vec::new()));
        let h_slot_1 = host_slot.clone();
        let h_store_1 = host_store.clone();
        let h_pin_1 = pin_state.clone();
        let h_acc_1 = acceptor.clone();
        let log1 = busy_log_1.clone();
        let h_task_1 = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let hooks: Arc<dyn HostSessionHooks> = Arc::new(SlotCheckHostHooks {
                slot: h_slot_1.clone(),
                decision: ConsentDecision {
                    granted: false,
                    mode: ControlMode::View,
                    clipboard_sync: false,
                    remember_device: false,
                },
                slot_busy_at_end: log1,
            });
            handle_host_connection(
                tcp,
                h_acc_1,
                Arc::new(Semaphore::new(1)),
                h_slot_1,
                h_store_1,
                h_pin_1,
                HostSessionOptions::default(),
                Arc::new(|| Arc::new(FakeSource::new(10, Duration::from_millis(20)))),
                Arc::new(|| RecordingInjector::new(false)),
                hooks,
                Arc::new(|_| true),
            )
            .await
            .unwrap()
        });

        let expected_sid = Uuid::new_v4();
        let auth_events: Arc<Mutex<Vec<(Uuid, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let consent_before_auth = Arc::new(AtomicBool::new(false));
        struct AuthOrderViewerHooks {
            auth_events: Arc<Mutex<Vec<(Uuid, String)>>>,
            consent_before_auth: Arc<AtomicBool>,
        }
        impl ViewerSessionHooks for AuthOrderViewerHooks {
            fn on_authenticated(
                &self,
                session_id: Uuid,
                peer_name: &str,
                _peer_os: super::super::protocol::PeerOs,
                _local_clip_tx: mpsc::Sender<String>,
            ) {
                self.auth_events
                    .lock()
                    .unwrap()
                    .push((session_id, peer_name.to_string()));
            }
            fn on_ipc_raw(&self, _bytes: Vec<u8>) {}
            fn on_consent(&self, _consent: ConsentMsg) {
                if self.auth_events.lock().unwrap().is_empty() {
                    self.consent_before_auth.store(true, Ordering::SeqCst);
                }
            }
        }

        let (v_ctrl_1, v_task_1) = connect_viewer(
            ViewerConnectOptions {
                session_id: Some(expected_sid),
                addr,
                device_name: "OrderViewer".into(),
                pin: Some(pin1),
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector.clone(),
            viewer_slot.clone(),
            viewer_store.clone(),
            Arc::new(AuthOrderViewerHooks {
                auth_events: auth_events.clone(),
                consent_before_auth: consent_before_auth.clone(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(v_ctrl_1.session_id, expected_sid);
        let _ = timeout(Duration::from_secs(2), v_task_1).await;
        let _ = timeout(Duration::from_secs(2), h_task_1).await;
        assert_eq!(
            *busy_log_1.lock().unwrap(),
            vec![false],
            "Host slot must be released before on_session_ended runs on consent deny"
        );
        assert!(
            !consent_before_auth.load(Ordering::SeqCst),
            "on_authenticated must run before spawned task can observe on_consent"
        );
        assert_eq!(auth_events.lock().unwrap()[0].0, expected_sid);

        // Case 2: Active session disconnect must also release Host slot BEFORE on_session_ended.
        let pin_state_2 = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin2 = pin_state_2.lock().unwrap().pin_str().to_string();
        let busy_log_2 = Arc::new(Mutex::new(Vec::new()));
        let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let h_slot_2 = host_slot.clone();
        let log2 = busy_log_2.clone();
        let h_task_2 = tokio::spawn(async move {
            let (tcp, _) = listener2.accept().await.unwrap();
            let hooks: Arc<dyn HostSessionHooks> = Arc::new(SlotCheckHostHooks {
                slot: h_slot_2.clone(),
                decision: ConsentDecision {
                    granted: true,
                    mode: ControlMode::Control,
                    clipboard_sync: false,
                    remember_device: false,
                },
                slot_busy_at_end: log2,
            });
            handle_host_connection(
                tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                h_slot_2,
                host_store,
                pin_state_2,
                HostSessionOptions::default(),
                Arc::new(|| Arc::new(FakeSource::new(10, Duration::from_millis(20)))),
                Arc::new(|| RecordingInjector::new(false)),
                hooks,
                Arc::new(|_| true),
            )
            .await
            .unwrap()
        });
        let (v_ctrl_2, v_task_2) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr: addr2,
                device_name: "OrderViewer2".into(),
                pin: Some(pin2),
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector,
            viewer_slot,
            viewer_store.clone(),
            TestViewerHooks::new().0,
        )
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        v_ctrl_2.disconnect("done");
        let _ = timeout(Duration::from_secs(2), v_task_2).await;
        let _ = timeout(Duration::from_secs(2), h_task_2).await;
        assert_eq!(
            *busy_log_2.lock().unwrap(),
            vec![false],
            "Host slot must be released before on_session_ended runs on active teardown"
        );
        let _ = std::fs::remove_dir_all(viewer_store.lock().unwrap().path().parent().unwrap());
    }

    #[tokio::test]
    async fn host_slot_release_before_activation_aborts_without_pair_enroll_or_streaming() {
        let host_store = temp_store("preactive-stop-h");
        let viewer_store = temp_store("preactive-stop-v");
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let viewer_slot = Arc::new(ActiveSessionSlot::default());
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin = pin_state.lock().unwrap().pin_str().to_string();

        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let active_called = Arc::new(AtomicBool::new(false));
        let control_published = Arc::new(AtomicBool::new(false));
        let source_created = Arc::new(AtomicBool::new(false));

        // Case 1: Host slot is released right as consent is granted -> must
        // abort BEFORE PairEnroll, BEFORE source_factory, and BEFORE activation.
        struct ReleaseOnConsentHostHooks {
            slot: Arc<ActiveSessionSlot>,
            active_called: Arc<AtomicBool>,
        }
        impl HostSessionHooks for ReleaseOnConsentHostHooks {
            fn request_consent(&self, req: ConsentRequest) -> oneshot::Receiver<ConsentDecision> {
                let (tx, rx) = oneshot::channel();
                // Simulate `remote_stop_host` / `kill_active` releasing the Host
                // slot while consent resolves with `granted: true, remember_device: true`.
                self.slot.release(req.session_id);
                let _ = tx.send(ConsentDecision {
                    granted: true,
                    mode: ControlMode::Control,
                    clipboard_sync: true,
                    remember_device: true,
                });
                rx
            }
            fn on_session_active(
                &self,
                _session_id: Uuid,
                _peer_name: &str,
                _peer_os: super::super::protocol::PeerOs,
                _mode: ControlMode,
                _clipboard_sync: bool,
                _auto_approved: bool,
            ) {
                self.active_called.store(true, Ordering::SeqCst);
            }
        }

        let h_slot = host_slot.clone();
        let h_store = host_store.clone();
        let h_active = active_called.clone();
        let h_ctrl_pub = control_published.clone();
        let h_src_created = source_created.clone();
        let h_acc = acceptor.clone();
        let h_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let hooks: Arc<dyn HostSessionHooks> = Arc::new(ReleaseOnConsentHostHooks {
                slot: h_slot.clone(),
                active_called: h_active,
            });
            handle_host_connection(
                tcp,
                h_acc,
                Arc::new(Semaphore::new(1)),
                h_slot,
                h_store,
                pin_state,
                HostSessionOptions::default(),
                Arc::new(move || {
                    h_src_created.store(true, Ordering::SeqCst);
                    Arc::new(FakeSource::new(10, Duration::from_millis(10)))
                }),
                Arc::new(|| RecordingInjector::new(false)),
                hooks,
                Arc::new(move |_| {
                    h_ctrl_pub.store(true, Ordering::SeqCst);
                    true
                }),
            )
            .await
            .unwrap()
        });

        let (_v_ctrl, v_task) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "CancelledViewer".into(),
                pin: Some(pin),
                remember_device: true,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector.clone(),
            viewer_slot.clone(),
            viewer_store.clone(),
            TestViewerHooks::new().0,
        )
        .await
        .unwrap();

        let end_reason = timeout(Duration::from_secs(2), h_task).await.unwrap().unwrap();
        let _ = timeout(Duration::from_secs(2), v_task).await;
        assert_eq!(end_reason, "host_stopped");
        assert!(
            host_store.lock().unwrap().list_summaries().is_empty(),
            "PairEnroll must NEVER occur when Host slot was released pre-active"
        );
        assert!(
            viewer_store.lock().unwrap().list_summaries().is_empty(),
            "Viewer must NOT receive PairEnroll when Host aborted pre-active"
        );
        assert!(
            !source_created.load(Ordering::SeqCst),
            "source_factory must not run after pre-active Host slot release"
        );
        assert!(
            !control_published.load(Ordering::SeqCst),
            "on_control_ready must not publish zombie Host control"
        );
        assert!(
            !active_called.load(Ordering::SeqCst),
            "on_session_active must not run after pre-active Host slot release"
        );

        // Case 2: Host slot is released DURING `source_factory()` (e.g. macOS
        // SCK startup taking seconds) -> must stop the created source and abort
        // without calling `on_session_active` or streaming.
        let pin_state_2 = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin2 = pin_state_2.lock().unwrap().pin_str().to_string();
        let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let active_called_2 = Arc::new(AtomicBool::new(false));
        let source_stopped = Arc::new(AtomicBool::new(false));

        struct SpyStopSource {
            stopped: Arc<AtomicBool>,
        }
        impl VideoSource for SpyStopSource {
            fn topology(&self) -> Vec<MonitorInfo> {
                FakeSource::new(1, Duration::from_millis(10)).topology()
            }
            fn select_monitor(&self, _id: &str) -> io::Result<()> {
                Ok(())
            }
            fn request_keyframe(&self) {}
            fn set_paused(&self, _p: bool) {}
            fn set_bitrate_kbps(&self, _b: u32) {}
            fn next_frame(&self, _t: Duration) -> io::Result<Option<crate::remote::backend::EncodedFrame>> {
                Ok(None)
            }
            fn stop(&self) {
                self.stopped.store(true, Ordering::SeqCst);
            }
        }

        let h_slot_2 = host_slot.clone();
        let h_slot_in_src = host_slot.clone();
        let h_slot_in_ready = host_slot.clone();
        let h_stopped = source_stopped.clone();
        let h_active_2 = active_called_2.clone();
        struct SpyActiveHostHooks(Arc<AtomicBool>);
        impl HostSessionHooks for SpyActiveHostHooks {
            fn request_consent(&self, _req: ConsentRequest) -> oneshot::Receiver<ConsentDecision> {
                let (tx, rx) = oneshot::channel();
                let _ = tx.send(ConsentDecision {
                    granted: true,
                    mode: ControlMode::Control,
                    clipboard_sync: false,
                    remember_device: false,
                });
                rx
            }
            fn on_session_active(
                &self,
                _session_id: Uuid,
                _peer_name: &str,
                _peer_os: super::super::protocol::PeerOs,
                _mode: ControlMode,
                _clipboard_sync: bool,
                _auto_approved: bool,
            ) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let h_task_2 = tokio::spawn(async move {
            let (tcp, _) = listener2.accept().await.unwrap();
            handle_host_connection(
                tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                h_slot_2,
                host_store,
                pin_state_2,
                HostSessionOptions::default(),
                Arc::new(move || {
                    if let Some(cur) = h_slot_in_src.current() {
                        h_slot_in_src.release(cur.session_id);
                    }
                    Arc::new(SpyStopSource {
                        stopped: h_stopped.clone(),
                    })
                }),
                Arc::new(|| RecordingInjector::new(false)),
                Arc::new(SpyActiveHostHooks(h_active_2)),
                Arc::new(move |c| h_slot_in_ready.owns(c.session_id, ActiveSlotKind::Host)),
            )
            .await
            .unwrap()
        });

        let (_v_ctrl_2, v_task_2) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr: addr2,
                device_name: "MidStartViewer".into(),
                pin: Some(pin2),
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector,
            viewer_slot,
            viewer_store.clone(),
            TestViewerHooks::new().0,
        )
        .await
        .unwrap();

        let end_reason_2 = timeout(Duration::from_secs(2), h_task_2).await.unwrap().unwrap();
        let _ = timeout(Duration::from_secs(2), v_task_2).await;
        assert_eq!(end_reason_2, "host_stopped");
        assert!(
            source_stopped.load(Ordering::SeqCst),
            "source created before pre-active cancel must be stopped cleanly"
        );
        assert!(
            !active_called_2.load(Ordering::SeqCst),
            "on_session_active must not run when on_control_ready rejects lost slot"
        );
        let _ = std::fs::remove_dir_all(viewer_store.lock().unwrap().path().parent().unwrap());
    }

    #[tokio::test]
    async fn topology_send_failure_after_control_ready_stops_source_and_calls_on_session_ended() {
        let dir = std::env::temp_dir().join(format!("sk-topofail-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let host_store = Arc::new(Mutex::new(TrustedStore::load_or_create(
            dir.join("host-trusted.json"),
        )));
        let viewer_store = Arc::new(Mutex::new(TrustedStore::load_or_create(
            dir.join("viewer-trusted.json"),
        )));
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin = pin_state.lock().unwrap().pin_str().to_string();
        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let host_slot = Arc::new(ActiveSessionSlot::default());

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let source_stopped = Arc::new(AtomicBool::new(false));
        let host_control_slot: Arc<Mutex<Option<HostSessionControl>>> = Arc::new(Mutex::new(None));
        let ended_reason: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let (drop_viewer_tx, drop_viewer_rx) = oneshot::channel::<()>();
        let (viewer_dropped_tx, viewer_dropped_rx) = std::sync::mpsc::sync_channel::<()>(1);

        struct SpySource(Arc<AtomicBool>);
        impl VideoSource for SpySource {
            fn topology(&self) -> Vec<MonitorInfo> {
                FakeSource::new(1, Duration::from_millis(10)).topology()
            }
            fn select_monitor(&self, _id: &str) -> io::Result<()> {
                Ok(())
            }
            fn request_keyframe(&self) {}
            fn set_paused(&self, _p: bool) {}
            fn set_bitrate_kbps(&self, _b: u32) {}
            fn next_frame(&self, _t: Duration) -> io::Result<Option<crate::remote::backend::EncodedFrame>> {
                Ok(None)
            }
            fn stop(&self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        struct CleanupHooks {
            host_control: Arc<Mutex<Option<HostSessionControl>>>,
            ended_reason: Arc<Mutex<Option<String>>>,
        }
        impl HostSessionHooks for CleanupHooks {
            fn request_consent(&self, _req: ConsentRequest) -> oneshot::Receiver<ConsentDecision> {
                let (tx, rx) = oneshot::channel();
                let _ = tx.send(ConsentDecision {
                    granted: true,
                    mode: ControlMode::Control,
                    clipboard_sync: false,
                    remember_device: true,
                });
                rx
            }
            fn on_session_ended(&self, session_id: Uuid, reason: &str) {
                let mut ctrl = self.host_control.lock().unwrap();
                if ctrl.as_ref().is_some_and(|c| c.session_id == session_id) {
                    *ctrl = None;
                }
                *self.ended_reason.lock().unwrap() = Some(reason.to_string());
            }
        }

        let h_slot = host_slot.clone();
        let h_ctrl_pub = host_control_slot.clone();
        let h_ctrl_hooks = host_control_slot.clone();
        let h_ended = ended_reason.clone();
        let h_stopped = source_stopped.clone();
        let drop_tx_mu = Arc::new(Mutex::new(Some(drop_viewer_tx)));
        let dropped_rx_mu = Arc::new(Mutex::new(Some(viewer_dropped_rx)));

        let h_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            handle_host_connection(
                tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                h_slot,
                host_store,
                pin_state,
                HostSessionOptions::default(),
                Arc::new(move || {
                    // Drop the viewer TCP socket while source_factory() is
                    // initializing so the host writer exits before Topology sends.
                    if let Some(tx) = drop_tx_mu.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = dropped_rx_mu.lock().unwrap().take() {
                        let _ = rx.recv_timeout(Duration::from_secs(1));
                    }
                    std::thread::sleep(Duration::from_millis(60));
                    Arc::new(SpySource(h_stopped.clone()))
                }),
                Arc::new(|| RecordingInjector::new(false)),
                Arc::new(CleanupHooks {
                    host_control: h_ctrl_hooks,
                    ended_reason: h_ended,
                }),
                Arc::new(move |c| {
                    *h_ctrl_pub.lock().unwrap() = Some(c);
                    true
                }),
            )
            .await
        });

        // Raw TLS viewer client: completes PAKE auth, then drops TCP as soon as
        // Host enters source_factory (leaving unread Consent/PairEnroll to force RST).
        let v_task = tokio::spawn(async move {
            let tcp = TcpStream::connect(addr).await.unwrap();
            let sock = socket2::SockRef::from(&tcp);
            let _ = sock.set_linger(Some(Duration::ZERO));
            let mut tls = connector.connect(server_name(), tcp).await.unwrap();
            let ekm = export_channel_binding(tls.get_ref().1).unwrap();
            let store_snap = viewer_store.lock().unwrap().clone();
            let hello = HelloMsg::new(store_snap.self_device_id(), "DropViewer", true);
            let _ = viewer_authenticate(&mut tls, &ekm, &hello, &store_snap, Some(&pin))
                .await
                .unwrap();
            let _ = drop_viewer_rx.await;
            drop(tls);
            let _ = viewer_dropped_tx.send(());
        });

        let res = timeout(Duration::from_secs(3), h_task).await.unwrap().unwrap();
        let _ = timeout(Duration::from_secs(2), v_task).await;
        assert!(res.is_ok(), "Topology send failure must unwind cleanly, got {res:?}");
        assert!(
            source_stopped.load(Ordering::SeqCst),
            "VideoSource::stop() must run when Topology send fails after on_control_ready"
        );
        assert!(
            host_control_slot.lock().unwrap().is_none(),
            "RemoteState.host_control must be cleared via on_session_ended"
        );
        assert!(
            !host_slot.is_busy(),
            "ActiveSessionSlot must be released after Topology send failure"
        );
        assert!(
            ended_reason.lock().unwrap().is_some(),
            "hooks.on_session_ended must be called on Topology send failure"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn host_cursor_pipeline_streams_clamped_shape_and_dedups_rgba_to_viewer() {
        let dir = std::env::temp_dir().join(format!("sk-cursor-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let host_store = Arc::new(Mutex::new(TrustedStore::load_or_create(
            dir.join("host-trusted.json"),
        )));
        let viewer_store = Arc::new(Mutex::new(TrustedStore::load_or_create(
            dir.join("viewer-trusted.json"),
        )));
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin = pin_state.lock().unwrap().pin_str().to_string();
        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let viewer_slot = Arc::new(ActiveSessionSlot::default());

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let fake_src = Arc::new(FakeSource::new(60, Duration::from_millis(50)));
        fake_src.set_cursor(Some(CursorMsg {
            x_norm: 12000,
            y_norm: 24000,
            shape_id: 42,
            width: 16,
            height: 16,
            hotspot_x: 2,
            hotspot_y: 3,
            rgba: Some(vec![0xFF; 16 * 16 * 4]),
        }));

        struct CursorViewerHooks {
            cursors: Mutex<Vec<CursorMsg>>,
        }
        impl ViewerSessionHooks for CursorViewerHooks {
            fn on_ipc_raw(&self, _bytes: Vec<u8>) {}
            fn on_cursor(&self, cursor: CursorMsg) {
                self.cursors.lock().unwrap().push(cursor);
            }
        }
        let v_hooks = Arc::new(CursorViewerHooks {
            cursors: Mutex::new(Vec::new()),
        });

        let h_src = fake_src.clone();
        let h_hooks = TestHostHooks::new(ConsentDecision {
            granted: true,
            mode: ControlMode::View,
            clipboard_sync: false,
            remember_device: false,
        });
        let h_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            handle_host_connection(
                tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                host_slot,
                host_store,
                pin_state,
                HostSessionOptions {
                    cursor_poll_interval: Duration::from_millis(15),
                    ..Default::default()
                },
                Arc::new(move || h_src.clone()),
                Arc::new(|| RecordingInjector::new(false)),
                h_hooks,
                Arc::new(|_| true),
            )
            .await
            .unwrap()
        });

        let (v_ctrl, v_task) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "CursorViewer".into(),
                pin: Some(pin),
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector,
            viewer_slot,
            viewer_store,
            v_hooks.clone(),
        )
        .await
        .unwrap();

        // Wait for initial cursor packet with RGBA payload.
        for _ in 0..40 {
            if !v_hooks.cursors.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        // Move cursor with SAME shape_id -> wire packet should omit redundant RGBA.
        fake_src.set_cursor(Some(CursorMsg {
            x_norm: 45000,
            y_norm: 30000,
            shape_id: 42,
            width: 16,
            height: 16,
            hotspot_x: 2,
            hotspot_y: 3,
            rgba: Some(vec![0xFF; 16 * 16 * 4]),
        }));
        for _ in 0..40 {
            if v_hooks.cursors.lock().unwrap().len() >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        v_ctrl.disconnect("done");
        let _ = timeout(Duration::from_secs(2), h_task).await;
        let _ = timeout(Duration::from_secs(2), v_task).await;

        let got = v_hooks.cursors.lock().unwrap().clone();
        assert!(got.len() >= 2, "expected initial + moved cursor frames, got {}", got.len());
        assert_eq!((got[0].x_norm, got[0].y_norm, got[0].shape_id), (12000, 24000, 42));
        assert_eq!(got[0].rgba.as_ref().map(Vec::len), Some(16 * 16 * 4));
        assert_eq!((got[1].x_norm, got[1].y_norm, got[1].shape_id), (45000, 30000, 42));
        assert!(got[1].rgba.is_none(), "unchanged shape_id must omit redundant RGBA bytes");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn clipboard_over_256kib_triggers_too_large_hook_on_host_and_viewer() {
        let dir = std::env::temp_dir().join(format!("sk-cliptoolarge-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let host_store = Arc::new(Mutex::new(TrustedStore::load_or_create(
            dir.join("host-trusted.json"),
        )));
        let viewer_store = Arc::new(Mutex::new(TrustedStore::load_or_create(
            dir.join("viewer-trusted.json"),
        )));
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin = pin_state.lock().unwrap().pin_str().to_string();
        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let viewer_slot = Arc::new(ActiveSessionSlot::default());

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let host_too_large = Arc::new(Mutex::new(Vec::<usize>::new()));
        let viewer_too_large = Arc::new(Mutex::new(Vec::<usize>::new()));
        let host_ctrl_slot: Arc<Mutex<Option<HostSessionControl>>> = Arc::new(Mutex::new(None));

        struct LargeClipHostHooks(Arc<Mutex<Vec<usize>>>);
        impl HostSessionHooks for LargeClipHostHooks {
            fn request_consent(&self, _req: ConsentRequest) -> oneshot::Receiver<ConsentDecision> {
                let (tx, rx) = oneshot::channel();
                let _ = tx.send(ConsentDecision {
                    granted: true,
                    mode: ControlMode::Control,
                    clipboard_sync: true,
                    remember_device: false,
                });
                rx
            }
            fn on_clipboard_too_large(&self, _session_id: Uuid, bytes: usize) {
                self.0.lock().unwrap().push(bytes);
            }
        }
        struct LargeClipViewerHooks(Arc<Mutex<Vec<usize>>>);
        impl ViewerSessionHooks for LargeClipViewerHooks {
            fn on_ipc_raw(&self, _bytes: Vec<u8>) {}
            fn on_clipboard_too_large(&self, bytes: usize) {
                self.0.lock().unwrap().push(bytes);
            }
        }

        let h_ctrl_out = host_ctrl_slot.clone();
        let h_tl = host_too_large.clone();
        let h_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            handle_host_connection(
                tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                host_slot,
                host_store,
                pin_state,
                HostSessionOptions {
                    clipboard_sync: true,
                    ..Default::default()
                },
                Arc::new(|| Arc::new(FakeSource::new(60, Duration::from_millis(50)))),
                Arc::new(|| RecordingInjector::new(false)),
                Arc::new(LargeClipHostHooks(h_tl)),
                Arc::new(move |c| {
                    *h_ctrl_out.lock().unwrap() = Some(c);
                    true
                }),
            )
            .await
            .unwrap()
        });

        let (v_ctrl, v_task) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "LargeClipViewer".into(),
                pin: Some(pin),
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector,
            viewer_slot,
            viewer_store,
            Arc::new(LargeClipViewerHooks(viewer_too_large.clone())),
        )
        .await
        .unwrap();

        // Wait until Host control is ready and Viewer received Consent{Granted, clipboard_sync: true}.
        for _ in 0..40 {
            if host_ctrl_slot.lock().unwrap().is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        tokio::time::sleep(Duration::from_millis(60)).await;

        let oversized = "x".repeat(super::super::protocol::MAX_CLIPBOARD_BYTES + 1);
        let host_clip_tx = host_ctrl_slot
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .local_clipboard_sender();
        host_clip_tx.send(oversized.clone()).await.unwrap();
        v_ctrl
            .local_clipboard_sender()
            .send(oversized)
            .await
            .unwrap();

        for _ in 0..40 {
            if !host_too_large.lock().unwrap().is_empty()
                && !viewer_too_large.lock().unwrap().is_empty()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        v_ctrl.disconnect("done");
        let _ = timeout(Duration::from_secs(2), h_task).await;
        let _ = timeout(Duration::from_secs(2), v_task).await;

        assert_eq!(
            *host_too_large.lock().unwrap(),
            vec![super::super::protocol::MAX_CLIPBOARD_BYTES + 1]
        );
        assert_eq!(
            *viewer_too_large.lock().unwrap(),
            vec![super::super::protocol::MAX_CLIPBOARD_BYTES + 1]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cursor_send_state_retries_rgba_after_full_control_channel_failure() {
        let mut tracker = CursorSendState::default();
        let new_shape = CursorMsg {
            x_norm: 1000,
            y_norm: 2000,
            shape_id: 77,
            width: 4,
            height: 4,
            hotspot_x: 1,
            hotspot_y: 1,
            rgba: Some(vec![0xCC; 4 * 4 * 4]),
        };

        // 1. A non-zero shape_id frame WITHOUT rgba must never mark the shape
        // as having had its RGBA transmitted.
        let no_rgba = CursorMsg {
            rgba: None,
            ..new_shape.clone()
        };
        let p0 = tracker.prepare(no_rgba).expect("first frame prepared");
        assert!(p0.committed_shape_id.is_none());
        assert!(CursorMsg::decode_wire(&p0.frame.payload).unwrap().rgba.is_none());
        tracker.commit(p0.state_key, p0.committed_shape_id);

        // 2. Now the full RGBA arrives at a new position, but simulate
        // `try_send_control` returning Err(Full) by NOT calling `commit`.
        let moved_with_rgba = CursorMsg {
            x_norm: 1500,
            ..new_shape.clone()
        };
        let p1 = tracker
            .prepare(moved_with_rgba.clone())
            .expect("RGBA frame prepared");
        assert_eq!(p1.committed_shape_id, Some(77));
        assert_eq!(
            CursorMsg::decode_wire(&p1.frame.payload)
                .unwrap()
                .rgba
                .as_ref()
                .map(Vec::len),
            Some(4 * 4 * 4)
        );
        // Dropped due to full channel -> no commit!

        // 3. Next tick retries: MUST still include full RGBA (not stripped!).
        let p2 = tracker
            .prepare(moved_with_rgba)
            .expect("retry after full channel must re-emit");
        assert_eq!(p2.committed_shape_id, Some(77));
        assert_eq!(
            CursorMsg::decode_wire(&p2.frame.payload)
                .unwrap()
                .rgba
                .as_ref()
                .map(Vec::len),
            Some(4 * 4 * 4)
        );
        tracker.commit(p2.state_key, p2.committed_shape_id);

        // 4. Subsequent move with the SAME committed shape_id strips RGBA.
        let moved_again = CursorMsg {
            x_norm: 3000,
            ..new_shape
        };
        let p3 = tracker.prepare(moved_again).expect("move prepared");
        assert!(p3.committed_shape_id.is_none());
        assert!(CursorMsg::decode_wire(&p3.frame.payload).unwrap().rgba.is_none());
        tracker.commit(p3.state_key, p3.committed_shape_id);
    }

    #[tokio::test]
    async fn fatal_video_source_error_terminates_host_and_propagates_bye_reason_to_viewer() {
        let dir = std::env::temp_dir().join(format!("sk-capfatal-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let host_store = Arc::new(Mutex::new(TrustedStore::load_or_create(
            dir.join("host-trusted.json"),
        )));
        let viewer_store = Arc::new(Mutex::new(TrustedStore::load_or_create(
            dir.join("viewer-trusted.json"),
        )));
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin = pin_state.lock().unwrap().pin_str().to_string();
        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let viewer_slot = Arc::new(ActiveSessionSlot::default());

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        struct FailingSource;
        impl VideoSource for FailingSource {
            fn topology(&self) -> Vec<MonitorInfo> {
                FakeSource::new(1, Duration::from_millis(10)).topology()
            }
            fn select_monitor(&self, _id: &str) -> io::Result<()> {
                Ok(())
            }
            fn request_keyframe(&self) {}
            fn set_paused(&self, _p: bool) {}
            fn set_bitrate_kbps(&self, _b: u32) {}
            fn next_frame(&self, _t: Duration) -> io::Result<Option<crate::remote::backend::EncodedFrame>> {
                Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "capture_unsupported_adapter",
                ))
            }
            fn stop(&self) {}
        }

        let (v_hooks, _) = TestViewerHooks::new();
        let h_hooks = TestHostHooks::new(ConsentDecision {
            granted: true,
            mode: ControlMode::Control,
            clipboard_sync: false,
            remember_device: false,
        });
        let h_slot = host_slot.clone();
        let h_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            handle_host_connection(
                tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                h_slot,
                host_store,
                pin_state,
                HostSessionOptions::default(),
                Arc::new(|| Arc::new(FailingSource)),
                Arc::new(|| RecordingInjector::new(false)),
                h_hooks,
                Arc::new(|_| true),
            )
            .await
            .unwrap()
        });

        let (_v_ctrl, v_task) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "FatalCaptureViewer".into(),
                pin: Some(pin),
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector,
            viewer_slot,
            viewer_store,
            v_hooks,
        )
        .await
        .unwrap();

        let host_reason = timeout(Duration::from_secs(2), h_task).await.unwrap().unwrap();
        let viewer_reason = timeout(Duration::from_secs(2), v_task).await.unwrap().unwrap();
        assert_eq!(host_reason, "capture_unsupported_adapter");
        assert_eq!(viewer_reason, "capture_unsupported_adapter");
        assert!(!host_slot.is_busy());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn bind_host_tcp_uses_preferred_port_and_falls_back_when_busy() {
        // Reserve a free port, drop it briefly to pick a preferred port, then verify direct bind.
        let probe = TcpListener::bind(("0.0.0.0", 0)).await.unwrap();
        let preferred = probe.local_addr().unwrap().port();
        drop(probe);

        let (primary_listener, primary_port) = bind_host_tcp(preferred).await.unwrap();
        assert_eq!(primary_port, preferred);

        // With `primary_listener` holding `preferred`, `bind_host_tcp` must fall back
        // to a distinct ephemeral port without failing.
        let (fallback_listener, fallback_port) = bind_host_tcp(preferred).await.unwrap();
        assert_ne!(fallback_port, 0);
        assert_ne!(fallback_port, preferred);
        drop(fallback_listener);
        drop(primary_listener);
    }

    #[tokio::test]
    async fn host_stop_signal_aborts_inflight_pre_auth_connection_before_consent_or_active() {
        let host_store = temp_store("stop-host");
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let acceptor = build_server_acceptor().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let host_stop = HostStopSignal::new();
        let hooks = TestHostHooks::new(ConsentDecision {
            granted: true,
            mode: ControlMode::Control,
            clipboard_sync: false,
            remember_device: false,
        });
        let active_called = Arc::new(AtomicBool::new(false));

        // 1. Peer connects over TCP and stalls before TLS ClientHello; triggering
        //    `host_stop` MUST abort `handle_host_connection` immediately with
        //    `host_stopped`, never claiming `slot` or raising consent/Active.
        let (client_res, accept_res) = tokio::join!(TcpStream::connect(addr), listener.accept());
        let _stalled_client = client_res.unwrap();
        let (server_tcp, _) = accept_res.unwrap();

        let slot_c = host_slot.clone();
        let store_c = host_store.clone();
        let pin_c = pin_state.clone();
        let stop_c = host_stop.clone();
        let hooks_c = hooks.clone();
        let active_c = active_called.clone();
        let h_task = tokio::spawn(async move {
            handle_host_connection(
                server_tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                slot_c,
                store_c,
                pin_c,
                HostSessionOptions {
                    auto_approve_trusted: true,
                    host_stop: stop_c,
                    ..Default::default()
                },
                Arc::new(|| Arc::new(FakeSource::new(30, Duration::from_millis(20)))),
                Arc::new(|| RecordingInjector::new(false)),
                hooks_c,
                Arc::new(move |_| {
                    active_c.store(true, Ordering::SeqCst);
                    true
                }),
            )
            .await
        });

        tokio::time::sleep(Duration::from_millis(30)).await;
        host_stop.trigger();
        let reason = timeout(Duration::from_millis(500), h_task)
            .await
            .expect("host_stop must abort stalled pre-TLS handshake immediately")
            .unwrap()
            .unwrap();
        assert_eq!(reason, "host_stopped");
        assert!(!host_slot.is_busy());
        assert!(!active_called.load(Ordering::SeqCst));
        assert_eq!(*hooks.consent_prompts.lock().unwrap(), 0);

        // 2. A second accepted socket arriving right after `host_stop.trigger()`
        //    also exits immediately before touching TLS/auth/slot.
        let (client_res2, accept_res2) = tokio::join!(TcpStream::connect(addr), listener.accept());
        let _client2 = client_res2.unwrap();
        let (server_tcp2, _) = accept_res2.unwrap();
        let reason2 = handle_host_connection(
            server_tcp2,
            build_server_acceptor().unwrap(),
            Arc::new(Semaphore::new(1)),
            host_slot.clone(),
            host_store,
            pin_state,
            HostSessionOptions {
                auto_approve_trusted: true,
                host_stop,
                ..Default::default()
            },
            Arc::new(|| Arc::new(FakeSource::new(30, Duration::from_millis(20)))),
            Arc::new(|| RecordingInjector::new(false)),
            hooks.clone(),
            Arc::new(|_| true),
        )
        .await
        .unwrap();
        assert_eq!(reason2, "host_stopped");
        assert!(!host_slot.is_busy());
        assert_eq!(*hooks.consent_prompts.lock().unwrap(), 0);
    }

    #[tokio::test]
    async fn host_stop_signal_during_source_factory_skips_control_ready_and_session_active() {
        let host_store = temp_store("stop-src-host");
        let viewer_store = temp_store("stop-src-viewer");
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let viewer_slot = Arc::new(ActiveSessionSlot::default());
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin = pin_state.lock().unwrap().pin_str().to_string();
        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let host_stop = HostStopSignal::new();
        let h_hooks = TestHostHooks::new(ConsentDecision {
            granted: true,
            mode: ControlMode::Control,
            clipboard_sync: false,
            remember_device: false,
        });
        let (v_hooks, _ipc_rx) = TestViewerHooks::new();
        let control_ready_called = Arc::new(AtomicBool::new(false));

        let slot_h = host_slot.clone();
        let store_h = host_store.clone();
        let pin_h = pin_state.clone();
        let stop_h = host_stop.clone();
        let stop_in_factory = host_stop.clone();
        let hooks_h = h_hooks.clone();
        let ready_flag = control_ready_called.clone();
        let h_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            handle_host_connection(
                tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                slot_h,
                store_h,
                pin_h,
                HostSessionOptions {
                    host_stop: stop_h,
                    ..Default::default()
                },
                Arc::new(move || {
                    // Simulate `remote_stop_host` triggering `host_stop` while
                    // `source_factory()` is initializing (slot still claimed!).
                    stop_in_factory.trigger();
                    Arc::new(FakeSource::new(30, Duration::from_millis(20)))
                }),
                Arc::new(|| RecordingInjector::new(false)),
                hooks_h,
                Arc::new(move |_| {
                    ready_flag.store(true, Ordering::SeqCst);
                    true
                }),
            )
            .await
            .unwrap()
        });

        let (_v_ctrl, v_task) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "StopSrcViewer".into(),
                pin: Some(pin),
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector,
            viewer_slot,
            viewer_store,
            v_hooks,
        )
        .await
        .unwrap();

        let host_reason = timeout(Duration::from_secs(2), h_task).await.unwrap().unwrap();
        let viewer_reason = timeout(Duration::from_secs(2), v_task).await.unwrap().unwrap();
        assert_eq!(host_reason, "host_stopped");
        assert_eq!(viewer_reason, "host_stopped");
        assert!(
            !control_ready_called.load(Ordering::SeqCst),
            "on_control_ready must not be called after host_stop fires in source_factory"
        );
        assert!(
            h_hooks.active_auto_approved.lock().unwrap().is_none(),
            "on_session_active must not be called after host_stop fires in source_factory"
        );
        assert!(!host_slot.is_busy());
    }

    #[tokio::test]
    async fn host_without_control_permission_degrades_manual_and_auto_approved_consent_to_view_only() {
        let host_store = temp_store("no-ax-host");
        let viewer_store = temp_store("no-ax-viewer");
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let viewer_slot = Arc::new(ActiveSessionSlot::default());
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin = pin_state.lock().unwrap().pin_str().to_string();
        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        // Part 1: Manual consent approves Control + remember_device=true, but
        // `can_inject_control()` is false -> MUST degrade to View-only on wire,
        // in `on_session_active`, and reject any incoming InputEvent.
        let h_hooks = TestHostHooks::new(ConsentDecision {
            granted: true,
            mode: ControlMode::Control,
            clipboard_sync: false,
            remember_device: true,
        });
        h_hooks.can_inject.store(false, Ordering::SeqCst);
        let injector = RecordingInjector::new(false);
        let (v_hooks, _ipc_rx) = TestViewerHooks::new();

        let slot_h = host_slot.clone();
        let store_h = host_store.clone();
        let pin_h = pin_state.clone();
        let hooks_h = h_hooks.clone();
        let inj_h = injector.clone();
        let acc1 = acceptor.clone();
        let h_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let res = handle_host_connection(
                tcp,
                acc1,
                Arc::new(Semaphore::new(1)),
                slot_h,
                store_h,
                pin_h,
                HostSessionOptions::default(),
                Arc::new(|| Arc::new(FakeSource::new(30, Duration::from_millis(20)))),
                Arc::new(move || inj_h.clone()),
                hooks_h,
                Arc::new(|_| true),
            )
            .await
            .unwrap();
            (res, listener)
        });

        let (v_ctrl, v_task) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "NoAxViewer".into(),
                pin: Some(pin),
                remember_device: true,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector.clone(),
            viewer_slot.clone(),
            viewer_store.clone(),
            v_hooks.clone(),
        )
        .await
        .unwrap();

        // Wait until Viewer receives Granted Consent and PairEnroll settles.
        let mut granted_mode = None;
        for _ in 0..100 {
            if let Some(c) = v_hooks
                .consents
                .lock()
                .unwrap()
                .iter()
                .find(|c| c.state == ConsentState::Granted)
            {
                granted_mode = Some(c.mode);
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            granted_mode,
            Some(ControlMode::View),
            "wire Consent{{Granted}} must degrade Control -> View when can_inject_control is false"
        );
        for _ in 0..100 {
            if h_hooks.active_mode.lock().unwrap().is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            *h_hooks.active_mode.lock().unwrap(),
            Some(ControlMode::View),
            "Host on_session_active must report View-only when can_inject_control is false"
        );

        // Sending input from Viewer must be rejected at Host input_allowed gate.
        v_ctrl.send_input(InputEvent::Key {
            hid: 0x04,
            down: true,
            modifiers: 0,
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(injector.held_count(), 0);
        assert!(
            !injector
                .actions()
                .iter()
                .any(|a| !matches!(a, crate::remote::backend::RecordedAction::ReleaseAll)),
            "Host must drop all input when degraded to View-only"
        );

        v_ctrl.disconnect("done_manual");
        let (_, listener) = timeout(Duration::from_secs(2), h_task).await.unwrap().unwrap();
        let _ = timeout(Duration::from_secs(2), v_task).await.unwrap().unwrap();

        // Part 2: Trusted reconnect with `auto_approve_trusted = true` and
        // `trusted_auto_mode = ControlMode::Control` while `can_inject_control()`
        // is false -> MUST also degrade to View-only on wire and in `on_session_active`.
        *h_hooks.active_mode.lock().unwrap() = None;
        *h_hooks.active_auto_approved.lock().unwrap() = None;
        let (v_hooks2, _ipc_rx2) = TestViewerHooks::new();

        let slot_h2 = host_slot.clone();
        let store_h2 = host_store.clone();
        let pin_h2 = pin_state.clone();
        let hooks_h2 = h_hooks.clone();
        let h_task2 = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            handle_host_connection(
                tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                slot_h2,
                store_h2,
                pin_h2,
                HostSessionOptions {
                    auto_approve_trusted: true,
                    trusted_auto_mode: ControlMode::Control,
                    ..Default::default()
                },
                Arc::new(|| Arc::new(FakeSource::new(30, Duration::from_millis(20)))),
                Arc::new(|| RecordingInjector::new(false)),
                hooks_h2,
                Arc::new(|_| true),
            )
            .await
            .unwrap()
        });

        let (v_ctrl2, v_task2) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "NoAxViewer".into(),
                pin: None,
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector,
            viewer_slot,
            viewer_store,
            v_hooks2.clone(),
        )
        .await
        .unwrap();

        let mut auto_mode = None;
        for _ in 0..100 {
            if let Some(c) = v_hooks2
                .consents
                .lock()
                .unwrap()
                .iter()
                .find(|c| c.state == ConsentState::Granted)
            {
                auto_mode = Some(c.mode);
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            auto_mode,
            Some(ControlMode::View),
            "trusted auto-approve must degrade Control -> View when can_inject_control is false"
        );
        for _ in 0..100 {
            if h_hooks.active_mode.lock().unwrap().is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(*h_hooks.active_mode.lock().unwrap(), Some(ControlMode::View));
        assert_eq!(*h_hooks.active_auto_approved.lock().unwrap(), Some(true));

        v_ctrl2.disconnect("done_auto");
        let _ = timeout(Duration::from_secs(2), h_task2).await.unwrap().unwrap();
        let _ = timeout(Duration::from_secs(2), v_task2).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn host_reconciles_active_monitor_from_emitted_frame_for_input_and_cursor() {
        use crate::remote::protocol::RectI32;

        // 1. Unit check: case-insensitive Windows `\\.\DISPLAY*` reconciliation.
        let win_primary = MonitorInfo {
            id: r"\\.\DISPLAY1".to_string(),
            name: "Primary".to_string(),
            bounds_logical: RectI32 {
                x: 0,
                y: 0,
                w: 1920,
                h: 1080,
            },
            bounds_physical: RectI32 {
                x: 0,
                y: 0,
                w: 1920,
                h: 1080,
            },
            scale: 1.0,
            primary: true,
        };
        let win_secondary = MonitorInfo {
            id: r"\\.\DISPLAY2".to_string(),
            name: "Secondary".to_string(),
            bounds_logical: RectI32 {
                x: -1920,
                y: 0,
                w: 1920,
                h: 1080,
            },
            bounds_physical: RectI32 {
                x: -1920,
                y: 0,
                w: 1920,
                h: 1080,
            },
            scale: 1.0,
            primary: false,
        };
        let active_mon = Mutex::new(Some(win_primary.clone()));
        let all_mon = Mutex::new(vec![win_primary, win_secondary]);
        assert!(reconcile_active_monitor(
            &active_mon,
            &all_mon,
            r"\\.\display2"
        ));
        assert_eq!(
            active_mon.lock().unwrap().as_ref().map(|m| m.id.as_str()),
            Some(r"\\.\DISPLAY2")
        );
        assert!(!reconcile_active_monitor(
            &active_mon,
            &all_mon,
            r"\\.\DISPLAY2"
        ));

        // 2. End-to-end TLS check: VideoSource starts emitting non-primary `disp-2`
        //    frames without Viewer ever sending `SelectMonitor`. Both `InputInjector::inject`
        //    and `VideoSource::poll_cursor` MUST receive `disp-2` bounds (`x = -1920`).
        struct NonPrimaryStartSource {
            inner: FakeSource,
            polled_monitors: Mutex<Vec<String>>,
        }
        impl VideoSource for NonPrimaryStartSource {
            fn topology(&self) -> Vec<MonitorInfo> {
                self.inner.topology()
            }
            fn select_monitor(&self, monitor_id: &str) -> io::Result<()> {
                self.inner.select_monitor(monitor_id)
            }
            fn request_keyframe(&self) {
                self.inner.request_keyframe();
            }
            fn set_paused(&self, paused: bool) {
                self.inner.set_paused(paused);
            }
            fn set_bitrate_kbps(&self, bitrate_kbps: u32) {
                self.inner.set_bitrate_kbps(bitrate_kbps);
            }
            fn next_frame(
                &self,
                timeout: Duration,
            ) -> io::Result<Option<crate::remote::backend::EncodedFrame>> {
                self.inner.next_frame(timeout)
            }
            fn poll_cursor(&self, active_monitor: &MonitorInfo) -> Option<CursorMsg> {
                self.polled_monitors
                    .lock()
                    .unwrap()
                    .push(active_monitor.id.clone());
                None
            }
            fn stop(&self) {
                self.inner.stop();
            }
        }

        struct MonitorCapturingInjector {
            injected_monitors: Mutex<Vec<(String, i32)>>,
        }
        impl InputInjector for MonitorCapturingInjector {
            fn inject(
                &self,
                _event: InputEvent,
                active_monitor: &MonitorInfo,
                _all_monitors: &[MonitorInfo],
            ) {
                self.injected_monitors
                    .lock()
                    .unwrap()
                    .push((active_monitor.id.clone(), active_monitor.bounds_logical.x));
            }
            fn release_all(&self) {}
            fn try_emergency_release(&self) {}
            fn held_count(&self) -> usize {
                0
            }
        }

        let inner_source = FakeSource::new(30, Duration::from_millis(10));
        inner_source.select_monitor("disp-2").unwrap();
        let src = Arc::new(NonPrimaryStartSource {
            inner: inner_source,
            polled_monitors: Mutex::new(Vec::new()),
        });
        let inj = Arc::new(MonitorCapturingInjector {
            injected_monitors: Mutex::new(Vec::new()),
        });

        let host_store = temp_store("reconcile-mon-host");
        let viewer_store = temp_store("reconcile-mon-viewer");
        let host_slot = Arc::new(ActiveSessionSlot::default());
        let viewer_slot = Arc::new(ActiveSessionSlot::default());
        let pin_state = Arc::new(Mutex::new(HostPinState::generate().unwrap()));
        let pin = pin_state.lock().unwrap().pin_str().to_string();
        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let h_hooks = TestHostHooks::new(ConsentDecision {
            granted: true,
            mode: ControlMode::Control,
            clipboard_sync: false,
            remember_device: false,
        });
        let (v_hooks, _ipc_rx) = TestViewerHooks::new();

        let src_h = src.clone();
        let inj_h = inj.clone();
        let h_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            handle_host_connection(
                tcp,
                acceptor,
                Arc::new(Semaphore::new(1)),
                host_slot,
                host_store,
                pin_state,
                HostSessionOptions {
                    cursor_poll_interval: Duration::from_millis(15),
                    ..Default::default()
                },
                Arc::new(move || src_h.clone()),
                Arc::new(move || inj_h.clone()),
                h_hooks,
                Arc::new(|_| true),
            )
            .await
            .unwrap()
        });

        let (v_ctrl, v_task) = connect_viewer(
            ViewerConnectOptions {
                session_id: None,
                addr,
                device_name: "ReconcileViewer".into(),
                pin: Some(pin),
                remember_device: false,
                heartbeat_deadman: Duration::from_secs(3),
            },
            connector,
            viewer_slot,
            viewer_store,
            v_hooks,
        )
        .await
        .unwrap();

        // Wait until cursor polling observes the reconciled non-primary monitor `disp-2`.
        let mut cursor_saw_disp2 = false;
        for _ in 0..100 {
            if src
                .polled_monitors
                .lock()
                .unwrap()
                .iter()
                .any(|id| id == "disp-2")
            {
                cursor_saw_disp2 = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            cursor_saw_disp2,
            "poll_cursor must observe reconciled disp-2 bounds after non-primary frames start"
        );

        v_ctrl.send_input(InputEvent::MouseMove {
            nx: 32768,
            ny: 32768,
        });
        let mut injected = None;
        for _ in 0..100 {
            if let Some(last) = inj.injected_monitors.lock().unwrap().last().cloned() {
                injected = Some(last);
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            injected,
            Some(("disp-2".to_string(), -1920)),
            "InputInjector::inject must receive reconciled disp-2 bounds, not primary disp-1"
        );

        v_ctrl.disconnect("done_reconcile");
        let _ = timeout(Duration::from_secs(2), h_task).await.unwrap().unwrap();
        let _ = timeout(Duration::from_secs(2), v_task).await.unwrap().unwrap();
    }
}
