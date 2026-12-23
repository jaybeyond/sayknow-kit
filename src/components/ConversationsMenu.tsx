import { useMemo, useState, type ReactElement } from "react"
import { Check, MessagesSquare, Plus, X } from "lucide-react"
import { EmptyState } from "@/components/EmptyState"
import {
  PopoverSheet,
  SheetHeaderAction,
  sheetRow,
  sheetRowAction,
  sheetRowActions,
  sheetRowMain,
} from "@/components/PopoverSheet"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { StepIcon } from "@/components/ChatAgentBlocks"
import type { ConversationActivity } from "@/hooks/useCodingChat"
import type { Settings } from "@/hooks/useSettings"
import { useT } from "@/i18n"
import { conversationTitle, timeAgo, type Conversation } from "@/lib/chat-history"
import { workspaceBasename } from "@/lib/skc"
import { cn } from "@/lib/utils"

/** What a conversation is doing while it is not on screen, in words as well as color. */
export function ActivityMark({ activity, t }: { activity: ConversationActivity; t: (key: string) => string }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-[11px] leading-snug text-muted-foreground">
      {activity === "running" ? (
        <StepIcon state="running" />
      ) : (
        <span aria-hidden="true" className={cn("size-1.5 rounded-full", activityDot[activity])} />
      )}
      {t(`chat.activity.${activity}`)}
    </span>
  )
}

const activityDot = {
  waiting: "bg-amber-500",
  failed: "bg-destructive",
  done: "bg-primary",
}

/** The chat and agent conversation list, in the same sheet as translation history. */
export function ConversationsMenu({
  trigger,
  uiLocale,
  list,
  currentId,
  activity = {},
  onSwitch,
  onNew,
  onDelete,
}: {
  trigger: ReactElement
  uiLocale: Settings["uiLocale"]
  list: Conversation[]
  currentId: string | null
  activity?: Record<string, ConversationActivity>
  onSwitch: (id: string) => void
  onNew: () => void
  onDelete: (id: string) => void
}) {
  const { t, locale } = useT(uiLocale)
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState("")

  const filtered = useMemo(() => {
    const query = q.trim().toLocaleLowerCase()
    if (!query) return list
    return list.filter((c) =>
      [conversationTitle(c, t), c.messages[c.messages.length - 1]?.content ?? "", c.cwd ?? ""].some((text) =>
        text.toLocaleLowerCase().includes(query),
      ),
    )
  }, [list, q, t])

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setQ("")
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        aria-label={t("chat.conversations")}
        className="flex w-[min(320px,calc(100vw-16px))] flex-col overflow-hidden p-0"
      >
        <PopoverSheet
          title={t("chat.conversations")}
          count={list.length}
          actions={
            <SheetHeaderAction
              icon={<Plus aria-hidden="true" />}
              label={t("chat.new")}
              onClick={() => {
                onNew()
                setOpen(false)
              }}
            />
          }
          search={
            list.length > 0
              ? { value: q, onChange: setQ, placeholder: t("chat.searchConversations"), clearLabel: t("search.clear") }
              : undefined
          }
        >
          {filtered.length === 0 ? (
            <EmptyState
              icon={<MessagesSquare className="size-8 opacity-30" />}
              text={q ? t("history.noResult") : t("chat.empty.list")}
            />
          ) : (
            <div className="glass-group shrink-0">
              {filtered.map((c) => {
                const lastMsg = c.messages[c.messages.length - 1]
                const isCurrent = c.id === currentId
                return (
                  <div key={c.id} className={sheetRow}>
                    <button
                      type="button"
                      data-row-main
                      aria-current={isCurrent || undefined}
                      onClick={() => {
                        onSwitch(c.id)
                        setOpen(false)
                      }}
                      className={sheetRowMain}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="line-clamp-1 min-w-0 flex-1 text-[13px] leading-snug text-foreground">
                          {conversationTitle(c, t)}
                        </span>
                        {activity[c.id] && <ActivityMark activity={activity[c.id]} t={t} />}
                        {isCurrent && <Check className="size-3.5 shrink-0 text-primary-text" aria-hidden="true" />}
                      </div>
                      {lastMsg && (
                        <div className="line-clamp-1 text-[12px] leading-snug text-muted-foreground">
                          {lastMsg.content}
                        </div>
                      )}
                      <div className="mt-0.5 flex items-center gap-1.5 pr-8 text-[11px] tabular-nums text-muted-foreground">
                        {c.cwd && (
                          <>
                            <span className="max-w-[120px] truncate font-mono text-[10.5px]">
                              {workspaceBasename(c.cwd)}
                            </span>
                            <span>·</span>
                          </>
                        )}
                        <span className="shrink-0">{timeAgo(c.updatedAt, locale)}</span>
                        <span>·</span>
                        <span className="shrink-0">{c.messages.length}</span>
                      </div>
                    </button>
                    <div className={sheetRowActions}>
                      <button
                        type="button"
                        onClick={() => onDelete(c.id)}
                        className={cn(sheetRowAction, "[@media(hover:hover)]:hover:text-destructive")}
                        aria-label={t("history.delete")}
                        title={t("history.delete")}
                      >
                        <X className="size-3.5" />
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </PopoverSheet>
      </PopoverContent>
    </Popover>
  )
}
