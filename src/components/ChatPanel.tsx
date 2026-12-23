import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowUp,
  CircleAlert,
  Check,
  Clock,
  Copy,
  Loader2,
  MessageSquare,
  MessagesSquare,
  Paperclip,
  Pencil,
  Reply,
  Plug,
  Plus,
  RotateCcw,
  TextQuote,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react"
import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "@/lib/runtime"
import { ConfirmDialog } from "@/components/ConfirmDialog"
import {
  ChatModeMenu,
  CodingChatPanel,
  ComposerModelMenu,
  type ComposerModelOption,
} from "@/components/CodingChatPanel"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { useChat } from "@/hooks/useChat"
import { useChatAttachments } from "@/hooks/useChatAttachments"
import { useModels } from "@/hooks/useModels"
import { useScheduleRequest } from "@/hooks/useScheduleRequest"
import { hideScheduleDirective, SCHEDULE_ENABLED } from "@/lib/chat-schedule"
import type { Settings } from "@/hooks/useSettings"
import type { OpenRouterModel } from "@/lib/openrouter"
import { useT } from "@/i18n"
import { conversationTitle } from "@/lib/chat-history"
import type { ChatFile } from "@/lib/chat-file"
import { filesFrom, type ChatImage } from "@/lib/chat-image"
import {
  AttachmentStrip,
  FileDropOverlay,
  ImageLightbox,
  MessageFiles,
  MessageImages,
} from "@/components/ChatImages"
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
import { ChatSchedules } from "@/components/ChatSchedules"
import { ConversationsMenu } from "@/components/ConversationsMenu"
import { cn } from "@/lib/utils"
import { useShortcuts } from "@/hooks/useShortcuts"
import { IconSwap, Shimmer } from "./motion"
import { carry, takeCarried, useBeforeReload, useReloadHold } from "@/lib/idle-reload"
import { useStickToBottom } from "@/hooks/useStickToBottom"
import { JumpToLatest } from "@/components/JumpToLatest"
import { ReplyBody } from "@/components/ReplyBody"

type Props = {
  settings: Settings
  update: (patch: Partial<Settings>) => void
  /** False when the user deferred AI provider setup on the welcome screen. */
  providerConnected?: boolean
  /** False while another tab is active and Chat stays mounted in the background. */
  active?: boolean
  /** Notifies the tab bar when a reply is actively running. */
  onBusyChange?: (busy: boolean) => void
}

export function ChatPanel({
  settings,
  update,
  providerConnected = true,
  active = true,
  onBusyChange,
}: Props) {
  const draftsRef = useRef({
    standard: takeCarried<string>("chat-draft") ?? "",
    coding: takeCarried<string>("coding-chat-draft") ?? "",
  })
  const getCodingDraft = useCallback(() => draftsRef.current.coding, [])
  const setCodingDraft = useCallback((value: string) => {
    draftsRef.current.coding = value
  }, [])
  const getStandardDraft = useCallback(() => draftsRef.current.standard, [])
  const setStandardDraft = useCallback((value: string) => {
    draftsRef.current.standard = value
  }, [])
  if (settings.chatMode === "coding") {
    return (
      <CodingChatPanel
        settings={settings}
        update={update}
        active={active}
        onBusyChange={onBusyChange}
        getInitialDraft={getCodingDraft}
        onDraftChange={setCodingDraft}
      />
    )
  }
  return (
    <StandardChatPanel
      settings={settings}
      update={update}
      providerConnected={providerConnected}
      active={active}
      onBusyChange={onBusyChange}
      getInitialDraft={getStandardDraft}
      onDraftChange={setStandardDraft}
    />
  )
}

function modelPriceMeta(m: OpenRouterModel): string | undefined {
  const p = m.pricing?.prompt
  const c = m.pricing?.completion
  if (!p && !c) return undefined
  const pn = parseFloat(p ?? "0") * 1_000_000
  const cn = parseFloat(c ?? "0") * 1_000_000
  if (pn === 0 && cn === 0) return "free"
  return `$${pn.toFixed(2)} / $${cn.toFixed(2)}`
}

function StandardChatPanel({
  settings,
  update,
  providerConnected,
  active,
  onBusyChange,
  getInitialDraft,
  onDraftChange,
}: {
  settings: Settings
  update: (patch: Partial<Settings>) => void
  providerConnected: boolean
  active: boolean
  onBusyChange?: (busy: boolean) => void
  getInitialDraft: () => string
  onDraftChange: (value: string) => void
}) {
  const { t } = useT(settings.uiLocale)
  // The agent's schedule line opens the approval dialog defined further down.
  const proposeRef = useRef<(draft: unknown, conversationId: string) => Promise<boolean>>(async () => false)
  const {
    list,
    current,
    messages,
    sending,
    streamingText: rawStreamingText,
    activeTools,
    error,
    setError,
    send,
    stop,
    regenerate,
    editAndResend,
    newConversation,
    switchTo,
    deleteConversation,
  } = useChat({
    apiKey: settings.apiKey,
    baseURL: settings.baseURL,
    provider: settings.provider,
    model: settings.model,
    fallbackModel: settings.fallbackModel,
    scheduling: SCHEDULE_ENABLED.chat,
    onSchedule: (conversationId, draft) => void proposeRef.current(draft, conversationId),
    uiLocale: settings.uiLocale,
  })
  const { models, loading: modelsLoading } = useModels(
    providerConnected ? settings.apiKey : "",
    providerConnected ? settings.baseURL : "",
    providerConnected ? settings.provider : undefined,
  )
  const modelOptions = useMemo<ComposerModelOption[]>(
    () =>
      models.map((m) => ({
        value: m.id,
        name: m.name ?? m.id,
        meta: modelPriceMeta(m),
      })),
    [models],
  )
  const [draft, setDraft] = useState(getInitialDraft)
  useEffect(() => {
    onDraftChange(draft)
  }, [draft, onDraftChange])
  useEffect(() => {
    onBusyChange?.(sending)
    return () => onBusyChange?.(false)
  }, [sending, onBusyChange])
  const [preview, setPreview] = useState<ChatImage | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [refs, setRefs] = useState<ComposerRef[]>([])
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null)
  const lastTurn = messages.findLast((m) => !m.scheduled)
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
    enabled: active,
    allowPathOnly: false,
    t,
    setError,
    onAfterAdd: focusTextarea,
  })
  const [scheduleSlot, setScheduleSlot] = useState<HTMLDivElement | null>(null)
  const [stepsSlot, setStepsSlot] = useState<HTMLDivElement | null>(null)
  const schedule = useScheduleRequest({
    mode: "chat",
    conversationId: current?.id ?? null,
    canSchedule: SCHEDULE_ENABLED.chat,
  })
  const streamingText = hideScheduleDirective(rawStreamingText)
  useEffect(() => {
    proposeRef.current = schedule.propose
  })
  // An answer in flight or attached items must not be wiped by the idle
  // reload; typed text is simply carried across it.
  useReloadHold(sending || encoding || hasAttachments || schedule.proposal !== null)
  useBeforeReload(() => {
    if (draft) carry("chat-draft", draft)
  })

  // A new conversation or a message just sent goes to the latest; otherwise
  // follow new output only while the reader is already there.
  const latest = useStickToBottom(scrollRef, `${current?.id}:${messages.findLast((m) => m.role === "user")?.id}`)
  const { flashId, jump } = useJumpToMessage(scrollRef)

  // Reset edit state when switching conversation. Adjusted during render
  // rather than in an effect: React re-runs this component immediately with
  // the corrected state instead of committing the stale draft first and then
  // cascading a second render.
  const [lastConversationId, setLastConversationId] = useState(current?.id)
  if (current?.id !== lastConversationId) {
    setLastConversationId(current?.id)
    setEditingId(null)
    setRefs([])
    setDraft("")
    clearAttachments()
    setError(null)
  }

  const canSubmit =
    providerConnected &&
    (draft.trim().length > 0 || hasAttachments || refs.length > 0) &&
    !sending &&
    !encoding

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

  function submit() {
    const text = withRefs(draft.trim(), refs)
    if (!canSubmit) return
    schedule.clearNotice()
    setRefs([])
    const images = attachedImages
    const files = attachedFiles
    clearAttachments()
    if (editingId) {
      const id = editingId
      setEditingId(null)
      setDraft("")
      void editAndResend(id, text, images, files)
      return
    }
    setDraft("")
    void send(text, images, files)
  }

  function startEdit(msg: {
    id: string
    content: string
    images?: ChatImage[]
    files?: ChatFile[]
  }) {
    schedule.clearNotice()
    setEditingId(msg.id)
    const edit = refsFromMessage(msg.id, msg.content)
    setRefs(edit.refs)
    setDraft(edit.draft)
    resetAttachments(
      msg.images?.filter((img) => img.data) ?? [],
      msg.files?.filter((f) => !f.evicted && typeof f.text === "string") ?? [],
    )
    setTimeout(() => textareaRef.current?.focus(), 0)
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
    focusDraftEnd()
  }

  function reply(msg: { id: string; content: string }) {
    const text = replyExcerpt(selectedTextIn(scrollRef.current, msg.id) ?? msg.content)
    setRefs((r) => addRef(r, { kind: "reply", id: msg.id, text }))
    focusDraftEnd()
  }

  function quoteJump(content: string, index: number) {
    const quoted = splitQuote(content)?.quote
    const source = quoted ? findQuoted(messages, index, quoted) : null
    return source ? () => jump(source) : undefined
  }

  function cancelEdit() {
    setEditingId(null)
    setDraft("")
    setRefs([])
    clearAttachments()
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

  function handleDeleteCurrent() {
    if (!current) return
    setPendingDeleteId(current.id)
  }

  return (
    <div className="relative flex h-full flex-col" {...dropProps}>
      <FileDropOverlay active={dragOver} hint={t("chat.attach.dropHint")} />
      <ImageLightbox image={preview} closeLabel={t("chat.image.closePreview")} onClose={() => setPreview(null)} />
      {/* Floats over the conversation, which fades out behind it. */}
      <div className="chat-header">
        <div className="chat-header-drag" data-tauri-drag-region />
        <div className="chat-header-group shrink-0">
          <ConversationsMenu
            trigger={
              <ToolbarButton label={t("chat.conversations")}>
                <MessagesSquare className="size-4" strokeWidth={1.75} />
              </ToolbarButton>
            }
            uiLocale={settings.uiLocale}
            list={list}
            currentId={current?.id ?? null}
            onSwitch={switchTo}
            onNew={newConversation}
            onDelete={(id) => setPendingDeleteId(id)}
          />
          <ToolbarButton label={t("chat.new")} onClick={newConversation}>
            <Plus className="size-4" strokeWidth={1.75} />
          </ToolbarButton>
        </div>
        <div className="flex min-w-0 flex-1 justify-center">
          {current && (
            <div data-tauri-drag-region className="chat-header-group min-w-0 px-2.5 text-[12px] text-muted-foreground">
              <span className="pointer-events-none truncate">{conversationTitle(current, t)}</span>
            </div>
          )}
        </div>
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
            canSchedule={SCHEDULE_ENABLED.chat}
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

      {/* Messages. The edges fade instead of meeting a rule, so the toolbar
          and composer float over the conversation rather than boxing it. */}
      <div
        ref={scrollRef}
        className="chat-scroller flex-1 overflow-y-auto px-3 pb-3"
      >
        {messages.length === 0 ? (
          !providerConnected ? (
            <div className="flex flex-col items-center px-4 pt-[12%] text-center">
              <div className="flex size-10 items-center justify-center rounded-2xl bg-foreground/[0.06] text-muted-foreground dark:bg-white/[0.08]">
                <Plug className="size-4.5" strokeWidth={1.75} />
              </div>
              <div className="mt-3 text-[15px] font-semibold tracking-tight">
                {t("setup.notConnected.title")}
              </div>
              <p className="mt-1.5 max-w-[300px] text-[12px] leading-relaxed break-keep text-muted-foreground">
                {t("setup.notConnected.body")}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="h-8 px-3 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
                  onClick={() => {
                    if (!isTauri()) return
                    void invoke("open_settings", { section: "connection" }).catch((e) =>
                      console.error("open_settings failed:", e),
                    )
                  }}
                >
                  <Plug className="size-3.5" />
                  {t("setup.notConnected.action")}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="h-8 px-3 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
                  onClick={() => update({ chatMode: "coding" })}
                >
                  <Terminal className="size-3.5" />
                  {t("setup.notConnected.switchCoding")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center px-4 pt-[12%] text-center">
              <MessageSquare className="size-6 text-muted-foreground" strokeWidth={1.5} />
              <div className="mt-3 text-[15px] font-semibold tracking-tight">
                {t("chat.empty.title")}
              </div>
              <p className="mt-1.5 max-w-[300px] text-[12px] leading-relaxed text-muted-foreground">
                {t("chat.empty.body")}
              </p>
            </div>
          )
        ) : (
          <div className="min-w-0">
            {messages.map((m, i) => {
              const isUser = m.role === "user"
              const isEditing = editingId === m.id
              const isLastAssistant = !isUser && m.id === lastTurn?.id
              const showLabel = m.scheduled || messages[i - 1]?.scheduled || messages[i - 1]?.role !== m.role
              const actions = (
                <div
                  className={cn(
                    // Reachable by keyboard focus as well as hover, and
                    // transitions opacity only so the row never reflows.
                    "flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100",
                    isUser ? "flex-row-reverse" : "flex-row",
                  )}
                >
                  <MsgActionButton
                    label={copiedId === m.id ? t("copied") : t("copy")}
                    onClick={() => copy(m.content, m.id)}
                  >
                    <IconSwap
                      on={copiedId === m.id}
                      a={<Copy className="h-3 w-3" />}
                      b={<Check className="h-3 w-3 text-emerald-500" />}
                    />
                  </MsgActionButton>
                  {m.content && (
                    <>
                      <MsgActionButton label={t("chat.reply")} onClick={() => reply(m)}>
                        <Reply className="h-3 w-3" />
                      </MsgActionButton>
                      <MsgActionButton label={t("chat.quote")} onClick={() => quote(m)}>
                        <TextQuote className="h-3 w-3" />
                      </MsgActionButton>
                    </>
                  )}
                  {isUser ? (
                    <MsgActionButton
                      label={t("chat.edit")}
                      onClick={() => startEdit(m)}
                      disabled={sending}
                    >
                      <Pencil className="h-3 w-3" />
                    </MsgActionButton>
                  ) : (
                    isLastAssistant && (
                      <MsgActionButton
                        label={t("chat.regenerate")}
                        onClick={() => void regenerate(m.id)}
                        disabled={sending}
                      >
                        <RotateCcw className="h-3 w-3" />
                      </MsgActionButton>
                    )
                  )}
                </div>
              )
              return (
                <div
                  key={m.id}
                  data-msg-id={m.id}
                  className={cn(
                    "group -mx-1 flex min-w-0 flex-col gap-0.5 rounded-[14px] px-1 transition-[background-color] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]",
                    isUser ? "items-end" : "items-start",
                    i > 0 && (showLabel ? "mt-2.5" : "mt-1"),
                    flashId === m.id && "bg-primary/[0.07]",
                  )}
                >
                  {/* Bubble side already says who spoke; only a scheduled run gets a header. */}
                  {m.scheduled && (
                    <div className="px-1 text-[11px] font-medium text-muted-foreground">
                      {t("schedule.scheduled")}
                    </div>
                  )}
                  {isUser ? (
                    <div className="flex max-w-full items-center justify-end gap-1">
                      {actions}
                      <div
                        className={cn(
                          "min-w-0 max-w-[82%] overflow-hidden rounded-[18px] bg-primary text-[13px] leading-snug text-primary-foreground",
                          isEditing && "ring-2 ring-amber-500/40",
                        )}
                      >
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
                      <div className="w-full min-w-0 text-[13px] leading-relaxed">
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
              <div className={cn("flex min-w-0 flex-col items-start gap-1", messages.length > 0 && "mt-2.5")}>
                <div ref={setStepsSlot} className="contents" />
                {activeTools.length > 0 && (
                  // Cursor can run shell commands and touch files mid-answer;
                  // naming what is running beats an opaque spinner.
                  <div className="inline-flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground">
                    <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
                    {activeTools.join(", ")}
                  </div>
                )}
                {streamingText.trim() ? (
                  // The answer is already arriving, so show it instead of a
                  // spinner; the finished turn replaces this with the stored
                  // message.
                  <ReplyBody content={streamingText}>
                    <ChatMarkdown
                      content={streamingText}
                      copyLabel={t("copy")}
                      copiedLabel={t("copied")}
                    />
                  </ReplyBody>
                ) : (
                  activeTools.length === 0 && (
                    <div className="inline-flex items-center px-1 pt-0.5 text-[13px] text-muted-foreground">
                      <Shimmer text={t("chat.thinking")} />
                    </div>
                  )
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


      {/* Errors sit in the composer's column as a quiet inline note rather
          than a full-bleed red band across the window. */}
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

      <div className="px-3 pb-3">
        {!providerConnected && messages.length > 0 && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-[12px] border border-border/70 bg-foreground/[0.04] px-3 py-1.5 text-[11.5px] text-muted-foreground dark:bg-white/[0.05]">
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <Plug className="size-3.5 shrink-0 text-primary-text" />
              <span className="truncate">{t("setup.notConnected.title")}</span>
            </span>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-6 shrink-0 rounded-full px-2.5 text-[11px] font-medium active:scale-[0.97] motion-reduce:active:scale-100"
              onClick={() => {
                if (!isTauri()) return
                void invoke("open_settings", { section: "connection" }).catch((e) =>
                  console.error("open_settings failed:", e),
                )
              }}
            >
              {t("setup.notConnected.action")}
            </Button>
          </div>
        )}
        {editingId && (
          <div className="mb-2 flex items-center justify-between rounded-[12px] bg-amber-500/15 px-3 py-1.5 text-[12px] text-amber-700 dark:text-amber-400">
            <span className="inline-flex items-center gap-1.5">
              <Pencil className="size-3" />
              {t("chat.editing.title")}
            </span>
            <button
              type="button"
              onClick={cancelEdit}
              className="font-medium transition-opacity duration-150 [@media(hover:hover)]:hover:opacity-80"
            >
              {t("chat.editing.cancel")}
            </button>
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
            disabled={sending}
            t={t}
            onSelect={(mode) => update({ chatMode: mode })}
          />
          {providerConnected && (
            <ComposerModelMenu
              currentValue={settings.model}
              options={modelOptions}
              loading={modelsLoading}
              disabled={sending}
              maxWidthClassName="max-w-[240px]"
              t={t}
              onSelect={(id) => update({ model: id })}
            />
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
                disabled={encoding || !canAttachMore}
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
          action={sending ? (
            <Button
              size="icon"
              variant="outline"
              onClick={stop}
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
              if (e.key === "Escape" && (editingId || refs.length > 0)) {
                e.preventDefault()
                if (editingId) cancelEdit()
                else setRefs((r) => r.slice(0, -1))
                return
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault()
                submit()
              }
            }}
            placeholder={editingId ? t("chat.editing.title") : t("chat.placeholder")}
            // The pill around this row is the field; the textarea itself must
            // draw nothing. The base component paints a border, a tinted
            // background in dark mode, and a focus ring — all three override
            // here, otherwise a second box shows up inside the first.
            //
            // Height is pinned to the buttons' 32px (20px line + 6px each
            // side): with `items-end` on the row, a taller textarea would sink
            // both buttons below the text's centre line on a single line.
            // When the text grows they stay anchored to the bottom, next to
            // the line being typed.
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

/** Icon-only toolbar button: one size, one stroke, so the row reads as a set. */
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
