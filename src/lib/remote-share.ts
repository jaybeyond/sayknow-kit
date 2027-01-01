import { invoke } from "@tauri-apps/api/core"
import { holdReload } from "@/lib/idle-reload"
import { isTauri } from "@/lib/runtime"

export type ControlMode = "view" | "control"
export type PeerOs = "macos" | "windows" | "other"

export type RectI32 = { x: number; y: number; w: number; h: number }

export type MonitorInfo = {
  id: string
  name: string
  bounds_logical: RectI32
  bounds_physical: RectI32
  scale: number
  primary: boolean
}

export type HostCapability = {
  supported: boolean
  reason_code: "requires_os_12_3" | "requires_mfp" | "requires_os_1703" | string | null
}

export type PendingConsentPayload = {
  session_id: string
  peer_device_id: string
  peer_name: string
  is_trusted: boolean
  viewer_wants_remember: boolean
  default_clipboard_sync: boolean
}

export type ActiveSessionSummary = {
  session_id: string
  role: "host" | "viewer"
  peer_name: string
  peer_os: PeerOs
  mode: ControlMode
  clipboard_sync: boolean
  auto_approved: boolean
}

export type TrustedPeerSummary = {
  device_id: string
  name: string
  paired_at: number
  last_seen: number
}

export type DiscoveredHost = {
  device_id: string
  name: string
  address: string
  port: number
  trusted: boolean
}

export function formatHostAddress(host: Pick<DiscoveredHost, "address" | "port">): string {
  return host.address.includes(":") ? host.address : `${host.address}:${host.port}`
}

export type RemotePermissionsStatus = {
  screen_recording: boolean
  accessibility: boolean
}

export type RemoteStateSnapshot = {
  self_device_id: string
  host_enabled: boolean
  host_port: number | null
  host_addresses: string[]
  host_pin: string | null
  host_capability: HostCapability
  active_session: ActiveSessionSummary | null
  pending_consent: PendingConsentPayload | null
  trusted_peers: TrustedPeerSummary[]
  kill_shortcut_registered: boolean
}

export type HostPrefsInput = {
  device_name: string
  clipboard_sync: boolean
  auto_approve_trusted: boolean
  trusted_auto_mode: ControlMode
  korean_toggle_ctrl_space?: boolean
  consent_notification_template?: string
  connected_notification_template?: string
}

export type RemoteCursorPayload = {
  x_norm: number
  y_norm: number
  shape_id: number
  width: number
  height: number
  hotspot_x: number
  hotspot_y: number
  rgba?: number[]
}

export type RemoteStoreState = {
  snapshot: RemoteStateSnapshot | null
  discovered: DiscoveredHost[]
  discovering: boolean
  monitors: MonitorInfo[]
  permissions: RemotePermissionsStatus | null
  lastError: string | null
  lastEndReason: string | null
  localNetworkFailed: boolean
  autoApprovedPeer: string | null
  clipboardTooLarge: boolean
}

const INITIAL_STATE: RemoteStoreState = {
  snapshot: null,
  discovered: [],
  discovering: false,
  monitors: [],
  permissions: null,
  lastError: null,
  lastEndReason: null,
  localNetworkFailed: false,
  autoApprovedPeer: null,
  clipboardTooLarge: false,
}

let state: RemoteStoreState = INITIAL_STATE
const listeners = new Set<() => void>()
let bridgeStarted = false
let bridgeUnlisteners: (() => void)[] = []
let releaseReloadHold: (() => void) | null = null
let clipTooLargeTimer: ReturnType<typeof setTimeout> | null = null

function emit() {
  for (const fn of listeners) fn()
}

function syncReloadHold(snap: RemoteStateSnapshot | null) {
  const shouldHold = Boolean(
    snap && (snap.host_enabled || snap.pending_consent !== null || snap.active_session !== null),
  )
  if (shouldHold && !releaseReloadHold) {
    releaseReloadHold = holdReload()
  } else if (!shouldHold && releaseReloadHold) {
    releaseReloadHold()
    releaseReloadHold = null
  }
}

function patch(next: Partial<RemoteStoreState>) {
  state = { ...state, ...next }
  if ("snapshot" in next) syncReloadHold(state.snapshot)
  emit()
}

export function subscribeRemote(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getRemoteSnapshot(): RemoteStoreState {
  return state
}

function isRemoteStateSnapshot(value: unknown): value is RemoteStateSnapshot {
  return (
    typeof value === "object" &&
    value !== null &&
    "host_enabled" in value &&
    "trusted_peers" in value
  )
}

export type HostPrefsSource = {
  deviceName: string
  clipboardSync: boolean
  autoApproveTrusted: boolean
  trustedAutoMode: ControlMode
  koreanToggle: string
}

export function buildHostPrefsInput(
  prefs: HostPrefsSource,
  t: (key: string) => string,
): HostPrefsInput {
  return {
    device_name: prefs.deviceName,
    clipboard_sync: prefs.clipboardSync,
    auto_approve_trusted: prefs.autoApproveTrusted,
    trusted_auto_mode: prefs.trustedAutoMode,
    korean_toggle_ctrl_space: prefs.koreanToggle === "ctrlSpace",
    consent_notification_template: t("remote.consent.body"),
    connected_notification_template: t("remote.autoApprove.connected"),
  }
}

export function formatRemoteError(
  code: string | null | undefined,
  t: (key: string) => string,
  fallbackRaw = false,
): string | null {
  if (!code) return null
  switch (code) {
    case "remote_session_busy":
      return t("remote.error.sessionBusy")
    case "requires_mfp":
      return t("remote.host.requiresMfp")
    case "requires_os_12_3":
      return t("remote.host.requiresOs").replace("{version}", "macOS 12.3")
    case "requires_os_1703":
      return t("remote.host.requiresOs").replace("{version}", "Windows 10 1703")
    case "pin_required":
      return t("remote.connect.pinPlaceholder")
    case "wrong_pin":
      return t("remote.error.wrongPin")
    case "rate_limited":
      return t("remote.error.rateLimited")
    case "handshake_timeout":
      return t("remote.error.handshakeTimeout")
    case "remote_session_ended":
      return t("remote.error.sessionEnded")
    case "screen_recording_denied":
      return t("remote.error.screenRecordingDenied")
    case "capture_unsupported_adapter":
      return t("remote.error.captureUnsupported")
    case "capture_failed":
      return t("remote.error.captureFailed")
    default:
      return fallbackRaw ? code : null
  }
}

export function normalizeRemoteError(err: unknown): string {
  const raw = typeof err === "string" ? err : err instanceof Error ? err.message : String(err)
  if (/remote_session_busy|\bbusy\b/i.test(raw)) return "remote_session_busy"
  if (/requires_mfp/i.test(raw)) return "requires_mfp"
  if (/requires_os_12_3/i.test(raw)) return "requires_os_12_3"
  if (/requires_os_1703/i.test(raw)) return "requires_os_1703"
  if (/pin_required/i.test(raw)) return "pin_required"
  if (/wrong_pin/i.test(raw)) return "wrong_pin"
  if (/rate_limited/i.test(raw)) return "rate_limited"
  if (/handshake_timeout/i.test(raw)) return "handshake_timeout"
  if (/remote_session_ended/i.test(raw)) return "remote_session_ended"
  if (/screen_recording_denied/i.test(raw)) return "screen_recording_denied"
  if (/capture_unsupported_adapter/i.test(raw)) return "capture_unsupported_adapter"
  if (/capture_failed/i.test(raw)) return "capture_failed"
  return raw
}

export async function refreshRemoteState(): Promise<RemoteStateSnapshot | null> {
  if (!isTauri()) return null
  try {
    const snap = await invoke<unknown>("remote_state")
    if (isRemoteStateSnapshot(snap)) {
      patch({ snapshot: snap })
      return snap
    }
  } catch {
    // Keep last known snapshot if backend command is unavailable in tests.
  }
  return null
}

/**
 * Subscribe once to backend `remote://*` events for the window's lifetime and
 * rehydrate from `remote_state()`. Safe to call from multiple mounted views.
 */
export function ensureRemoteBridge(): void {
  if (bridgeStarted || !isTauri()) return
  bridgeStarted = true
  void refreshRemoteState()
  void import("@tauri-apps/api/event")
    .then(({ listen }) => {
      const subs = [
        listen<RemoteStateSnapshot>("remote://state", ({ payload }) => {
          if (isRemoteStateSnapshot(payload)) {
            const keepAutoApproved = payload.active_session?.role === "host"
            patch({
              snapshot: payload,
              lastEndReason:
                payload.active_session?.role === "viewer" ? null : state.lastEndReason,
              autoApprovedPeer: keepAutoApproved ? state.autoApprovedPeer : null,
            })
          }
        }),
        listen<PendingConsentPayload>("remote://consent", ({ payload }) => {
          if (!payload) return
          const snap = state.snapshot
          if (snap) {
            patch({ snapshot: { ...snap, pending_consent: payload } })
          } else {
            void refreshRemoteState()
          }
        }),
        listen<string>("remote://ended", ({ payload }) => {
          if (clipTooLargeTimer !== null) {
            clearTimeout(clipTooLargeTimer)
            clipTooLargeTimer = null
          }
          patch({
            lastEndReason: payload || "ended",
            clipboardTooLarge: false,
            autoApprovedPeer: null,
          })
        }),
        listen<MonitorInfo[]>("remote://topology", ({ payload }) => {
          if (Array.isArray(payload)) patch({ monitors: payload })
        }),
        listen<string>("remote://auto-approved", ({ payload }) => {
          if (typeof payload === "string" && payload) {
            patch({ autoApprovedPeer: payload })
          }
        }),
        listen<number>("remote://clipboard-too-large", () => {
          if (clipTooLargeTimer !== null) clearTimeout(clipTooLargeTimer)
          patch({ clipboardTooLarge: true })
          clipTooLargeTimer = setTimeout(() => {
            clipTooLargeTimer = null
            if (state.clipboardTooLarge) patch({ clipboardTooLarge: false })
          }, 5000)
        }),
      ]
      for (const p of subs) {
        void p
          .then((un) => {
            if (!bridgeStarted) un()
            else bridgeUnlisteners.push(un)
          })
          .catch(() => {})
      }
    })
    .catch(() => {})
}

export function clearRemoteError() {
  patch({ lastError: null })
}

export function clearClipboardTooLarge() {
  if (clipTooLargeTimer !== null) {
    clearTimeout(clipTooLargeTimer)
    clipTooLargeTimer = null
  }
  if (state.clipboardTooLarge) patch({ clipboardTooLarge: false })
}

export function setRemoteMonitors(monitors: MonitorInfo[]) {
  patch({ monitors })
}

export async function updateHostPrefs(prefs: HostPrefsInput): Promise<void> {
  if (!isTauri()) return
  try {
    const snap = await invoke<unknown>("remote_update_host_prefs", { prefs })
    if (isRemoteStateSnapshot(snap)) patch({ snapshot: snap })
  } catch (e) {
    patch({ lastError: normalizeRemoteError(e) })
  }
}

export async function startHost(prefs: HostPrefsInput): Promise<boolean> {
  if (!isTauri()) return false
  patch({ lastError: null, localNetworkFailed: false })
  try {
    const snap = await invoke<unknown>("remote_start_host", { prefs })
    if (isRemoteStateSnapshot(snap)) patch({ snapshot: snap })
    return true
  } catch (e) {
    const code = normalizeRemoteError(e)
    patch({
      lastError: code,
      localNetworkFailed: /permission denied|eperm|ehostunreach|enetunreach/i.test(code),
    })
    return false
  }
}

export async function stopHost(): Promise<void> {
  if (!isTauri()) return
  try {
    const snap = await invoke<unknown>("remote_stop_host")
    if (isRemoteStateSnapshot(snap)) patch({ snapshot: snap, lastError: null })
  } catch (e) {
    patch({ lastError: normalizeRemoteError(e) })
  }
}

export async function respondConsent(args: {
  sessionId: string
  granted: boolean
  mode: ControlMode
  clipboardSync: boolean
  rememberDevice: boolean
}): Promise<void> {
  if (!isTauri()) return
  try {
    await invoke("remote_respond_consent", {
      sessionId: args.sessionId,
      granted: args.granted,
      mode: args.mode,
      clipboardSync: args.clipboardSync,
      rememberDevice: args.rememberDevice,
    })
  } catch (e) {
    patch({ lastError: normalizeRemoteError(e) })
  }
}

export async function discoverHosts(): Promise<DiscoveredHost[]> {
  if (!isTauri()) return []
  patch({ discovering: true, lastError: null })
  try {
    const hosts = await invoke<DiscoveredHost[]>("remote_discover_hosts")
    const list = Array.isArray(hosts) ? hosts : []
    patch({ discovered: list, discovering: false, localNetworkFailed: false })
    return list
  } catch (e) {
    const code = normalizeRemoteError(e)
    patch({
      discovering: false,
      lastError: code,
      localNetworkFailed: /permission denied|eperm|ehostunreach|enetunreach|no route/i.test(code),
    })
    return []
  }
}

export async function connectToHost(args: {
  address: string
  pin?: string
  rememberDevice: boolean
  deviceName?: string
}): Promise<ActiveSessionSummary | null> {
  if (!isTauri()) return null
  patch({ lastError: null, lastEndReason: null, localNetworkFailed: false })
  try {
    const summary = await invoke<ActiveSessionSummary>("remote_connect", {
      address: args.address,
      pin: args.pin && args.pin.trim() ? args.pin.trim() : null,
      rememberDevice: args.rememberDevice,
      deviceName: args.deviceName?.trim() || null,
    })
    if (summary?.session_id) {
      await invoke("remote_open_viewer", { sessionId: summary.session_id })
    }
    void refreshRemoteState()
    return summary ?? null
  } catch (e) {
    const code = normalizeRemoteError(e)
    patch({
      lastError: code,
      localNetworkFailed: /permission denied|eperm|ehostunreach|enetunreach|no route/i.test(code),
    })
    return null
  }
}

export async function disconnectRemote(
  reason?: string,
  role?: "host" | "viewer",
): Promise<void> {
  if (!isTauri()) return
  try {
    const payload: { reason: string; role?: "host" | "viewer" } = {
      reason: reason ?? "user_disconnect",
    }
    if (role) payload.role = role
    await invoke("remote_disconnect", payload)
  } catch {
    // Disconnect must be best-effort and never stall UI.
  }
}

export async function setRemoteClipboardSync(
  enabled: boolean,
  role?: "host" | "viewer",
): Promise<void> {
  if (!isTauri()) return
  try {
    const payload: { enabled: boolean; role?: "host" | "viewer" } = { enabled }
    if (role) payload.role = role
    await invoke("remote_set_clipboard_sync", payload)
  } catch {
    // Ignore transient errors when session already ended.
  }
}

export async function selectRemoteMonitor(monitorId: string): Promise<void> {
  if (!isTauri()) return
  try {
    await invoke("remote_select_monitor", { monitorId })
  } catch {
    // Ignore transient errors when session already ended.
  }
}

export async function removeTrustedPeer(deviceId: string): Promise<void> {
  if (!isTauri()) return
  try {
    const list = await invoke<TrustedPeerSummary[]>("remote_remove_trusted", { deviceId })
    if (Array.isArray(list) && state.snapshot) {
      patch({ snapshot: { ...state.snapshot, trusted_peers: list } })
    }
  } catch (e) {
    patch({ lastError: normalizeRemoteError(e) })
  }
}

export async function refreshRemotePermissions(): Promise<RemotePermissionsStatus | null> {
  if (!isTauri()) return null
  try {
    const status = await invoke<RemotePermissionsStatus>("remote_permissions_status")
    if (status && typeof status.screen_recording === "boolean") {
      patch({ permissions: status })
      return status
    }
  } catch {
    // Ignore on non-Tauri or unsupported environments.
  }
  return null
}

export async function requestScreenRecordingPermission(): Promise<boolean> {
  if (!isTauri()) return true
  try {
    const ok = await invoke<boolean>("remote_request_screen_recording")
    await refreshRemotePermissions()
    return Boolean(ok)
  } catch {
    return false
  }
}

export async function openScreenRecordingSettings(): Promise<void> {
  if (!isTauri()) return
  await invoke("remote_open_screen_recording_settings").catch(() => {})
}

export async function openLocalNetworkSettings(): Promise<void> {
  if (!isTauri()) return
  await invoke("remote_open_local_network_settings").catch(() => {})
}

export function resetRemoteStoreForTests() {
  for (const un of bridgeUnlisteners) un()
  bridgeUnlisteners = []
  bridgeStarted = false
  if (releaseReloadHold) {
    releaseReloadHold()
    releaseReloadHold = null
  }
  if (clipTooLargeTimer !== null) {
    clearTimeout(clipTooLargeTimer)
    clipTooLargeTimer = null
  }
  state = INITIAL_STATE
}
