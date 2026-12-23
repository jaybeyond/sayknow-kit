import type { ChatFile } from "./chat-file"
import type { ChatImage } from "./chat-image"
import type { AcpPlanEntry, AcpToolKind, AcpToolLocation, AcpToolStatus } from "./skc"
import { storage } from "./storage"

export type ChatRole = "user" | "assistant"

export type ChatToolDiff = {
  path: string
  oldText: string | null
  newText: string
}

export type ChatSubagentStatus =
  | "pending"
  | "queued"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "aborted"
  | "cancelled"

export type ChatSubagentRecord = {
  id: string
  agent: string
  label?: string
  status: ChatSubagentStatus
  description?: string
  currentTool?: string
  currentToolArgs?: string
  lastIntent?: string
  recentTools?: string[]
  toolCount?: number
  durationMs?: number
  model?: string
  retryMessage?: string
  errorText?: string
  children?: ChatSubagentRecord[]
}

export type ChatToolRecord = {
  id: string
  title: string
  kind: AcpToolKind
  status: AcpToolStatus
  locations?: AcpToolLocation[]
  diffs?: ChatToolDiff[]
  output?: string
  subagents?: ChatSubagentRecord[]
  /** When the step was first seen, and when it finished (completed or failed). */
  startedAt?: number
  endedAt?: number
}

export type ChatScheduledMark = {
  scheduleId: string
  /** `scheduleId:occurrenceTs`; at most one stored message per occurrence. */
  occurrenceKey: string
  outcome: "ok" | "failed"
  /** Only the stable outcome code, so crash recovery can repeat the exact ack. */
  reason?: string
}

export type ChatMsg = {
  id: string
  role: ChatRole
  content: string
  ts: number
  /** Model id that produced this assistant turn (assistant only). */
  model?: string
  /** Do not replay answers based on external material into tool-enabled providers. */
  researched?: boolean
  /** Delivered by a scheduled run, not in reply to the preceding user turn. */
  scheduled?: ChatScheduledMark
  /** Attached images (user turns). Stored downscaled; see chat-image.ts. */
  images?: ChatImage[]
  /** Attached files (user turns). Text payloads may be shed under quota pressure. */
  files?: ChatFile[]
  /** Reasoning text emitted by the agent before or between tool calls. */
  thinking?: string
  /** Tool executions (read, edit, bash, search, web_search, ...) from this turn. */
  tools?: ChatToolRecord[]
  /** Plan / todo progress snapshot emitted during this turn. */
  plan?: AcpPlanEntry[]
}

export type Conversation = {
  id: string
  title: string
  messages: ChatMsg[]
  createdAt: number
  updatedAt: number
  /** Bound local Sayknow-CLI (`skc`) ACP session id (coding mode). */
  sessionId?: string
  /** Workspace folder (`cwd`) bound to this coding agent session. */
  cwd?: string
}

const LEGACY_HISTORY_KEY = "chat-history"

const MAX_CONVS = 100
const MAX_MSGS_PER_CONV = 200
const MAX_STORED_TOOL_OUTPUT = 6_000
const MAX_STORED_DIFF_TEXT = 12_000
const MAX_STORED_THINKING = 12_000

function genId(): string {
  return crypto.randomUUID()
}

function truncateText(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined
  return text.length > max ? text.slice(0, max - 1) + "…" : text
}

function compactSubagents(
  subagents: ChatSubagentRecord[] | undefined,
  depth = 0,
): ChatSubagentRecord[] | undefined {
  if (!subagents || subagents.length === 0 || depth > 2) return undefined
  return subagents.slice(0, 20).map((s) => ({
    id: s.id,
    agent: s.agent,
    ...(s.label ? { label: truncateText(s.label, 80) } : {}),
    status: s.status,
    ...(s.description ? { description: truncateText(s.description, 240) } : {}),
    ...(s.currentTool ? { currentTool: truncateText(s.currentTool, 80) } : {}),
    ...(s.currentToolArgs ? { currentToolArgs: truncateText(s.currentToolArgs, 160) } : {}),
    ...(s.lastIntent ? { lastIntent: truncateText(s.lastIntent, 200) } : {}),
    ...(s.recentTools?.length
      ? { recentTools: s.recentTools.slice(-4).map((t) => truncateText(t, 120) ?? "") }
      : {}),
    ...(typeof s.toolCount === "number" ? { toolCount: s.toolCount } : {}),
    ...(typeof s.durationMs === "number" ? { durationMs: s.durationMs } : {}),
    ...(s.model ? { model: truncateText(s.model, 80) } : {}),
    ...(s.retryMessage ? { retryMessage: truncateText(s.retryMessage, 160) } : {}),
    ...(s.errorText ? { errorText: truncateText(s.errorText, 240) } : {}),
    ...(s.children?.length ? { children: compactSubagents(s.children, depth + 1) } : {}),
  }))
}

function compactTools(tools: ChatToolRecord[] | undefined): ChatToolRecord[] | undefined {
  if (!tools || tools.length === 0) return undefined
  return tools.map((tool) => {
    const subagents = compactSubagents(tool.subagents)
    return {
      id: tool.id,
      title: tool.title,
      kind: tool.kind,
      status: tool.status,
      ...(tool.locations?.length ? { locations: tool.locations } : {}),
      ...(tool.diffs?.length
        ? {
            diffs: tool.diffs.map((d) => ({
              path: d.path,
              oldText: d.oldText === null ? null : (truncateText(d.oldText, MAX_STORED_DIFF_TEXT) ?? ""),
              newText: truncateText(d.newText, MAX_STORED_DIFF_TEXT) ?? "",
            })),
          }
        : {}),
      ...(tool.output ? { output: truncateText(tool.output, MAX_STORED_TOOL_OUTPUT) } : {}),
      ...(subagents?.length ? { subagents } : {}),
      ...(tool.startedAt ? { startedAt: tool.startedAt } : {}),
      ...(tool.endedAt ? { endedAt: tool.endedAt } : {}),
    }
  })
}

function genTitle(messages: ChatMsg[]): string {
  const firstUser = messages.find((m) => m.role === "user")
  const first = firstUser?.content?.trim() ?? ""
  if (!first) return ""
  return first.length > 32 ? first.slice(0, 32).trimEnd() + "…" : first
}

/**
 * Display title for a conversation in the active UI locale.
 * Untitled and image-only conversations stay empty in storage so switching UI
 * language translates them; legacy Korean auto-titles from older builds are
 * translated too when the conversation itself has no user text.
 */
export function conversationTitle(
  conv: Pick<Conversation, "title" | "messages">,
  t: (key: string) => string,
): string {
  const firstUser = conv.messages.find((m) => m.role === "user")
  const hasText = !!firstUser?.content?.trim()
  const imageOnly = !hasText && !!firstUser?.images?.length
  const fileOnly = !hasText && !firstUser?.images?.length && !!firstUser?.files?.length
  if (!conv.title || (conv.messages.length === 0 && conv.title === "새 대화")) {
    if (imageOnly) return t("chat.image.imageAlt")
    if (fileOnly) return firstUser?.files?.[0]?.name || t("chat.untitled")
    return t("chat.untitled")
  }
  if (imageOnly && conv.title === "이미지") {
    return t("chat.image.imageAlt")
  }
  return conv.title
}

function createConversationStore(keys: { listKey: string; currentKey: string }) {
  const { listKey, currentKey } = keys

  function readAll(): Conversation[] {
    return storage.get<Conversation[]>(listKey) ?? []
  }

  /**
   * Persist, shedding image payloads and tool logs oldest-first if the store overflows.
   */
  function writeAll(list: Conversation[]) {
    // The least recently used go first, however long ago the others were created.
    const trimmed =
      list.length > MAX_CONVS
        ? [...list].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_CONVS)
        : list
    if (storage.set(listKey, trimmed)) return

    const shed = trimmed.map((c) => ({ ...c, messages: c.messages.map((m) => ({ ...m })) }))
    const order = [...shed].sort((a, b) => a.updatedAt - b.updatedAt)
    for (const conv of order) {
      for (const msg of conv.messages) {
        if (msg.images?.some((img) => img.data)) {
          msg.images = msg.images.map((img) => ({ ...img, data: "" }))
          if (storage.set(listKey, shed)) return
        }
        if (msg.files?.some((file) => file.text)) {
          msg.files = msg.files.map((file) =>
            file.text ? { ...file, text: undefined, evicted: true } : file,
          )
          if (storage.set(listKey, shed)) return
        }
        if (msg.tools?.some((t) => t.output || t.diffs?.length || t.subagents?.length)) {
          msg.tools = msg.tools.map((t) => ({ id: t.id, title: t.title, kind: t.kind, status: t.status, startedAt: t.startedAt, endedAt: t.endedAt }))
          if (storage.set(listKey, shed)) return
        }
      }
    }
    for (let keep = shed.length - 1; keep > 0; keep--) {
      if (storage.set(listKey, order.slice(-keep).reverse())) return
    }
  }

  return {
    listKey,
    currentKey,
    list(): Conversation[] {
      return [...readAll()].sort((a, b) => b.updatedAt - a.updatedAt)
    },
    get(id: string): Conversation | null {
      return readAll().find((c) => c.id === id) ?? null
    },
    currentId(): string | null {
      return storage.get<string>(currentKey)
    },
    setCurrent(id: string | null) {
      if (id) storage.set(currentKey, id)
      else storage.remove(currentKey)
    },
    create(opts?: { cwd?: string; sessionId?: string }): Conversation {
      const now = Date.now()
      const conv: Conversation = {
        id: genId(),
        title: "",
        messages: [],
        createdAt: now,
        updatedAt: now,
        ...(opts?.cwd ? { cwd: opts.cwd } : {}),
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
      }
      writeAll([conv, ...readAll()])
      storage.set(currentKey, conv.id)
      return conv
    },
    updateMeta(
      id: string,
      patch: { sessionId?: string; cwd?: string; title?: string },
    ) {
      const all = readAll()
      const idx = all.findIndex((c) => c.id === id)
      if (idx < 0) return
      all[idx] = {
        ...all[idx],
        ...(patch.sessionId !== undefined ? { sessionId: patch.sessionId } : {}),
        ...(patch.cwd !== undefined ? { cwd: patch.cwd } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
      }
      writeAll(all)
    },
    delete(id: string) {
      const all = readAll().filter((c) => c.id !== id)
      writeAll(all)
      if (storage.get<string>(currentKey) === id) {
        const next = all[0]?.id ?? null
        if (next) storage.set(currentKey, next)
        else storage.remove(currentKey)
      }
    },
    rename(id: string, title: string) {
      const all = readAll()
      const idx = all.findIndex((c) => c.id === id)
      if (idx < 0) return
      all[idx] = { ...all[idx], title, updatedAt: Date.now() }
      writeAll(all)
    },
    /** Append a message to the conversation. Auto-generates title if first user msg. */
    appendMessage(id: string, msg: Omit<ChatMsg, "id" | "ts">): ChatMsg {
      const all = readAll()
      const idx = all.findIndex((c) => c.id === id)
      if (idx < 0) throw new Error("conversation not found: " + id)
      const next: ChatMsg = {
        ...msg,
        ...(msg.thinking ? { thinking: truncateText(msg.thinking, MAX_STORED_THINKING) } : {}),
        ...(msg.tools ? { tools: compactTools(msg.tools) } : {}),
        id: genId(),
        ts: Date.now(),
      }
      const conv = all[idx]
      const messages = [...conv.messages, next].slice(-MAX_MSGS_PER_CONV)
      const isFirstUser = msg.role === "user" && !conv.messages.some((m) => m.role === "user")
      all[idx] = {
        ...conv,
        messages,
        title: isFirstUser ? genTitle(messages) : conv.title,
        updatedAt: next.ts,
      }
      writeAll(all)
      return next
    },
    /** Replace the entire message list (used by truncate / edit / regenerate). */
    setMessages(id: string, messages: ChatMsg[]) {
      const all = readAll()
      const idx = all.findIndex((c) => c.id === id)
      if (idx < 0) return
      all[idx] = {
        ...all[idx],
        messages: messages.slice(-MAX_MSGS_PER_CONV),
        updatedAt: Date.now(),
      }
      writeAll(all)
    },
  }
}

export const conversations = createConversationStore({
  listKey: "conversations",
  currentKey: "current-conversation",
})

export const codingConversations = createConversationStore({
  listKey: "coding-conversations",
  currentKey: "current-coding-conversation",
})

function migrateLegacy(): void {
  const oldMsgs = storage.get<ChatMsg[]>(LEGACY_HISTORY_KEY)
  const existingConvs = storage.get<Conversation[]>(conversations.listKey)
  if (!oldMsgs || !oldMsgs.length || (existingConvs && existingConvs.length))
    return
  const now = Date.now()
  const conv: Conversation = {
    id: genId(),
    title: genTitle(oldMsgs),
    messages: oldMsgs.slice(-MAX_MSGS_PER_CONV),
    createdAt: oldMsgs[0]?.ts ?? now,
    updatedAt: oldMsgs[oldMsgs.length - 1]?.ts ?? now,
  }
  // The old copy stays until the new one is stored.
  if (!storage.set(conversations.listKey, [conv])) return
  storage.set(conversations.currentKey, conv.id)
  storage.remove(LEGACY_HISTORY_KEY)
}

migrateLegacy()

export { timeAgo } from "./history"
