import { useEffect, useState, useSyncExternalStore } from "react"
import { Monitor, ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Switch } from "@/components/ui/switch"
import { DEFAULT_REMOTE_SHARE_PREFS, type Settings } from "@/hooks/useSettings"
import { useT } from "@/i18n"
import {
  buildHostPrefsInput,
  ensureRemoteBridge,
  getRemoteSnapshot,
  respondConsent,
  subscribeRemote,
  updateHostPrefs,
} from "@/lib/remote-share"

type Props = {
  settings: Settings
  update: (patch: Partial<Settings>) => void
}

/**
 * Always-mounted main-window host bridge (§3.6). Lives outside the lazy Tools
 * chunk so incoming LAN consent requests raise the sheet regardless of which
 * tab is active or whether the popover was hidden.
 */
export function RemoteHostBridge({ settings, update }: Props) {
  const { t } = useT(settings.uiLocale)
  const { snapshot } = useSyncExternalStore(subscribeRemote, getRemoteSnapshot)
  const pending = snapshot?.pending_consent ?? null

  const remotePrefs = settings.remoteShare ?? DEFAULT_REMOTE_SHARE_PREFS
  const [sessionKey, setSessionKey] = useState<string | null>(null)
  const [clipSync, setClipSync] = useState(remotePrefs.clipboardSync)
  const [remember, setRemember] = useState(true)

  useEffect(() => {
    ensureRemoteBridge()
  }, [])

  // Single reactive sync keeping backend host prefs & localized OS notification
  // templates aligned with persisted settings and active UI locale.
  const { deviceName, clipboardSync, autoApproveTrusted, trustedAutoMode, koreanToggle } = remotePrefs
  useEffect(() => {
    void updateHostPrefs(
      buildHostPrefsInput(
        { deviceName, clipboardSync, autoApproveTrusted, trustedAutoMode, koreanToggle },
        t,
      ),
    )
  }, [
    deviceName,
    clipboardSync,
    autoApproveTrusted,
    trustedAutoMode,
    koreanToggle,
    t,
  ])

  if (pending && pending.session_id !== sessionKey) {
    setSessionKey(pending.session_id)
    setClipSync(pending.default_clipboard_sync)
    setRemember(pending.is_trusted ? false : pending.viewer_wants_remember !== false)
  } else if (!pending && sessionKey !== null) {
    setSessionKey(null)
  }

  if (!pending) return null

  const decide = (granted: boolean, mode: "view" | "control") => {
    if (granted && clipSync !== remotePrefs.clipboardSync) {
      update({ remoteShare: { ...remotePrefs, clipboardSync: clipSync } })
    }
    void respondConsent({
      sessionId: pending.session_id,
      granted,
      mode,
      clipboardSync: granted ? clipSync : false,
      rememberDevice: granted && !pending.is_trusted ? remember : false,
    })
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) decide(false, "view") }}>
      <DialogContent className="w-[320px] gap-3.5 bg-(--glass-base)! p-4 break-keep" showCloseButton={false}>
        <DialogHeader className="gap-1.5 text-left">
          <div className="flex items-center gap-2">
            <Monitor aria-hidden="true" className="size-4 shrink-0 text-primary" />
            <DialogTitle className="min-w-0 flex-1 truncate text-[14px]">
              {t("remote.consent.title")}
            </DialogTitle>
            {pending.is_trusted && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary-text">
                <ShieldCheck aria-hidden="true" className="size-3" />
                {t("remote.trusted.badge")}
              </span>
            )}
          </div>
          <DialogDescription className="break-keep wrap-anywhere text-[13px] leading-snug text-muted-foreground">
            {t("remote.consent.body").replace("{name}", pending.peer_name)}
          </DialogDescription>
        </DialogHeader>

        <div className="glass-group divide-y divide-border/50">
          <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-[13px]">
            <span>{t("remote.clipboardSync")}</span>
            <Switch checked={clipSync} onCheckedChange={setClipSync} />
          </label>
          {!pending.is_trusted && pending.viewer_wants_remember !== false && (
            <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-[13px]">
              <span>{t("remote.trusted.remember")}</span>
              <Switch checked={remember} onCheckedChange={setRemember} />
            </label>
          )}
        </div>

        <DialogFooter className="flex flex-col gap-1.5 sm:flex-col">
          <Button
            variant="default"
            size="sm"
            className="w-full active:scale-[0.97] motion-reduce:active:scale-100"
            onClick={() => decide(true, "control")}
          >
            {t("remote.consent.allowControl")}
          </Button>
          <div className="grid grid-cols-2 gap-1.5">
            <Button
              variant="secondary"
              size="sm"
              className="w-full active:scale-[0.97] motion-reduce:active:scale-100"
              onClick={() => decide(true, "view")}
            >
              {t("remote.consent.viewOnly")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="w-full active:scale-[0.97] motion-reduce:active:scale-100"
              onClick={() => decide(false, "view")}
            >
              {t("remote.consent.deny")}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
