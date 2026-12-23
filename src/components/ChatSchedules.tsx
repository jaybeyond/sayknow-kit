import { createPortal } from "react-dom"
import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import { AlertTriangle, ChevronRight, Clock, MessageSquare, Plus, Search, SquareTerminal, Terminal, Trash2, X } from "lucide-react"
import { invoke } from "@tauri-apps/api/core"
import { cancelSchedule } from "@/lib/chat-delivery"
import { ApprovalCard, ApprovalFields } from "@/components/ApprovalCard"
import { StatusSteps, StepIcon } from "@/components/ChatAgentBlocks"
import { ConfirmDialog } from "@/components/ConfirmDialog"
import { EmptyState } from "@/components/EmptyState"
import { PopoverSheet } from "@/components/PopoverSheet"
import { SearchField } from "@/components/SearchField"
import { useSlidingPill } from "@/hooks/useSlidingPill"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { useT, type UILocale, type UILocaleSetting } from "@/i18n"
import { codingConversations, conversations } from "@/lib/chat-history"
import {
  resumeNextDueMs,
  validateCreateInput,
  type CreateInput,
  type Recurrence,
  type Schedule,
  type ScheduleList,
  type ScheduleDraft,
  type ScheduleMode,
  type ScheduleStatus,
  type ScheduleTarget,
  type TerminalWatch,
} from "@/lib/chat-schedule"
import { listOrcaTerminals, type OrcaTerminal } from "@/lib/orca-terminal"
import { requestNotificationPermission } from "@/lib/chat-delivery"
import { cn } from "@/lib/utils"

export type ChatSchedulesProps = {
  uiLocale: UILocaleSetting
  proposal: CreateInput | null
  onDismiss: () => void
  canSchedule: boolean
  /** Why `canSchedule` is false; defaults to scheduling being off. */
  /** Where a manual schedule goes: the panel's current conversation, or null before one exists. */
  target: ScheduleTarget | null
  /** Hand a draft to the confirm card; false when it is not a valid schedule. */
  onPropose: (draft: ScheduleDraft) => Promise<boolean>
  /** The panel's slot at the end of the conversation. */
  proposalSlot?: HTMLElement | null
  /** Ask in the conversation (the agent's requests) rather than in a dialog (the form's). */
  proposalInline?: boolean
  /** Changes when the user sends again; decided lines stay until then. */
  traceKey?: number
  /** The agent's request is still being checked. */
  preparing?: boolean
  /** Where the request's steps go: above the agent's reply. Without it they sit in the tray. */
  stepsSlot?: HTMLElement | null
  /** The agent is still answering; its approval card waits until the reply is whole. */
  replying?: boolean
}

const SHORT_INTERVAL_MINUTES = 15

const press = "transition-none active:scale-[0.97] motion-reduce:active:scale-100"

const STATUS_STYLE: Record<ScheduleStatus, string> = {
  active: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
  paused: "bg-amber-500/15 text-amber-800 dark:text-amber-200",
  done: "bg-foreground/[0.07] text-muted-foreground dark:bg-white/[0.08]",
  cancelled: "bg-foreground/[0.07] text-muted-foreground dark:bg-white/[0.08]",
}

function formatDateTime(ms: number, locale: UILocale): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—"
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(ms)
  } catch {
    return "—"
  }
}

function formatClock(hour: number, minute: number): string {
  if (
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return ""
  }
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`
}

function formatWeekday(weekday: number, locale: UILocale): string {
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return ""
  try {
    // 2023-01-01 is Sunday (weekday 0).
    return new Intl.DateTimeFormat(locale, {
      weekday: "short",
      timeZone: "UTC",
    }).format(Date.UTC(2023, 0, 1 + weekday))
  } catch {
    return ""
  }
}

function formatRecurrence(
  recurrence: Recurrence,
  locale: UILocale,
  t: (key: string) => string,
  includeDailyCap = false,
): string {
  switch (recurrence.kind) {
    case "once":
      return t("schedule.once")
    case "daily": {
      const clock = formatClock(recurrence.hour, recurrence.minute)
      return clock ? `${t("schedule.daily")} · ${clock}` : t("schedule.daily")
    }
    case "weekly": {
      const day = formatWeekday(recurrence.weekday, locale)
      const clock = formatClock(recurrence.hour, recurrence.minute)
      const detail = [day, clock].filter(Boolean).join(" ")
      return detail ? `${t("schedule.weekly")} · ${detail}` : t("schedule.weekly")
    }
    case "everyMinutes": {
      const label = t("schedule.everyMinutes").replace("{n}", String(recurrence.minutes))
      if (!includeDailyCap || !Number.isInteger(recurrence.minutes) || recurrence.minutes < 1) {
        return label
      }
      return `${label} · ≤${Math.ceil(1440 / recurrence.minutes)}/24h`
    }
  }
}

function isShortInterval(recurrence: Recurrence): boolean {
  return (
    recurrence.kind === "everyMinutes" &&
    Number.isInteger(recurrence.minutes) &&
    recurrence.minutes >= 1 &&
    recurrence.minutes < SHORT_INTERVAL_MINUTES
  )
}

function resolveTarget(
  mode: ScheduleMode,
  conversationId: string,
  cwd?: string,
): { title: string; path?: string } {
  const store = mode === "coding" ? codingConversations : conversations
  const conv = store.get(conversationId)
  const title = conv?.title?.trim() || conversationId
  return cwd ? { title, path: cwd } : { title }
}

function resumeArgs(schedule: Schedule): { id: string; nextDueMs?: number } {
  const nextDueMs = resumeNextDueMs(schedule, Date.now())
  return nextDueMs !== undefined ? { id: schedule.id, nextDueMs } : { id: schedule.id }
}

function isProposalValidNow(proposal: CreateInput): boolean {
  return validateCreateInput(proposal, Date.now()) === null
}


/**
 * Shared schedule controls for both standard chat and coding panels: a compact
 * toolbar clock button with an accessible list popover, plus an explicit
 * confirmation dialog whenever a validated user schedule proposal is active.
 */
export function ChatSchedules({
  uiLocale,
  proposal,
  onDismiss,
  canSchedule,
  target,
  onPropose,
  proposalSlot,
  proposalInline = false,
  traceKey = 0,
  preparing = false,
  stepsSlot,
  replying = false,
}: ChatSchedulesProps) {
  const { t, locale } = useT(uiLocale)
  const listTitleId = useId()

  const [open, setOpen] = useState(false)
  const [allOpen, setAllOpen] = useState(false)
  const [view, setView] = useState<View>("upcoming")
  const [query, setQuery] = useState("")
  const [deleteError, setDeleteError] = useState(false)
  const [clearAsk, setClearAsk] = useState(false)
  const [adding, setAdding] = useState(false)
  const [schedules, setSchedules] = useState<Schedule[]>([])
  const [loading, setLoading] = useState(false)
  const [listError, setListError] = useState(false)
  const [actionError, setActionError] = useState(false)
  const [recoveredNotice, setRecoveredNotice] = useState(false)
  const [noticeDenied, setNoticeDenied] = useState(false)
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [creating, setCreating] = useState(false)
  const [submittedProposal, setSubmittedProposal] = useState<CreateInput | null>(null)
  // In-conversation decisions, each folded to one line where its card was.
  const [trace, setTrace] = useState<{ proposal: CreateInput; approved: boolean; key: number }[]>([])
  const [createErrorState, setCreateErrorState] = useState<{
    proposal: CreateInput
    message: string
  } | null>(null)

  const mountedRef = useRef(true)
  const listSeqRef = useRef(0)
  const creatingRef = useRef(false)
  const submittedRef = useRef<CreateInput | null>(null)
  const pendingActionsRef = useRef<Set<string>>(new Set())
  const closeConfirmRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  async function loadList() {
    const seq = listSeqRef.current + 1
    listSeqRef.current = seq
    setLoading(true)
    setListError(false)
    setActionError(false)
    try {
      const res = await invoke<ScheduleList>("chat_schedule_list")
      if (!mountedRef.current || listSeqRef.current !== seq) return
      setSchedules(Array.isArray(res?.schedules) ? res.schedules : [])
      setRecoveredNotice(res?.recoveredAtMs !== undefined)
    } catch {
      if (!mountedRef.current || listSeqRef.current !== seq) return
      setListError(true)
    } finally {
      if (mountedRef.current && listSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen)
    if (nextOpen) {
      void loadList()
    } else {
      setAdding(false)
      setRecoveredNotice(false)
      setNoticeDenied(false)
      setActionError(false)
    }
  }

  async function handleCancel(schedule: Schedule) {
    if (schedule.status !== "active" && schedule.status !== "paused") return
    if (pendingActionsRef.current.has(schedule.id)) return
    pendingActionsRef.current.add(schedule.id)
    setPendingIds((prev) => new Set(prev).add(schedule.id))
    setActionError(false)
    try {
      const updated = await cancelSchedule(schedule.id)
      if (!mountedRef.current) return
      if (updated && typeof updated.id === "string") {
        setSchedules((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
      }
    } catch {
      if (mountedRef.current) setActionError(true)
    } finally {
      pendingActionsRef.current.delete(schedule.id)
      if (mountedRef.current) {
        setPendingIds((prev) => {
          const next = new Set(prev)
          next.delete(schedule.id)
          return next
        })
      }
    }
  }

  /** One guarded native call per schedule; `run` returns what to put in its place. */
  async function act(id: string, run: () => Promise<Schedule | null>) {
    if (pendingActionsRef.current.has(id)) return
    pendingActionsRef.current.add(id)
    setPendingIds((prev) => new Set(prev).add(id))
    setDeleteError(false)
    try {
      const next = await run()
      if (!mountedRef.current) return
      setSchedules((prev) =>
        next ? prev.map((item) => (item.id === id ? next : item)) : prev.filter((item) => item.id !== id),
      )
    } catch {
      if (mountedRef.current) setDeleteError(true)
    } finally {
      pendingActionsRef.current.delete(id)
      if (mountedRef.current) {
        setPendingIds((prev) => {
          const rest = new Set(prev)
          rest.delete(id)
          return rest
        })
      }
    }
  }

  function handleDelete(schedule: Schedule) {
    // Refused while a run holds the schedule; the row stays and says why.
    return act(schedule.id, async () => {
      await invoke<boolean>("chat_schedule_delete", { id: schedule.id })
      return null
    })
  }

  async function handleClearPast() {
    setClearAsk(false)
    setDeleteError(false)
    try {
      const removed = await invoke<string[]>("chat_schedule_clear_finished")
      if (!mountedRef.current || !Array.isArray(removed)) return
      const gone = new Set(removed)
      setSchedules((prev) => prev.filter((item) => !gone.has(item.id)))
    } catch {
      if (mountedRef.current) setDeleteError(true)
    }
  }

  function openAll() {
    handleOpenChange(false)
    setView(upcoming.length > 0 || past.length === 0 ? "upcoming" : "past")
    setQuery("")
    // The popover loaded the list a moment ago.
    setAllOpen(true)
  }

  async function handleResume(schedule: Schedule) {
    if (!canSchedule || schedule.status !== "paused") return
    if (pendingActionsRef.current.has(schedule.id)) return
    pendingActionsRef.current.add(schedule.id)
    setPendingIds((prev) => new Set(prev).add(schedule.id))
    setActionError(false)
    try {
      const updated = await invoke<Schedule>("chat_schedule_resume", resumeArgs(schedule))
      if (!mountedRef.current) return
      if (updated && typeof updated.id === "string") {
        setSchedules((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
      }
    } catch {
      if (mountedRef.current) setActionError(true)
    } finally {
      pendingActionsRef.current.delete(schedule.id)
      if (mountedRef.current) {
        setPendingIds((prev) => {
          const next = new Set(prev)
          next.delete(schedule.id)
          return next
        })
      }
    }
  }

  async function handleConfirm() {
    if (!proposal || !canSchedule || creatingRef.current || submittedRef.current === proposal) {
      return
    }
    if (!isProposalValidNow(proposal)) {
      setCreateErrorState({ proposal, message: t("schedule.error") })
      return
    }

    creatingRef.current = true
    setCreating(true)
    setCreateErrorState(null)

    const input: CreateInput = {
      mode: proposal.mode,
      conversationId: proposal.conversationId,
      ...(proposal.cwd !== undefined ? { cwd: proposal.cwd } : {}),
      ...(proposal.terminal !== undefined ? { terminal: proposal.terminal } : {}),
      prompt: proposal.prompt.trim(),
      recurrence: proposal.recurrence,
      firstDueMs: proposal.firstDueMs,
    }

    let created: Schedule
    try {
      created = await invoke<Schedule>("chat_schedule_create", { input })
    } catch {
      creatingRef.current = false
      if (mountedRef.current) {
        setCreating(false)
        setCreateErrorState({ proposal, message: t("schedule.error") })
      }
      return
    }

    submittedRef.current = proposal
    if (mountedRef.current) {
      if (inline) addTrace(proposal, true)
      setSubmittedProposal(proposal)
      if (created && typeof created.id === "string") {
        setSchedules((prev) =>
          prev.some((item) => item.id === created.id)
            ? prev.map((item) => (item.id === created.id ? created : item))
            : [...prev, created],
        )
      }
    }

    const permissionGranted = await requestNotificationPermission()

    creatingRef.current = false
    if (mountedRef.current) {
      setCreating(false)
      setNoticeDenied(!permissionGranted)
      onDismiss()
    }
  }

  // Structural check is pure (no wall-clock read during render); handleConfirm
  // runs the full time-bounded validateCreateInput(proposal, Date.now()) check.
  const structuralInvalid = proposal ? validateCreateInput(proposal, 0) !== null : false
  const alreadySubmitted = proposal !== null && submittedProposal === proposal
  const createError = createErrorState?.proposal === proposal ? createErrorState.message : null
  const canConfirm =
    proposal !== null && canSchedule && !structuralInvalid && !creating && !alreadySubmitted

  const upcoming = schedules
    .filter((s) => s.status === "active" || s.status === "paused")
    .sort((a, b) => a.nextDueMs - b.nextDueMs)
  const past = schedules
    .filter((s) => s.status === "done" || s.status === "cancelled")
    .sort((a, b) => b.lastFiredTs - a.lastFiredTs)
  const shown = view === "upcoming" ? upcoming : past
  const needle = query.trim().toLocaleLowerCase()
  const matches = needle
    ? shown.filter((s) =>
        [s.prompt, resolveTarget(s.mode, s.conversationId).title, s.cwd ?? ""].some((text) =>
          text.toLocaleLowerCase().includes(needle),
        ),
      )
    : shown
  const rowProps = (s: Schedule) => ({
    s,
    t,
    locale,
    canSchedule,
    isBusy: pendingIds.has(s.id),
    onResume: () => void handleResume(s),
    onCancel: () => void handleCancel(s),
    onDelete: () => void handleDelete(s),
  })
  const errorBanner = (listError || actionError || deleteError) && (
    <div
      role="alert"
      className="rounded-lg bg-destructive/10 px-3 py-2 text-[11px] leading-snug text-destructive ring-1 ring-destructive/25"
    >
      {t(deleteError ? "schedule.deleteFailed" : "schedule.error")}
    </div>
  )

  const proposalTarget = proposal
    ? resolveTarget(proposal.mode, proposal.conversationId, proposal.cwd)
    : null
  const ProposalModeIcon = proposal?.mode === "coding" ? Terminal : MessageSquare
  const inline = !!proposalSlot && proposalInline
  const conversationId = target?.conversationId
  const traced = trace.filter((e) => e.key === traceKey && e.proposal.conversationId === conversationId)
  function addTrace(p: CreateInput, approved: boolean) {
    setTrace([...traced.filter((e) => e.proposal !== p), { proposal: p, approved, key: traceKey }])
  }
  const pendingAgent = inline && proposal !== null && !traced.some((e) => e.proposal === proposal)
  // Steps, then the reply, then the card: never a card in the middle of an answer.
  const asking = pendingAgent && !replying
  const stepsShown = inline && (preparing || pendingAgent)
  const steps = stepsShown && (
    <StatusSteps
      className={stepsSlot ? "max-w-md px-1 pb-1" : "px-2.5 pt-1 pb-2"}
      steps={[
        { id: "request", label: t("schedule.steps.request"), state: "done" },
        { id: "target", label: t("schedule.steps.target"), state: preparing ? "running" : "done" },
        { id: "approve", label: t("schedule.steps.approve"), state: preparing ? "pending" : "running" },
      ]}
    />
  )
  // Radix's title/description need a Dialog around them; inline they are plain text.
  const ProposalTitle = inline ? "span" : DialogTitle
  const ProposalDescription = inline ? "p" : DialogDescription
  const proposalCard = proposal && proposalTarget && (
    <ApprovalCard
      className="animate-in fade-in-0 slide-in-from-bottom-2 blur-in-2 duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:slide-in-from-bottom-0 motion-reduce:blur-in-0"
      icon={<Clock aria-hidden="true" />}
      title={
        <ProposalTitle className="truncate text-[13px] font-medium leading-tight">
          {t("schedule.title")}
        </ProposalTitle>
      }
      tag={
        <span className="inline-flex items-center gap-1 font-sans">
          <ProposalModeIcon className="size-3 shrink-0" aria-hidden="true" />
          {t(proposal.mode === "coding" ? "schedule.coding" : "schedule.chat")}
        </span>
      }
      input={proposal.prompt.trim()}
      inputStyle="text"
      reason={
        <ProposalDescription className="text-[11.5px] leading-relaxed text-muted-foreground">
          {t(proposal.mode === "coding" ? "schedule.scopeAgent" : "schedule.scope")}
        </ProposalDescription>
      }
      labels={{
        allow: t("schedule.confirm"),
        deny: t("schedule.close"),
        hold: t("approval.hold"),
        holdAria: t("approval.holdAria"),
        destructive: t("approval.destructive"),
        asksEveryTime: t("approval.asksEveryTime"),
      }}
      allowDisabled={!canConfirm}
      denyDisabled={creating}
      escapeDenies={inline}
      denyRef={closeConfirmRef}
      onRespond={(approved) => {
        if (approved) void handleConfirm()
        else if (!creatingRef.current) {
          if (inline && proposal) addTrace(proposal, false)
          onDismiss()
        }
      }}
    >
      <ApprovalFields
        fields={[
          [t("schedule.next"), <span className="tabular-nums">{formatDateTime(proposal.firstDueMs, locale)}</span>],
          [t("schedule.repeat"), formatRecurrence(proposal.recurrence, locale, t, true)],
          [
            t("schedule.target"),
            <span title={proposalTarget.path ?? proposalTarget.title}>
              {proposalTarget.title}
              {proposalTarget.path && (
                <span className="block truncate font-mono text-[11px] text-muted-foreground">
                  {proposalTarget.path}
                </span>
              )}
            </span>,
          ],
        ]}
      />
      {proposal.terminal && <WatchedTerminal terminal={proposal.terminal} label={t("schedule.terminal")} />}

      {isShortInterval(proposal.recurrence) && (
        <div
          role="note"
          className="flex items-start gap-2 rounded-lg bg-amber-500/10 px-2.5 py-2 text-[11.5px] leading-relaxed text-amber-900 ring-1 ring-amber-500/25 dark:text-amber-200"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <p className="min-w-0 flex-1">{t("schedule.short")}</p>
        </div>
      )}

      <p className="text-[11px] leading-relaxed text-muted-foreground">{t("schedule.retention")}</p>

      {!canSchedule && (
        <p role="status" className="rounded-lg bg-muted/50 px-2.5 py-2 text-[11.5px] leading-snug text-muted-foreground">
          {t("schedule.unavailable")}
        </p>
      )}

      {(structuralInvalid || createError) && (
        <p
          role="alert"
          className="rounded-lg bg-destructive/10 px-2.5 py-2 text-[11.5px] leading-snug text-destructive ring-1 ring-destructive/25"
        >
          {createError ?? t("schedule.error")}
        </p>
      )}
    </ApprovalCard>
  )

  return (
    <>
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t("schedule.title")}
            title={
              noticeDenied
                ? `${t("schedule.title")} · ${t("schedule.noticeDenied")}`
                : t("schedule.title")
            }
            className={cn(
              "relative inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50 data-[state=open]:bg-accent data-[state=open]:text-foreground [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground",
              press,
            )}
          >
            <Clock className="size-4" strokeWidth={1.75} aria-hidden="true" />
            {noticeDenied && (
              <span
                aria-hidden="true"
                className="absolute right-1 top-1 size-1.5 rounded-full bg-amber-500"
              />
            )}
          </button>
        </PopoverTrigger>

        <PopoverContent
          align="end"
          sideOffset={6}
          aria-labelledby={listTitleId}
          className="flex w-[min(340px,calc(100vw-16px))] flex-col overflow-hidden p-0 animate-none! motion-reduce:animate-none!"
        >
          <PopoverSheet
            title={t("schedule.title")}
            titleId={listTitleId}
            count={upcoming.length}
            actions={
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  aria-label={t("schedule.add")}
                  title={target ? t("schedule.add") : t("schedule.needConversation")}
                  aria-expanded={adding}
                  disabled={!canSchedule || !target}
                  onClick={() => setAdding((v) => !v)}
                  className={cn(
                    "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-40 aria-expanded:bg-accent aria-expanded:text-foreground [@media(hover:hover)]:enabled:hover:bg-accent [@media(hover:hover)]:enabled:hover:text-foreground",
                    press,
                  )}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label={t("schedule.close")}
                  title={t("schedule.close")}
                  onClick={() => handleOpenChange(false)}
                  className={cn(
                    "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50 [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground",
                    press,
                  )}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            }
            top={
              adding && canSchedule && target ? (
                <ScheduleForm
                  uiLocale={uiLocale}
                  onCancel={() => setAdding(false)}
                  onSubmit={async (draft) => {
                    if (!(await onPropose(draft))) return false
                    handleOpenChange(false)
                    return true
                  }}
                />
              ) : undefined
            }
          >
            <div aria-busy={loading || undefined} className="flex flex-col gap-2">
              {!canSchedule && (
                <div role="status" className="rounded-lg bg-muted/50 px-3 py-2 text-[11px] leading-snug text-muted-foreground">
                  {t("schedule.unavailable")}
                </div>
              )}

              {recoveredNotice && (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-lg bg-amber-500/10 px-3 py-2 text-[11px] leading-snug text-amber-900 ring-1 ring-amber-500/25 dark:text-amber-200"
                >
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <p className="min-w-0 flex-1 break-keep">{t("schedule.recovered")}</p>
                </div>
              )}

              {noticeDenied && (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-lg bg-amber-500/10 px-3 py-2 text-[11px] leading-snug text-amber-900 ring-1 ring-amber-500/25 dark:text-amber-200"
                >
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <p className="min-w-0 flex-1 break-keep">{t("schedule.noticeDenied")}</p>
                </div>
              )}

              {errorBanner}

              {loading && schedules.length === 0 ? (
                <div className="min-h-[72px]" />
              ) : !listError && upcoming.length === 0 ? (
                <EmptyState icon={<Clock className="size-8 opacity-30" />} text={t("schedule.empty")} />
              ) : (
                upcoming.length > 0 && (
                  <ul aria-label={t("schedule.title")} className="glass-group shrink-0">
                    {upcoming.map((s) => (
                      <ScheduleRow key={s.id} {...rowProps(s)} />
                    ))}
                  </ul>
                )
              )}
            </div>
          </PopoverSheet>
          {schedules.length > 0 && (
            <button
              type="button"
              onClick={openAll}
              className={cn(
                "-mt-1 flex w-full items-center justify-between gap-2 px-4 pt-0.5 pb-3 text-[12px] text-muted-foreground outline-none focus-visible:text-foreground [@media(hover:hover)]:hover:text-foreground",
                press,
              )}
            >
              <span>{t("schedule.viewAll")}</span>
              <span className="inline-flex items-center gap-1 tabular-nums">
                {schedules.length}
                <ChevronRight className="size-3.5" aria-hidden="true" />
              </span>
            </button>
          )}
        </PopoverContent>
      </Popover>

      <Dialog
        open={allOpen}
        onOpenChange={(next) => {
          setAllOpen(next)
          if (!next) setDeleteError(false)
        }}
      >
        <DialogContent
          showCloseButton={false}
          // The pane's own glass and light, so it reads as part of the app.
          className="glass-ground flex h-[min(540px,calc(100vh-32px))] w-[min(440px,calc(100vw-24px))] flex-col gap-0 overflow-hidden p-0"
        >
          <div className="flex items-center gap-2 pt-3 pr-2 pl-4">
            <DialogTitle className="min-w-0 flex-1 truncate text-[14px] font-semibold">
              {t("schedule.all")}
            </DialogTitle>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("schedule.close")}
              title={t("schedule.close")}
              onClick={() => setAllOpen(false)}
              className={toolbarButton}
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>

          <div className="flex items-center gap-1 px-3 pt-2 pb-2">
            <SearchField
              value={query}
              onChange={setQuery}
              placeholder={t("schedule.search")}
              clearLabel={t("search.clear")}
            />
            {view === "past" && past.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("schedule.clearPast")}
                title={t("schedule.clearPast")}
                onClick={() => setClearAsk(true)}
                className={cn(toolbarButton, "[@media(hover:hover)]:hover:text-destructive")}
              >
                <Trash2 className="size-4" aria-hidden="true" />
              </Button>
            )}
          </div>

          <div className="px-3 pb-1.5">
            <ViewPills
              view={view}
              counts={{ upcoming: upcoming.length, past: past.length }}
              t={t}
              onChange={setView}
            />
          </div>

          {errorBanner && <div className="mx-3 mb-1.5">{errorBanner}</div>}

          {/* Top and bottom edges fade into the glass instead of a hard line. */}
          <div
            aria-busy={loading || undefined}
            className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pt-1 pb-3 [mask-image:linear-gradient(to_bottom,transparent,#000_6px,#000_calc(100%-16px),transparent)]"
          >
            {loading && schedules.length === 0 ? null : matches.length === 0 ? (
              <EmptyState
                icon={needle ? <Search className="size-8 opacity-30" /> : <Clock className="size-8 opacity-30" />}
                text={t(needle ? "schedule.noMatch" : view === "upcoming" ? "schedule.empty" : "schedule.pastEmpty")}
              />
            ) : (
              // One grouped sheet; rows sit inside it bare, parted by inset hairlines.
              <ul aria-label={t(`schedule.${view}`)} className="glass-group shrink-0">
                {matches.map((s) => (
                  <ScheduleRow key={s.id} {...rowProps(s)} />
                ))}
              </ul>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={clearAsk}
        message={t("schedule.clearConfirm").replace("{count}", String(past.length))}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        onCancel={() => setClearAsk(false)}
        onConfirm={() => void handleClearPast()}
      />

      {noticeDenied && !open && (
        <span role="status" className="sr-only">
          {t("schedule.noticeDenied")}
        </span>
      )}

      {proposalSlot &&
        (traced.length > 0 || (!stepsSlot && stepsShown) || (asking && proposalCard)) &&
        createPortal(
          // A recessed tray in the conversation, after the agent's reply: decided
          // requests fold to one line each, the open one is the lit card on it.
          <div className="mt-2.5 w-full max-w-md rounded-2xl bg-foreground/[0.04] p-1.5 ring-1 ring-foreground/[0.04] break-keep dark:bg-black/20 dark:ring-white/[0.04]">
            {traced.length > 0 && (
              <ul className={cn("px-2.5 pt-0.5", asking ? "pb-1" : "pb-0.5")}>
                {traced.map(({ proposal: p, approved }) => (
                  <li
                    key={`${p.firstDueMs}:${p.prompt}`}
                    className="flex min-w-0 items-center gap-2.5 py-1 text-[12px] leading-5 animate-in fade-in-0 slide-in-from-top-1 duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:slide-in-from-top-0"
                  >
                    {approved ? (
                      <StepIcon state="done" />
                    ) : (
                      <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground/70">
                        <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                      </span>
                    )}
                    <span className={cn("shrink-0", approved ? "text-foreground/80" : "text-muted-foreground")}>
                      {t(approved ? "schedule.approved" : "approval.denied")}
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {formatRecurrence(p.recurrence, locale, t, true)}
                    </span>
                    <span
                      className={cn(
                        "min-w-0 truncate",
                        approved ? "text-foreground" : "text-muted-foreground line-through decoration-muted-foreground/50",
                      )}
                    >
                      {p.prompt.trim()}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {!stepsSlot && steps}
            {asking && proposalCard}
          </div>,
          proposalSlot,
        )}
      {stepsSlot && steps && createPortal(steps, stepsSlot)}
      {!inline && (
          <Dialog
            open={proposal !== null}
            onOpenChange={(next) => {
              if (!next && !creatingRef.current) onDismiss()
            }}
          >
            {/* The approval card on a glass tray, like the agent's tool approvals. */}
            <DialogContent
              animate={false}
              showCloseButton={false}
              className="glass-ground w-[min(380px,calc(100vw-24px))] max-h-[85vh] gap-0 overflow-y-auto rounded-2xl p-1.5 break-keep"
              onOpenAutoFocus={(event) => {
                event.preventDefault()
                closeConfirmRef.current?.focus()
              }}
              onEscapeKeyDown={(event) => {
                if (creatingRef.current) event.preventDefault()
              }}
              onInteractOutside={(event) => {
                if (creatingRef.current) event.preventDefault()
              }}
            >
                {proposalCard}
            </DialogContent>
          </Dialog>
          )}
    </>
  )
}

type FormKind = Recurrence["kind"]

const field =
  "h-7 min-w-0 rounded-md border border-border bg-transparent px-2 text-[12px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"

function inAnHour(): string {
  const d = new Date(Date.now() + 3_600_000)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:00`
}

/** Manual schedule: what to run and when. The confirm card still has the last word. */
function ScheduleForm({
  uiLocale,
  onCancel,
  onSubmit,
}: {
  uiLocale: UILocaleSetting
  onCancel: () => void
  onSubmit: (draft: ScheduleDraft) => Promise<boolean>
}) {
  const { t, locale } = useT(uiLocale)
  const [terminals, setTerminals] = useState<OrcaTerminal[]>([])
  const [terminal, setTerminal] = useState("")
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let live = true
    // No Orca, no list: the picker simply stays hidden.
    listOrcaTerminals().then((list) => live && Array.isArray(list) && setTerminals(list), () => {})
    return () => {
      live = false
    }
  }, [])
  const [prompt, setPrompt] = useState("")
  const [kind, setKind] = useState<FormKind>("everyMinutes")
  const [minutes, setMinutes] = useState("60")
  const [time, setTime] = useState("09:00")
  const [weekday, setWeekday] = useState(1)
  const [at, setAt] = useState(inAnHour)
  const [invalid, setInvalid] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    const [hour, minute] = time.split(":").map(Number)
    const recurrence: Recurrence =
      kind === "everyMinutes" ? { kind, minutes: Number(minutes) }
      : kind === "daily" ? { kind, hour, minute }
      : kind === "weekly" ? { kind, weekday, hour, minute }
      : { kind: "once" }
    const watched = terminals.find((x) => x.handle === terminal)
    const watch: TerminalWatch | undefined = watched && { handle: watched.handle, title: watched.title }
    setBusy(true)
    const ok = await onSubmit({ prompt, recurrence, ...(kind === "once" ? { at } : {}), ...(watch ? { terminal: watch } : {}) })
    setBusy(false)
    setInvalid(!ok)
  }

  return (
    <form onSubmit={submit} className="glass-sheet mx-3 mt-2 space-y-2 rounded-xl p-2.5">
      <textarea
        autoFocus
        rows={2}
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        placeholder={t("schedule.form.prompt")}
        aria-label={t("schedule.form.prompt")}
        className={cn(field, "h-auto w-full resize-none py-1.5 leading-snug")}
      />
      <div className="flex flex-wrap items-center gap-1.5">
        <select
          value={kind}
          onChange={(e) => setKind(e.target.value as FormKind)}
          aria-label={t("schedule.form.when")}
          className={field}
        >
          <option value="everyMinutes">{t("schedule.form.interval")}</option>
          <option value="daily">{t("schedule.daily")}</option>
          <option value="weekly">{t("schedule.weekly")}</option>
          <option value="once">{t("schedule.once")}</option>
        </select>
        {kind === "everyMinutes" && (
          <label className="flex items-center gap-1 text-[12px] text-muted-foreground">
            <input
              type="number"
              min={1}
              step={1}
              value={minutes}
              onChange={(e) => setMinutes(e.target.value)}
              aria-label={t("schedule.form.minutes")}
              className={cn(field, "w-16 tabular-nums")}
            />
            {t("schedule.form.minutes")}
          </label>
        )}
        {kind === "weekly" && (
          <select
            value={weekday}
            onChange={(e) => setWeekday(Number(e.target.value))}
            aria-label={t("schedule.weekly")}
            className={field}
          >
            {[0, 1, 2, 3, 4, 5, 6].map((d) => (
              <option key={d} value={d}>
                {formatWeekday(d, locale)}
              </option>
            ))}
          </select>
        )}
        {(kind === "daily" || kind === "weekly") && (
          <input
            type="time"
            required
            value={time}
            onChange={(e) => setTime(e.target.value)}
            aria-label={t("schedule.next")}
            className={cn(field, "tabular-nums")}
          />
        )}
        {kind === "once" && (
          <input
            type="datetime-local"
            required
            value={at}
            onChange={(e) => setAt(e.target.value)}
            aria-label={t("schedule.next")}
            className={cn(field, "tabular-nums")}
          />
        )}
      </div>
      {terminals.length > 0 && (
        <select
          value={terminal}
          onChange={(e) => setTerminal(e.target.value)}
          aria-label={t("schedule.terminal")}
          className={cn(field, "w-full")}
        >
          <option value="">{t("schedule.form.noTerminal")}</option>
          {terminals.map((x, i) => (
            <option key={x.handle} value={x.handle}>
              {`${i + 1}. ${x.title}`}
            </option>
          ))}
        </select>
      )}
      {invalid && (
        <p role="alert" className="text-[11px] leading-snug text-destructive">
          {t("schedule.ambiguous")}
        </p>
      )}
      <div className="flex justify-end gap-1.5">
        <Button type="button" variant="ghost" size="sm" className={cn("h-7 text-[12px]", press)} onClick={onCancel}>
          {t("schedule.close")}
        </Button>
        <Button type="submit" size="sm" className={cn("h-7 text-[12px]", press)} disabled={!prompt.trim() || busy}>
          {t("schedule.form.review")}
        </Button>
      </div>
    </form>
  )
}

type ScheduleRowProps = {
  s: Schedule
  t: (key: string) => string
  locale: UILocale
  canSchedule: boolean
  isBusy: boolean
  onResume: () => void
  onCancel: () => void
  onDelete: () => void
}

const toolbarButton =
  "size-8 text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)]:hover:text-foreground active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"

type View = "upcoming" | "past"

/** The app's segmented control: a glass pill that slides to the chosen view. */
function ViewPills({ view, counts, t, onChange }: {
  view: View
  counts: Record<View, number>
  t: (key: string) => string
  onChange: (view: View) => void
}) {
  const groupRef = useRef<HTMLDivElement>(null)
  const pillRef = useRef<HTMLSpanElement>(null)
  useSlidingPill(groupRef, pillRef, view)
  return (
    <div ref={groupRef} role="radiogroup" aria-label={t("schedule.all")} className="relative flex w-fit items-center gap-0.5">
      <span ref={pillRef} aria-hidden className="t-pill glass-raised rounded-full" />
      {(["upcoming", "past"] as const).map((key) => (
        <button
          key={key}
          type="button"
          role="radio"
          aria-checked={view === key}
          data-pill-active={view === key}
          onClick={() => onChange(key)}
          className={cn(
            "relative z-[1] inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
            view === key ? "font-medium text-foreground" : "text-muted-foreground [@media(hover:hover)]:hover:text-foreground",
          )}
        >
          {t(`schedule.${key}`)}
          <span className="tabular-nums opacity-60">{counts[key]}</span>
        </button>
      ))}
    </div>
  )
}

function ScheduleRow({ s, t, locale, canSchedule, isBusy, onResume, onCancel, onDelete }: ScheduleRowProps) {
  const [armed, setArmed] = useState(false)
  const ModeIcon = s.mode === "coding" ? Terminal : MessageSquare
  const target = resolveTarget(s.mode, s.conversationId, s.cwd)
  const canCancel = s.status === "active" || s.status === "paused"
  const isPaused = s.status === "paused"
  const showNext = canCancel
  const hasFlags =
    s.targetMissing ||
    s.lastOutcome?.kind === "undelivered" ||
    s.lastOutcome?.kind === "failed"
  const deleteButton = (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      aria-label={armed ? t("schedule.deleteConfirm") : t("schedule.delete")}
      className={cn(
        "ml-auto h-6 shrink-0 gap-1 text-[11px] text-muted-foreground [@media(hover:hover)]:hover:text-destructive",
        armed && "bg-destructive/10 text-destructive",
        press,
      )}
      disabled={isBusy}
      onBlur={() => setArmed(false)}
      onClick={() => {
        // Upcoming runs ask once; history goes on the first press.
        if (canCancel && !armed) return setArmed(true)
        setArmed(false)
        onDelete()
      }}
    >
      <Trash2 className="size-3" aria-hidden="true" />
      {armed ? t("schedule.deleteConfirm") : t("schedule.delete")}
    </Button>
  )

  return (
    <li className="px-3 py-2.5">
      <div className="flex items-start justify-between gap-2">
        <p className="min-w-0 flex-1 line-clamp-2 text-[12.5px] font-medium leading-snug text-foreground wrap-anywhere">
          {s.prompt}
        </p>
        <span
          className={cn(
            "shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium leading-tight",
            STATUS_STYLE[s.status],
          )}
        >
          {t(`schedule.${s.status}`)}
        </span>
      </div>

      <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <ModeIcon className="size-3 shrink-0" aria-hidden="true" />
          <span>{t(s.mode === "coding" ? "schedule.coding" : "schedule.chat")}</span>
        </span>
        <span aria-hidden="true">·</span>
        <span>{formatRecurrence(s.recurrence, locale, t)}</span>
      </div>
      {/* Its own line, so a narrow row never strands a separator at a line end. */}
      {showNext ? (
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          {t("schedule.next")}{" "}
          <span className="tabular-nums text-foreground/85">{formatDateTime(s.nextDueMs, locale)}</span>
        </p>
      ) : s.lastFiredTs > 0 && (
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          {t("schedule.lastRun")}{" "}
          <span className="tabular-nums">{formatDateTime(s.lastFiredTs, locale)}</span>
        </p>
      )}
      {s.terminal && <WatchedTerminal terminal={s.terminal} />}

      <div className="mt-0.5 flex min-h-6 items-center gap-2">
        <p className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground" title={target.path ?? target.title}>
          {target.title}
          {target.path && <span className="font-mono text-[10.5px] opacity-85">{` · ${target.path}`}</span>}
        </p>
        {/* History has nothing else to do, so its delete sits on this line. */}
        {!canCancel && deleteButton}
      </div>

      {hasFlags && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {s.targetMissing && (
            <span className="inline-flex items-center gap-1 rounded-md bg-amber-500/12 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-800 dark:text-amber-200">
              <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
              <span>{t("schedule.missing")}</span>
            </span>
          )}
          {s.lastOutcome?.kind === "undelivered" && (
            <span className="inline-flex items-center gap-1 rounded-md bg-destructive/10 px-1.5 py-0.5 text-[10.5px] font-medium text-destructive">
              <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
              <span>{t("schedule.undelivered")}</span>
            </span>
          )}
          {s.lastOutcome?.kind === "failed" && (
            <span className="inline-flex items-center gap-1 rounded-md bg-destructive/10 px-1.5 py-0.5 text-[10.5px] font-medium text-destructive">
              <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
              <span>{t("schedule.failed")}</span>
              {s.lastOutcome.reason && (
                <span className="font-mono text-[10px] opacity-80">
                  {s.lastOutcome.reason}
                </span>
              )}
            </span>
          )}
        </div>
      )}

      {canCancel && (
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          {isPaused && (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              className={cn("h-6 text-[11px]", press)}
              disabled={!canSchedule || isBusy}
              onClick={onResume}
            >
              {t("schedule.resume")}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className={cn(
              "h-6 text-[11px] text-muted-foreground [@media(hover:hover)]:hover:text-destructive",
              press,
            )}
            disabled={isBusy}
            onClick={onCancel}
          >
            {t("schedule.cancel")}
          </Button>
          {deleteButton}
        </div>
      )}
  </li>
  )
}

function WatchedTerminal({ terminal, label }: { terminal: TerminalWatch; label?: string }) {
  return (
    <p className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground" title={terminal.handle}>
      <SquareTerminal className="size-3 shrink-0" aria-hidden="true" />
      {label && <span className="shrink-0">{label}</span>}
      <span className="truncate text-foreground">{terminal.title || terminal.handle}</span>
    </p>
  )
}
