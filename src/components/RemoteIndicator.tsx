import { useEffect, useSyncExternalStore } from "react"
import { Clipboard, Power } from "lucide-react"
import type { Settings } from "@/hooks/useSettings"
import { useT } from "@/i18n"
import {
  disconnectRemote,
  ensureRemoteBridge,
  getRemoteSnapshot,
  subscribeRemote,
} from "@/lib/remote-share"

type Props = {
  settings: Settings
}

/**
 * Always-visible floating Host session indicator pill (§3.2.5).
 * Kill path executes immediately with zero animation delay.
 */
export function RemoteIndicator({ settings }: Props) {
  const { t } = useT(settings.uiLocale)
  const { snapshot } = useSyncExternalStore(subscribeRemote, getRemoteSnapshot)
  const active =
    snapshot?.active_session?.role === "host" ? snapshot.active_session : null

  useEffect(() => {
    ensureRemoteBridge()
  }, [])

  const modeLabel =
    active?.mode === "control" ? t("remote.mode.control") : t("remote.mode.view")

  return (
    <div
      data-tauri-drag-region
      className="flex h-svh w-svw items-center gap-1.5 rounded-full border border-white/20 bg-neutral-950/90 px-2.5 text-neutral-100 shadow-lg select-none"
    >
      <span
        aria-hidden="true"
        className={
          active?.mode === "control"
            ? "size-2 shrink-0 rounded-full bg-amber-400"
            : "size-2 shrink-0 rounded-full bg-emerald-400"
        }
      />
      <div data-tauri-drag-region className="flex min-w-0 flex-1 items-center gap-1.5">
        <span data-tauri-drag-region className="min-w-0 truncate text-[12px] font-medium">
          {active?.peer_name || t("remote.session.active")}
        </span>
        <span
          data-tauri-drag-region
          data-testid="remote-indicator-mode"
          className={
            active?.mode === "control"
              ? "shrink-0 rounded-full bg-amber-400/20 px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-amber-200"
              : "shrink-0 rounded-full bg-emerald-400/20 px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-emerald-200"
          }
        >
          {modeLabel}
        </span>
      </div>
      {active?.clipboard_sync && (
        <span
          role="img"
          aria-label={t("remote.clipboardSync")}
          title={t("remote.clipboardSync")}
          className="shrink-0 text-emerald-300"
        >
          <Clipboard aria-hidden="true" className="size-3.5" />
        </span>
      )}
      <button
        type="button"
        onClick={() => void disconnectRemote("indicator_button", "host")}
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-red-600 px-2 text-[11px] font-semibold whitespace-nowrap text-white [@media(hover:hover)]:hover:bg-red-500 active:scale-[0.97] motion-reduce:active:scale-100"
      >
        <Power aria-hidden="true" className="size-3" />
        <span>{t("remote.disconnect")}</span>
      </button>
    </div>
  )
}
