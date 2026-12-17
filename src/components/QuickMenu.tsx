import { useState } from "react"
import { Download, MessageSquare, Settings as SettingsIcon, Terminal, Zap, ZapOff } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"
import { CHAT_MODES, type ChatMode, type Settings } from "@/hooks/useSettings"
import { useUpdateStatus } from "@/hooks/useUpdateStatus"
import { useT } from "@/i18n"
import { isTauri, openExternal } from "@/lib/runtime"
import { invoke } from "@tauri-apps/api/core"
import { cn } from "@/lib/utils"

/**
 * The gear popover: translate mode, chat mode, clipboard-on-hotkey, and the
 * door to the full settings window. Lives beside the tab strip so it reaches
 * every tab, not just the one that happened to own the header first.
 */
export function QuickMenu({
  settings,
  update,
}: {
  settings: Settings
  update: (patch: Partial<Settings>) => void
}) {
  const { t } = useT(settings.uiLocale)
  const [open, setOpen] = useState(false)
  const { status } = useUpdateStatus()
  const outdated = status.state === "outdated"

  async function openSettings() {
    setOpen(false)
    if (isTauri()) {
      try {
        await invoke("open_settings")
      } catch (e) {
        console.error("open_settings failed:", e)
      }
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative h-7 w-7"
          aria-label={
            outdated
              ? `${t("header.settings")} · ${t("update.available").replace("{version}", status.latest)}`
              : t("header.settings")
          }
        >
          <SettingsIcon className="h-3.5 w-3.5" />
          {/* The release check is only useful if it is visible without
              opening anything: an unread dot rides the gear. */}
          {outdated && (
            <span className="t-badge absolute right-0.5 top-0.5">
              <span className="t-badge-dot h-1.5 w-1.5 rounded-full bg-primary" />
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-[260px] max-w-[calc(100vw-16px)] p-3"
      >
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label className="px-0.5 text-[11px] font-medium text-muted-foreground">
              {t("settings.mode")}
            </Label>
            <div className="grid h-7 grid-cols-2 gap-0.5 rounded-full bg-foreground/[0.06] p-0.5 dark:bg-white/[0.06]">
              {([true, false] as const).map((auto) => {
                const on = settings.autoTranslate === auto
                const Icon = auto ? Zap : ZapOff
                return (
                  <button
                    key={String(auto)}
                    type="button"
                    aria-pressed={on}
                    onClick={() => update({ autoTranslate: auto })}
                    className={cn(
                      "relative inline-flex h-6 min-w-0 items-center justify-center gap-1 rounded-full px-2 text-[12px] font-medium whitespace-nowrap transition-[color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100",
                      on
                        ? "glass-raised text-foreground"
                        : "text-muted-foreground [@media(hover:hover)]:hover:text-foreground",
                    )}
                  >
                    <Icon className="size-3.5 shrink-0" />
                    <span className="truncate">
                      {t(auto ? "settings.mode.auto" : "settings.mode.manual")}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label className="px-0.5 text-[11px] font-medium text-muted-foreground">
              {t("settings.chatMode")}
            </Label>
            <div className="grid h-7 grid-cols-2 gap-0.5 rounded-full bg-foreground/[0.06] p-0.5 dark:bg-white/[0.06]">
              {CHAT_MODES.map((mode: ChatMode) => {
                const on = settings.chatMode === mode
                const Icon = mode === "coding" ? Terminal : MessageSquare
                return (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={on}
                    onClick={() => update({ chatMode: mode })}
                    className={cn(
                      "relative inline-flex h-6 min-w-0 items-center justify-center gap-1 rounded-full px-2 text-[12px] font-medium whitespace-nowrap transition-[color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100",
                      on
                        ? "glass-raised text-foreground"
                        : "text-muted-foreground [@media(hover:hover)]:hover:text-foreground",
                    )}
                  >
                    <Icon className="size-3.5 shrink-0" />
                    <span className="truncate">
                      {t(
                        mode === "coding"
                          ? "settings.chatMode.codingShort"
                          : "settings.chatMode.standard",
                      )}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          <div className="flex min-h-7 items-center justify-between gap-3 px-0.5">
            <Label htmlFor="qm-clipboard" className="text-[12px] leading-snug font-normal">
              {t("settings.clipboard.title")}
            </Label>
            <Switch
              id="qm-clipboard"
              checked={settings.clipboardOnHotkey}
              onCheckedChange={(v) => update({ clipboardOnHotkey: v })}
            />
          </div>

          <div className="space-y-2 border-t border-border pt-3">
            {outdated && (
              <Button
                variant="secondary"
                size="sm"
                className="h-8 w-full text-[12px] active:scale-[0.97]"
                onClick={() => {
                  setOpen(false)
                  void openExternal(status.url)
                }}
              >
                <Download className="size-3.5" />
                {t("update.available").replace("{version}", status.latest)}
              </Button>
            )}

            <Button
              variant="default"
              size="sm"
              className="h-8 w-full text-[12px] active:scale-[0.97]"
              onClick={openSettings}
            >
              <SettingsIcon className="size-3.5" />
              {t("settings.openButton")}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
