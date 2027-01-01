//! SayKnow Kit LAN screen sharing & remote control (Option A).
//!
//! Owns `RemoteState` (managed by Tauri), emergency panic-hook key release,
//! host listener lifecycle (with 10-min idle auto-off), and `remote_*` commands.

pub mod auth;
pub mod backend;
pub mod clipboard_sync;
pub mod coords;
pub mod discovery;
pub mod flow;
pub mod keymap;
#[cfg(target_os = "macos")]
pub mod macos;
pub mod protocol;
pub mod session;
pub mod tls;
pub mod trusted;
#[cfg(any(test, target_os = "windows"))]
pub mod windows;
pub mod windows_ui;

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Once, Weak};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{oneshot, Semaphore};
use tokio::task::JoinHandle;
use uuid::Uuid;

use self::auth::HostPinState;
use self::backend::{InputInjector, PowerGuard};
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
use self::backend::{FakeSource, NoopPowerGuard, RecordingInjector};
use self::discovery::{discover_lan_hosts, DiscoveredHost, DiscoveryResponder};
use self::protocol::{
    sanitize_device_name, ConsentMsg, ControlMode, InputEvent, MonitorInfo, PeerOs,
    DEFAULT_TCP_PORT, DISCOVERY_UDP_PORT, HOST_IDLE_AUTO_OFF,
};
use self::session::{
    bind_host_tcp, connect_viewer, handle_host_connection, ActiveSessionSlot, ActiveSlotKind,
    ConsentDecision, ConsentRequest, HostSessionControl, HostSessionHooks, HostSessionOptions,
    HostStopSignal, ViewerConnectOptions, ViewerSessionControl, ViewerSessionHooks,
};
use self::tls::{build_client_connector, build_server_acceptor};
use self::trusted::{short_id, TrustedPeerSummary, TrustedStore, TRUSTED_FILE_NAME};

// --- Non-blocking emergency injector registry for panic hook (§3.2.5) ---

static EMERGENCY_INJECTORS: Mutex<Vec<Weak<dyn InputInjector>>> = Mutex::new(Vec::new());
static PANIC_HOOK_ONCE: Once = Once::new();

pub struct EmergencyInjectorGuard {
    _marker: (),
}

pub fn register_emergency_injector(injector: Arc<dyn InputInjector>) -> EmergencyInjectorGuard {
    if let Ok(mut list) = EMERGENCY_INJECTORS.lock() {
        list.retain(|w| w.strong_count() > 0);
        list.push(Arc::downgrade(&injector));
    }
    EmergencyInjectorGuard { _marker: () }
}

/// Non-blocking emergency release invoked from the installed panic hook.
/// Uses `try_lock` everywhere so panicking while holding a lock never deadlocks.
pub fn emergency_release() {
    if let Ok(list) = EMERGENCY_INJECTORS.try_lock() {
        for weak in list.iter() {
            if let Some(inj) = weak.upgrade() {
                inj.try_emergency_release();
            }
        }
    }
}

/// Install a chained panic hook that releases all held injected keys/buttons.
pub fn install_panic_hook() {
    PANIC_HOOK_ONCE.call_once(|| {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            emergency_release();
            prev(info);
        }));
    });
}

// --- Host listener & Tauri state ---

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostPrefsInput {
    pub device_name: String,
    pub clipboard_sync: bool,
    pub auto_approve_trusted: bool,
    pub trusted_auto_mode: ControlMode,
    #[serde(default)]
    pub korean_toggle_ctrl_space: bool,
    #[serde(default)]
    pub consent_notification_template: Option<String>,
    #[serde(default)]
    pub connected_notification_template: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PendingConsentPayload {
    pub session_id: String,
    pub peer_device_id: String,
    pub peer_name: String,
    pub is_trusted: bool,
    pub viewer_wants_remember: bool,
    pub default_clipboard_sync: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ActiveSessionSummary {
    pub session_id: String,
    pub role: &'static str,
    pub peer_name: String,
    pub peer_os: PeerOs,
    pub mode: ControlMode,
    pub clipboard_sync: bool,
    pub auto_approved: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct RemoteStateSnapshot {
    pub self_device_id: String,
    pub host_enabled: bool,
    pub host_port: Option<u16>,
    pub host_addresses: Vec<String>,
    pub host_pin: Option<String>,
    pub host_capability: HostCapability,
    pub active_session: Option<ActiveSessionSummary>,
    pub pending_consent: Option<PendingConsentPayload>,
    pub trusted_peers: Vec<TrustedPeerSummary>,
    pub kill_shortcut_registered: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct HostCapability {
    pub supported: bool,
    pub reason_code: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RemotePermissionsStatus {
    pub screen_recording: bool,
    pub accessibility: bool,
}

impl HostCapability {
    pub fn current() -> Self {
        #[cfg(target_os = "macos")]
        {
            macos::host_capability()
        }
        #[cfg(target_os = "windows")]
        {
            windows::host_capability()
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            Self {
                supported: true,
                reason_code: None,
            }
        }
    }
}

struct RunningHostListener {
    port: u16,
    stop: HostStopSignal,
    task: JoinHandle<()>,
    discovery: Option<DiscoveryResponder>,
}

impl Drop for RunningHostListener {
    fn drop(&mut self) {
        self.stop.trigger();
        self.task.abort();
        if let Some(disc) = self.discovery.take() {
            disc.stop();
        }
    }
}

/// Capture the current `host_generation` if no Host listener is installed yet.
/// Returns `None` if Host mode is already active.
fn begin_host_start(
    listener: &Mutex<Option<RunningHostListener>>,
    host_generation: &AtomicU64,
) -> Option<u64> {
    let guard = listener.lock().unwrap();
    if guard.is_some() {
        return None;
    }
    Some(host_generation.load(Ordering::SeqCst))
}

/// Atomically publish `running` iff `listener` is still `None` and
/// `host_generation` has not changed since `begin_host_start`. On rejection
/// (`false`), `running` is dropped immediately so `Drop` triggers its stop
/// signal, aborts its accept task, and stops its UDP discovery responder.
fn try_install_host_listener(
    listener: &Mutex<Option<RunningHostListener>>,
    host_generation: &AtomicU64,
    start_gen: u64,
    running: RunningHostListener,
) -> bool {
    let mut guard = listener.lock().unwrap();
    if guard.is_some() || host_generation.load(Ordering::SeqCst) != start_gen {
        drop(running);
        return false;
    }
    host_generation.fetch_add(1, Ordering::SeqCst);
    *guard = Some(running);
    true
}

/// Advance `host_generation` (invalidating any in-flight `remote_start_host`
/// awaiting TCP/UDP bind) and drop any installed `RunningHostListener` so its
/// `Drop` triggers `HostStopSignal`, aborts the accept loop, and stops UDP discovery.
fn stop_listener_state(
    listener: &Mutex<Option<RunningHostListener>>,
    host_generation: &AtomicU64,
) {
    let mut guard = listener.lock().unwrap();
    host_generation.fetch_add(1, Ordering::SeqCst);
    drop(guard.take());
}

/// Remove the installed listener ONLY if it still matches `stop` (prevents a
/// stale accept-loop idle-exit from stopping a newer listener).
fn stop_listener_if_matching(
    listener: &Mutex<Option<RunningHostListener>>,
    host_generation: &AtomicU64,
    stop: &HostStopSignal,
) -> bool {
    let mut guard = listener.lock().unwrap();
    if guard
        .as_ref()
        .is_some_and(|l| l.stop.same_instance(stop))
    {
        host_generation.fetch_add(1, Ordering::SeqCst);
        drop(guard.take());
        return true;
    }
    false
}

#[derive(Default)]
struct ViewerIpcBridge {
    channel: Option<Channel<InvokeResponseBody>>,
    last_config: Option<Vec<u8>>,
    last_keyframe: Option<Vec<u8>>,
    last_topology: Vec<MonitorInfo>,
}

impl ViewerIpcBridge {
    /// Cache the newest `0x01 StreamConfig` and matching `0x02` keyframe so a
    /// `remote-viewer` window that mounts after an auto-approved connection
    /// still receives config + IDR immediately upon `remote_subscribe`.
    fn record_ipc(&mut self, bytes: &[u8]) {
        match bytes.first().copied() {
            Some(flow::IPC_KIND_STREAM_CONFIG) => {
                self.last_config = Some(bytes.to_vec());
                self.last_keyframe = None;
            }
            Some(flow::IPC_KIND_FRAME) if bytes.get(9).copied() == Some(1) => {
                self.last_keyframe = Some(bytes.to_vec());
            }
            _ => {}
        }
    }

    fn send_or_cache(&mut self, bytes: Vec<u8>) {
        self.record_ipc(&bytes);
        if let Some(ch) = self.channel.as_ref() {
            let _ = ch.send(InvokeResponseBody::Raw(bytes));
        }
    }

    fn replay_packets(&self) -> Vec<Vec<u8>> {
        let mut out = Vec::with_capacity(2);
        if let Some(cfg) = &self.last_config {
            out.push(cfg.clone());
        }
        if let Some(key) = &self.last_keyframe {
            out.push(key.clone());
        }
        out
    }

    fn attach_channel(&mut self, ch: Channel<InvokeResponseBody>) -> Vec<MonitorInfo> {
        for pkt in self.replay_packets() {
            let _ = ch.send(InvokeResponseBody::Raw(pkt));
        }
        self.channel = Some(ch);
        self.last_topology.clone()
    }
}

struct ViewerRuntime {
    control: ViewerSessionControl,
    ipc: Arc<Mutex<ViewerIpcBridge>>,
    task: JoinHandle<String>,
}

pub struct RemoteState {
    slot: Arc<ActiveSessionSlot>,
    trusted: Mutex<Option<Arc<Mutex<TrustedStore>>>>,
    pin_state: Arc<Mutex<HostPinState>>,
    host_prefs: Arc<Mutex<HostPrefsInput>>,
    listener: Mutex<Option<RunningHostListener>>,
    host_generation: AtomicU64,
    host_control: Arc<Mutex<Option<HostSessionControl>>>,
    viewer: Mutex<Option<ViewerRuntime>>,
    pending_consents: Arc<Mutex<HashMap<Uuid, oneshot::Sender<ConsentDecision>>>>,
    pending_consent_ui: Arc<Mutex<Option<PendingConsentPayload>>>,
    active_summary: Arc<Mutex<Option<ActiveSessionSummary>>>,
    kill_shortcut_registered: Arc<AtomicBool>,
    ui_effects_mu: Arc<Mutex<()>>,
    notification_templates: Arc<Mutex<(String, String)>>,
}

const DEFAULT_CONSENT_NOTIFY_TEMPLATE: &str = "{name} wants to connect to this screen.";
const DEFAULT_CONNECTED_NOTIFY_TEMPLATE: &str = "{name} connected";

impl Default for RemoteState {
    fn default() -> Self {
        Self {
            slot: Arc::new(ActiveSessionSlot::default()),
            trusted: Mutex::new(None),
            pin_state: Arc::new(Mutex::new(
                HostPinState::generate().expect("system random for PIN"),
            )),
            host_prefs: Arc::new(Mutex::new(HostPrefsInput {
                device_name: default_device_name(),
                clipboard_sync: false,
                auto_approve_trusted: false,
                trusted_auto_mode: ControlMode::Control,
                korean_toggle_ctrl_space: false,
                consent_notification_template: None,
                connected_notification_template: None,
            })),
            listener: Mutex::new(None),
            host_generation: AtomicU64::new(0),
            host_control: Arc::new(Mutex::new(None)),
            viewer: Mutex::new(None),
            pending_consents: Arc::new(Mutex::new(HashMap::new())),
            pending_consent_ui: Arc::new(Mutex::new(None)),
            active_summary: Arc::new(Mutex::new(None)),
            kill_shortcut_registered: Arc::new(AtomicBool::new(false)),
            ui_effects_mu: Arc::new(Mutex::new(())),
            notification_templates: Arc::new(Mutex::new((
                DEFAULT_CONSENT_NOTIFY_TEMPLATE.to_string(),
                DEFAULT_CONNECTED_NOTIFY_TEMPLATE.to_string(),
            ))),
        }
    }
}

fn format_notification(template: &str, peer_name: &str) -> String {
    if template.contains("{name}") {
        template.replace("{name}", peer_name)
    } else {
        format!("{peer_name}: {template}")
    }
}

impl RemoteState {
    fn trusted_store(&self, app: &AppHandle) -> Arc<Mutex<TrustedStore>> {
        let mut guard = self.trusted.lock().unwrap();
        if let Some(store) = guard.as_ref() {
            return store.clone();
        }
        let path = app
            .path()
            .app_data_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(TRUSTED_FILE_NAME);
        let store = Arc::new(Mutex::new(TrustedStore::load_or_create(path)));
        *guard = Some(store.clone());
        store
    }

    pub fn session_active(&self) -> bool {
        self.slot.is_busy()
    }

    pub fn snapshot(&self, app: &AppHandle) -> RemoteStateSnapshot {
        let store = self.trusted_store(app);
        let (self_id, trusted_peers) = {
            let s = store.lock().unwrap();
            (s.self_device_id().to_string(), s.list_summaries())
        };
        let (host_enabled, host_port) = {
            let l = self.listener.lock().unwrap();
            match l.as_ref() {
                Some(running) => (true, Some(running.port)),
                None => (false, None),
            }
        };
        let host_pin = if host_enabled {
            let mut ps = self.pin_state.lock().unwrap();
            let _ = ps.refresh_if_expired(Instant::now());
            Some(ps.pin_str().to_string())
        } else {
            None
        };
        let host_addresses = if let Some(port) = host_port {
            local_ipv4_addresses(port)
        } else {
            Vec::new()
        };
        RemoteStateSnapshot {
            self_device_id: self_id,
            host_enabled,
            host_port,
            host_addresses,
            host_pin,
            host_capability: HostCapability::current(),
            active_session: self.active_summary.lock().unwrap().clone(),
            pending_consent: self.pending_consent_ui.lock().unwrap().clone(),
            trusted_peers,
            kill_shortcut_registered: self.kill_shortcut_registered.load(Ordering::Relaxed),
        }
    }

    fn stop_listener_inner(&self) {
        stop_listener_state(&self.listener, &self.host_generation);
    }

    pub fn kill_active(&self, app: &AppHandle, reason: &str) {
        self.kill_active_for_role(app, reason, None);
    }

    pub fn kill_active_for_role(
        &self,
        app: &AppHandle,
        reason: &str,
        role_filter: Option<ActiveSlotKind>,
    ) {
        // Atomically drain matching-role handles, summary, and (for Host)
        // pending consents BEFORE blocking on OS capture teardown (`ctrl.kill`).
        // Active Host's slot remains claimed during `ctrl.kill` so no new LAN
        // peer can connect mid-teardown and have its live safety controls
        // stripped afterward.
        let snap = prepare_kill_snapshot(
            &self.slot,
            &self.host_control,
            &self.viewer,
            &self.active_summary,
            &self.pending_consent_ui,
            &self.pending_consents,
            role_filter,
        );
        if let Some(ctrl) = snap.host_ctrl {
            ctrl.kill(reason);
        }
        if let Some(mut v) = snap.viewer_rt {
            v.control.disconnect(reason);
            // Let `v.task` briefly drain ReleaseAll/Bye before force-aborting.
            if let Ok(rt) = tokio::runtime::Handle::try_current() {
                rt.spawn(async move {
                    let _ = tokio::time::timeout(Duration::from_millis(350), &mut v.task).await;
                    v.task.abort();
                });
            } else {
                v.task.abort();
            }
        }
        // Release ONLY the exact killed session IDs (idempotent CAS by UUID,
        // so a replacement session connecting afterward is never released).
        for id in &snap.killed_ids {
            self.slot.release(*id);
        }
        let teardown_host = role_filter != Some(ActiveSlotKind::Viewer);
        if teardown_host {
            sync_host_teardown_effects(&self.slot, &self.ui_effects_mu, || {
                unregister_kill_shortcut(app, &self.kill_shortcut_registered);
            });
        }
        sync_idle_tap_detach(&self.slot, &self.ui_effects_mu, || {
            detach_clipboard_tap(app);
        });
        if teardown_host {
            windows_ui::close_remote_indicator(app);
        }
        if snap.had_active || !snap.killed_ids.is_empty() || role_filter.is_none() {
            crate::refresh_tray_menu(app);
            if snap.had_active && !self.slot.is_busy() {
                // Emit `remote://ended` once here when idle so an open
                // `remote-viewer` window displays the disconnected overlay even
                // when disconnected locally from `RemoteSharePanel` or the Tray.
                let _ = app.emit("remote://ended", reason);
            }
            emit_state(app);
        }
    }

    pub fn kill_viewer(&self, app: &AppHandle, reason: &str) {
        self.kill_active_for_role(app, reason, Some(ActiveSlotKind::Viewer));
    }

    pub fn shutdown(&self, app: &AppHandle) {
        // Stop accepting new LAN peers BEFORE killing the active session so no
        // peer can reconnect while capture teardown is running.
        self.stop_listener_inner();
        self.kill_active(app, "app_exit");
    }
}

struct KillSnapshot {
    had_active: bool,
    host_ctrl: Option<HostSessionControl>,
    viewer_rt: Option<ViewerRuntime>,
    killed_ids: Vec<Uuid>,
}

/// Atomically drain matching-role handles, active summary, and (for Host)
/// pending consents BEFORE blocking on OS capture teardown
/// (`HostSessionControl::kill`).
/// - `role_filter == None`: drains both Host and Viewer state (global kill,
///   tray disconnect, app shutdown).
/// - `role_filter == Some(ActiveSlotKind::Host)`: drains ONLY Host state
///   (`host_control`, Host `active_summary`, `pending_consent_ui`,
///   `pending_consents`, Host slot UUIDs), never touching an active Viewer.
/// - `role_filter == Some(ActiveSlotKind::Viewer)`: drains ONLY Viewer state
///   (`viewer`, Viewer `active_summary`, Viewer slot UUIDs), never touching
///   an active Host or pending consents.
/// - Active Host (`host_ctrl == Some`): keeps its `session_id` claimed in
///   `slot` while `ctrl.kill` stops OS capture so no replacement peer can enter
///   the slot mid-teardown; returns its UUID in `killed_ids` for exact CAS
///   release afterward.
/// - Pre-active Host (`host_ctrl == None` while Host slot is claimed): releases
///   its slot immediately under the `host_control` lock so an in-flight
///   `on_control_ready` cannot publish a zombie Host session.
fn prepare_kill_snapshot(
    slot: &ActiveSessionSlot,
    host_control: &Mutex<Option<HostSessionControl>>,
    viewer: &Mutex<Option<ViewerRuntime>>,
    active_summary: &Mutex<Option<ActiveSessionSummary>>,
    pending_consent_ui: &Mutex<Option<PendingConsentPayload>>,
    pending_consents: &Mutex<HashMap<Uuid, oneshot::Sender<ConsentDecision>>>,
    role_filter: Option<ActiveSlotKind>,
) -> KillSnapshot {
    let kill_host = role_filter.is_none() || role_filter == Some(ActiveSlotKind::Host);
    let kill_viewer = role_filter.is_none() || role_filter == Some(ActiveSlotKind::Viewer);
    let mut had_active = false;
    let mut killed_ids: Vec<Uuid> = Vec::new();
    let push_unique = |ids: &mut Vec<Uuid>, id: Uuid| {
        if !ids.contains(&id) {
            ids.push(id);
        }
    };

    let host_ctrl = if kill_host {
        let mut h_guard = host_control.lock().unwrap();
        let mut active_guard = active_summary.lock().unwrap();
        let taken = h_guard.take();
        if let Some(ref ctrl) = taken {
            had_active = true;
            push_unique(&mut killed_ids, ctrl.session_id);
        } else if let Some(cur) = slot.current() {
            if cur.kind == ActiveSlotKind::Host {
                slot.release(cur.session_id);
                push_unique(&mut killed_ids, cur.session_id);
            }
        }
        if let Some(ref s) = *active_guard {
            if s.role == "host" {
                had_active = true;
                if let Ok(parsed) = Uuid::parse_str(&s.session_id) {
                    push_unique(&mut killed_ids, parsed);
                }
                *active_guard = None;
            }
        }
        taken
    } else {
        None
    };

    let viewer_rt = if kill_viewer {
        let mut v_guard = viewer.lock().unwrap();
        let mut active_guard = active_summary.lock().unwrap();
        let taken = v_guard.take();
        if let Some(ref v) = taken {
            had_active = true;
            push_unique(&mut killed_ids, v.control.session_id);
        }
        if let Some(ref s) = *active_guard {
            if s.role == "viewer" || role_filter.is_none() {
                had_active = true;
                if let Ok(parsed) = Uuid::parse_str(&s.session_id) {
                    push_unique(&mut killed_ids, parsed);
                }
                *active_guard = None;
            }
        }
        taken
    } else {
        None
    };

    if kill_host {
        *pending_consent_ui.lock().unwrap() = None;
        for (pending_id, tx) in pending_consents.lock().unwrap().drain() {
            push_unique(&mut killed_ids, pending_id);
            let _ = tx.send(ConsentDecision {
                granted: false,
                mode: ControlMode::View,
                clipboard_sync: false,
                remember_device: false,
            });
        }
    }

    if let Some(cur) = slot.current() {
        if role_filter.is_none_or(|k| cur.kind == k) {
            push_unique(&mut killed_ids, cur.session_id);
        }
    }

    KillSnapshot {
        had_active,
        host_ctrl,
        viewer_rt,
        killed_ids,
    }
}

/// Remove the matching pending consent sender first, and clear
/// `pending_consent_ui` ONLY if it belongs to the same `id` so a stale or
/// mismatched consent response can never wipe a newer peer's prompt.
fn take_pending_consent(
    pending_consents: &Mutex<HashMap<Uuid, oneshot::Sender<ConsentDecision>>>,
    pending_consent_ui: &Mutex<Option<PendingConsentPayload>>,
    id: Uuid,
) -> Option<oneshot::Sender<ConsentDecision>> {
    let tx = pending_consents.lock().unwrap().remove(&id)?;
    let sid = id.to_string();
    let mut pending = pending_consent_ui.lock().unwrap();
    if pending.as_ref().is_some_and(|p| p.session_id == sid) {
        *pending = None;
    }
    Some(tx)
}

pub fn init() {
    install_panic_hook();
}

pub fn session_active(app: &AppHandle) -> bool {
    app.try_state::<RemoteState>()
        .is_some_and(|s| s.session_active())
}

pub fn owns_host_session(app: &AppHandle, session_id: Uuid) -> bool {
    app.try_state::<RemoteState>()
        .is_some_and(|s| s.slot.owns(session_id, ActiveSlotKind::Host))
}

pub fn has_active_host_session(app: &AppHandle) -> bool {
    app.try_state::<RemoteState>().is_some_and(|s| {
        s.slot
            .current()
            .is_some_and(|cur| cur.kind == ActiveSlotKind::Host)
    })
}

pub fn kill(app: &AppHandle, reason: &str) {
    if let Some(state) = app.try_state::<RemoteState>() {
        state.kill_active(app, reason);
    }
}

pub fn kill_viewer(app: &AppHandle, reason: &str) {
    if let Some(state) = app.try_state::<RemoteState>() {
        state.kill_viewer(app, reason);
    }
}

pub fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<RemoteState>() {
        state.shutdown(app);
    }
}

fn emit_state(app: &AppHandle) {
    if let Some(state) = app.try_state::<RemoteState>() {
        let snap = state.snapshot(app);
        let _ = app.emit("remote://state", &snap);
    }
}

fn default_device_name() -> String {
    let raw = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "SayKnow Device".to_string());
    sanitize_device_name(&raw)
}

fn resolve_device_name(raw: &str) -> String {
    if raw.trim().is_empty() {
        default_device_name()
    } else {
        sanitize_device_name(raw)
    }
}

/// Discover primary LAN IPv4 address using a non-transmitting UDP route probe
/// (zero extra crates, no `getifaddrs`/`GetAdaptersAddresses`).
fn local_ipv4_addresses(port: u16) -> Vec<String> {
    let mut addrs = Vec::new();
    if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("1.1.1.1:80").is_ok() {
            if let Ok(SocketAddr::V4(local)) = sock.local_addr() {
                if !local.ip().is_loopback() && !local.ip().is_unspecified() {
                    addrs.push(format!("{}:{port}", local.ip()));
                }
            }
        }
    }
    if addrs.is_empty() {
        addrs.push(format!("127.0.0.1:{port}"));
    }
    addrs
}

fn register_kill_shortcut(app: &AppHandle, flag: &AtomicBool) {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
    let sc = crate::global_shortcuts::remote_kill_shortcut();
    // Unregister stale binding first if a previous session exited abruptly.
    let _ = app.global_shortcut().unregister(sc);
    let ok = match app.global_shortcut().on_shortcut(sc, |app, _sc, ev| {
        if ev.state() == ShortcutState::Pressed {
            crate::remote::kill(app, "shortcut");
        }
    }) {
        Ok(()) => true,
        Err(e) => {
            log::warn!("remote kill shortcut unavailable: {e}");
            false
        }
    };
    flag.store(ok, Ordering::SeqCst);
    if let Some(st) = app.try_state::<crate::global_shortcuts::Status>() {
        st.set_dynamic_status(crate::global_shortcuts::REMOTE_KILL_SHORTCUT_ID, Some(ok));
    }
}

fn unregister_kill_shortcut(app: &AppHandle, flag: &AtomicBool) {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let sc = crate::global_shortcuts::remote_kill_shortcut();
    let _ = app.global_shortcut().unregister(sc);
    flag.store(false, Ordering::SeqCst);
    if let Some(st) = app.try_state::<crate::global_shortcuts::Status>() {
        st.set_dynamic_status(crate::global_shortcuts::REMOTE_KILL_SHORTCUT_ID, None);
    }
}

fn attach_clipboard_tap(app: &AppHandle, tx: tokio::sync::mpsc::Sender<String>) {
    if let Some(clip) = app.try_state::<Arc<crate::clipboard::ClipboardHandle>>() {
        clip.set_remote_tap(Some(tx));
    }
}

fn detach_clipboard_tap(app: &AppHandle) {
    if let Some(clip) = app.try_state::<Arc<crate::clipboard::ClipboardHandle>>() {
        clip.set_remote_tap(None);
    }
}

fn write_remote_clipboard_to_os(app: &AppHandle, text: &str) {
    if let Some(clip) = app.try_state::<Arc<crate::clipboard::ClipboardHandle>>() {
        if let Err(e) = clip.write_remote_text(app, text) {
            log::warn!("remote clipboard write failed: {e}");
        }
    }
}

struct TauriHostHooks {
    app: AppHandle,
    slot: Arc<ActiveSessionSlot>,
    pending_consents: Arc<Mutex<HashMap<Uuid, oneshot::Sender<ConsentDecision>>>>,
    pending_consent_ui: Arc<Mutex<Option<PendingConsentPayload>>>,
    active_summary: Arc<Mutex<Option<ActiveSessionSummary>>>,
    host_control: Arc<Mutex<Option<HostSessionControl>>>,
    kill_shortcut_registered: Arc<AtomicBool>,
    ui_effects_mu: Arc<Mutex<()>>,
    notification_templates: Arc<Mutex<(String, String)>>,
}

impl TauriHostHooks {
    fn owns_host_slot(&self, session_id: Uuid) -> bool {
        self.slot.owns(session_id, ActiveSlotKind::Host)
    }
}

/// Serialize Host activation side effects (global kill shortcut + clipboard
/// tap) against concurrent `kill_active` teardown: acquires `ui_effects_mu`
/// and runs `activate` ONLY if `session_id` still owns the Host slot.
fn sync_host_activation_effects<F: FnOnce()>(
    slot: &ActiveSessionSlot,
    ui_effects_mu: &Mutex<()>,
    session_id: Uuid,
    activate: F,
) -> bool {
    let _guard = ui_effects_mu.lock().unwrap();
    if !slot.owns(session_id, ActiveSlotKind::Host) {
        return false;
    }
    activate();
    true
}

/// Serialize Host teardown side effects (clipboard tap detach + global kill
/// shortcut unregister) against concurrent activation: runs `teardown` ONLY
/// when no Host session currently owns the slot so a stale teardown never
/// disrupts a newer Host session, while racing `kill_active` can never be
/// overtaken by an older session's `on_session_active`.
fn sync_host_teardown_effects<F: FnOnce()>(
    slot: &ActiveSessionSlot,
    ui_effects_mu: &Mutex<()>,
    teardown: F,
) -> bool {
    let _guard = ui_effects_mu.lock().unwrap();
    if slot
        .current()
        .is_some_and(|s| s.kind == ActiveSlotKind::Host)
    {
        return false;
    }
    teardown();
    true
}

/// Serialize Viewer `remote_tap` attach/detach under `ui_effects_mu` with exact
/// Viewer slot ownership so a concurrent `kill_active` can neither leak a dead
/// `mpsc::Sender` into `ClipboardHandle.remote_tap` nor clobber a newer session.
fn sync_viewer_tap_effect<F: FnOnce()>(
    slot: &ActiveSessionSlot,
    ended: &AtomicBool,
    ui_effects_mu: &Mutex<()>,
    session_id: Uuid,
    apply: F,
) -> bool {
    let _guard = ui_effects_mu.lock().unwrap();
    if ended.load(Ordering::SeqCst) || !slot.owns(session_id, ActiveSlotKind::Viewer) {
        return false;
    }
    apply();
    true
}

/// Detach `ClipboardHandle.remote_tap` under `ui_effects_mu` ONLY when no
/// active session (Host or Viewer) currently holds the slot.
fn sync_idle_tap_detach<F: FnOnce()>(
    slot: &ActiveSessionSlot,
    ui_effects_mu: &Mutex<()>,
    detach: F,
) -> bool {
    let _guard = ui_effects_mu.lock().unwrap();
    if slot.is_busy() {
        return false;
    }
    detach();
    true
}

/// Pure, unit-testable publication guard for Host `on_control_ready`: installs
/// `HostSessionControl` under `host_control` ONLY if `session_id` still owns
/// the Host slot, preventing a cancelled pre-active Host from overwriting a
/// newer session or running while Host mode is OFF.
fn try_publish_host_control(
    slot: &ActiveSessionSlot,
    host_control: &Mutex<Option<HostSessionControl>>,
    ctrl: HostSessionControl,
) -> bool {
    let mut guard = host_control.lock().unwrap();
    if !slot.owns(ctrl.session_id, ActiveSlotKind::Host) {
        return false;
    }
    *guard = Some(ctrl);
    true
}

impl HostSessionHooks for TauriHostHooks {
    fn request_consent(&self, req: ConsentRequest) -> oneshot::Receiver<ConsentDecision> {
        let (tx, rx) = oneshot::channel();
        if !self.owns_host_slot(req.session_id) {
            let _ = tx.send(ConsentDecision {
                granted: false,
                mode: ControlMode::View,
                clipboard_sync: false,
                remember_device: false,
            });
            return rx;
        }
        self.pending_consents
            .lock()
            .unwrap()
            .insert(req.session_id, tx);
        let payload = PendingConsentPayload {
            session_id: req.session_id.to_string(),
            peer_device_id: req.peer_device_id.to_string(),
            peer_name: req.peer_name,
            is_trusted: req.is_trusted,
            viewer_wants_remember: req.viewer_wants_remember,
            default_clipboard_sync: req.default_clipboard_sync,
        };
        *self.pending_consent_ui.lock().unwrap() = Some(payload.clone());
        let _ = self.app.emit("remote://consent", &payload);
        crate::restore_popover(&self.app);
        let consent_body = {
            let templates = self.notification_templates.lock().unwrap();
            format_notification(&templates.0, &payload.peer_name)
        };
        windows_ui::send_host_notification(&self.app, "SayKnow Kit", &consent_body);
        emit_state(&self.app);
        rx
    }

    fn can_inject_control(&self) -> bool {
        remote_permissions_status().accessibility
    }

    fn acquire_power_guard(&self) -> Box<dyn PowerGuard> {
        #[cfg(target_os = "macos")]
        {
            macos::acquire_power_guard()
        }
        #[cfg(target_os = "windows")]
        {
            windows::acquire_power_guard()
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            Box::new(NoopPowerGuard)
        }
    }

    fn on_session_active(
        &self,
        session_id: Uuid,
        peer_name: &str,
        peer_os: PeerOs,
        mode: ControlMode,
        clipboard_sync: bool,
        auto_approved: bool,
    ) {
        let clean_name = sanitize_device_name(peer_name);
        let clip_sender = {
            let h_guard = self.host_control.lock().unwrap();
            let mut active_guard = self.active_summary.lock().unwrap();
            if !self.owns_host_slot(session_id)
                || h_guard
                    .as_ref()
                    .is_none_or(|c| c.session_id != session_id)
            {
                return;
            }
            {
                let mut pending = self.pending_consent_ui.lock().unwrap();
                if pending
                    .as_ref()
                    .is_some_and(|p| p.session_id == session_id.to_string())
                {
                    *pending = None;
                }
            }
            *active_guard = Some(ActiveSessionSummary {
                session_id: session_id.to_string(),
                role: "host",
                peer_name: clean_name.clone(),
                peer_os,
                mode,
                clipboard_sync,
                auto_approved,
            });
            h_guard.as_ref().map(|c| c.local_clipboard_sender())
        };
        if !self.owns_host_slot(session_id) {
            return;
        }
        // `open_remote_indicator` re-verifies `owns_host_session(session_id)`
        // on the main thread right before creating/showing the pill, and
        // `sync_host_activation_effects` serializes shortcut + clipboard tap
        // against `kill_active` under `ui_effects_mu`.
        windows_ui::open_remote_indicator(&self.app, session_id);
        let activated = sync_host_activation_effects(
            &self.slot,
            &self.ui_effects_mu,
            session_id,
            || {
                register_kill_shortcut(&self.app, &self.kill_shortcut_registered);
                if clipboard_sync {
                    if let Some(tx) = clip_sender {
                        attach_clipboard_tap(&self.app, tx);
                    }
                } else {
                    detach_clipboard_tap(&self.app);
                }
            },
        );
        if !activated {
            return;
        }
        crate::refresh_tray_menu(&self.app);
        if auto_approved && self.owns_host_slot(session_id) {
            let connected_body = {
                let templates = self.notification_templates.lock().unwrap();
                format_notification(&templates.1, &clean_name)
            };
            windows_ui::send_host_notification(&self.app, "SayKnow Kit", &connected_body);
            let _ = self.app.emit("remote://auto-approved", &clean_name);
        }
        emit_state(&self.app);
    }

    fn on_clipboard_sync_changed(&self, session_id: Uuid, enabled: bool) {
        let clip_sender = {
            let h_guard = self.host_control.lock().unwrap();
            if !self.owns_host_slot(session_id) {
                return;
            }
            h_guard
                .as_ref()
                .filter(|c| c.session_id == session_id)
                .map(|c| c.local_clipboard_sender())
        };
        let applied = sync_host_activation_effects(
            &self.slot,
            &self.ui_effects_mu,
            session_id,
            || {
                if enabled {
                    if let Some(tx) = clip_sender {
                        attach_clipboard_tap(&self.app, tx);
                    }
                } else {
                    detach_clipboard_tap(&self.app);
                }
            },
        );
        if !applied {
            return;
        }
        let sid = session_id.to_string();
        if let Some(s) = self.active_summary.lock().unwrap().as_mut() {
            if s.role == "host" && s.session_id == sid {
                s.clipboard_sync = enabled;
            }
        }
        emit_state(&self.app);
    }

    fn on_remote_clipboard_received(&self, session_id: Uuid, text: String) {
        if !self.owns_host_slot(session_id) {
            return;
        }
        write_remote_clipboard_to_os(&self.app, &text);
        let _ = self.app.emit("remote://clipboard-received", text.len());
    }

    fn on_clipboard_too_large(&self, session_id: Uuid, bytes: usize) {
        if !self.owns_host_slot(session_id) {
            return;
        }
        let _ = self.app.emit("remote://clipboard-too-large", bytes);
    }

    fn on_session_ended(&self, session_id: Uuid, reason: &str) {
        let sid = session_id.to_string();
        self.pending_consents.lock().unwrap().remove(&session_id);
        {
            let mut pending = self.pending_consent_ui.lock().unwrap();
            if pending.as_ref().is_some_and(|p| p.session_id == sid) {
                *pending = None;
            }
        }
        let owned_active = {
            let mut active = self.active_summary.lock().unwrap();
            let matches = active
                .as_ref()
                .is_some_and(|s| s.role == "host" && s.session_id == sid);
            if matches {
                *active = None;
            }
            matches
        };
        let owned_ctrl = {
            let mut ctrl = self.host_control.lock().unwrap();
            let matches = ctrl.as_ref().is_some_and(|c| c.session_id == session_id);
            if matches {
                *ctrl = None;
            }
            matches
        };
        if owned_active || owned_ctrl {
            sync_host_teardown_effects(&self.slot, &self.ui_effects_mu, || {
                unregister_kill_shortcut(&self.app, &self.kill_shortcut_registered);
            });
            sync_idle_tap_detach(&self.slot, &self.ui_effects_mu, || {
                detach_clipboard_tap(&self.app);
            });
            if !self
                .slot
                .current()
                .is_some_and(|s| s.kind == ActiveSlotKind::Host)
            {
                windows_ui::close_remote_indicator(&self.app);
            }
            let _ = self.app.emit("remote://ended", reason);
        }
        crate::refresh_tray_menu(&self.app);
        log::info!(
            "remote host: session={} ended reason={reason}",
            short_id(session_id)
        );
        emit_state(&self.app);
    }
}

struct ViewerPeerMeta {
    peer_name: String,
    peer_os: PeerOs,
}

/// Pure, unit-testable ownership helper for Viewer `on_clipboard_sync_changed`:
/// returns `true` iff `session_id` still owns the active Viewer slot (and
/// updates `active_summary` only when it matches `session_id`). Prevents a
/// draining post-kill Viewer task from detaching a newer session's tap or
/// clobbering its `clipboard_sync`.
fn apply_viewer_clipboard_sync_change(
    slot: &ActiveSessionSlot,
    ended: &AtomicBool,
    session_id: Uuid,
    active_summary: &Mutex<Option<ActiveSessionSummary>>,
    enabled: bool,
) -> bool {
    if ended.load(Ordering::SeqCst)
        || !slot
            .current()
            .is_some_and(|s| s.session_id == session_id && s.kind == ActiveSlotKind::Viewer)
    {
        return false;
    }
    let sid = session_id.to_string();
    if let Some(s) = active_summary.lock().unwrap().as_mut() {
        if s.role == "viewer" && s.session_id == sid {
            s.clipboard_sync = enabled;
        }
    }
    true
}

/// Pure, unit-testable ownership helper for Viewer `on_ended`: marks `ended`
/// under the `(viewer, active_summary)` lock order, clears only entries owned
/// by `session_id`, and returns `true` iff this session actually owned live
/// state (so stale draining teardown never detaches a newer session's tap or
/// emits a spurious `remote://ended`).
fn apply_viewer_ended(
    viewer_slot: Option<&Mutex<Option<ViewerRuntime>>>,
    active_summary: &Mutex<Option<ActiveSessionSummary>>,
    ended: &AtomicBool,
    session_id: Uuid,
) -> bool {
    let sid = session_id.to_string();
    let mut v_guard = viewer_slot.map(|m| m.lock().unwrap());
    let mut active_guard = active_summary.lock().unwrap();
    ended.store(true, Ordering::SeqCst);
    let owned_viewer = v_guard
        .as_deref_mut()
        .is_some_and(|opt| {
            let matches = opt
                .as_ref()
                .is_some_and(|rt| rt.control.session_id == session_id);
            if matches {
                *opt = None;
            }
            matches
        });
    let owned_summary = active_guard
        .as_ref()
        .is_some_and(|s| s.role == "viewer" && s.session_id == sid);
    if owned_summary {
        *active_guard = None;
    }
    owned_viewer || owned_summary
}

/// Pure, unit-testable publication helper for `remote_connect`: checks `ended`,
/// `slot`, and `task_finished` atomically inside the `(viewer, active_summary)`
/// lock order so a fast Host deny / TCP drop can neither publish a zombie
/// Viewer nor leave `active_summary` wedged.
#[allow(clippy::too_many_arguments)]
fn try_publish_viewer_summary(
    slot: &ActiveSessionSlot,
    ended: &AtomicBool,
    task_finished: bool,
    session_id: Uuid,
    peer_name: &str,
    peer_os: PeerOs,
    active_guard: &mut Option<ActiveSessionSummary>,
) -> Result<ActiveSessionSummary, &'static str> {
    let sid = session_id.to_string();
    let still_active = !ended.load(Ordering::SeqCst)
        && slot
            .current()
            .is_some_and(|s| s.session_id == session_id && s.kind == ActiveSlotKind::Viewer)
        && !task_finished;
    if !still_active {
        if active_guard
            .as_ref()
            .is_some_and(|s| s.role == "viewer" && s.session_id == sid)
        {
            *active_guard = None;
        }
        return Err("remote_session_ended");
    }
    let (mode, clipboard_sync) = active_guard
        .as_ref()
        .filter(|s| s.role == "viewer" && s.session_id == sid)
        .map(|s| (s.mode, s.clipboard_sync))
        .unwrap_or((ControlMode::View, false));
    let next = ActiveSessionSummary {
        session_id: sid,
        role: "viewer",
        peer_name: peer_name.to_string(),
        peer_os,
        mode,
        clipboard_sync,
        auto_approved: false,
    };
    *active_guard = Some(next.clone());
    Ok(next)
}

struct TauriViewerHooks {
    app: AppHandle,
    session_id: Uuid,
    slot: Arc<ActiveSessionSlot>,
    ended: Arc<AtomicBool>,
    ipc: Arc<Mutex<ViewerIpcBridge>>,
    active_summary: Arc<Mutex<Option<ActiveSessionSummary>>>,
    local_clip_tx: Arc<Mutex<Option<tokio::sync::mpsc::Sender<String>>>>,
    peer_meta: Arc<Mutex<ViewerPeerMeta>>,
    ui_effects_mu: Arc<Mutex<()>>,
}

impl TauriViewerHooks {
    fn owns_viewer_slot(&self) -> bool {
        !self.ended.load(Ordering::SeqCst)
            && self
                .slot
                .current()
                .is_some_and(|s| s.session_id == self.session_id && s.kind == ActiveSlotKind::Viewer)
    }
}

impl ViewerSessionHooks for TauriViewerHooks {
    fn starts_ipc_subscribed(&self) -> bool {
        false
    }

    fn on_authenticated(
        &self,
        _session_id: Uuid,
        peer_name: &str,
        peer_os: PeerOs,
        local_clip_tx: tokio::sync::mpsc::Sender<String>,
    ) {
        {
            let mut meta = self.peer_meta.lock().unwrap();
            meta.peer_name = peer_name.to_string();
            meta.peer_os = peer_os;
        }
        *self.local_clip_tx.lock().unwrap() = Some(local_clip_tx);
    }

    fn on_ipc_raw(&self, bytes: Vec<u8>) {
        if !self.owns_viewer_slot() {
            return;
        }
        self.ipc.lock().unwrap().send_or_cache(bytes);
    }

    fn on_consent(&self, consent: ConsentMsg) {
        let state = self.app.try_state::<RemoteState>();
        let _v_guard = state.as_ref().map(|st| st.viewer.lock().unwrap());
        let mut active_guard = self.active_summary.lock().unwrap();
        if !self.owns_viewer_slot() {
            return;
        }
        let mut attach_tx: Option<tokio::sync::mpsc::Sender<String>> = None;
        let mut should_detach = false;
        if consent.state == protocol::ConsentState::Granted {
            if consent.clipboard_sync {
                attach_tx = self.local_clip_tx.lock().unwrap().clone();
            } else {
                should_detach = true;
            }
            let meta = self.peer_meta.lock().unwrap();
            *active_guard = Some(ActiveSessionSummary {
                session_id: self.session_id.to_string(),
                role: "viewer",
                peer_name: meta.peer_name.clone(),
                peer_os: meta.peer_os,
                mode: consent.mode,
                clipboard_sync: consent.clipboard_sync,
                auto_approved: false,
            });
        } else {
            should_detach = true;
        }
        drop(active_guard);
        drop(_v_guard);
        sync_viewer_tap_effect(
            &self.slot,
            &self.ended,
            &self.ui_effects_mu,
            self.session_id,
            || {
                if let Some(tx) = attach_tx {
                    attach_clipboard_tap(&self.app, tx);
                } else if should_detach {
                    detach_clipboard_tap(&self.app);
                }
            },
        );
        let _ = self.app.emit("remote://viewer-consent", &consent);
        emit_state(&self.app);
    }

    fn on_topology(&self, monitors: Vec<MonitorInfo>) {
        if !self.owns_viewer_slot() {
            return;
        }
        self.ipc.lock().unwrap().last_topology = monitors.clone();
        let _ = self.app.emit("remote://topology", &monitors);
    }

    fn on_cursor(&self, cursor: protocol::CursorMsg) {
        if !self.owns_viewer_slot() {
            return;
        }
        let _ = self.app.emit("remote://cursor", &cursor);
    }

    fn on_remote_clipboard_received(&self, text: String) {
        if !self.owns_viewer_slot() {
            return;
        }
        write_remote_clipboard_to_os(&self.app, &text);
        let _ = self.app.emit("remote://clipboard-received", text.len());
    }

    fn on_clipboard_too_large(&self, bytes: usize) {
        if !self.owns_viewer_slot() {
            return;
        }
        let _ = self.app.emit("remote://clipboard-too-large", bytes);
    }

    fn on_clipboard_sync_changed(&self, enabled: bool) {
        if !apply_viewer_clipboard_sync_change(
            &self.slot,
            &self.ended,
            self.session_id,
            &self.active_summary,
            enabled,
        ) {
            return;
        }
        let tx = if enabled {
            self.local_clip_tx.lock().unwrap().clone()
        } else {
            None
        };
        if !sync_viewer_tap_effect(
            &self.slot,
            &self.ended,
            &self.ui_effects_mu,
            self.session_id,
            || {
                if enabled {
                    if let Some(sender) = tx {
                        attach_clipboard_tap(&self.app, sender);
                    }
                } else {
                    detach_clipboard_tap(&self.app);
                }
            },
        ) {
            return;
        }
        emit_state(&self.app);
    }

    fn on_ended(&self, reason: &str) {
        let state = self.app.try_state::<RemoteState>();
        let owned = apply_viewer_ended(
            state.as_deref().map(|st| &st.viewer),
            &self.active_summary,
            &self.ended,
            self.session_id,
        );
        if owned {
            sync_idle_tap_detach(&self.slot, &self.ui_effects_mu, || {
                detach_clipboard_tap(&self.app);
            });
            crate::refresh_tray_menu(&self.app);
            let _ = self.app.emit("remote://ended", reason);
            emit_state(&self.app);
        }
    }
}

// --- Tauri commands ---

#[tauri::command]
pub fn remote_state(app: AppHandle, state: State<'_, RemoteState>) -> RemoteStateSnapshot {
    state.snapshot(&app)
}

fn update_notification_templates(state: &RemoteState, prefs: &HostPrefsInput) {
    let mut tpl = state.notification_templates.lock().unwrap();
    if let Some(c) = prefs
        .consent_notification_template
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        tpl.0 = c.to_string();
    }
    if let Some(a) = prefs
        .connected_notification_template
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        tpl.1 = a.to_string();
    }
}

#[tauri::command]
pub fn remote_update_host_prefs(
    app: AppHandle,
    state: State<'_, RemoteState>,
    prefs: HostPrefsInput,
) -> RemoteStateSnapshot {
    update_notification_templates(&state, &prefs);
    *state.host_prefs.lock().unwrap() = HostPrefsInput {
        device_name: resolve_device_name(&prefs.device_name),
        ..prefs
    };
    state.snapshot(&app)
}

#[tauri::command]
pub async fn remote_start_host(
    app: AppHandle,
    state: State<'_, RemoteState>,
    prefs: Option<HostPrefsInput>,
) -> Result<RemoteStateSnapshot, String> {
    let cap = HostCapability::current();
    if !cap.supported {
        return Err(cap.reason_code.unwrap_or("host_unsupported").to_string());
    }
    if let Some(p) = prefs {
        update_notification_templates(&state, &p);
        *state.host_prefs.lock().unwrap() = HostPrefsInput {
            device_name: resolve_device_name(&p.device_name),
            ..p
        };
    }
    let Some(start_gen) = begin_host_start(&state.listener, &state.host_generation) else {
        return Ok(state.snapshot(&app));
    };

    // Rotate PIN on Host start.
    state
        .pin_state
        .lock()
        .unwrap()
        .regenerate(Instant::now())
        .map_err(|e| e.to_string())?;

    let acceptor = build_server_acceptor().map_err(|e| e.to_string())?;
    let (listener, port) = bind_host_tcp(DEFAULT_TCP_PORT)
        .await
        .map_err(|e| e.to_string())?;

    let store = state.trusted_store(&app);
    let self_id = store.lock().unwrap().self_device_id();
    let dev_name = state.host_prefs.lock().unwrap().device_name.clone();

    let discovery = DiscoveryResponder::start(
        SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, DISCOVERY_UDP_PORT)),
        self_id,
        dev_name,
        port,
    )
    .await
    .ok();

    // Fast pre-spawn check: if `remote_stop_host`/`shutdown` or a concurrent
    // `remote_start_host` won the race during `.await`, clean up without spawning.
    if state.host_generation.load(Ordering::SeqCst) != start_gen
        || state.listener.lock().unwrap().is_some()
    {
        if let Some(disc) = discovery {
            disc.stop();
        }
        drop(listener);
        return Ok(state.snapshot(&app));
    }

    let stop = HostStopSignal::new();
    let stop_loop = stop.clone();
    let slot = state.slot.clone();
    let pin_state = state.pin_state.clone();
    let host_prefs = state.host_prefs.clone();
    let host_control = state.host_control.clone();
    let pending_consents = state.pending_consents.clone();
    let pending_consent_ui = state.pending_consent_ui.clone();
    let active_summary = state.active_summary.clone();
    let kill_shortcut_registered = state.kill_shortcut_registered.clone();
    let ui_effects_mu = state.ui_effects_mu.clone();
    let notification_templates = state.notification_templates.clone();
    let app_loop = app.clone();

    let task = tokio::spawn(async move {
        let hs_gate = Arc::new(Semaphore::new(1));
        let mut last_activity = Instant::now();
        while !stop_loop.is_stopped() {
            if !slot.is_busy() && last_activity.elapsed() >= HOST_IDLE_AUTO_OFF {
                log::info!("remote host: auto-off after 10 min idle");
                break;
            }
            match tokio::time::timeout(Duration::from_secs(1), listener.accept()).await {
                Ok(Ok((tcp, _))) => {
                    if stop_loop.is_stopped() {
                        break;
                    }
                    last_activity = Instant::now();
                    let acceptor = acceptor.clone();
                    let hs_gate = hs_gate.clone();
                    let slot = slot.clone();
                    let store = store.clone();
                    let pin_state = pin_state.clone();
                    let p = host_prefs.lock().unwrap().clone();
                    let opts = HostSessionOptions {
                        device_name: p.device_name,
                        clipboard_sync: p.clipboard_sync,
                        auto_approve_trusted: p.auto_approve_trusted,
                        trusted_auto_mode: p.trusted_auto_mode,
                        host_stop: stop_loop.clone(),
                        ..Default::default()
                    };
                    let hooks: Arc<dyn HostSessionHooks> = Arc::new(TauriHostHooks {
                        app: app_loop.clone(),
                        slot: slot.clone(),
                        pending_consents: pending_consents.clone(),
                        pending_consent_ui: pending_consent_ui.clone(),
                        active_summary: active_summary.clone(),
                        host_control: host_control.clone(),
                        kill_shortcut_registered: kill_shortcut_registered.clone(),
                        ui_effects_mu: ui_effects_mu.clone(),
                        notification_templates: notification_templates.clone(),
                    });
                    let ctrl_slot = host_control.clone();
                    let app_for_conn = app_loop.clone();
                    tokio::spawn(async move {
                        #[cfg(target_os = "macos")]
                        let source_factory: Arc<dyn Fn() -> Arc<dyn backend::VideoSource> + Send + Sync> = {
                            let app_for_src = app_for_conn.clone();
                            Arc::new(move || macos::create_video_source(app_for_src.clone()))
                        };
                        #[cfg(target_os = "windows")]
                        let source_factory: Arc<dyn Fn() -> Arc<dyn backend::VideoSource> + Send + Sync> =
                            Arc::new(windows::create_video_source);
                        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                        let source_factory: Arc<dyn Fn() -> Arc<dyn backend::VideoSource> + Send + Sync> =
                            Arc::new(|| Arc::new(FakeSource::new(60, Duration::from_millis(33))));

                        let app_after = app_for_conn.clone();
                        #[cfg(target_os = "macos")]
                        let injector_factory: Arc<dyn Fn() -> Arc<dyn InputInjector> + Send + Sync> = {
                            let use_ctrl_space = p.korean_toggle_ctrl_space;
                            Arc::new(move || {
                                macos::create_input_injector(app_for_conn.clone(), use_ctrl_space)
                            })
                        };
                        #[cfg(target_os = "windows")]
                        let injector_factory: Arc<dyn Fn() -> Arc<dyn InputInjector> + Send + Sync> = {
                            let _ = &app_for_conn;
                            Arc::new(windows::create_input_injector)
                        };
                        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                        let injector_factory: Arc<dyn Fn() -> Arc<dyn InputInjector> + Send + Sync> = {
                            let _ = &app_for_conn;
                            Arc::new(|| RecordingInjector::new(false))
                        };

                        let slot_for_ready = slot.clone();
                        let _ = handle_host_connection(
                            tcp,
                            acceptor,
                            hs_gate,
                            slot,
                            store,
                            pin_state,
                            opts,
                            source_factory,
                            injector_factory,
                            hooks,
                            Arc::new(move |c| {
                                try_publish_host_control(&slot_for_ready, &ctrl_slot, c)
                            }),
                        )
                        .await;
                        // Broadcast refreshed Host state on connection exit so
                        // PIN rotations (5th wrong PIN / single-use / TTL) reach
                        // the Host UI even when auth fails before session start.
                        emit_state(&app_after);
                    });
                }
                Ok(Err(_)) => break,
                Err(_) => {
                    if slot.is_busy() {
                        last_activity = Instant::now();
                    }
                    if pin_state
                        .lock()
                        .unwrap()
                        .refresh_if_expired(Instant::now())
                        .unwrap_or(false)
                    {
                        emit_state(&app_loop);
                    }
                }
            }
        }
        if let Some(st) = app_loop.try_state::<RemoteState>() {
            if stop_listener_if_matching(&st.listener, &st.host_generation, &stop_loop) {
                emit_state(&app_loop);
            }
        }
    });

    let running = RunningHostListener {
        port,
        stop,
        task,
        discovery,
    };
    if !try_install_host_listener(&state.listener, &state.host_generation, start_gen, running) {
        return Ok(state.snapshot(&app));
    }
    let snap = state.snapshot(&app);
    let _ = app.emit("remote://state", &snap);
    Ok(snap)
}

#[tauri::command]
pub fn remote_stop_host(app: AppHandle, state: State<'_, RemoteState>) -> RemoteStateSnapshot {
    // Stop listener + UDP discovery BEFORE tearing down any active Host session
    // so no new LAN peer can reconnect during capture stop.
    state.stop_listener_inner();
    state.kill_active_for_role(&app, "host_stopped", Some(ActiveSlotKind::Host));
    let snap = state.snapshot(&app);
    let _ = app.emit("remote://state", &snap);
    snap
}

#[tauri::command]
pub fn remote_respond_consent(
    app: AppHandle,
    state: State<'_, RemoteState>,
    session_id: String,
    granted: bool,
    mode: ControlMode,
    clipboard_sync: bool,
    remember_device: bool,
) -> Result<(), String> {
    let id = Uuid::parse_str(&session_id).map_err(|_| "invalid session_id".to_string())?;
    let tx = take_pending_consent(&state.pending_consents, &state.pending_consent_ui, id)
        .ok_or_else(|| "no pending consent for session".to_string())?;
    let _ = tx.send(ConsentDecision {
        granted,
        mode,
        clipboard_sync,
        remember_device,
    });
    emit_state(&app);
    Ok(())
}

#[tauri::command]
pub async fn remote_discover_hosts(
    app: AppHandle,
    state: State<'_, RemoteState>,
) -> Result<Vec<DiscoveredHost>, String> {
    let store = state.trusted_store(&app);
    let snap = store.lock().unwrap().clone();
    let self_id = snap.self_device_id();
    discover_lan_hosts(Duration::from_millis(900), self_id, Some(&snap))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remote_connect(
    app: AppHandle,
    state: State<'_, RemoteState>,
    address: String,
    pin: Option<String>,
    remember_device: bool,
    device_name: Option<String>,
) -> Result<ActiveSessionSummary, String> {
    let addr: SocketAddr = address
        .parse()
        .map_err(|_| "invalid IPv4 host:port address".to_string())?;
    if !addr.is_ipv4() {
        return Err("only IPv4 LAN addresses are supported in v1".to_string());
    }
    let connector = build_client_connector().map_err(|e| e.to_string())?;
    let store = state.trusted_store(&app);
    let name = device_name
        .filter(|s| !s.trim().is_empty())
        .map(|s| sanitize_device_name(&s))
        .unwrap_or_else(|| state.host_prefs.lock().unwrap().device_name.clone());

    let session_id = Uuid::new_v4();
    let ended = Arc::new(AtomicBool::new(false));
    let ipc = Arc::new(Mutex::new(ViewerIpcBridge::default()));
    let local_clip_slot: Arc<Mutex<Option<tokio::sync::mpsc::Sender<String>>>> =
        Arc::new(Mutex::new(None));
    let peer_meta = Arc::new(Mutex::new(ViewerPeerMeta {
        peer_name: addr.to_string(),
        peer_os: PeerOs::Other,
    }));
    let hooks: Arc<dyn ViewerSessionHooks> = Arc::new(TauriViewerHooks {
        app: app.clone(),
        session_id,
        slot: state.slot.clone(),
        ended: ended.clone(),
        ipc: ipc.clone(),
        active_summary: state.active_summary.clone(),
        local_clip_tx: local_clip_slot.clone(),
        peer_meta: peer_meta.clone(),
        ui_effects_mu: state.ui_effects_mu.clone(),
    });

    let (control, task) = connect_viewer(
        ViewerConnectOptions {
            session_id: Some(session_id),
            addr,
            device_name: name,
            pin,
            remember_device,
            heartbeat_deadman: protocol::HEARTBEAT_DEADMAN,
        },
        connector,
        state.slot.clone(),
        store,
        hooks,
    )
    .await
    .map_err(|e| e.to_string())?;

    let clip_tx = control.local_clipboard_sender();
    *local_clip_slot.lock().unwrap() = Some(clip_tx.clone());

    // Synchronize publication with `TauriViewerHooks::on_ended` using the
    // canonical `(viewer, active_summary)` lock order so a fast Host deny or
    // TCP drop cannot publish a zombie Viewer or leave `active_summary` wedged.
    let summary = {
        let mut v_guard = state.viewer.lock().unwrap();
        let mut active_guard = state.active_summary.lock().unwrap();
        match try_publish_viewer_summary(
            &state.slot,
            &ended,
            task.is_finished(),
            session_id,
            &control.peer_name,
            control.peer_os,
            &mut active_guard,
        ) {
            Ok(next) => {
                *v_guard = Some(ViewerRuntime {
                    control,
                    ipc,
                    task,
                });
                next
            }
            Err(err) => {
                drop(active_guard);
                drop(v_guard);
                control.disconnect("aborted");
                task.abort();
                state.slot.release(session_id);
                emit_state(&app);
                return Err(err.to_string());
            }
        }
    };
    if summary.clipboard_sync {
        sync_viewer_tap_effect(
            &state.slot,
            &ended,
            &state.ui_effects_mu,
            session_id,
            || attach_clipboard_tap(&app, clip_tx),
        );
    }
    crate::refresh_tray_menu(&app);
    emit_state(&app);
    Ok(summary)
}

fn parse_role_filter(role: Option<&str>) -> Option<ActiveSlotKind> {
    match role {
        Some("host") => Some(ActiveSlotKind::Host),
        Some("viewer") => Some(ActiveSlotKind::Viewer),
        _ => None,
    }
}

fn apply_clipboard_sync_command(
    viewer: &Mutex<Option<ViewerRuntime>>,
    host_control: &Mutex<Option<HostSessionControl>>,
    enabled: bool,
    role_filter: Option<ActiveSlotKind>,
) -> bool {
    let mut updated = false;
    if role_filter != Some(ActiveSlotKind::Host) {
        let viewer_ctrl = viewer.lock().unwrap().as_ref().map(|rt| rt.control.clone());
        if let Some(ctrl) = viewer_ctrl {
            ctrl.set_clipboard_sync(enabled);
            updated = true;
        }
    }
    if role_filter != Some(ActiveSlotKind::Viewer) {
        let host_ctrl = host_control.lock().unwrap().clone();
        if let Some(ctrl) = host_ctrl {
            ctrl.set_clipboard_sync(enabled);
            updated = true;
        }
    }
    updated
}

#[tauri::command]
pub fn remote_disconnect(
    app: AppHandle,
    state: State<'_, RemoteState>,
    reason: Option<String>,
    role: Option<String>,
) {
    let r = reason.unwrap_or_else(|| "viewer_disconnect".to_string());
    state.kill_active_for_role(&app, &r, parse_role_filter(role.as_deref()));
}

#[tauri::command]
pub fn remote_subscribe(
    app: AppHandle,
    state: State<'_, RemoteState>,
    channel: Channel<InvokeResponseBody>,
) -> Result<Vec<MonitorInfo>, String> {
    let guard = state.viewer.lock().unwrap();
    let rt = guard
        .as_ref()
        .ok_or_else(|| "no active viewer session".to_string())?;
    let monitors = rt.ipc.lock().unwrap().attach_channel(channel);
    rt.control.attach_ipc_channel();
    if !monitors.is_empty() {
        let _ = app.emit_to(
            windows_ui::VIEWER_WINDOW_LABEL,
            "remote://topology",
            &monitors,
        );
    }
    Ok(monitors)
}

#[tauri::command]
pub fn remote_ack(state: State<'_, RemoteState>, seq: u32) {
    if let Some(rt) = state.viewer.lock().unwrap().as_ref() {
        rt.control.ack_frame(seq);
    }
}

#[tauri::command]
pub fn remote_stream_control(
    state: State<'_, RemoteState>,
    paused: Option<bool>,
    keyframe_epoch: Option<u32>,
) {
    if let Some(rt) = state.viewer.lock().unwrap().as_ref() {
        if let Some(p) = paused {
            rt.control.set_paused(p);
        }
        if let Some(ep) = keyframe_epoch {
            rt.control.request_keyframe_epoch(ep);
        }
    }
}

#[tauri::command]
pub fn remote_select_monitor(state: State<'_, RemoteState>, monitor_id: String) {
    if let Some(rt) = state.viewer.lock().unwrap().as_ref() {
        rt.control.select_monitor(monitor_id);
    }
}

#[tauri::command]
pub fn remote_set_clipboard_sync(
    state: State<'_, RemoteState>,
    enabled: bool,
    role: Option<String>,
) {
    apply_clipboard_sync_command(
        &state.viewer,
        &state.host_control,
        enabled,
        parse_role_filter(role.as_deref()),
    );
}

#[tauri::command]
pub fn remote_send_input(state: State<'_, RemoteState>, event: InputEvent) {
    if let Some(rt) = state.viewer.lock().unwrap().as_ref() {
        rt.control.send_input(event);
    }
}

#[tauri::command]
pub fn remote_release_all(state: State<'_, RemoteState>) {
    if let Some(rt) = state.viewer.lock().unwrap().as_ref() {
        rt.control.send_release_all();
    }
}

#[tauri::command]
pub fn remote_permissions_status() -> RemotePermissionsStatus {
    #[cfg(target_os = "macos")]
    {
        macos::permissions_status()
    }
    #[cfg(not(target_os = "macos"))]
    {
        RemotePermissionsStatus {
            screen_recording: true,
            accessibility: true,
        }
    }
}

#[tauri::command]
pub fn remote_request_screen_recording() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::request_screen_recording()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

#[tauri::command]
pub fn remote_list_trusted(
    app: AppHandle,
    state: State<'_, RemoteState>,
) -> Vec<TrustedPeerSummary> {
    state.trusted_store(&app).lock().unwrap().list_summaries()
}

#[tauri::command]
pub fn remote_remove_trusted(
    app: AppHandle,
    state: State<'_, RemoteState>,
    device_id: String,
) -> Result<Vec<TrustedPeerSummary>, String> {
    let id = Uuid::parse_str(&device_id).map_err(|_| "invalid device_id".to_string())?;
    let store = state.trusted_store(&app);
    store
        .lock()
        .unwrap()
        .remove_peer(id)
        .map_err(|e| e.to_string())?;
    let list = store.lock().unwrap().list_summaries();
    emit_state(&app);
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::backend::RecordingInjector;
    use crate::remote::protocol::RectI32;

    #[test]
    fn emergency_release_releases_held_keys_non_blocking() {
        let inj = RecordingInjector::new(false);
        let mon = MonitorInfo {
            id: "m1".into(),
            name: "Main".into(),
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
        let _guard = register_emergency_injector(inj.clone());
        inj.inject(
            InputEvent::Key {
                hid: 4,
                down: true,
                modifiers: 0,
            },
            &mon,
            std::slice::from_ref(&mon),
        );
        assert_eq!(inj.held_count(), 1);
        emergency_release();
        assert_eq!(inj.held_count(), 0);
        assert!(inj.release_call_count() >= 1);
    }

    #[test]
    fn viewer_ipc_bridge_caches_config_and_keyframe_and_clears_stale_key_on_new_epoch() {
        let mut bridge = ViewerIpcBridge::default();
        let cfg1 = vec![flow::IPC_KIND_STREAM_CONFIG, 0, 0, 0, 1];
        let mut key1 = vec![0u8; 18];
        key1[0] = flow::IPC_KIND_FRAME;
        key1[9] = 1;
        let mut delta1 = vec![0u8; 18];
        delta1[0] = flow::IPC_KIND_FRAME;
        delta1[9] = 0;

        bridge.record_ipc(&cfg1);
        bridge.record_ipc(&key1);
        bridge.record_ipc(&delta1);
        assert_eq!(bridge.replay_packets(), vec![cfg1.clone(), key1]);

        // New StreamConfig clears stale keyframe from previous epoch.
        let cfg2 = vec![flow::IPC_KIND_STREAM_CONFIG, 0, 0, 0, 2];
        bridge.record_ipc(&cfg2);
        assert_eq!(bridge.replay_packets(), vec![cfg2]);
    }

    #[test]
    fn host_pin_rotates_on_fifth_failure_and_reflects_new_pin() {
        let state = RemoteState::default();
        let initial = state.pin_state.lock().unwrap().pin_str().to_string();
        let now = Instant::now();
        let mut rotated = false;
        for _ in 0..5 {
            if state
                .pin_state
                .lock()
                .unwrap()
                .record_failure(now)
                .unwrap()
            {
                rotated = true;
            }
        }
        assert!(rotated, "5th failed PIN attempt must rotate Host PIN");
        let after = state.pin_state.lock().unwrap().pin_str().to_string();
        assert_eq!(after.len(), 6);
        // Active Host slot is never affected by kill_viewer check.
        let host_id = Uuid::new_v4();
        assert!(state.slot.try_claim(host_id, ActiveSlotKind::Host));
        assert!(
            !state
                .slot
                .current()
                .is_some_and(|s| s.kind == ActiveSlotKind::Viewer),
            "Host slot must not be classified as Viewer"
        );
        state.slot.release(host_id);
        let _ = initial;
    }

    #[test]
    fn stale_viewer_teardown_cannot_clobber_newer_session_tap_or_summary() {
        let slot = ActiveSessionSlot::default();
        let old_id = Uuid::new_v4();
        let new_id = Uuid::new_v4();
        assert!(slot.try_claim(old_id, ActiveSlotKind::Viewer));
        // Simulate `kill_active` releasing old Viewer slot early and a new
        // session (Host or Viewer) immediately taking over with clipboard ON.
        slot.release(old_id);
        assert!(slot.try_claim(new_id, ActiveSlotKind::Host));

        let active_summary = Mutex::new(Some(ActiveSessionSummary {
            session_id: new_id.to_string(),
            role: "host",
            peer_name: "New Peer".into(),
            peer_os: PeerOs::Macos,
            mode: ControlMode::Control,
            clipboard_sync: true,
            auto_approved: true,
        }));
        let old_ended = AtomicBool::new(false);
        let viewer_runtime: Mutex<Option<ViewerRuntime>> = Mutex::new(None);

        // Draining old Viewer calls on_clipboard_sync_changed(false) -> must be ignored.
        assert!(
            !apply_viewer_clipboard_sync_change(
                &slot,
                &old_ended,
                old_id,
                &active_summary,
                false,
            ),
            "stale Viewer must not mutate clipboard_sync or detach newer session tap"
        );
        assert!(
            active_summary.lock().unwrap().as_ref().unwrap().clipboard_sync,
            "newer session clipboard_sync must remain enabled"
        );

        // Draining old Viewer calls on_ended -> must be ignored (no tap detach / no remote://ended).
        assert!(
            !apply_viewer_ended(Some(&viewer_runtime), &active_summary, &old_ended, old_id),
            "stale Viewer on_ended must not claim teardown ownership of newer session"
        );
        assert_eq!(
            active_summary.lock().unwrap().as_ref().unwrap().session_id,
            new_id.to_string()
        );
    }

    #[test]
    fn viewer_fast_teardown_before_publish_rejects_zombie_and_clears_summary() {
        let slot = ActiveSessionSlot::default();
        let sid = Uuid::new_v4();
        assert!(slot.try_claim(sid, ActiveSlotKind::Viewer));
        let ended = AtomicBool::new(false);
        let viewer_runtime: Mutex<Option<ViewerRuntime>> = Mutex::new(None);
        // Simulate auto-approved Consent arriving before remote_connect publishes.
        let active_summary = Mutex::new(Some(ActiveSessionSummary {
            session_id: sid.to_string(),
            role: "viewer",
            peer_name: "Fast Host".into(),
            peer_os: PeerOs::Macos,
            mode: ControlMode::Control,
            clipboard_sync: true,
            auto_approved: false,
        }));

        // Host immediately drops -> task releases slot and calls on_ended BEFORE
        // remote_connect reaches the publication lock.
        slot.release(sid);
        let owned = apply_viewer_ended(Some(&viewer_runtime), &active_summary, &ended, sid);
        assert!(owned, "on_ended must clear pre-published active_summary with matching sid");
        assert!(active_summary.lock().unwrap().is_none());

        // Now remote_connect attempts publication -> must reject and leave summary clean.
        let mut active_guard = active_summary.lock().unwrap();
        let res = try_publish_viewer_summary(
            &slot,
            &ended,
            false,
            sid,
            "Fast Host",
            PeerOs::Macos,
            &mut active_guard,
        );
        assert_eq!(res.unwrap_err(), "remote_session_ended");
        assert!(active_guard.is_none());

        // Also test slot-released-without-on_ended race (e.g. kill_active mid-connect):
        let sid2 = Uuid::new_v4();
        let ended2 = AtomicBool::new(false);
        *active_guard = Some(ActiveSessionSummary {
            session_id: sid2.to_string(),
            role: "viewer",
            peer_name: "Mid Kill".into(),
            peer_os: PeerOs::Windows,
            mode: ControlMode::View,
            clipboard_sync: false,
            auto_approved: false,
        });
        let res2 = try_publish_viewer_summary(
            &slot,
            &ended2,
            false,
            sid2,
            "Mid Kill",
            PeerOs::Windows,
            &mut active_guard,
        );
        assert_eq!(res2.unwrap_err(), "remote_session_ended");
        assert!(
            active_guard.is_none(),
            "stale pre-published summary must be cleared on aborted publish"
        );
    }

    #[test]
    fn kill_active_signals_ended_once_and_suppresses_stale_viewer_on_ended() {
        let slot = ActiveSessionSlot::default();
        let viewer_sid = Uuid::new_v4();
        assert!(slot.try_claim(viewer_sid, ActiveSlotKind::Viewer));
        let active_summary = Mutex::new(Some(ActiveSessionSummary {
            session_id: viewer_sid.to_string(),
            role: "viewer",
            peer_name: "Host Mac".into(),
            peer_os: PeerOs::Macos,
            mode: ControlMode::Control,
            clipboard_sync: false,
            auto_approved: false,
        }));
        let viewer_runtime: Mutex<Option<ViewerRuntime>> = Mutex::new(None);
        let ended = AtomicBool::new(false);

        // Mirror `kill_active` local Viewer teardown: clears `active_summary`,
        // releases slot, and sees `had_active == true` so `kill_active` emits
        // `remote://ended` once for the open `remote-viewer` window.
        let had_active = {
            let _v_guard = viewer_runtime.lock().unwrap();
            let mut active_guard = active_summary.lock().unwrap();
            let was_active = active_guard.is_some();
            slot.release(viewer_sid);
            *active_guard = None;
            was_active
        };
        assert!(had_active, "local kill_active must observe active session and emit remote://ended");
        assert!(!slot.is_busy());

        // Subsequent draining Viewer task reaching `on_ended` must be suppressed
        // (`owned == false`) so no duplicate `remote://ended` or clobber occurs.
        assert!(
            !apply_viewer_ended(Some(&viewer_runtime), &active_summary, &ended, viewer_sid),
            "draining Viewer on_ended after local kill_active must be suppressed"
        );

        // Idle teardown has `had_active == false` (no spurious remote://ended).
        let idle_had_active = active_summary.lock().unwrap().is_some();
        assert!(!idle_had_active);
    }

    #[test]
    fn host_control_publish_rejects_when_slot_released_pre_active() {
        let slot = ActiveSessionSlot::default();
        let sid = Uuid::new_v4();
        let other_sid = Uuid::new_v4();
        assert!(slot.try_claim(sid, ActiveSlotKind::Host));
        let host_control: Mutex<Option<HostSessionControl>> = Mutex::new(None);

        // Owned Host slot publishes cleanly via `try_publish_host_control`.
        assert!(try_publish_host_control(
            &slot,
            &host_control,
            HostSessionControl::new_for_test(sid),
        ));
        assert_eq!(
            host_control.lock().unwrap().as_ref().map(|c| c.session_id),
            Some(sid)
        );

        // Simulate `kill_active` clearing control & releasing the Host slot
        // before a stale `on_control_ready` arrives.
        *host_control.lock().unwrap() = None;
        slot.release(sid);
        assert!(slot.try_claim(other_sid, ActiveSlotKind::Viewer));

        assert!(!try_publish_host_control(
            &slot,
            &host_control,
            HostSessionControl::new_for_test(sid),
        ));
        assert!(host_control.lock().unwrap().is_none());
    }

    #[test]
    fn host_activation_vs_kill_active_never_orphans_indicator_or_kill_shortcut() {
        use std::sync::Barrier;

        // Stress 64 concurrent races between `on_session_active` and `kill_active`:
        // regardless of thread scheduling, final shortcut & indicator state MUST
        // always be inactive (`false`) once `kill_active` completes.
        for _ in 0..64 {
            let slot = Arc::new(ActiveSessionSlot::default());
            let ui_mu = Arc::new(Mutex::new(()));
            let shortcut_registered = Arc::new(AtomicBool::new(false));
            let indicator_open = Arc::new(AtomicBool::new(false));
            // Simulate the FIFO main-thread queue for open/close indicator closures.
            type MainThreadQueue = Arc<Mutex<Vec<Box<dyn FnOnce() + Send>>>>;
            let main_q: MainThreadQueue = Arc::new(Mutex::new(Vec::new()));
            let sid = Uuid::new_v4();
            assert!(slot.try_claim(sid, ActiveSlotKind::Host));

            let barrier = Arc::new(Barrier::new(2));

            let s1 = slot.clone();
            let mu1 = ui_mu.clone();
            let sc1 = shortcut_registered.clone();
            let ind1 = indicator_open.clone();
            let q1 = main_q.clone();
            let b1 = barrier.clone();
            let t_activate = std::thread::spawn(move || {
                b1.wait();
                // Mirrors `TauriHostHooks::on_session_active`:
                // 1) enqueue main-thread indicator open gated on `slot.owns(sid, Host)`
                {
                    let s_check = s1.clone();
                    let ind = ind1.clone();
                    q1.lock().unwrap().push(Box::new(move || {
                        if s_check.owns(sid, ActiveSlotKind::Host) {
                            ind.store(true, Ordering::SeqCst);
                        }
                    }));
                }
                // 2) register kill shortcut under `ui_effects_mu`
                sync_host_activation_effects(&s1, &mu1, sid, || {
                    sc1.store(true, Ordering::SeqCst);
                });
            });

            let s2 = slot.clone();
            let mu2 = ui_mu.clone();
            let sc2 = shortcut_registered.clone();
            let ind2 = indicator_open.clone();
            let q2 = main_q.clone();
            let b2 = barrier.clone();
            let t_kill = std::thread::spawn(move || {
                b2.wait();
                // Mirrors `RemoteState::kill_active`:
                // 1) release slot first
                s2.release(sid);
                // 2) unregister kill shortcut under `ui_effects_mu`
                sync_host_teardown_effects(&s2, &mu2, || {
                    sc2.store(false, Ordering::SeqCst);
                });
                // 3) enqueue main-thread indicator close
                {
                    let ind = ind2.clone();
                    q2.lock().unwrap().push(Box::new(move || {
                        ind.store(false, Ordering::SeqCst);
                    }));
                }
            });

            t_activate.join().unwrap();
            t_kill.join().unwrap();
            // Drain FIFO main-thread queue (open & close can be in EITHER order).
            for task in main_q.lock().unwrap().drain(..) {
                task();
            }

            assert!(
                !shortcut_registered.load(Ordering::SeqCst),
                "kill shortcut must never remain orphaned after kill_active race"
            );
            assert!(
                !indicator_open.load(Ordering::SeqCst),
                "remote-indicator must never remain orphaned after kill_active race"
            );
        }

        // Verify stale teardown of session A never unregisters session B's shortcut.
        let slot = ActiveSessionSlot::default();
        let ui_mu = Mutex::new(());
        let sid_b = Uuid::new_v4();
        assert!(slot.try_claim(sid_b, ActiveSlotKind::Host));
        let shortcut_b = AtomicBool::new(true);
        let ran = sync_host_teardown_effects(&slot, &ui_mu, || {
            shortcut_b.store(false, Ordering::SeqCst);
        });
        assert!(!ran);
        assert!(shortcut_b.load(Ordering::SeqCst));
    }

    #[test]
    fn viewer_tap_attach_vs_kill_active_never_leaks_or_clobbers_tap() {
        use std::sync::Barrier;

        for _ in 0..64 {
            let slot = Arc::new(ActiveSessionSlot::default());
            let ui_mu = Arc::new(Mutex::new(()));
            let ended = Arc::new(AtomicBool::new(false));
            let tap_installed = Arc::new(AtomicBool::new(false));
            let sid = Uuid::new_v4();
            assert!(slot.try_claim(sid, ActiveSlotKind::Viewer));

            let barrier = Arc::new(Barrier::new(2));

            let s1 = slot.clone();
            let mu1 = ui_mu.clone();
            let e1 = ended.clone();
            let t1 = tap_installed.clone();
            let b1 = barrier.clone();
            let attach_thread = std::thread::spawn(move || {
                b1.wait();
                sync_viewer_tap_effect(&s1, &e1, &mu1, sid, || {
                    t1.store(true, Ordering::SeqCst);
                });
            });

            let s2 = slot.clone();
            let mu2 = ui_mu.clone();
            let t2 = tap_installed.clone();
            let b2 = barrier.clone();
            let kill_thread = std::thread::spawn(move || {
                b2.wait();
                s2.release(sid);
                sync_idle_tap_detach(&s2, &mu2, || {
                    t2.store(false, Ordering::SeqCst);
                });
            });

            attach_thread.join().unwrap();
            kill_thread.join().unwrap();

            assert!(
                !tap_installed.load(Ordering::SeqCst),
                "remote_tap must never leak after concurrent Viewer attach vs kill_active"
            );
        }

        // Verify stale Viewer on_ended detach never clears a newer session's tap.
        let slot = ActiveSessionSlot::default();
        let ui_mu = Mutex::new(());
        let newer_sid = Uuid::new_v4();
        assert!(slot.try_claim(newer_sid, ActiveSlotKind::Host));
        let newer_tap = AtomicBool::new(true);
        assert!(!sync_idle_tap_detach(&slot, &ui_mu, || {
            newer_tap.store(false, Ordering::SeqCst);
        }));
        assert!(newer_tap.load(Ordering::SeqCst));
        assert_eq!(
            format_notification("{name} 기기가 연결하려 합니다.", "Mac"),
            "Mac 기기가 연결하려 합니다."
        );
    }

    #[test]
    fn kill_active_holds_slot_during_capture_stop_and_never_strips_reconnected_host() {
        let slot = ActiveSessionSlot::default();
        let ui_mu = Mutex::new(());
        let host_control: Mutex<Option<HostSessionControl>> = Mutex::new(None);
        let viewer: Mutex<Option<ViewerRuntime>> = Mutex::new(None);
        let active_summary: Mutex<Option<ActiveSessionSummary>> = Mutex::new(None);
        let pending_consent_ui: Mutex<Option<PendingConsentPayload>> = Mutex::new(None);
        let pending_consents: Mutex<HashMap<Uuid, oneshot::Sender<ConsentDecision>>> =
            Mutex::new(HashMap::new());

        let sid_a = Uuid::new_v4();
        let sid_b = Uuid::new_v4();
        assert!(slot.try_claim(sid_a, ActiveSlotKind::Host));
        assert!(try_publish_host_control(
            &slot,
            &host_control,
            HostSessionControl::new_for_test(sid_a),
        ));
        *active_summary.lock().unwrap() = Some(ActiveSessionSummary {
            session_id: sid_a.to_string(),
            role: "host",
            peer_name: "Peer A".into(),
            peer_os: PeerOs::Macos,
            mode: ControlMode::Control,
            clipboard_sync: true,
            auto_approved: false,
        });

        // Step 1: `prepare_kill_snapshot` drains A's control + summary while
        // KEEPING A's slot claimed during blocking `ctrl.kill(reason)`.
        let snap = prepare_kill_snapshot(
            &slot,
            &host_control,
            &viewer,
            &active_summary,
            &pending_consent_ui,
            &pending_consents,
            None,
        );
        assert!(snap.had_active);
        assert!(snap.host_ctrl.is_some());
        assert!(active_summary.lock().unwrap().is_none());
        assert!(
            slot.owns(sid_a, ActiveSlotKind::Host),
            "Host slot must stay claimed while OS capture teardown runs"
        );
        // Any LAN peer B attempting to connect during A's capture stop hits busy.
        assert!(!slot.try_claim(sid_b, ActiveSlotKind::Host));

        // Step 2: A's `ctrl.kill` completes and A's task drops its slot guard;
        // replacement Host session B immediately reconnects and activates.
        snap.host_ctrl.unwrap().kill("host_disconnect");
        slot.release(sid_a);
        assert!(slot.try_claim(sid_b, ActiveSlotKind::Host));
        assert!(try_publish_host_control(
            &slot,
            &host_control,
            HostSessionControl::new_for_test(sid_b),
        ));
        *active_summary.lock().unwrap() = Some(ActiveSessionSummary {
            session_id: sid_b.to_string(),
            role: "host",
            peer_name: "Peer B".into(),
            peer_os: PeerOs::Windows,
            mode: ControlMode::Control,
            clipboard_sync: true,
            auto_approved: true,
        });
        let shortcut_b = AtomicBool::new(true);
        let tap_b = AtomicBool::new(true);
        let indicator_b = AtomicBool::new(true);

        // Step 3: A's `kill_active` finishes releasing ONLY `snap.killed_ids`
        // and runs guarded teardown side effects -> B's controls stay 100% intact!
        for id in &snap.killed_ids {
            slot.release(*id);
        }
        assert!(slot.owns(sid_b, ActiveSlotKind::Host));
        assert_eq!(
            active_summary.lock().unwrap().as_ref().map(|s| s.session_id.as_str()),
            Some(sid_b.to_string().as_str())
        );
        assert!(!sync_host_teardown_effects(&slot, &ui_mu, || {
            shortcut_b.store(false, Ordering::SeqCst);
        }));
        assert!(!sync_idle_tap_detach(&slot, &ui_mu, || {
            tap_b.store(false, Ordering::SeqCst);
        }));
        let has_host = slot
            .current()
            .is_some_and(|cur| cur.kind == ActiveSlotKind::Host);
        if windows_ui::should_close_remote_indicator(has_host) {
            indicator_b.store(false, Ordering::SeqCst);
        }
        assert!(shortcut_b.load(Ordering::SeqCst));
        assert!(tap_b.load(Ordering::SeqCst));
        assert!(indicator_b.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn host_listener_start_stop_generation_prevents_overwrite_race_and_stale_idle_clobber() {
        let listener: Mutex<Option<RunningHostListener>> = Mutex::new(None);
        let host_gen = AtomicU64::new(0);

        let mk_listener = |port: u16| -> (RunningHostListener, HostStopSignal) {
            let stop = HostStopSignal::new();
            let task = tokio::spawn(async {
                std::future::pending::<()>().await;
            });
            (
                RunningHostListener {
                    port,
                    stop: stop.clone(),
                    task,
                    discovery: None,
                },
                stop,
            )
        };

        // 1. Concurrent start overwrite prevention: two callers read start_gen=0.
        let gen_a = begin_host_start(&listener, &host_gen).unwrap();
        let gen_b = begin_host_start(&listener, &host_gen).unwrap();
        assert_eq!(gen_a, gen_b);

        let (run_a, stop_a) = mk_listener(47831);
        let (run_b, stop_b) = mk_listener(47832);
        assert!(try_install_host_listener(&listener, &host_gen, gen_a, run_a));
        assert!(
            !try_install_host_listener(&listener, &host_gen, gen_b, run_b),
            "second concurrent start must not overwrite active listener"
        );
        // Rejected listener B dropped immediately -> its HostStopSignal fired.
        assert!(stop_b.is_stopped());
        assert!(!stop_a.is_stopped());
        assert_eq!(listener.lock().unwrap().as_ref().map(|l| l.port), Some(47831));

        // 2. Stop cleans up listener A via Drop, and a start raced with stop is rejected.
        stop_listener_state(&listener, &host_gen);
        assert!(stop_a.is_stopped());
        assert!(listener.lock().unwrap().is_none());

        let gen_c = begin_host_start(&listener, &host_gen).unwrap();
        // User toggles Host OFF while start C is awaiting TCP/UDP bind.
        stop_listener_state(&listener, &host_gen);
        let (run_c, stop_c) = mk_listener(47831);
        assert!(
            !try_install_host_listener(&listener, &host_gen, gen_c, run_c),
            "start raced with stop must never re-enable Host mode"
        );
        assert!(stop_c.is_stopped());
        assert!(listener.lock().unwrap().is_none());

        // 3. Stale idle-exit from listener A cannot clobber newly started listener D.
        let gen_d = begin_host_start(&listener, &host_gen).unwrap();
        let (run_d, stop_d) = mk_listener(47831);
        assert!(try_install_host_listener(&listener, &host_gen, gen_d, run_d));
        assert!(
            !stop_listener_if_matching(&listener, &host_gen, &stop_a),
            "stale idle-exit must never stop a newer listener"
        );
        assert!(!stop_d.is_stopped());
        assert!(listener.lock().unwrap().is_some());

        // Matching idle-exit cleanly stops listener D.
        assert!(stop_listener_if_matching(&listener, &host_gen, &stop_d));
        assert!(stop_d.is_stopped());
        assert!(listener.lock().unwrap().is_none());
    }

    #[test]
    fn take_pending_consent_stale_session_leaves_newer_prompt_intact() {
        let pending_consents: Mutex<HashMap<Uuid, oneshot::Sender<ConsentDecision>>> =
            Mutex::new(HashMap::new());
        let pending_consent_ui: Mutex<Option<PendingConsentPayload>> = Mutex::new(None);

        let stale_sid = Uuid::new_v4();
        let active_sid = Uuid::new_v4();
        let (tx_b, mut rx_b) = oneshot::channel();
        pending_consents.lock().unwrap().insert(active_sid, tx_b);
        *pending_consent_ui.lock().unwrap() = Some(PendingConsentPayload {
            session_id: active_sid.to_string(),
            peer_device_id: Uuid::new_v4().to_string(),
            peer_name: "Peer B".to_string(),
            is_trusted: false,
            viewer_wants_remember: true,
            default_clipboard_sync: true,
        });

        // Stale / mismatched session_id must fail without clearing Peer B's UI or sender.
        assert!(take_pending_consent(&pending_consents, &pending_consent_ui, stale_sid).is_none());
        assert_eq!(
            pending_consent_ui
                .lock()
                .unwrap()
                .as_ref()
                .map(|p| p.session_id.as_str()),
            Some(active_sid.to_string().as_str())
        );
        assert!(pending_consents.lock().unwrap().contains_key(&active_sid));
        assert!(rx_b.try_recv().is_err());

        // Matching session_id removes sender and clears UI cleanly.
        let tx = take_pending_consent(&pending_consents, &pending_consent_ui, active_sid)
            .expect("matching session_id must return pending sender");
        assert!(pending_consent_ui.lock().unwrap().is_none());
        assert!(pending_consents.lock().unwrap().is_empty());
        tx.send(ConsentDecision {
            granted: true,
            mode: ControlMode::Control,
            clipboard_sync: true,
            remember_device: false,
        })
        .unwrap();
        assert!(rx_b.try_recv().unwrap().granted);
    }

    #[tokio::test]
    async fn prepare_kill_snapshot_role_filter_never_touches_opposite_role_session() {
        // 1. Viewer-filtered teardown while Host session + pending consent are active
        //    MUST leave all Host state and slot completely untouched.
        let slot = ActiveSessionSlot::default();
        let host_sid = Uuid::new_v4();
        let consent_sid = Uuid::new_v4();
        assert!(slot.try_claim(host_sid, ActiveSlotKind::Host));
        let host_control: Mutex<Option<HostSessionControl>> =
            Mutex::new(Some(HostSessionControl::new_for_test(host_sid)));
        let viewer: Mutex<Option<ViewerRuntime>> = Mutex::new(None);
        let active_summary: Mutex<Option<ActiveSessionSummary>> =
            Mutex::new(Some(ActiveSessionSummary {
                session_id: host_sid.to_string(),
                role: "host",
                peer_name: "Host Peer".into(),
                peer_os: PeerOs::Macos,
                mode: ControlMode::Control,
                clipboard_sync: true,
                auto_approved: true,
            }));
        let pending_consent_ui: Mutex<Option<PendingConsentPayload>> =
            Mutex::new(Some(PendingConsentPayload {
                session_id: consent_sid.to_string(),
                peer_device_id: Uuid::new_v4().to_string(),
                peer_name: "Pending Peer".into(),
                is_trusted: false,
                viewer_wants_remember: false,
                default_clipboard_sync: false,
            }));
        let (consent_tx, mut consent_rx) = oneshot::channel();
        let pending_consents: Mutex<HashMap<Uuid, oneshot::Sender<ConsentDecision>>> =
            Mutex::new(HashMap::from([(consent_sid, consent_tx)]));

        let snap = prepare_kill_snapshot(
            &slot,
            &host_control,
            &viewer,
            &active_summary,
            &pending_consent_ui,
            &pending_consents,
            Some(ActiveSlotKind::Viewer),
        );
        assert!(!snap.had_active);
        assert!(snap.host_ctrl.is_none());
        assert!(snap.viewer_rt.is_none());
        assert!(snap.killed_ids.is_empty());
        assert!(slot.owns(host_sid, ActiveSlotKind::Host));
        assert!(host_control.lock().unwrap().is_some());
        assert_eq!(
            active_summary.lock().unwrap().as_ref().map(|s| s.role),
            Some("host")
        );
        assert!(pending_consent_ui.lock().unwrap().is_some());
        assert!(pending_consents.lock().unwrap().contains_key(&consent_sid));
        assert!(consent_rx.try_recv().is_err());

        // 2. Host-filtered teardown while Viewer session is active MUST leave
        //    Viewer runtime, Viewer summary, and Viewer slot completely untouched.
        let v_slot = ActiveSessionSlot::default();
        let viewer_sid = Uuid::new_v4();
        assert!(v_slot.try_claim(viewer_sid, ActiveSlotKind::Viewer));
        let v_host_control: Mutex<Option<HostSessionControl>> = Mutex::new(None);
        let v_task = tokio::spawn(async {
            std::future::pending::<String>().await
        });
        let v_runtime: Mutex<Option<ViewerRuntime>> = Mutex::new(Some(ViewerRuntime {
            control: ViewerSessionControl::new_for_test(viewer_sid),
            ipc: Arc::new(Mutex::new(ViewerIpcBridge::default())),
            task: v_task,
        }));
        let v_summary: Mutex<Option<ActiveSessionSummary>> =
            Mutex::new(Some(ActiveSessionSummary {
                session_id: viewer_sid.to_string(),
                role: "viewer",
                peer_name: "Remote Mac".into(),
                peer_os: PeerOs::Macos,
                mode: ControlMode::Control,
                clipboard_sync: true,
                auto_approved: false,
            }));
        let v_consent_ui: Mutex<Option<PendingConsentPayload>> = Mutex::new(None);
        let v_consents: Mutex<HashMap<Uuid, oneshot::Sender<ConsentDecision>>> =
            Mutex::new(HashMap::new());

        let host_snap = prepare_kill_snapshot(
            &v_slot,
            &v_host_control,
            &v_runtime,
            &v_summary,
            &v_consent_ui,
            &v_consents,
            Some(ActiveSlotKind::Host),
        );
        assert!(!host_snap.had_active);
        assert!(host_snap.host_ctrl.is_none());
        assert!(host_snap.viewer_rt.is_none());
        assert!(host_snap.killed_ids.is_empty());
        assert!(v_slot.owns(viewer_sid, ActiveSlotKind::Viewer));
        assert!(v_runtime.lock().unwrap().is_some());
        assert_eq!(
            v_summary.lock().unwrap().as_ref().map(|s| s.role),
            Some("viewer")
        );

        // 3. Viewer-filtered teardown DOES drain the active Viewer session cleanly.
        let viewer_snap = prepare_kill_snapshot(
            &v_slot,
            &v_host_control,
            &v_runtime,
            &v_summary,
            &v_consent_ui,
            &v_consents,
            Some(ActiveSlotKind::Viewer),
        );
        assert!(viewer_snap.had_active);
        assert!(viewer_snap.viewer_rt.is_some());
        assert_eq!(viewer_snap.killed_ids, vec![viewer_sid]);
        assert!(v_runtime.lock().unwrap().is_none());
        assert!(v_summary.lock().unwrap().is_none());
        viewer_snap.viewer_rt.unwrap().task.abort();
    }

    #[test]
    fn viewer_role_filter_clipboard_sync_never_mutates_active_host_and_role_parser_matches() {
        assert_eq!(parse_role_filter(Some("host")), Some(ActiveSlotKind::Host));
        assert_eq!(
            parse_role_filter(Some("viewer")),
            Some(ActiveSlotKind::Viewer)
        );
        assert_eq!(parse_role_filter(None), None);
        assert_eq!(parse_role_filter(Some("other")), None);

        let host_sid = Uuid::new_v4();
        let host_ctrl = HostSessionControl::new_for_test(host_sid);
        host_ctrl.set_clipboard_sync(true);
        assert!(host_ctrl.clipboard_enabled_for_test());

        let host_control: Mutex<Option<HostSessionControl>> = Mutex::new(Some(host_ctrl));
        let viewer: Mutex<Option<ViewerRuntime>> = Mutex::new(None);

        // Stale remote-viewer toggling clipboard with role="viewer" MUST NOT mutate Host.
        assert!(!apply_clipboard_sync_command(
            &viewer,
            &host_control,
            false,
            Some(ActiveSlotKind::Viewer),
        ));
        assert!(
            host_control
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .clipboard_enabled_for_test(),
            "Viewer-scoped clipboard toggle must never mutate an active Host session"
        );

        // Host-scoped toggle DOES update the active Host session cleanly.
        assert!(apply_clipboard_sync_command(
            &viewer,
            &host_control,
            false,
            Some(ActiveSlotKind::Host),
        ));
        assert!(
            !host_control
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .clipboard_enabled_for_test()
        );
    }
}
