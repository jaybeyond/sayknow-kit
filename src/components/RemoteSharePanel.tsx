import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import {
  Check,
  Copy,
  Laptop,
  Monitor,
  PlugZap,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Wifi,
} from "lucide-react"
import { AccessibilityNotice } from "@/components/ToolsPanel"
import { IconSwap } from "@/components/motion"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { DEFAULT_REMOTE_SHARE_PREFS, type Settings } from "@/hooks/useSettings"
import { useT } from "@/i18n"
import {
  buildHostPrefsInput,
  clearClipboardTooLarge,
  clearRemoteError,
  connectToHost,
  disconnectRemote,
  discoverHosts,
  ensureRemoteBridge,
  formatHostAddress,
  formatRemoteError,
  getRemoteSnapshot,
  openLocalNetworkSettings,
  openScreenRecordingSettings,
  refreshRemotePermissions,
  refreshRemoteState,
  removeTrustedPeer,
  requestScreenRecordingPermission,
  setRemoteClipboardSync,
  startHost,
  stopHost,
  subscribeRemote,
  type DiscoveredHost,
} from "@/lib/remote-share"
import { isMacPlatform } from "@/lib/shortcuts"
import {
  getSnapshot as getToolsSnapshot,
  refreshAccessibility,
  subscribe as subscribeTools,
} from "@/lib/tools-store"
import { cn } from "@/lib/utils"

type Props = {
  settings: Settings
  update: (patch: Partial<Settings>) => void
  active: boolean
}

export function RemoteSharePanel({ settings, update, active }: Props) {
  const { t } = useT(settings.uiLocale)
  const {
    snapshot,
    discovered,
    discovering,
    permissions,
    lastError,
    localNetworkFailed,
    autoApprovedPeer,
    clipboardTooLarge,
  } = useSyncExternalStore(subscribeRemote, getRemoteSnapshot)
  const { accessibility } = useSyncExternalStore(subscribeTools, getToolsSnapshot)

  const [copiedAddr, setCopiedAddr] = useState(false)
  const [manualAddr, setManualAddr] = useState("")
  const [manualPin, setManualPin] = useState("")
  const [rememberConnect, setRememberConnect] = useState(true)
  const [pinTarget, setPinTarget] = useState<DiscoveredHost | null>(null)
  const [targetPin, setTargetPin] = useState("")
  const [connecting, setConnecting] = useState(false)

  const isMac = isMacPlatform()
  const remotePrefs = settings.remoteShare ?? DEFAULT_REMOTE_SHARE_PREFS

  useEffect(() => {
    ensureRemoteBridge()
  }, [])

  useEffect(() => {
    if (!active) return
    void refreshRemoteState()
    void refreshRemotePermissions()
    if (isMac) void refreshAccessibility()
    void discoverHosts()
  }, [active, isMac])

  const patchRemotePrefs = useCallback(
    (patch: Partial<Settings["remoteShare"]>) => {
      const next = { ...remotePrefs, ...patch }
      update({ remoteShare: next })
      if ("clipboardSync" in patch && snapshot?.active_session) {
        void setRemoteClipboardSync(next.clipboardSync)
      }
    },
    [remotePrefs, update, snapshot?.active_session],
  )

  const toggleHost = async (checked: boolean) => {
    if (checked) {
      await startHost(buildHostPrefsInput(remotePrefs, t))
    } else {
      await stopHost()
    }
  }

  const copyText = (text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {})
    setCopiedAddr(true)
    setTimeout(() => setCopiedAddr(false), 1400)
  }

  const handleConnectDiscovered = async (host: DiscoveredHost) => {
    clearRemoteError()
    const addr = formatHostAddress(host)
    if (host.trusted) {
      setConnecting(true)
      const res = await connectToHost({
        address: addr,
        rememberDevice: true,
        deviceName: remotePrefs.deviceName,
      })
      setConnecting(false)
      if (!res && getRemoteSnapshot().lastError === "pin_required") {
        setPinTarget(host)
        setTargetPin("")
      }
      return
    }
    setPinTarget(host)
    setTargetPin("")
  }

  const submitPinConnect = async () => {
    if (!pinTarget) return
    setConnecting(true)
    const ok = await connectToHost({
      address: formatHostAddress(pinTarget),
      pin: targetPin,
      rememberDevice: rememberConnect,
      deviceName: remotePrefs.deviceName,
    })
    setConnecting(false)
    if (ok) {
      setPinTarget(null)
      setTargetPin("")
    }
  }

  const submitManualConnect = async () => {
    const trimmed = manualAddr.trim()
    if (!trimmed) return
    const addr = trimmed.includes(":") ? trimmed : `${trimmed}:47831`
    setConnecting(true)
    await connectToHost({
      address: addr,
      pin: manualPin.trim() || undefined,
      rememberDevice: rememberConnect,
      deviceName: remotePrefs.deviceName,
    })
    setConnecting(false)
  }

  const cap = snapshot?.host_capability
  const hostUnsupportedText = !cap || cap.supported
    ? null
    : formatRemoteError(cap.reason_code, t) ??
      t("remote.host.requiresOs").replace("{version}", cap.reason_code ?? "")

  const errorMessage = formatRemoteError(lastError, t, true)

  const activeSession = snapshot?.active_session ?? null
  const primaryAddress = snapshot?.host_addresses?.[0] ?? ""
  const trustedPeers = snapshot?.trusted_peers ?? []

  return (
    <div className="space-y-4">
      {errorMessage && (
        <div
          role="alert"
          className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-[13px] leading-snug text-destructive"
        >
          {errorMessage}
        </div>
      )}

      {autoApprovedPeer && activeSession?.role === "host" && (
        <div
          role="status"
          className="rounded-xl border border-primary/30 bg-primary/10 px-3 py-2 text-[13px] text-foreground"
        >
          {t("remote.autoApprove.connected").replace("{name}", autoApprovedPeer)}
        </div>
      )}

      {clipboardTooLarge && (
        <button
          type="button"
          role="status"
          onClick={clearClipboardTooLarge}
          className="w-full rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-left text-[12px] leading-snug text-foreground"
        >
          {t("remote.clipboard.tooLarge")}
        </button>
      )}

      {activeSession && (
        <section aria-label={t("remote.session.active")} className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
                <span className="size-2 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" />
                <span className="truncate">{activeSession.peer_name}</span>
              </div>
              <p className="mt-0.5 text-[12px] text-muted-foreground">
                {activeSession.mode === "control"
                  ? t("remote.mode.control")
                  : t("remote.mode.view")}
                {!snapshot?.kill_shortcut_registered && activeSession.role === "host" && (
                  <> · {t("remote.shortcut.unavailable")}</>
                )}
              </p>
            </div>
            <Button
              variant="destructive"
              size="sm"
              className="h-7 shrink-0 px-2.5 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
              onClick={() => void disconnectRemote("panel_disconnect")}
            >
              {t("remote.disconnect")}
            </Button>
          </div>
        </section>
      )}

      {/* Permissions & OS capability cards */}
      {hostUnsupportedText && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-[13px] leading-snug text-foreground">
          <div className="flex items-center gap-1.5 font-medium">
            <ShieldAlert aria-hidden="true" className="size-3.5 text-amber-500" />
            <span>{hostUnsupportedText}</span>
          </div>
        </div>
      )}

      {isMac && permissions && !permissions.screen_recording && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2.5">
          <div className="flex items-center gap-1.5 text-[13px] font-medium">
            <ShieldAlert aria-hidden="true" className="size-3.5" />
            <span>{t("remote.perm.screenRecording.title")}</span>
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
            {t("remote.perm.screenRecording.body")}
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
              onClick={() => void requestScreenRecordingPermission()}
            >
              {t("remote.perm.screenRecording.grant")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2.5 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
              onClick={() => void openScreenRecordingSettings()}
            >
              {t("remote.perm.openSettings")}
            </Button>
          </div>
        </div>
      )}

      {isMac && (
        <AccessibilityNotice
          state={accessibility}
          needed={Boolean(snapshot?.host_enabled || (permissions && !permissions.accessibility))}
          t={t}
        />
      )}

      {localNetworkFailed && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2.5">
          <div className="flex items-center gap-1.5 text-[13px] font-medium">
            <Wifi aria-hidden="true" className="size-3.5" />
            <span>{t("remote.perm.localNetwork.title")}</span>
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
            {t("remote.perm.localNetwork.body")}
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {isMac && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
                onClick={() => void openLocalNetworkSettings()}
              >
                {t("remote.perm.openSettings")}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
              onClick={() => void discoverHosts()}
            >
              {t("remote.perm.localNetwork.retry")}
            </Button>
          </div>
        </div>
      )}

      {/* Share this device (Host) */}
      <section aria-label={t("remote.host.title")} className="space-y-1.5">
        <div className="flex items-center gap-1.5 px-3 text-[11px] font-medium text-muted-foreground">
          <Monitor aria-hidden="true" className="size-3.5" />
          <span>{t("remote.host.title")}</span>
        </div>

        <div className="glass-group divide-y divide-border/40">
          <div className="flex items-center justify-between gap-3 px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-[13px] font-medium">{t("remote.host.toggle")}</div>
              <p className="text-[12px] text-muted-foreground">{t("remote.host.hint")}</p>
            </div>
            <Switch
              aria-label={t("remote.host.toggle")}
              checked={Boolean(snapshot?.host_enabled)}
              disabled={cap !== undefined && !cap.supported}
              onCheckedChange={(v) => void toggleHost(v)}
            />
          </div>

          {snapshot?.host_enabled && snapshot.host_pin && (
            <div className="flex items-center justify-between gap-3 px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-[11px] text-muted-foreground">{t("remote.host.pin")}</div>
                <div className="font-mono text-[18px] font-semibold tracking-[0.22em] tabular-nums">
                  {snapshot.host_pin}
                </div>
                {primaryAddress && (
                  <div className="mt-0.5 text-[12px] tabular-nums text-muted-foreground">
                    {t("remote.host.address").replace("{address}", primaryAddress)}
                  </div>
                )}
              </div>
              {primaryAddress && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-8 gap-1.5 px-2.5 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
                  onClick={() => copyText(`${primaryAddress}  PIN ${snapshot.host_pin}`)}
                >
                  <IconSwap
                    on={copiedAddr}
                    a={<Copy aria-hidden="true" className="size-3.5" />}
                    b={<Check aria-hidden="true" className="size-3.5 text-emerald-500" />}
                  />
                  <span>{copiedAddr ? t("remote.copied") : t("remote.copy")}</span>
                </Button>
              )}
            </div>
          )}

          <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5">
            <span className="text-[13px]">{t("remote.clipboardSync")}</span>
            <Switch
              aria-label={t("remote.clipboardSync")}
              checked={activeSession ? activeSession.clipboard_sync : remotePrefs.clipboardSync}
              onCheckedChange={(checked) => patchRemotePrefs({ clipboardSync: checked })}
            />
          </label>

          <div className="px-3 py-2.5">
            <label className="flex cursor-pointer items-center justify-between gap-3">
              <span className="text-[13px]">{t("remote.autoApprove")}</span>
              <Switch
                aria-label={t("remote.autoApprove")}
                checked={remotePrefs.autoApproveTrusted}
                onCheckedChange={(checked) => patchRemotePrefs({ autoApproveTrusted: checked })}
              />
            </label>
            {remotePrefs.autoApproveTrusted && (
              <div className="mt-2 flex items-center gap-1.5">
                {(["view", "control"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={remotePrefs.trustedAutoMode === mode}
                    onClick={() => patchRemotePrefs({ trustedAutoMode: mode })}
                    className={cn(
                      "rounded-full px-2.5 py-1 text-[12px] font-medium transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100",
                      remotePrefs.trustedAutoMode === mode
                        ? "glass-raised text-foreground"
                        : "text-muted-foreground [@media(hover:hover)]:hover:text-foreground",
                    )}
                  >
                    {mode === "control" ? t("remote.mode.control") : t("remote.mode.view")}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Connect to another device (Viewer) */}
      <section aria-label={t("remote.connect.title")} className="space-y-1.5">
        <div className="flex items-center justify-between px-3">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            <PlugZap aria-hidden="true" className="size-3.5" />
            <span>{t("remote.connect.title")}</span>
          </div>
          <button
            type="button"
            disabled={discovering}
            onClick={() => void discoverHosts()}
            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground transition-[color,transform] duration-150 active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:text-foreground"
          >
            <RefreshCw
              aria-hidden="true"
              className={cn("size-3", discovering && "animate-spin motion-reduce:animate-none")}
            />
            <span>{t("remote.connect.scan")}</span>
          </button>
        </div>

        <div className="glass-group divide-y divide-border/40">
          {discovered.length === 0 ? (
            <p className="px-3 py-2.5 text-[12px] text-muted-foreground">
              {discovering ? t("remote.connect.scanning") : t("remote.connect.noneFound")}
            </p>
          ) : (
            discovered.map((host) => (
              <div key={host.device_id} className="px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <Laptop aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate text-[13px] font-medium">{host.name}</span>
                      {host.trusted && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-primary/15 px-1.5 py-px text-[11px] font-medium text-primary-text">
                          <ShieldCheck aria-hidden="true" className="size-3" />
                          {t("remote.trusted.badge")}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[12px] tabular-nums text-muted-foreground">
                      {formatHostAddress(host)}
                    </div>
                  </div>
                  <Button
                    variant={host.trusted ? "default" : "secondary"}
                    size="sm"
                    disabled={connecting}
                    className="h-7 shrink-0 px-2.5 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
                    onClick={() => void handleConnectDiscovered(host)}
                  >
                    {t("remote.connect.action")}
                  </Button>
                </div>

                {pinTarget?.device_id === host.device_id && (
                  <div className="mt-2 space-y-2 rounded-lg bg-foreground/[0.04] p-2.5">
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        aria-label={t("remote.connect.pinPlaceholder")}
                        value={targetPin}
                        onChange={(e) => setTargetPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
                        placeholder={t("remote.connect.pinPlaceholder")}
                        className="h-8 min-w-0 flex-1 rounded-md border border-border/60 bg-background/70 px-2.5 font-mono text-[13px] tracking-[0.15em] tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      />
                      <Button
                        size="sm"
                        disabled={connecting || targetPin.length !== 6}
                        className="h-8 px-3 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
                        onClick={() => void submitPinConnect()}
                      >
                        {t("remote.connect.action")}
                      </Button>
                    </div>
                    <label className="flex cursor-pointer items-center justify-between text-[12px] text-muted-foreground">
                      <span>{t("remote.trusted.remember")}</span>
                      <Switch size="sm" checked={rememberConnect} onCheckedChange={setRememberConnect} />
                    </label>
                  </div>
                )}
              </div>
            ))
          )}

          {/* Manual IP:port entry */}
          <div className="space-y-2 px-3 py-2.5">
            <div className="text-[11px] font-medium text-muted-foreground">
              {t("remote.connect.manual")}
            </div>
            <input
              type="text"
              aria-label={t("remote.connect.manual")}
              value={manualAddr}
              onChange={(e) => setManualAddr(e.target.value)}
              placeholder="192.168.1.10:47831"
              className="h-8 w-full rounded-md border border-border/60 bg-background/70 px-2.5 text-[13px] tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            />
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                aria-label={t("remote.connect.pinPlaceholder")}
                value={manualPin}
                onChange={(e) => setManualPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
                placeholder={t("remote.connect.pinPlaceholder")}
                className="h-8 min-w-0 flex-1 rounded-md border border-border/60 bg-background/70 px-2.5 font-mono text-[13px] tracking-[0.12em] tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={connecting || !manualAddr.trim()}
                className="h-8 shrink-0 px-3 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
                onClick={() => void submitManualConnect()}
              >
                {t("remote.connect.action")}
              </Button>
            </div>
            <label className="flex cursor-pointer items-center justify-between text-[12px] text-muted-foreground">
              <span>{t("remote.trusted.remember")}</span>
              <Switch size="sm" checked={rememberConnect} onCheckedChange={setRememberConnect} />
            </label>
          </div>
        </div>
      </section>

      {/* Trusted devices */}
      <section aria-label={t("remote.trusted.title")} className="space-y-1.5">
        <div className="flex items-center gap-1.5 px-3 text-[11px] font-medium text-muted-foreground">
          <ShieldCheck aria-hidden="true" className="size-3.5" />
          <span>{t("remote.trusted.title")}</span>
        </div>

        <div className="glass-group divide-y divide-border/40">
          {trustedPeers.length === 0 ? (
            <p className="px-3 py-2.5 text-[12px] text-muted-foreground">
              {t("remote.trusted.empty")}
            </p>
          ) : (
            trustedPeers.map((peer) => (
              <div key={peer.device_id} className="flex items-center justify-between gap-2 px-3 py-2">
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-medium">{peer.name}</div>
                  <div className="font-mono text-[11px] text-muted-foreground">
                    {peer.device_id.slice(0, 8)}
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1 px-2 text-[12px] text-muted-foreground active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:text-destructive"
                  onClick={() => void removeTrustedPeer(peer.device_id)}
                >
                  <Trash2 aria-hidden="true" className="size-3.5" />
                  <span>{t("remote.trusted.remove")}</span>
                </Button>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  )
}
