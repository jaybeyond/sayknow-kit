import { codingConversations } from "@/lib/chat-history"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowUp,
  Check,
  ChevronDown,
  CircleAlert,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  Folder,
  FolderOpen,
  Globe,
  Loader2,
  MessageSquare,
  MessagesSquare,
  Pencil,
  Paperclip,
  Plus,
  RefreshCw,
  Reply,
  ShieldCheck,
  ShieldOff,
  Square,
  Terminal,
  TextQuote,
  Trash2,
  Workflow,
  X,
} from "lucide-react"
import { CodingModelPicker } from "@/components/CodingModelPicker"
import { ChatSchedules } from "@/components/ChatSchedules"
import { ActivityMark, ConversationsMenu } from "@/components/ConversationsMenu"
import { PopoverSheet, SheetHeaderAction, sheetRow, sheetRowMain } from "@/components/PopoverSheet"
import { ConfirmDialog } from "@/components/ConfirmDialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { useChatAttachments } from "@/hooks/useChatAttachments"
import { useCodingChat, type ConversationActivity } from "@/hooks/useCodingChat"
import { useScheduleRequest } from "@/hooks/useScheduleRequest"
import { hideScheduleDirective, SCHEDULE_ENABLED } from "@/lib/chat-schedule"
import { CHAT_MODES, type ChatMode, type Settings } from "@/hooks/useSettings"
import { useT } from "@/i18n"
import { isTauri, openExternal } from "@/lib/runtime"
import { isMacPlatform } from "@/lib/shortcuts"
import { filesFrom, type ChatImage } from "@/lib/chat-image"
import type { ChatFile } from "@/lib/chat-file"
import {
  SKC_INSTALL_COMMAND,
  SKC_REPO_URL,
  workspaceBasename,
  type SkcInstallStage,
} from "@/lib/skc"
import {
  AttachmentStrip,
  FileDropOverlay,
  ImageLightbox,
  MessageFiles,
  MessageImages,
} from "@/components/ChatImages"
import {
  PermissionApprovalCard,
  PlanStrip,
  ThinkingBlock,
  ToolCallList,
} from "@/components/ChatAgentBlocks"
import { ChatMarkdown } from "@/components/ChatMarkdown"
import { MsgActionButton, UserMessageText } from "@/components/MessageActions"
import {
  addRef,
  findQuoted,
  refsFromMessage,
  replyExcerpt,
  selectedTextIn,
  splitQuote,
  useJumpToMessage,
  withRefs,
  type ComposerRef,
} from "@/lib/message-quote"
import { ComposerField } from "@/components/ComposerField"
import { cn } from "@/lib/utils"
import { useShortcuts } from "@/hooks/useShortcuts"
import { IconSwap } from "./motion"
import { carry, takeCarried, useBeforeReload, useReloadHold } from "@/lib/idle-reload"
import { useStickToBottom } from "@/hooks/useStickToBottom"
import { JumpToLatest } from "@/components/JumpToLatest"
import { ReplyBody } from "@/components/ReplyBody"

type Props = {
  settings: Settings
  update: (patch: Partial<Settings>) => void
  /** False while another tab is active and Chat stays mounted in the background. */
  active?: boolean
  /** Notifies the tab bar when a coding turn is actively running. */
  onBusyChange?: (busy: boolean) => void
  /** Draft text getter restored when returning from another chat mode. */
  getInitialDraft?: () => string
  onDraftChange?: (value: string) => void
}

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

export type ComposerModelOption = {
  value: string
  name: string
  /** Optional secondary detail such as pricing ("free", "$0.15 / $0.60"). */
  meta?: string
}

function shortModelLabel(
  currentValue: string,
  options: readonly ComposerModelOption[],
): string {
  const found = options.find((o) => o.value === currentValue)
  if (found?.name) return found.name
  const slash = currentValue.indexOf("/")
  return slash >= 0 ? currentValue.slice(slash + 1) : currentValue
}

function stageLabel(stage: SkcInstallStage | null, t: (key: string) => string): string {
  switch (stage) {
    case "installing-bun":
      return t("skc.install.stage.bun")
    case "installing-skc":
      return t("skc.install.stage.skc")
    case "verifying":
      return t("skc.install.stage.verifying")
    default:
      return t("skc.install.stage.checking")
  }
}

export function CodingChatPanel({
  settings,
  update,
  active = true,
  onBusyChange,
  getInitialDraft,
  onDraftChange,
}: Props) {
  const { t } = useT(settings.uiLocale)
  // The agent's schedule line opens the approval dialog defined further down.
  const proposeRef = useRef<(draft: unknown, conversationId: string) => Promise<boolean>>(async () => false)
  const {
    engineState,
    skcStatus,
    installing,
    installStage,
    installLine,
    installError,
    recheckSkc,
    installSkcNow,
    list,
    current,
    messages,
    cwd,
    recentCwds,
    activity,
    workspaceActivity,
    busy,
    awaitingApproval,
    pickWorkspace,
    selectWorkspace,
    connecting,
    modelOption,
    thinkingOption,
    setConfigOption,
    reconnectAfterLogin,
    availableCommands,
    usage,
    phase,
    autoApprove,
    setAutoApprove,
    sending,
    question,
    endQuestion,
    streamingText: rawStreamingText,
    streamingThinking,
    streamingTools,
    plan,
    pendingPermissions,
    respondPermission,
    error,
    setError,
    send,
    stop,
    newConversation,
    switchTo,
    deleteConversation,
  } = useCodingChat({
    settings,
    updateSettings: update,
    scheduling: SCHEDULE_ENABLED.coding,
    onSchedule: (conversationId, draft) => void proposeRef.current(draft, conversationId),
  })

  const [draft, setDraft] = useState(
    () => getInitialDraft?.() ?? takeCarried<string>("coding-chat-draft") ?? "",
  )
  const draftRef = useRef(draft)
  useEffect(() => {
    draftRef.current = draft
    onDraftChange?.(draft)
  }, [draft, onDraftChange])
  useEffect(() => {
    onBusyChange?.(busy)
    return () => onBusyChange?.(false)
  }, [busy, onBusyChange])
  const [endingQuestion, setEndingQuestion] = useState(false)
  const [preview, setPreview] = useState<ChatImage | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [refs, setRefs] = useState<ComposerRef[]>([])
  // What was being written in the conversations that are not on screen.
  const [parked, setParked] = useState<Record<string, { draft: string; refs: ComposerRef[] }>>({})
  const conversationIdRef = useRef(current?.id)
  useEffect(() => {
    conversationIdRef.current = current?.id
  }, [current?.id])
  const [copiedInstall, setCopiedInstall] = useState(false)
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const focusTextarea = useCallback(() => {
    textareaRef.current?.focus()
  }, [])
  const {
    images: attachedImages,
    files: attachedFiles,
    encoding,
    dragOver,
    hasAttachments,
    canAttachMore,
    addBrowserFiles,
    pickFiles,
    removeImage,
    removeFile,
    clear: clearAttachments,
    reset: resetAttachments,
    dropProps,
  } = useChatAttachments({
    // Chat stays mounted behind other tabs; a drop there is not meant for it.
    enabled: active && engineState === "ready",
    allowPathOnly: true,
    t,
    setError,
    onAfterAdd: focusTextarea,
  })

  const canSchedule = SCHEDULE_ENABLED.coding
  const [scheduleSlot, setScheduleSlot] = useState<HTMLDivElement | null>(null)
  const [stepsSlot, setStepsSlot] = useState<HTMLDivElement | null>(null)
  const schedule = useScheduleRequest({
    mode: "coding",
    conversationId: current?.id ?? null,
    cwd: current ? (current.cwd || cwd || undefined) : undefined,
    canSchedule,
  })
  const streamingText = hideScheduleDirective(rawStreamingText)
  useEffect(() => {
    proposeRef.current = schedule.propose
  })

  // Hold idle WebView reload whenever a turn, install, permission prompt, or attachment is active.
  useReloadHold(
    busy ||
      installing ||
      encoding ||
      hasAttachments ||
      awaitingApproval ||
      schedule.proposal !== null,
  )
  useBeforeReload(() => {
    if (draft) carry("coding-chat-draft", draft)
  })

  // A new conversation or a message just sent goes to the latest; otherwise
  // follow new output only while the reader is already there.
  const latest = useStickToBottom(scrollRef, `${current?.id}:${messages.findLast((m) => m.role === "user")?.id}`)
  const { flashId, jump } = useJumpToMessage(scrollRef)

  const [lastConversationId, setLastConversationId] = useState(current?.id)
  if (current?.id !== lastConversationId) {
    const kept = current ? parked[current.id] : undefined
    if (lastConversationId) setParked({ ...parked, [lastConversationId]: { draft, refs } })
    setLastConversationId(current?.id)
    setRefs(kept?.refs ?? [])
    setDraft(kept?.draft ?? "")
    clearAttachments()
  }

  const runningElsewhere = list.filter((c) => c.id !== current?.id && activity[c.id] === "running").length
  // Another conversation the user should look at.
  const elsewhere = (["waiting", "failed", "done"] as const).find((kind) =>
    list.some((c) => c.id !== current?.id && activity[c.id] === kind),
  )

  const activityLabel = [
    runningElsewhere > 0 && `${t("chat.activity.running")} ${runningElsewhere}`,
    elsewhere && t(`chat.activity.${elsewhere}`),
  ]
    .filter(Boolean)
    .join(", ")
  const conversationsLabel = activityLabel ? `${t("chat.conversations")} (${activityLabel})` : t("chat.conversations")

  const canSubmit =
    engineState === "ready" &&
    (draft.trim().length > 0 || hasAttachments || refs.length > 0) &&
    (!sending || !!question) &&
    !endingQuestion &&
    !encoding

  const slashSuggestions = useMemo(() => {
    if (!draft.startsWith("/") || draft.includes("\n") || availableCommands.length === 0) {
      return []
    }
    const query = draft.slice(1).split(/\s/)[0].toLowerCase()
    if (draft.includes(" ")) return []
    return availableCommands
      .filter((cmd) => cmd.name.toLowerCase().includes(query))
      .slice(0, 6)
  }, [draft, availableCommands])

  useShortcuts(
    {
      "chat.new": () => {
        newConversation()
        setTimeout(() => textareaRef.current?.focus(), 0)
      },
      "chat.stop": () => {
        if (!sending) return false
        stop()
      },
    },
    active,
  )

  async function submit() {
    const typed = draft.trim()
    // A slash command must stay first on its line to run.
    const sentRefs = typed.startsWith("/") ? [] : refs
    const text = withRefs(typed, sentRefs)
    if (!canSubmit) return
    schedule.clearNotice()
    if (question) {
      setEndingQuestion(true)
      const ready = await endQuestion()
      setEndingQuestion(false)
      if (!ready) return
    }
    const images = attachedImages
    const files = attachedFiles
    clearAttachments()
    setDraft("")
    // A slash command leaves the chips for the next message instead of dropping them.
    if (sentRefs.length) setRefs([])
    // Stopped while queued behind an earlier prompt: hand the message back, unless a new one was started.
    const sent = send(text, images, files)
    // A first message creates its conversation on the way out.
    const from = current?.id ?? codingConversations.currentId()
    if ((await sent) !== "unsent") return
    if (from && conversationIdRef.current !== from) {
      setParked((prev) =>
        prev[from]?.draft || prev[from]?.refs.length ? prev : { ...prev, [from]: { draft: typed, refs: sentRefs } },
      )
      return
    }
    if (draftRef.current) return
    setDraft(typed)
    if (sentRefs.length) setRefs((now) => (now.length ? now : sentRefs))
    resetAttachments(images, files)
  }

  function focusDraftEnd() {
    setTimeout(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    }, 0)
  }

  /** Quote the selected part of a message, or all of it, into the draft. */
  function quote(msg: { id: string; content: string }) {
    const text = (selectedTextIn(scrollRef.current, msg.id) ?? msg.content).trim()
    setRefs((r) => addRef(r, { kind: "quote", id: msg.id, text }))
    schedule.clearNotice()
    focusDraftEnd()
  }

  function reply(msg: { id: string; content: string }) {
    const text = replyExcerpt(selectedTextIn(scrollRef.current, msg.id) ?? msg.content)
    setRefs((r) => addRef(r, { kind: "reply", id: msg.id, text }))
    focusDraftEnd()
  }

  /** The agent's session keeps every turn, so an edit goes out as a new message. */
  function rewrite(msg: { id: string; content: string; images?: ChatImage[]; files?: ChatFile[] }) {
    schedule.clearNotice()
    const edit = refsFromMessage(msg.id, msg.content)
    setRefs(edit.refs)
    setDraft(edit.draft)
    resetAttachments(
      msg.images?.filter((img) => img.data) ?? [],
      msg.files?.filter((f) => !f.evicted) ?? [],
    )
    focusDraftEnd()
  }

  function quoteJump(content: string, index: number) {
    const quoted = splitQuote(content)?.quote
    const source = quoted ? findQuoted(messages, index, quoted) : null
    return source ? () => jump(source) : undefined
  }

  async function copy(text: string, id: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedId(id)
      window.setTimeout(() => setCopiedId((c) => (c === id ? null : c)), 1200)
    } catch {
      /* clipboard blocked */
    }
  }

  async function copyInstallCmd() {
    try {
      await navigator.clipboard.writeText(SKC_INSTALL_COMMAND)
      setCopiedInstall(true)
      window.setTimeout(() => setCopiedInstall(false), 1400)
    } catch {
      /* clipboard blocked */
    }
  }

  function handleDeleteCurrent() {
    if (!current) return
    setPendingDeleteId(current.id)
  }

  const activePhaseLabel =
    phase === "compacting"
      ? t("chat.agent.compacting")
      : phase === "retrying"
        ? t("chat.agent.retrying")
        : t("chat.thinking")

  const stepsLabel = useCallback(
    (count: number) => t(count === 1 ? "chat.agent.steps.one" : "chat.agent.steps.other").replace("{count}", String(count)),
    [t],
  )
  const parallelLabel = useCallback(
    (count: number) => t("chat.agent.parallelRunning").replace("{count}", String(count)),
    [t],
  )
  const subagentSummary = useCallback(
    (running: number, done: number, total: number) =>
      running > 0
        ? t("chat.agent.subagentRunning")
            .replace("{running}", String(running))
            .replace("{done}", String(done))
            .replace("{total}", String(total))
        : t("chat.agent.subagentDone")
            .replace("{done}", String(done))
            .replace("{total}", String(total)),
    [t],
  )

  const desktop = isTauri()

  return (
    <div className="relative flex h-full flex-col" {...dropProps}>
      <FileDropOverlay active={dragOver} hint={t("chat.attach.dropHintCoding")} />

      <ImageLightbox
        image={preview}
        closeLabel={t("chat.image.closePreview")}
        onClose={() => setPreview(null)}
      />

      {/* Top bar: conversations, new session, workspace selector (coding-only), delete */}
      <div className="chat-header">
        <div className="chat-header-drag" data-tauri-drag-region />
        <div className="chat-header-group min-w-0">
          <ConversationsMenu
            trigger={
              <ToolbarButton
                label={conversationsLabel}
                className={cn("relative", runningElsewhere > 0 && "w-auto gap-1 px-1.5")}
              >
                <MessagesSquare className="size-4" strokeWidth={1.75} />
                {runningElsewhere > 0 && (
                  <span aria-hidden="true" className="inline-flex items-center gap-0.5 text-[11px] tabular-nums">
                    <Loader2 className="size-3 animate-spin text-primary-text motion-reduce:animate-none" />
                    {runningElsewhere}
                  </span>
                )}
                {elsewhere && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "absolute left-[18px] top-1 size-1.5 rounded-full",
                      elsewhere === "waiting" ? "bg-amber-500" : elsewhere === "failed" ? "bg-destructive" : "bg-primary",
                    )}
                  />
                )}
              </ToolbarButton>
            }
            uiLocale={settings.uiLocale}
            list={list}
            currentId={current?.id ?? null}
            activity={activity}
            onSwitch={switchTo}
            onNew={newConversation}
            onDelete={(id) => setPendingDeleteId(id)}
          />
          <ToolbarButton label={t("chat.new")} onClick={newConversation}>
            <Plus className="size-4" strokeWidth={1.75} />
          </ToolbarButton>

          <span aria-hidden className="mx-1 h-3.5 w-px shrink-0 bg-border" />

          <WorkspaceMenu
            cwd={cwd}
            recentCwds={recentCwds}
            activity={workspaceActivity}
            disabled={engineState !== "ready"}
            connecting={connecting}
            t={t}
            onPick={pickWorkspace}
            onSelect={selectWorkspace}
          />
        </div>

        <output className="sr-only">{activityLabel}</output>
        <div className="min-w-0 flex-1" />

        <div className="chat-header-group shrink-0">
          <ChatSchedules
            uiLocale={settings.uiLocale}
            proposal={schedule.proposal}
            onDismiss={schedule.dismiss}
            target={schedule.target}
            onPropose={schedule.proposeFromForm}
            proposalSlot={scheduleSlot}
            proposalInline={schedule.proposalSource === "agent"}
            traceKey={messages.filter((m) => m.role === "user").length}
            preparing={schedule.preparing}
            stepsSlot={stepsSlot}
            replying={sending}
            canSchedule={canSchedule}
          />
          <ToolbarButton
            label={t("chat.confirmDelete")}
            onClick={handleDeleteCurrent}
            disabled={!current || messages.length === 0}
          >
            <Trash2 className="size-4" strokeWidth={1.75} />
          </ToolbarButton>
        </div>
      </div>

      {/* Main conversation surface */}
      <div
        ref={scrollRef}
        className="chat-scroller flex-1 overflow-y-auto px-3 pb-3"
      >
        {engineState === "checking" ? (
          <div className="flex flex-col items-center justify-center px-4 pt-[18%] text-center">
            <Loader2 className="size-5 animate-spin text-muted-foreground motion-reduce:animate-none" />
            <p className="mt-2.5 text-[12px] text-muted-foreground">
              {t("chat.agent.checking")}
            </p>
          </div>
        ) : engineState === "missing" ? (
          <div className="mx-auto mt-[5%] max-w-[350px] rounded-2xl border border-border/70 bg-foreground/[0.03] p-4 text-center dark:bg-white/[0.04]">
            <div className="mx-auto flex size-9 items-center justify-center rounded-xl bg-foreground/[0.07] text-foreground dark:bg-white/[0.09]">
              <Terminal className="size-4" strokeWidth={1.75} />
            </div>
            <div className="mt-3 text-[14px] font-semibold tracking-tight">
              {t("chat.agent.missing.title")}
            </div>
            <p className="mt-1 text-[12px] leading-relaxed break-keep text-muted-foreground">
              {t("chat.agent.missing.body")}
            </p>

            {/* Primary one-click install action */}
            <div className="mt-3.5 space-y-2">
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={installing || !desktop}
                onClick={() => void installSkcNow()}
                className="h-8 w-full rounded-lg text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
              >
                {installing ? (
                  <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                ) : (
                  <Download className="size-3.5" strokeWidth={1.75} />
                )}
                {installing ? stageLabel(installStage, t) : t("skc.install.button")}
              </Button>

              {installing && installLine && (
                <div className="truncate rounded-md border border-border/60 bg-background/60 px-2 py-1 text-left font-mono text-[10.5px] text-muted-foreground">
                  {installLine}
                </div>
              )}

              {installError && !installing && (
                <div
                  role="alert"
                  className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-left text-[11px] leading-snug break-words text-destructive"
                >
                  {installError}
                </div>
              )}

              {!installing && !installError && (
                <p className="text-[11px] leading-snug break-keep text-muted-foreground">
                  {t("skc.install.hint")}
                </p>
              )}
            </div>

            {/* Manual command fallback */}
            <div className="mt-3 flex items-center gap-1.5 rounded-lg border border-border/70 bg-background/70 px-2.5 py-1.5 text-left font-mono text-[11px]">
              <code className="min-w-0 flex-1 truncate">{SKC_INSTALL_COMMAND}</code>
              <button
                type="button"
                onClick={() => void copyInstallCmd()}
                aria-label={copiedInstall ? t("copied") : t("copy")}
                title={copiedInstall ? t("copied") : t("copy")}
                className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-[color,transform] duration-150 active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:text-foreground"
              >
                <IconSwap
                  on={copiedInstall}
                  a={<Copy className="size-3" />}
                  b={<Check className="size-3 text-emerald-500" />}
                />
              </button>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={installing}
                onClick={recheckSkc}
                className="h-7 rounded-lg px-2.5 text-[11.5px] active:scale-[0.97] motion-reduce:active:scale-100"
              >
                <RefreshCw className="size-3" />
                {t("provider.skc.recheck")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => openExternal(SKC_REPO_URL)}
                className="h-7 rounded-lg px-2.5 text-[11.5px] text-muted-foreground active:scale-[0.97] motion-reduce:active:scale-100"
              >
                GitHub
                <ExternalLink className="size-3" />
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => update({ chatMode: "standard" })}
                className="h-7 rounded-lg px-2.5 text-[11.5px] text-muted-foreground active:scale-[0.97] motion-reduce:active:scale-100"
              >
                {t("settings.chatMode.switchToStandard")}
              </Button>
            </div>
          </div>
        ) : messages.length === 0 && !sending ? (
          <div className="flex flex-col items-center px-4 pt-[10%] text-center">
            <div className="flex size-9 items-center justify-center rounded-xl bg-foreground/[0.06] text-foreground/85 dark:bg-white/[0.08]">
              <Terminal className="size-4" strokeWidth={1.75} />
            </div>
            <div className="mt-3 text-[15px] font-semibold tracking-tight">
              {t("chat.agent.empty.title")}
            </div>
            <p className="mt-1.5 max-w-[310px] text-[12px] leading-relaxed text-muted-foreground">
              {t("chat.agent.empty.body")}
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-1.5">
              <CapabilityChip icon={FileCode2} label={t("chat.agent.cap.files")} />
              <CapabilityChip icon={Terminal} label={t("chat.agent.cap.bash")} />
              <CapabilityChip icon={Globe} label={t("chat.agent.cap.web")} />
              <CapabilityChip icon={Workflow} label={t("chat.agent.cap.skills")} />
              <CapabilityChip icon={ShieldCheck} label={t("chat.agent.cap.permissions")} />
            </div>
            {skcStatus?.version && (
              <div className="mt-4 font-mono text-[10.5px] tabular-nums text-muted-foreground/75">
                skc v{skcStatus.version}
              </div>
            )}
          </div>
        ) : (
          <div>
            {messages.map((m, i) => {
              const isUser = m.role === "user"
              const showLabel = m.scheduled || messages[i - 1]?.scheduled || messages[i - 1]?.role !== m.role
              const actions = m.content ? (
                <div
                  className={cn(
                    "flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100",
                    isUser ? "flex-row-reverse" : "flex-row",
                  )}
                >
                  <MsgActionButton
                    label={copiedId === m.id ? t("copied") : t("copy")}
                    onClick={() => void copy(m.content, m.id)}
                  >
                    <IconSwap
                      on={copiedId === m.id}
                      a={<Copy className="h-3 w-3" />}
                      b={<Check className="h-3 w-3 text-emerald-500" />}
                    />
                  </MsgActionButton>
                  <MsgActionButton label={t("chat.reply")} onClick={() => reply(m)}>
                    <Reply className="h-3 w-3" />
                  </MsgActionButton>
                  <MsgActionButton label={t("chat.quote")} onClick={() => quote(m)}>
                    <TextQuote className="h-3 w-3" />
                  </MsgActionButton>
                  {isUser && (
                    <MsgActionButton label={t("chat.agent.rewrite")} onClick={() => rewrite(m)}>
                      <Pencil className="h-3 w-3" />
                    </MsgActionButton>
                  )}
                </div>
              ) : null
              return (
                <div
                  key={m.id}
                  data-msg-id={m.id}
                  className={cn(
                    "group -mx-1 flex flex-col gap-0.5 rounded-[14px] px-1 transition-[background-color] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]",
                    isUser ? "items-end" : "items-start",
                    i > 0 && (showLabel ? "mt-2.5" : "mt-1"),
                    flashId === m.id && "bg-primary/[0.07]",
                  )}
                >
                  {/* Bubble side already says who spoke; only a scheduled run gets a header. */}
                  {m.scheduled && (
                    <div className="flex items-center gap-1.5 px-1 text-[11px] font-medium text-muted-foreground">
                      <span>{t("schedule.scheduled")}</span>
                      {!isUser && m.model && m.model !== "skc" && (
                        <span className="truncate font-mono text-[10px] opacity-70">
                          {m.model.includes("/") ? m.model.slice(m.model.indexOf("/") + 1) : m.model}
                        </span>
                      )}
                    </div>
                  )}

                  {!isUser && m.thinking && (
                    <ThinkingBlock text={m.thinking} label={t("chat.agent.thought")} />
                  )}

                  {!isUser && m.tools && m.tools.length > 0 && (
                    <ToolCallList
                      tools={m.tools}
                      cwd={cwd}
                      copyLabel={t("copy")}
                      copiedLabel={t("copied")}
                      skippedLabel={t("chat.agent.skipped")}
                      skippedHint={t("chat.agent.skippedHint")}
                      stoppedLabel={t("chat.agent.stopped")}
                      phaseLabel={activePhaseLabel}
                      stepsLabel={stepsLabel}
                      parallelLabel={parallelLabel}
                      subagentSummary={subagentSummary}
                    />
                  )}

                  {isUser ? (
                    <div className="flex max-w-full items-center justify-end gap-1">
                      {actions}
                      <div className="min-w-0 max-w-[82%] overflow-hidden rounded-[18px] bg-primary text-[13px] leading-snug text-primary-foreground">
                        {m.images && m.images.length > 0 && (
                          <div className={cn("p-1", (m.content || m.files?.length) && "pb-0")}>
                            <MessageImages
                              images={m.images}
                              evictedLabel={t("chat.image.evicted")}
                              altLabel={t("chat.image.imageAlt")}
                              onOpen={setPreview}
                            />
                          </div>
                        )}
                        {m.files && m.files.length > 0 && (
                          <div className={cn("px-2 pt-2", !m.content && "pb-2")}>
                            <MessageFiles files={m.files} onPrimary />
                          </div>
                        )}
                        {m.content && (
                          <UserMessageText
                            content={m.content}
                            className="whitespace-pre-wrap wrap-anywhere px-3 py-1.5"
                            jumpLabel={t("chat.quote.jump")}
                            onJump={quoteJump(m.content, i)}
                          />
                        )}
                      </div>
                    </div>
                  ) : (
                    <>
                      {/* A schedule request's steps sit above the reply that made it. */}
                      {!sending && i === messages.length - 1 && <div ref={setStepsSlot} className="contents" />}
                      <div className="w-full text-[13px] leading-relaxed">
                        {m.images && m.images.length > 0 && (
                          <div className={cn("max-w-[80%] px-1", (m.content || m.files?.length) && "pb-0")}>
                            <MessageImages
                              images={m.images}
                              evictedLabel={t("chat.image.evicted")}
                              altLabel={t("chat.image.imageAlt")}
                              onOpen={setPreview}
                            />
                          </div>
                        )}
                        {m.files && m.files.length > 0 && (
                          <div className={cn("px-1 pt-1", !m.content && "pb-2")}>
                            <MessageFiles files={m.files} onPrimary={false} />
                          </div>
                        )}
                        {m.content && (
                          <ReplyBody content={m.content}>
                            <ChatMarkdown
                              content={m.content}
                              cwd={cwd}
                              copyLabel={t("copy")}
                              copiedLabel={t("copied")}
                            />
                          </ReplyBody>
                        )}
                      </div>
                      {actions}
                    </>
                  )}
                </div>
              )
            })}

            {sending && (
              // Keyed: another running conversation must not inherit this one's clock or open rows.
              <div
                key={current?.id}
                className={cn("flex flex-col items-start gap-1", messages.length > 0 && "mt-2.5")}
              >
                {streamingThinking && (
                  <ThinkingBlock
                    text={streamingThinking}
                    streaming={!streamingText}
                    label={t("chat.agent.thought")}
                  />
                )}

                {/* Mounted for the whole turn so its clock counts from the start;
                    with no steps it is just the "thinking · 3s" header. */}
                <ToolCallList
                  streaming
                  showEmpty={!streamingText && !streamingThinking}
                  tools={question ? streamingTools.filter((tool) => tool !== question) : streamingTools}
                  cwd={cwd}
                  copyLabel={t("copy")}
                  copiedLabel={t("copied")}
                  skippedLabel={t("chat.agent.skipped")}
                  skippedHint={t("chat.agent.skippedHint")}
                  stoppedLabel={t("chat.agent.stopped")}
                  phaseLabel={activePhaseLabel}
                  stepsLabel={stepsLabel}
                  parallelLabel={parallelLabel}
                  subagentSummary={subagentSummary}
                />

                <div ref={setStepsSlot} className="contents" />
                {streamingText && (
                  <ReplyBody content={streamingText}>
                    <ChatMarkdown
                      content={streamingText}
                      cwd={cwd}
                      copyLabel={t("copy")}
                      copiedLabel={t("copied")}
                    />
                  </ReplyBody>
                )}
                {question && (
                  <div role="status" className="w-full space-y-1 px-1 pt-1 text-[13px] leading-relaxed">
                    <div className="whitespace-pre-wrap wrap-anywhere">{question.output}</div>
                    <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
                      <p className="flex-1">{t("chat.agent.askFollowUp")}</p>
                      <Button variant="secondary" size="xs" onClick={stop} disabled={endingQuestion}>
                        {t("stop")}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
            {/* The agent's schedule requests, and what was decided, in the conversation. */}
            <div ref={setScheduleSlot} className="contents" />
          </div>
        )}
      </div>
      <JumpToLatest
        show={!latest.atBottom}
        label={t("chat.jumpToLatest")}
        onJump={() => {
          latest.jumpToLatest()
          // The button goes away now; without a new place the keyboard focus would be lost.
          focusTextarea()
        }}
      />

      {/* Live agent plan tracker */}
      <PlanStrip entries={plan} label={t("chat.agent.plan")} />

      {/* Interactive tool permission approval card */}
      <PermissionApprovalCard
        queue={pendingPermissions}
        cwd={cwd}
        t={t}
        onRespond={(id, optId) => void respondPermission(id, optId)}
      />


      {connecting && isMacPlatform() && <SlowConnectNote t={t} />}

      {/* Inline error note */}
      {error && (
        <div
          role="alert"
          className="mx-3 mb-2 flex items-start gap-2 rounded-[12px] bg-destructive/10 py-2 pl-3 pr-1.5 text-[12px] leading-snug text-destructive animate-in fade-in slide-in-from-bottom-1 duration-200 motion-reduce:animate-none"
        >
          <CircleAlert className="mt-px size-3.5 shrink-0" strokeWidth={1.75} />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            aria-label={t("common.close")}
            title={t("common.close")}
            className="-my-0.5 flex size-5 shrink-0 items-center justify-center rounded-full transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-destructive/15"
          >
            <X className="size-3" />
          </button>
        </div>
      )}

      {schedule.noticeKey && (
        <div
          role="status"
          className="mx-3 mb-2 flex items-start gap-2 rounded-[12px] border border-border/70 bg-foreground/[0.04] py-2 pl-3 pr-1.5 text-[12px] leading-snug text-muted-foreground dark:bg-white/[0.05]"
        >
          <Clock className="mt-px size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
          <span className="min-w-0 flex-1 break-keep">{t(schedule.noticeKey)}</span>
          <button
            type="button"
            onClick={schedule.clearNotice}
            aria-label={t("schedule.close")}
            title={t("schedule.close")}
            className="-my-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-foreground/[0.08] [@media(hover:hover)]:hover:text-foreground"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Single-line controls strip + composer */}
      <div className="px-3 pb-3">
        {slashSuggestions.length > 0 && (
          <div className="mb-1.5 overflow-hidden rounded-xl border border-border/80 bg-popover p-1 shadow-md">
            {slashSuggestions.map((cmd) => (
              <button
                key={cmd.name}
                type="button"
                onClick={() => {
                  setDraft(`/${cmd.name} `)
                  schedule.clearNotice()
                  textareaRef.current?.focus()
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors duration-150 [@media(hover:hover)]:hover:bg-accent"
              >
                <span className="shrink-0 font-mono font-medium text-primary-text">
                  /{cmd.name}
                </span>
                <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
                  {cmd.description}
                </span>
              </button>
            ))}
          </div>
        )}

        <AttachmentStrip
          images={attachedImages}
          files={attachedFiles}
          onRemove={removeImage}
          onRemoveFile={removeFile}
          removeLabel={t("chat.image.remove")}
        />

        {/* Quiet single-row controls strip above the composer */}
        <div
          data-slot="chat-composer-controls"
          className="mb-1.5 flex min-w-0 items-center gap-1 px-1"
        >
          <ChatModeMenu
            mode={settings.chatMode}
            // Leaving the agent unmounts it, which would cut off every conversation still at work.
            disabled={busy}
            t={t}
            onSelect={(mode) => update({ chatMode: mode })}
          />

          {engineState === "ready" && (
            <>
              <CodingModelPicker
                modelOption={modelOption}
                thinkingOption={thinkingOption}
                disabled={sending}
                t={t}
                onSelectModel={(val) => void setConfigOption("model", val)}
                onSelectThinking={(val) => void setConfigOption("thinking", val)}
                onLoggedIn={reconnectAfterLogin}
              />

              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                {usage && usage.size > 0 && (
                  <span
                    className="font-mono text-[10.5px] tabular-nums text-muted-foreground"
                    title={`${formatTokenCount(usage.used)} / ${formatTokenCount(usage.size)}`}
                  >
                    {Math.min(100, Math.round((usage.used / usage.size) * 100))}%
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setAutoApprove(!autoApprove)}
                  aria-pressed={autoApprove}
                  title={
                    autoApprove
                      ? t("chat.permission.mode.auto")
                      : t("chat.permission.mode.ask")
                  }
                  className={cn(
                    "inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100",
                    autoApprove
                      ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                      : "text-muted-foreground [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground",
                  )}
                >
                  {autoApprove ? (
                    <ShieldOff className="size-3" strokeWidth={1.75} />
                  ) : (
                    <ShieldCheck className="size-3" strokeWidth={1.75} />
                  )}
                  <span>
                    {autoApprove
                      ? t("chat.permission.autoShort")
                      : t("chat.permission.askShort")}
                  </span>
                </button>
              </div>
            </>
          )}
        </div>

        {/* One rounded field: attach, the quote and reply chips with the text, and send. */}
        <ComposerField
          draft={draft}
          refs={refs}
          onRemoveRef={(ref) => setRefs((r) => r.filter((x) => x !== ref))}
          removeLabel={(ref) => t(ref.kind === "reply" ? "chat.reply.cancel" : "chat.quote.remove")}
          textareaRef={textareaRef}
          dragOver={dragOver}
          attach={
            <>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  void addBrowserFiles(Array.from(e.target.files ?? []))
                  e.target.value = ""
                }}
              />
              <Button
                type="button"
                size="icon"
                variant="ghost"
                onClick={() => {
                  if (isTauri()) void pickFiles()
                  else fileInputRef.current?.click()
                }}
                disabled={engineState !== "ready" || encoding || !canAttachMore}
                className="h-8 w-8 shrink-0 rounded-full text-muted-foreground duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:text-foreground"
                aria-label={t("chat.attach.button")}
                title={t("chat.attach.button")}
              >
                {encoding ? (
                  <Loader2 className="size-4 animate-spin motion-reduce:animate-none" strokeWidth={1.75} />
                ) : (
                  <Paperclip className="size-4" strokeWidth={1.75} />
                )}
              </Button>
            </>
          }
          action={sending && !question ? (
            <Button
              size="icon"
              variant="outline"
              onClick={stop}
              disabled={endingQuestion}
              className="m-0.5 size-7 shrink-0 rounded-full border-destructive/40 bg-destructive/10 text-destructive duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 hover:bg-destructive/15 hover:text-destructive dark:bg-destructive/15"
              aria-label={t("stop")}
              title={t("stop")}
            >
              <Square className="size-2.5 fill-current" />
            </Button>
          ) : (
            <Button
              size="icon"
              onClick={submit}
              disabled={!canSubmit}
              className="m-0.5 size-7 shrink-0 rounded-full duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 disabled:bg-foreground/[0.06] disabled:text-muted-foreground/60 disabled:opacity-100"
              aria-label={t("chat.send")}
              title={t("chat.send")}
            >
              <ArrowUp className="size-4" strokeWidth={2.25} />
            </Button>
          )}
        >
          <Textarea
            ref={textareaRef}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value)
              schedule.clearNotice()
            }}
            disabled={engineState !== "ready"}
            readOnly={endingQuestion}
            onPaste={(e) => {
              const files = filesFrom(e.clipboardData)
              if (files.length === 0) return
              e.preventDefault()
              void addBrowserFiles(files)
            }}
            onKeyDown={(e) => {
              // A chip goes with Backspace at the very start, as in a tag field; Escape drops the last one.
              const el = e.currentTarget
              if (refs.length > 0 && e.key === "Backspace" && el.selectionStart === 0 && el.selectionEnd === 0) {
                e.preventDefault()
                setRefs((r) => r.slice(0, -1))
                return
              }
              if (e.key === "Escape" && refs.length > 0) {
                e.preventDefault()
                setRefs((r) => r.slice(0, -1))
                return
              }
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                submit()
              }
            }}
            placeholder={
              engineState === "missing"
                ? t("chat.agent.missing.title")
                : t("chat.agent.placeholder")
            }
            className="min-h-8 max-h-[140px] min-w-20 flex-[1_1_5rem] resize-none group-data-wide/field:basis-full rounded-none border-0 bg-transparent px-1.5 py-1.5 text-[13px] leading-5 shadow-none outline-none ring-0 focus-visible:border-transparent focus-visible:ring-0 dark:bg-transparent"
            autoFocus
          />
        </ComposerField>
      </div>

      <ConfirmDialog
        open={pendingDeleteId !== null}
        message={t("chat.confirmDelete")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        onCancel={() => setPendingDeleteId(null)}
        onConfirm={() => {
          const id = pendingDeleteId
          setPendingDeleteId(null)
          if (id) deleteConversation(id)
        }}
      />
    </div>
  )
}

function CapabilityChip({
  icon: Icon,
  label,
}: {
  icon: typeof Terminal
  label: string
}) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-foreground/[0.03] px-2 py-0.5 text-[11px] text-muted-foreground dark:bg-white/[0.04]">
      <Icon className="size-3 shrink-0" strokeWidth={1.75} />
      {label}
    </span>
  )
}

/** Connecting takes under a second, so a longer wait is most likely a macOS prompt holding skc up. */
function SlowConnectNote({ t }: { t: (key: string) => string }) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 4000)
    return () => clearTimeout(timer)
  }, [])
  if (!slow) return null
  return (
    <div
      role="status"
      className="mx-3 mb-2 flex items-start gap-2 rounded-[12px] border border-border/70 bg-foreground/[0.04] px-3 py-2 text-[12px] leading-snug text-muted-foreground animate-in fade-in slide-in-from-bottom-1 duration-200 motion-reduce:animate-none dark:bg-white/[0.05]"
    >
      <Loader2 className="mt-px size-3.5 shrink-0 animate-spin motion-reduce:animate-none" strokeWidth={1.75} />
      <span className="min-w-0 flex-1 break-words">{t("chat.connectSlow")}</span>
    </div>
  )
}

function WorkspaceMenu({
  cwd,
  recentCwds,
  activity,
  disabled,
  connecting,
  t,
  onPick,
  onSelect,
}: {
  cwd: string
  recentCwds: string[]
  activity: Record<string, ConversationActivity>
  disabled: boolean
  connecting: boolean
  t: (key: string) => string
  onPick: () => Promise<void>
  onSelect: (dir: string) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [manual, setManual] = useState("")

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) setManual(cwd)
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          title={cwd || t("chat.workspace.choose")}
          className="inline-flex h-7 min-w-0 max-w-[220px] items-center gap-1.5 rounded-md px-2 text-[12px] font-medium text-muted-foreground outline-none transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40 data-[state=open]:bg-accent data-[state=open]:text-foreground motion-reduce:transition-none motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground"
        >
          {connecting ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin opacity-75 motion-reduce:animate-none" />
          ) : (
            <Folder className="size-3.5 shrink-0 opacity-75" strokeWidth={1.75} />
          )}
          <span className="truncate">
            {cwd ? workspaceBasename(cwd) : t("chat.workspace.choose")}
          </span>
          <ChevronDown className="size-3 shrink-0 opacity-60" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        aria-label={t("chat.workspace.label")}
        className="flex w-[min(320px,calc(100vw-16px))] flex-col overflow-hidden p-0"
      >
        <PopoverSheet
          title={t("chat.workspace.label")}
          actions={
            <SheetHeaderAction
              icon={<FolderOpen aria-hidden="true" />}
              label={t("chat.workspace.choose")}
              onClick={() => {
                setOpen(false)
                void onPick()
              }}
            />
          }
          top={
            <form
              className="flex items-center gap-1.5 px-3 pt-2 pb-2"
              onSubmit={(e) => {
                e.preventDefault()
                const target = manual.trim()
                if (!target || target === cwd) return
                setOpen(false)
                void onSelect(target)
              }}
            >
              <Input
                value={manual}
                onChange={(e) => setManual(e.target.value)}
                placeholder="/path/to/project"
                aria-label={t("chat.workspace.pathInput")}
                title={manual || cwd}
                className="h-8 flex-1 rounded-lg px-2.5 font-mono text-[11.5px]"
              />
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                disabled={!manual.trim() || manual.trim() === cwd}
                className="h-8 shrink-0 rounded-lg px-2.5 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
              >
                {t("chat.workspace.open")}
              </Button>
            </form>
          }
        >
          {recentCwds.length > 0 && (
            <>
              <div className="px-1 pb-1.5 text-[11px] text-muted-foreground">{t("chat.workspace.recent")}</div>
              <div className="glass-group shrink-0">
                {recentCwds.map((dir) => {
                  const active = dir === cwd
                  return (
                    <div key={dir} className={sheetRow}>
                      <button
                        type="button"
                        data-row-main
                        aria-current={active || undefined}
                        onClick={() => {
                          setOpen(false)
                          if (!active) void onSelect(dir)
                        }}
                        className={cn(sheetRowMain, "flex-row items-center gap-2.5")}
                      >
                        <Folder className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] leading-snug text-foreground">{workspaceBasename(dir)}</div>
                          <div className="truncate font-mono text-[10.5px] text-muted-foreground">{dir}</div>
                        </div>
                        {activity[dir] && <ActivityMark activity={activity[dir]} t={t} />}
                        {active && <Check className="size-3.5 shrink-0 text-primary-text" aria-hidden="true" />}
                      </button>
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </PopoverSheet>
      </PopoverContent>
    </Popover>
  )
}

export function ChatModeMenu({
  mode,
  disabled,
  t,
  onSelect,
}: {
  mode: ChatMode
  disabled?: boolean
  t: (key: string) => string
  onSelect: (mode: ChatMode) => void
}) {
  const [open, setOpen] = useState(false)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          title={t("settings.chatMode")}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-foreground/[0.055] px-2 text-[11px] font-medium text-foreground/90 transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 disabled:opacity-50 data-[state=open]:bg-accent data-[state=open]:text-foreground [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground dark:bg-white/[0.08]"
        >
          {mode === "coding" ? (
            <Terminal className="size-3 shrink-0" strokeWidth={1.75} />
          ) : (
            <MessageSquare className="size-3 shrink-0" strokeWidth={1.75} />
          )}
          <span>
            {t(mode === "coding" ? "settings.chatMode.codingShort" : "settings.chatMode.standard")}
          </span>
          <ChevronDown className="size-3 shrink-0 opacity-65" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" sideOffset={6} className="w-[172px] p-1">
        {CHAT_MODES.map((choice) => {
          const selected = choice === mode
          const Icon = choice === "coding" ? Terminal : MessageSquare
          return (
            <button
              key={choice}
              type="button"
              onClick={() => {
                if (choice !== mode) onSelect(choice)
                setOpen(false)
              }}
              className={cn(
                "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent",
                selected && "bg-accent font-medium",
              )}
            >
              <Icon className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
              <span className="min-w-0 flex-1 truncate">
                {t(choice === "coding" ? "settings.chatMode.coding" : "settings.chatMode.standard")}
              </span>
              {selected && <Check className="size-3 shrink-0 text-primary-text" />}
            </button>
          )
        })}
      </PopoverContent>
    </Popover>
  )
}

const MODEL_MENU_LIMIT = 80

export function ComposerModelMenu({
  currentValue,
  options,
  loading = false,
  disabled,
  maxWidthClassName = "max-w-[175px]",
  t,
  onSelect,
}: {
  currentValue: string
  options: readonly ComposerModelOption[]
  loading?: boolean
  disabled?: boolean
  maxWidthClassName?: string
  t: (key: string) => string
  onSelect: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const label = shortModelLabel(currentValue, options)

  const visibleOptions = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) {
      const current = options.find((c) => c.value === currentValue)
      const rest = options.filter((c) => c.value !== currentValue)
      return (current ? [current, ...rest] : rest).slice(0, MODEL_MENU_LIMIT)
    }
    const matches: ComposerModelOption[] = []
    for (const choice of options) {
      if (
        choice.name.toLowerCase().includes(q) ||
        choice.value.toLowerCase().includes(q) ||
        (choice.meta && choice.meta.toLowerCase().includes(q))
      ) {
        matches.push(choice)
        if (matches.length >= MODEL_MENU_LIMIT) break
      }
    }
    return matches
  }, [currentValue, options, search])

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) setSearch("")
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          title={currentValue || t("settings.model")}
          className={cn(
            "inline-flex h-6 min-w-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 disabled:opacity-50 data-[state=open]:bg-accent data-[state=open]:text-foreground [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground",
            maxWidthClassName,
          )}
        >
          <span className="truncate">{label || t("settings.model")}</span>
          {loading && options.length === 0 ? (
            <Loader2 className="size-3 shrink-0 animate-spin opacity-70 motion-reduce:animate-none" />
          ) : (
            <ChevronDown className="size-3 shrink-0 opacity-70" />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" sideOffset={6} className="w-[290px] p-0">
        <Command shouldFilter={false}>
          <CommandInput
            placeholder={t("model.search")}
            value={search}
            onValueChange={setSearch}
            clearLabel={t("search.clear")}
            className="h-8 text-[12px]"
          />
          <CommandList className="max-h-60">
            <CommandEmpty>
              {loading ? t("settings.model.loading") : t("model.empty")}
            </CommandEmpty>
            <CommandGroup>
              {visibleOptions.map((choice) => {
                const selected = choice.value === currentValue
                const showSub = choice.name !== choice.value || Boolean(choice.meta)
                return (
                  <CommandItem
                    key={choice.value}
                    value={choice.value}
                    onSelect={() => {
                      onSelect(choice.value)
                      setOpen(false)
                    }}
                    className="flex items-center gap-2 text-[12px]"
                  >
                    <Check
                      className={cn(
                        "size-3.5 shrink-0",
                        selected ? "opacity-100 text-primary-text" : "opacity-0",
                      )}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{choice.name}</div>
                      {showSub && (
                        <div className="flex items-center gap-2 font-mono text-[10px] text-muted-foreground">
                          {choice.name !== choice.value && (
                            <span className="min-w-0 truncate">{choice.value}</span>
                          )}
                          {choice.meta && (
                            <span
                              className={cn(
                                "shrink-0 tabular-nums opacity-85",
                                choice.name !== choice.value && "ml-auto",
                              )}
                            >
                              {choice.meta}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </CommandItem>
                )
              })}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

function ToolbarButton({
  label,
  className,
  children,
  ...props
}: React.ComponentProps<"button"> & { label: string }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className={cn(
        "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40 data-[state=open]:bg-accent data-[state=open]:text-foreground motion-reduce:transition-none motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground",
        className,
      )}
      {...props}
    >
      {children}
    </button>
  )
}
