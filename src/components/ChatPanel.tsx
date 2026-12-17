import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowUp,
  CircleAlert,
  Check,
  Copy,
  Loader2,
  MessageSquare,
  MessagesSquare,
  Paperclip,
  Pencil,
  Plug,
  Plus,
  RotateCcw,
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
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { useChat } from "@/hooks/useChat"
import { useChatAttachments } from "@/hooks/useChatAttachments"
import { useModels } from "@/hooks/useModels"
import type { Settings } from "@/hooks/useSettings"
import type { OpenRouterModel } from "@/lib/openrouter"
import { useT } from "@/i18n"
import { conversationTitle, timeAgo, type Conversation } from "@/lib/chat-history"
import type { ChatFile } from "@/lib/chat-file"
import { filesFrom, type ChatImage } from "@/lib/chat-image"
import {
  AttachmentStrip,
  FileDropOverlay,
  ImageLightbox,
  MessageFiles,
  MessageImages,
} from "@/components/ChatImages"
import { cn } from "@/lib/utils"
import { useShortcuts } from "@/hooks/useShortcuts"
import { IconSwap, Shimmer } from "./motion"
import { carry, takeCarried, useBeforeReload, useReloadHold } from "@/lib/idle-reload"

type Props = {
  settings: Settings
  update: (patch: Partial<Settings>) => void
  /** False when the user deferred AI provider setup on the welcome screen. */
  providerConnected?: boolean
}

export function ChatPanel({ settings, update, providerConnected = true }: Props) {
  if (settings.chatMode === "coding") {
    return <CodingChatPanel settings={settings} update={update} />
  }
  return (
    <StandardChatPanel
      settings={settings}
      update={update}
      providerConnected={providerConnected}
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
}: {
  settings: Settings
  update: (patch: Partial<Settings>) => void
  providerConnected: boolean
}) {
  const { t } = useT(settings.uiLocale)
  const {
    list,
    current,
    messages,
    sending,
    streamingText,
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
  const [draft, setDraft] = useState(() => takeCarried<string>("chat-draft") ?? "")
  const [preview, setPreview] = useState<ChatImage | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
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
    enabled: true,
    allowPathOnly: false,
    t,
    setError,
    onAfterAdd: focusTextarea,
  })
  // An answer in flight or attached items must not be wiped by the idle
  // reload; typed text is simply carried across it.
  useReloadHold(sending || encoding || hasAttachments)
  useBeforeReload(() => {
    if (draft) carry("chat-draft", draft)
  })

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [messages, sending])

  // Reset edit state when switching conversation. Adjusted during render
  // rather than in an effect: React re-runs this component immediately with
  // the corrected state instead of committing the stale draft first and then
  // cascading a second render.
  const [lastConversationId, setLastConversationId] = useState(current?.id)
  if (current?.id !== lastConversationId) {
    setLastConversationId(current?.id)
    setEditingId(null)
    setDraft("")
    clearAttachments()
    setError(null)
  }

  const canSubmit =
    providerConnected &&
    (draft.trim().length > 0 || hasAttachments) &&
    !sending &&
    !encoding

  useShortcuts({
    "chat.new": () => {
      newConversation()
      setTimeout(() => textareaRef.current?.focus(), 0)
    },
    "chat.stop": () => {
      if (!sending) return false
      stop()
    },
  })

  function submit() {
    const text = draft.trim()
    if (!canSubmit) return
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
    setEditingId(msg.id)
    setDraft(msg.content)
    resetAttachments(
      msg.images?.filter((img) => img.data) ?? [],
      msg.files?.filter((f) => !f.evicted && typeof f.text === "string") ?? [],
    )
    setTimeout(() => textareaRef.current?.focus(), 0)
  }

  function cancelEdit() {
    setEditingId(null)
    setDraft("")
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
      {/* Top bar. No sheet and no rule under it: the scroller's top fade
          already parts it from the messages. */}
      <div className="flex items-center gap-0.5 px-2 pb-1 pt-1.5" data-tauri-drag-region>
        <ConversationsMenu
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
        <div className="mx-2 min-w-0 flex-1 truncate text-center text-[12px] text-muted-foreground">
          {current ? conversationTitle(current, t) : null}
        </div>
        <ToolbarButton
          label={t("chat.confirmDelete")}
          onClick={handleDeleteCurrent}
          disabled={!current || messages.length === 0}
        >
          <Trash2 className="size-4" strokeWidth={1.75} />
        </ToolbarButton>
      </div>

      {/* Messages. The edges fade instead of meeting a rule, so the toolbar
          and composer float over the conversation rather than boxing it. */}
      <div
        ref={scrollRef}
        className="flex-1 overflow-y-auto px-3 py-3 [mask-image:linear-gradient(to_bottom,transparent,black_12px,black_calc(100%-12px),transparent)]"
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
          <div className="space-y-4">
            {messages.map((m, i) => {
              const isUser = m.role === "user"
              const isEditing = editingId === m.id
              const isLastAssistant =
                !isUser && messages[messages.length - 1]?.id === m.id
              // Consecutive turns from the same side drop the label; the
              // alignment already says who is speaking.
              const showLabel = messages[i - 1]?.role !== m.role
              return (
                <div
                  key={m.id}
                  className={cn(
                    "group flex flex-col gap-1",
                    isUser ? "items-end" : "items-start",
                  )}
                >
                  {showLabel && (
                    <div className="px-1 text-[11px] font-medium text-muted-foreground">
                      {isUser ? t("chat.you") : t("chat.assistant")}
                    </div>
                  )}
                  <div
                    className={cn(
                      "text-[13px] leading-relaxed",
                      isUser
                        ? "max-w-[80%] overflow-hidden rounded-[18px] bg-primary text-primary-foreground"
                        : "w-full",
                      isEditing && "ring-2 ring-amber-500/40",
                    )}
                  >
                    {m.images && m.images.length > 0 && (
                      <div
                        className={cn(
                          isUser ? "p-1" : "max-w-[80%] px-1",
                          (m.content || m.files?.length) && "pb-0",
                        )}
                      >
                        <MessageImages
                          images={m.images}
                          evictedLabel={t("chat.image.evicted")}
                          altLabel={t("chat.image.imageAlt")}
                          onOpen={setPreview}
                        />
                      </div>
                    )}
                    {m.files && m.files.length > 0 && (
                      <div className={cn(isUser ? "px-2 pt-2" : "px-1 pt-1", !m.content && "pb-2")}>
                        <MessageFiles files={m.files} onPrimary={isUser} />
                      </div>
                    )}
                    {m.content && (
                      <div
                        className={cn(
                          "whitespace-pre-wrap break-words",
                          isUser ? "px-3 py-1.5" : "px-1 pt-0.5",
                        )}
                      >
                        {m.content}
                      </div>
                    )}
                  </div>
                  <div
                    className={cn(
                      // Reachable by keyboard focus as well as hover, and
                      // transitions opacity only so the row never reflows.
                      "flex items-center gap-0.5 opacity-0 transition-opacity duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100",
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
                </div>
              )
            })}
            {sending && (
              <div className="flex flex-col items-start gap-1">
                {messages[messages.length - 1]?.role !== "assistant" && (
                  <div className="px-1 text-[11px] font-medium text-muted-foreground">
                    {t("chat.assistant")}
                  </div>
                )}
                {activeTools.length > 0 && (
                  // Cursor can run shell commands and touch files mid-answer;
                  // naming what is running beats an opaque spinner.
                  <div className="inline-flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground">
                    <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
                    {activeTools.join(", ")}
                  </div>
                )}
                {streamingText ? (
                  // The answer is already arriving, so show it instead of a
                  // spinner; the finished turn replaces this with the stored
                  // message.
                  <div className="w-full whitespace-pre-wrap break-words px-1 pt-0.5 text-[13px] leading-relaxed">
                    {streamingText}
                  </div>
                ) : (
                  activeTools.length === 0 && (
                    <div className="inline-flex items-center px-1 pt-0.5 text-[13px] text-muted-foreground">
                      <Shimmer text={t("chat.thinking")} />
                    </div>
                  )
                )}
              </div>
            )}
          </div>
        )}
      </div>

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
        {/* One rounded field holding the attach button, the textarea, and
            send — reads as a single control instead of three loose parts. */}
        <div
          className={cn(
            "glass-sheet flex items-end gap-1 rounded-[20px] p-1 transition-[border-color,outline-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] outline-3 outline-transparent focus-within:border-ring focus-within:outline-ring/50",
            dragOver && "border-primary/70 outline-primary/25",
          )}
        >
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
          <Textarea
            ref={textareaRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              const files = filesFrom(e.clipboardData)
              if (files.length === 0) return
              e.preventDefault()
              void addBrowserFiles(files)
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && editingId) {
                e.preventDefault()
                cancelEdit()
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
            className="min-h-8 max-h-[140px] flex-1 resize-none rounded-none border-0 bg-transparent px-1.5 py-1.5 text-[13px] leading-5 shadow-none outline-none ring-0 focus-visible:border-transparent focus-visible:ring-0 dark:bg-transparent"
            autoFocus
          />
          {sending ? (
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
        </div>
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

function MsgActionButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      className="rounded-md p-1 text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
    >
      {children}
    </button>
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

function ConversationsMenu({
  uiLocale,
  list,
  currentId,
  onSwitch,
  onNew,
  onDelete,
}: {
  uiLocale: Settings["uiLocale"]
  list: Conversation[]
  currentId: string | null
  onSwitch: (id: string) => void
  onNew: () => void
  onDelete: (id: string) => void
}) {
  const { t, locale } = useT(uiLocale)
  const [open, setOpen] = useState(false)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <ToolbarButton label={t("chat.conversations")}>
          <MessagesSquare className="size-4" strokeWidth={1.75} />
        </ToolbarButton>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} className="w-[min(300px,calc(100vw-16px))] p-1.5">
        <button
          type="button"
          onClick={() => {
            onNew()
            setOpen(false)
          }}
          className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[13px] font-medium text-primary-text transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.99] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent"
        >
          <Plus className="size-4" strokeWidth={1.75} />
          {t("chat.new")}
        </button>
        <div className="mt-1 max-h-[320px] space-y-0.5 overflow-y-auto">
          {list.length === 0 ? (
            <div className="px-2.5 py-8 text-center text-[12px] text-muted-foreground">
              {t("chat.empty.list")}
            </div>
          ) : (
            list.map((c) => {
              const lastMsg = c.messages[c.messages.length - 1]
              const isCurrent = c.id === currentId
              return (
                <div key={c.id} className="group relative">
                  <button
                    type="button"
                    onClick={() => {
                      onSwitch(c.id)
                      setOpen(false)
                    }}
                    aria-current={isCurrent || undefined}
                    className={cn(
                      "flex w-full flex-col gap-0.5 rounded-md px-2.5 py-2 pr-9 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.99] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent",
                      isCurrent && "bg-accent",
                    )}
                  >
                    <div className="line-clamp-1 text-[13px] font-medium">
                      {conversationTitle(c, t)}
                    </div>
                    {lastMsg && (
                      <div className="line-clamp-1 text-[12px] text-muted-foreground">
                        {lastMsg.content}
                      </div>
                    )}
                    <div className="text-[11px] tabular-nums text-muted-foreground">
                      {timeAgo(c.updatedAt, locale)} · {c.messages.length}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onDelete(c.id)
                    }}
                    className="absolute right-1.5 top-1.5 rounded-md p-1 text-muted-foreground opacity-0 transition-[opacity,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:hover:bg-background [@media(hover:hover)]:hover:text-destructive [@media(hover:none)]:opacity-100"
                    aria-label={t("history.delete")}
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              )
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
