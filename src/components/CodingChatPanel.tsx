import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowUp,
  Brain,
  Check,
  ChevronDown,
  CircleAlert,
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
  Paperclip,
  Plus,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  Square,
  Terminal,
  Trash2,
  Workflow,
  X,
} from "lucide-react"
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
import { useCodingChat } from "@/hooks/useCodingChat"
import { CHAT_MODES, type ChatMode, type Settings } from "@/hooks/useSettings"
import { useT } from "@/i18n"
import { isTauri, openExternal } from "@/lib/runtime"
import { conversationTitle, timeAgo, type Conversation } from "@/lib/chat-history"
import { filesFrom, type ChatImage } from "@/lib/chat-image"
import {
  SKC_INSTALL_COMMAND,
  SKC_REPO_URL,
  workspaceBasename,
  type AcpConfigOption,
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
import { cn } from "@/lib/utils"
import { useShortcuts } from "@/hooks/useShortcuts"
import { IconSwap, Shimmer } from "./motion"
import { carry, takeCarried, useBeforeReload, useReloadHold } from "@/lib/idle-reload"

type Props = {
  settings: Settings
  update: (patch: Partial<Settings>) => void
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

export function CodingChatPanel({ settings, update }: Props) {
  const { t } = useT(settings.uiLocale)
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
    pickWorkspace,
    selectWorkspace,
    connecting,
    modelOption,
    thinkingOption,
    setConfigOption,
    availableCommands,
    usage,
    phase,
    autoApprove,
    setAutoApprove,
    sending,
    streamingText,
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
  })

  const [draft, setDraft] = useState(() => takeCarried<string>("coding-chat-draft") ?? "")
  const [preview, setPreview] = useState<ChatImage | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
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
    dropProps,
  } = useChatAttachments({
    enabled: engineState === "ready",
    allowPathOnly: true,
    t,
    setError,
    onAfterAdd: focusTextarea,
  })

  // Hold idle WebView reload whenever a turn, install, permission prompt, or attachment is active.
  useReloadHold(sending || installing || encoding || hasAttachments || pendingPermissions.length > 0)
  useBeforeReload(() => {
    if (draft) carry("coding-chat-draft", draft)
  })

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [messages, sending, streamingText, streamingThinking, streamingTools, pendingPermissions.length])

  const [lastConversationId, setLastConversationId] = useState(current?.id)
  if (current?.id !== lastConversationId) {
    setLastConversationId(current?.id)
    setDraft("")
    clearAttachments()
    setError(null)
  }

  const canSubmit =
    engineState === "ready" &&
    (draft.trim().length > 0 || hasAttachments) &&
    !sending &&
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
    setDraft("")
    void send(text, images, files)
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

        <span aria-hidden className="mx-1 h-3.5 w-px shrink-0 bg-border" />

        <WorkspaceMenu
          cwd={cwd}
          recentCwds={recentCwds}
          disabled={engineState !== "ready"}
          connecting={connecting}
          t={t}
          onPick={pickWorkspace}
          onSelect={selectWorkspace}
        />

        <div className="min-w-0 flex-1" data-tauri-drag-region />

        <ToolbarButton
          label={t("chat.confirmDelete")}
          onClick={handleDeleteCurrent}
          disabled={!current || messages.length === 0}
        >
          <Trash2 className="size-4" strokeWidth={1.75} />
        </ToolbarButton>
      </div>

      {/* Main conversation surface */}
      <div
        ref={scrollRef}
        className="flex-1 overflow-y-auto px-3 py-3 [mask-image:linear-gradient(to_bottom,transparent,black_12px,black_calc(100%-12px),transparent)]"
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
          <div className="space-y-4">
            {messages.map((m, i) => {
              const isUser = m.role === "user"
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
                    <div className="flex items-center gap-1.5 px-1 text-[11px] font-medium text-muted-foreground">
                      <span>{isUser ? t("chat.you") : t("chat.assistant")}</span>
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
                    />
                  )}

                  <div
                    className={cn(
                      "text-[13px] leading-relaxed",
                      isUser
                        ? "max-w-[82%] overflow-hidden rounded-[18px] bg-primary text-primary-foreground"
                        : "w-full",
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
                    {m.content &&
                      (isUser ? (
                        <div className="whitespace-pre-wrap break-words px-3 py-1.5">
                          {m.content}
                        </div>
                      ) : (
                        <div className="px-1 pt-0.5">
                          <ChatMarkdown
                            content={m.content}
                            copyLabel={t("copy")}
                            copiedLabel={t("copied")}
                          />
                        </div>
                      ))}
                  </div>

                  {m.content && (
                    <div
                      className={cn(
                        "flex items-center gap-0.5 opacity-0 transition-opacity duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100",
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
                    </div>
                  )}
                </div>
              )
            })}

            {sending && (
              <div className="flex flex-col items-start gap-1.5">
                {messages[messages.length - 1]?.role !== "assistant" && (
                  <div className="px-1 text-[11px] font-medium text-muted-foreground">
                    {t("chat.assistant")}
                  </div>
                )}

                {streamingThinking && (
                  <ThinkingBlock
                    text={streamingThinking}
                    streaming={!streamingText}
                    label={t("chat.agent.thought")}
                  />
                )}

                {streamingTools.length > 0 && (
                  <ToolCallList
                    tools={streamingTools}
                    cwd={cwd}
                    copyLabel={t("copy")}
                    copiedLabel={t("copied")}
                  />
                )}

                {streamingText ? (
                  <div className="w-full px-1 pt-0.5">
                    <ChatMarkdown
                      content={streamingText}
                      copyLabel={t("copy")}
                      copiedLabel={t("copied")}
                    />
                  </div>
                ) : (
                  !streamingThinking &&
                  streamingTools.length === 0 && (
                    <div className="inline-flex items-center px-1 pt-0.5 text-[13px] text-muted-foreground">
                      <Shimmer text={activePhaseLabel} />
                    </div>
                  )
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Live agent plan tracker */}
      <PlanStrip entries={plan} label={t("chat.agent.plan")} />

      {/* Interactive tool permission approval card */}
      <PermissionApprovalCard
        queue={pendingPermissions}
        cwd={cwd}
        t={t}
        onRespond={(id, optId) => void respondPermission(id, optId)}
      />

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
            disabled={sending}
            t={t}
            onSelect={(mode) => update({ chatMode: mode })}
          />

          {engineState === "ready" && (
            <>
              {modelOption && (
                <ComposerModelMenu
                  currentValue={modelOption.currentValue}
                  options={modelOption.options}
                  disabled={sending}
                  t={t}
                  onSelect={(val) => void setConfigOption("model", val)}
                />
              )}

              {thinkingOption && thinkingOption.options.length > 0 && (
                <ThinkingLevelMenu
                  option={thinkingOption}
                  disabled={sending}
                  t={t}
                  onSelect={(val) => void setConfigOption("thinking", val)}
                />
              )}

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
          <Textarea
            ref={textareaRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            disabled={engineState !== "ready"}
            onPaste={(e) => {
              const files = filesFrom(e.clipboardData)
              if (files.length === 0) return
              e.preventDefault()
              void addBrowserFiles(files)
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault()
                submit()
              }
            }}
            placeholder={
              engineState === "missing"
                ? t("chat.agent.missing.title")
                : t("chat.agent.placeholder")
            }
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

function WorkspaceMenu({
  cwd,
  recentCwds,
  disabled,
  connecting,
  t,
  onPick,
  onSelect,
}: {
  cwd: string
  recentCwds: string[]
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
      <PopoverContent align="start" sideOffset={6} className="w-[min(300px,calc(100vw-16px))] p-1.5">
        <button
          type="button"
          onClick={() => {
            setOpen(false)
            void onPick()
          }}
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] font-medium text-primary-text outline-none transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-[0.99] motion-reduce:transition-none motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent"
        >
          <FolderOpen className="size-3.5 shrink-0" strokeWidth={1.75} />
          <span className="min-w-0 flex-1 truncate">{t("chat.workspace.choose")}</span>
        </button>

        <div className="mt-1 border-t border-border/60 pb-1 pt-2">
          <div className="mb-1.5 px-2 text-[10.5px] font-medium text-muted-foreground">
            {t("chat.workspace.label")}
          </div>
          <form
            className="flex items-center gap-1.5 px-1"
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
              className="h-7 flex-1 rounded-md border-border/70 bg-foreground/[0.04] px-2 font-mono text-[11px] shadow-none dark:bg-white/[0.05]"
            />
            <Button
              type="submit"
              size="sm"
              variant="secondary"
              disabled={!manual.trim() || manual.trim() === cwd}
              className="h-7 shrink-0 rounded-md px-2 text-[11px] active:scale-[0.97] motion-reduce:active:scale-100"
            >
              {t("chat.workspace.open")}
            </Button>
          </form>
        </div>

        {recentCwds.length > 0 && (
          <div className="mt-1.5 border-t border-border/60 pt-1.5">
            <div className="px-2 pb-1 text-[10.5px] font-medium text-muted-foreground">
              {t("chat.workspace.recent")}
            </div>
            <div className="max-h-36 space-y-0.5 overflow-y-auto">
              {recentCwds.map((dir) => {
                const active = dir === cwd
                return (
                  <button
                    key={dir}
                    type="button"
                    onClick={() => {
                      setOpen(false)
                      if (!active) void onSelect(dir)
                    }}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-[0.99] motion-reduce:transition-none motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent",
                      active && "bg-accent",
                    )}
                  >
                    <Folder className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12px] font-medium">
                        {workspaceBasename(dir)}
                      </div>
                      <div className="truncate font-mono text-[10px] text-muted-foreground">
                        {dir}
                      </div>
                    </div>
                    {active && <Check className="size-3 shrink-0 text-primary-text" />}
                  </button>
                )
              })}
            </div>
          </div>
        )}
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

function ThinkingLevelMenu({
  option,
  disabled,
  t,
  onSelect,
}: {
  option: AcpConfigOption
  disabled: boolean
  t: (key: string) => string
  onSelect: (value: string) => void
}) {
  const [open, setOpen] = useState(false)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          title={t("chat.agent.thinkingLevel")}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 disabled:opacity-50 data-[state=open]:bg-accent data-[state=open]:text-foreground [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground"
        >
          <Brain className="size-3 shrink-0" strokeWidth={1.75} />
          <span>{option.currentValue}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" sideOffset={6} className="w-[140px] p-1">
        {option.options.map((choice) => {
          const selected = choice.value === option.currentValue
          return (
            <button
              key={choice.value}
              type="button"
              onClick={() => {
                onSelect(choice.value)
                setOpen(false)
              }}
              className={cn(
                "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-[12px] transition-colors duration-150 [@media(hover:hover)]:hover:bg-accent",
                selected && "bg-accent font-medium",
              )}
            >
              <span>{choice.name}</span>
              {selected && <Check className="size-3 text-primary-text" />}
            </button>
          )
        })}
      </PopoverContent>
    </Popover>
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
                    <div className="flex items-center gap-1.5 text-[11px] tabular-nums text-muted-foreground">
                      {c.cwd && (
                        <>
                          <span className="max-w-[110px] truncate font-mono text-[10px]">
                            {workspaceBasename(c.cwd)}
                          </span>
                          <span>·</span>
                        </>
                      )}
                      <span>
                        {timeAgo(c.updatedAt, locale)} · {c.messages.length}
                      </span>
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
