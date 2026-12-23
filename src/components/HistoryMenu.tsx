import { useMemo, useState } from "react"
import { Pin, PinOff, ScrollText, Trash2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/EmptyState"
import { PopoverSheet, SheetHeaderAction, sheetRow, sheetRowAction, sheetRowActions, sheetRowMain } from "@/components/PopoverSheet"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { timeAgo, type HistoryEntry } from "@/lib/history"
import { cn } from "@/lib/utils"
import { useT, type UILocaleSetting } from "@/i18n"

type Props = {
  entries: HistoryEntry[]
  onRestore: (e: HistoryEntry) => void
  onRemove: (id: string) => void
  onTogglePin: (id: string) => void
  onClear: () => void
  uiLocale: UILocaleSetting
  /** Controlled open state, so ⌘Y can toggle the menu. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Appended to the button tooltip, e.g. "⌘Y". */
  shortcutHint?: string
}

export function HistoryMenu({
  entries,
  onRestore,
  onRemove,
  onTogglePin,
  onClear,
  uiLocale,
  open,
  onOpenChange,
  shortcutHint,
}: Props) {
  const { t, locale } = useT(uiLocale)
  const [q, setQ] = useState("")

  const filtered = useMemo(() => {
    const query = q.trim().toLowerCase()
    if (!query) return entries
    return entries.filter(
      (e) =>
        e.source.toLowerCase().includes(query) ||
        e.target.toLowerCase().includes(query) ||
        e.model.toLowerCase().includes(query),
    )
  }, [entries, q])

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6 text-muted-foreground active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:text-foreground"
          aria-label={t("header.history")}
          title={shortcutHint ? `${t("header.history")} (${shortcutHint})` : t("header.history")}
        >
          <ScrollText className="h-3.5 w-3.5" />
        </Button>
      </PopoverTrigger>
      {/* The app's floating glass: tint, tone and opacity follow the theme settings. */}
      <PopoverContent
        align="end"
        sideOffset={6}
        aria-label={t("header.history")}
        className="flex w-[min(360px,calc(100vw-16px))] flex-col overflow-hidden p-0"
      >
        <PopoverSheet
          title={t("header.history")}
          count={entries.length}
          actions={
            entries.length > 0 && (
              <SheetHeaderAction
                destructive
                icon={<Trash2 aria-hidden="true" />}
                label={t("history.clear")}
                title={t("history.clearTooltip")}
                onClick={onClear}
              />
            )
          }
          search={{ value: q, onChange: setQ, placeholder: t("history.search"), clearLabel: t("search.clear") }}
        >
          {filtered.length === 0 ? (
            <EmptyState
              icon={<ScrollText className="size-8 opacity-30" />}
              text={q ? t("history.noResult") : t("history.empty")}
            />
          ) : (
            // One grouped sheet; rows sit inside it bare, parted by inset hairlines.
            <div className="glass-group shrink-0">
              {filtered.map((e) => (
                <div key={e.id} className={sheetRow}>
                  <button type="button" data-row-main onClick={() => onRestore(e)} className={sheetRowMain}>
                    <div className="line-clamp-1 text-[13px] leading-snug text-foreground">{e.source}</div>
                    <div className="line-clamp-1 text-[12px] leading-snug text-muted-foreground">→ {e.target}</div>
                    {/* The row's actions sit on this line, so it keeps room for them. */}
                    <div className="mt-0.5 flex items-center gap-1.5 pr-14 text-[11px] tabular-nums text-muted-foreground">
                      {e.pinned && <Pin className="size-3 shrink-0 text-foreground/70" aria-hidden="true" />}
                      {e.pinned && <span>·</span>}
                      <span className="shrink-0">{timeAgo(e.ts, locale)}</span>
                      {e.model && (
                        <>
                          <span>·</span>
                          <span className="truncate">{e.model}</span>
                        </>
                      )}
                    </div>
                  </button>
                  <div className={sheetRowActions}>
                    <button
                      type="button"
                      onClick={() => onTogglePin(e.id)}
                      className={sheetRowAction}
                      aria-label={e.pinned ? t("history.unpin") : t("history.pin")}
                      title={e.pinned ? t("history.unpin") : t("history.pin")}
                    >
                      {e.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => onRemove(e.id)}
                      className={cn(sheetRowAction, "[@media(hover:hover)]:hover:text-destructive")}
                      aria-label={t("history.delete")}
                      title={t("history.delete")}
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </PopoverSheet>
      </PopoverContent>
    </Popover>
  )
}
