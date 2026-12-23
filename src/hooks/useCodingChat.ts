import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  codingConversations,
  type ChatMsg,
  type ChatSubagentRecord,
  type ChatSubagentStatus,
  type ChatToolDiff,
  type ChatToolRecord,
  type Conversation,
} from "@/lib/chat-history"
import { cancelSchedulesForConversation, notifyStored, onChatChanged } from "@/lib/chat-delivery"
import { resolveLocale, translate } from "@/i18n"
import { buildAcpPromptBlocks, type ChatFile } from "@/lib/chat-file"
import type { ChatImage } from "@/lib/chat-image"
import { beginInteractive } from "@/lib/chat-priority"
import { completedScheduleDirective, scheduleInstructions, takeScheduleDirective } from "@/lib/chat-schedule"
import { recordCodingModel } from "@/lib/scheduled-research"
import { CHAT_RECENT_CWDS_MAX, type Settings } from "@/hooks/useSettings"
import { useSkcStatus } from "@/hooks/useSkcStatus"
import {
  backgroundSkcSessions,
  listenSkcAuthChanged,
  listenSkcEvents,
  pickFolder,
  skcCancel,
  skcPrompt,
  skcRespondPermission,
  skcSessionClose,
  skcSessionNew,
  skcSessionResume,
  skcSessionSetConfig,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpPermissionRequestEvent,
  type AcpPlanEntry,
  type AcpSessionUpdate,
  type AcpToolContent,
  type AcpToolKind,
  type AcpToolLocation,
} from "@/lib/skc"

export type SkcEngineState = "checking" | "ready" | "missing"

export type AgentUsage = {
  used: number
  size: number
}

/** What another conversation is doing, for the conversation and project lists. */
export type ConversationActivity = "waiting" | "failed" | "running" | "done"

const ACTIVITY_ORDER: ConversationActivity[] = ["waiting", "failed", "running", "done"]

/** The last thing skc said about a session, kept so switching back needs no round trip. */
type SessionInfo = {
  availableCommands?: AcpAvailableCommand[]
  phase?: string
  configOptions?: AcpConfigOption[]
  usage?: AgentUsage
  /** Whether the session is still at work (a retry or its backoff included). */
  running?: boolean
}

const SESSION_INFO_LIMIT = 8

/** One prompt being answered. Every session has its own, so the others keep working while one is on screen. */
type Turn = {
  sessionId: string
  convId: string
  idle: () => void
  done: Promise<void>
  text: string
  thinking: string
  tools: ChatToolRecord[]
  plan: AcpPlanEntry[]
  /** The reply's schedule line was handed on already. */
  scheduleFired: boolean
  /**
   * Set once the prompt was answered with nothing: the failed attempt's own idle can still be on
   * its way (events and the prompt's answer travel apart), and must not end the wait for the retry.
   */
  awaitingRetry: boolean
  sawRunning: boolean
  /** Waiting on skc's idle rather than on the prompt's answer. */
  attached: boolean
  /** Set by Stop; a message queued behind an earlier prompt is then not sent. */
  stopRequested: boolean
  /** The bridge dropped while this ran. */
  lost: boolean
  /** Set when skc retries a failed model call; holds the error it retries. */
  retry: string | null
  /** skc stopped retrying and has not started new work since. */
  gaveUp: boolean
  /** An idle came while the prompt was still unanswered. */
  idleSeen: boolean
  /**
   * Work that outlives the prompt's answer. An idle while a retry is only "announced" still
   * belongs to the failed attempt; "ended" is the idle after output, "started" new work after it.
   * skc reports "working" at the start of every attempt and "idle" or "retry_failed" at its end, so
   * those decide it. Thoughts and tool updates do not: the failed attempt's can still be arriving.
   */
  rerun: "none" | "announced" | "started" | "ended"
  /** The user's answer to a question replaces the rest of this turn. */
  superseded: boolean
}

type TurnView = Pick<Turn, "text" | "thinking" | "tools">

const NO_TOOLS: ChatToolRecord[] = []

/** skc is, or is about to be, at work again after the turn seemed to end. */
function reruns(turn: Turn): boolean {
  return turn.rerun === "announced" || turn.rerun === "started"
}

function hasOutput(turn: Turn): boolean {
  return !!turn.text || !!turn.thinking || turn.tools.length > 0
}

function omit<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

function extractToolText(content: AcpToolContent[] | undefined): string {
  if (!content || content.length === 0) return ""
  const chunks: string[] = []
  for (const item of content) {
    if (item.type === "content" && item.content.type === "text" && item.content.text) {
      chunks.push(item.content.text)
    }
  }
  return chunks.join("\n").trim()
}

function extractToolDiffs(content: AcpToolContent[] | undefined): ChatToolDiff[] {
  if (!content || content.length === 0) return []
  const diffs: ChatToolDiff[] = []
  for (const item of content) {
    if (item.type === "diff") {
      diffs.push({
        path: item.path,
        oldText: item.oldText,
        newText: item.newText,
      })
    }
  }
  return diffs
}

function mergeLocations(
  prev: AcpToolLocation[] | undefined,
  next: AcpToolLocation[] | undefined,
): AcpToolLocation[] | undefined {
  if (!next || next.length === 0) return prev
  const merged = [...(prev ?? [])]
  const seen = new Set(merged.map((l) => l.path))
  for (const loc of next) {
    if (!seen.has(loc.path)) {
      seen.add(loc.path)
      merged.push(loc)
    }
  }
  return merged
}

function mergeDiffs(
  prev: ChatToolDiff[] | undefined,
  next: ChatToolDiff[],
): ChatToolDiff[] | undefined {
  if (next.length === 0) return prev
  const map = new Map<string, ChatToolDiff>()
  for (const d of prev ?? []) map.set(d.path, d)
  for (const d of next) map.set(d.path, d)
  return [...map.values()]
}

function askText(input: unknown): string {
  if (!input || typeof input !== "object") return ""
  const questions = "questions" in input && Array.isArray(input.questions) ? input.questions : [input]
  return questions.map((q) => {
    if (typeof q?.question !== "string") return ""
    const options = Array.isArray(q.options) ? q.options : []
    const labels = options.map((o: unknown) =>
      o && typeof o === "object" && "label" in o ? o.label : o,
    ).filter((label: unknown) => typeof label === "string")
    return [q.question, labels.join(" · ")].filter(Boolean).join("\n")
  }).filter(Boolean).join("\n\n")
}

function pendingQuestion(tools: ChatToolRecord[]) {
  const running = tools.filter((t) => t.status === "pending" || t.status === "in_progress")
  return running.length === 1 && running[0].title === "ask" ? running[0] : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function normalizeSubagentStatus(raw: unknown): ChatSubagentStatus {
  switch (raw) {
    case "pending":
    case "queued":
    case "running":
    case "paused":
    case "completed":
    case "failed":
    case "aborted":
    case "cancelled":
      return raw
    case "already_completed":
      return "completed"
    case "not_found":
      return "failed"
    default:
      return "running"
  }
}

function formatRecentTools(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const items: string[] = []
  for (const entry of raw.slice(-4)) {
    if (!isRecord(entry)) continue
    const tool = asNonEmptyString(entry.tool)
    if (!tool) continue
    const args = asNonEmptyString(entry.args)
    items.push(args ? `${tool} ${args}` : tool)
  }
  return items.length > 0 ? items : undefined
}

function extractRetryMessage(progress: Record<string, unknown>): string | undefined {
  if (isRecord(progress.retryState)) {
    const attempt = typeof progress.retryState.attempt === "number" ? progress.retryState.attempt : undefined
    const max = typeof progress.retryState.maxAttempts === "number" ? progress.retryState.maxAttempts : undefined
    const kind = asNonEmptyString(progress.retryState.kind)
    const msg = asNonEmptyString(progress.retryState.errorMessage)
    const counter = attempt !== undefined && max !== undefined ? `${attempt}/${max}` : undefined
    return [kind ?? "retrying", counter, msg].filter(Boolean).join(" · ")
  }
  if (isRecord(progress.retryFailure)) {
    return asNonEmptyString(progress.retryFailure.errorMessage) ?? "retry failed"
  }
  return undefined
}

function parseAgentProgressList(raw: unknown, depth = 0): ChatSubagentRecord[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || depth > 2) return undefined
  const out: ChatSubagentRecord[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!isRecord(item)) continue
    const id = asNonEmptyString(item.id) ?? `agent-${i + 1}`
    const agent = asNonEmptyString(item.agent) ?? "subagent"
    const description = asNonEmptyString(item.description) ?? asNonEmptyString(item.task)
    const currentTool = asNonEmptyString(item.currentTool)
    const currentToolArgs = asNonEmptyString(item.currentToolArgs)
    const lastIntent = asNonEmptyString(item.lastIntent)
    const recentTools = formatRecentTools(item.recentTools)
    const model =
      asNonEmptyString(item.modelOverride) ??
      (Array.isArray(item.modelOverride) ? asNonEmptyString(item.modelOverride[0]) : undefined)
    const retryMessage = extractRetryMessage(item)
    const nested = isRecord(item.inflightTaskDetails)
      ? parseAgentProgressList(item.inflightTaskDetails.progress, depth + 1)
      : undefined
    out.push({
      id,
      agent,
      status: normalizeSubagentStatus(item.status),
      ...(description ? { description } : {}),
      ...(currentTool ? { currentTool } : {}),
      ...(currentToolArgs ? { currentToolArgs } : {}),
      ...(lastIntent ? { lastIntent } : {}),
      ...(recentTools ? { recentTools } : {}),
      ...(typeof item.toolCount === "number" ? { toolCount: item.toolCount } : {}),
      ...(typeof item.durationMs === "number" ? { durationMs: item.durationMs } : {}),
      ...(model ? { model } : {}),
      ...(retryMessage ? { retryMessage } : {}),
      ...(nested?.length ? { children: nested } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function parseSubagentSnapshots(raw: unknown): ChatSubagentRecord[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: ChatSubagentRecord[] = []
  for (let i = 0; i < raw.length; i++) {
    const s = raw[i]
    if (!isRecord(s)) continue
    const id = asNonEmptyString(s.id) ?? asNonEmptyString(s.jobId) ?? `subagent-${i + 1}`
    const agent = asNonEmptyString(s.agent) ?? asNonEmptyString(s.label) ?? "subagent"
    const label = asNonEmptyString(s.label)
    const prog = isRecord(s.progress) ? s.progress : undefined
    const description =
      asNonEmptyString(s.description) ??
      asNonEmptyString(prog?.description) ??
      asNonEmptyString(s.assignment) ??
      asNonEmptyString(prog?.task)
    const currentTool = asNonEmptyString(prog?.currentTool)
    const currentToolArgs = asNonEmptyString(prog?.currentToolArgs)
    const lastIntent = asNonEmptyString(prog?.lastIntent)
    const recentTools = formatRecentTools(prog?.recentTools)
    const retryMessage = prog ? extractRetryMessage(prog) : undefined
    const errorText = asNonEmptyString(s.errorText)
    const model = asNonEmptyString(s.effectiveModel)
    const durationMs =
      typeof s.durationMs === "number"
        ? s.durationMs
        : typeof prog?.durationMs === "number"
          ? prog.durationMs
          : undefined
    const nested =
      prog && isRecord(prog.inflightTaskDetails)
        ? parseAgentProgressList(prog.inflightTaskDetails.progress, 1)
        : undefined
    out.push({
      id,
      agent,
      ...(label && label !== agent ? { label } : {}),
      status: normalizeSubagentStatus(s.status),
      ...(description ? { description } : {}),
      ...(currentTool ? { currentTool } : {}),
      ...(currentToolArgs ? { currentToolArgs } : {}),
      ...(lastIntent ? { lastIntent } : {}),
      ...(recentTools ? { recentTools } : {}),
      ...(typeof prog?.toolCount === "number" ? { toolCount: prog.toolCount } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(model ? { model } : {}),
      ...(retryMessage ? { retryMessage } : {}),
      ...(errorText ? { errorText } : {}),
      ...(nested?.length ? { children: nested } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function parseTaskResults(raw: unknown): ChatSubagentRecord[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: ChatSubagentRecord[] = []
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i]
    if (!isRecord(r)) continue
    const id = asNonEmptyString(r.id) ?? `task-${i + 1}`
    const agent = asNonEmptyString(r.agent) ?? "subagent"
    const description = asNonEmptyString(r.description) ?? asNonEmptyString(r.task)
    const errorText = asNonEmptyString(r.error)
    const status: ChatSubagentStatus =
      r.aborted === true
        ? "aborted"
        : typeof r.exitCode === "number" && r.exitCode !== 0
          ? "failed"
          : errorText
            ? "failed"
            : r.status
              ? normalizeSubagentStatus(r.status)
              : "completed"
    out.push({
      id,
      agent,
      status,
      ...(description ? { description } : {}),
      ...(typeof r.durationMs === "number" ? { durationMs: r.durationMs } : {}),
      ...(errorText ? { errorText } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function extractSubagentsFromInput(rawInput: unknown): ChatSubagentRecord[] | undefined {
  if (!isRecord(rawInput)) return undefined
  if (Array.isArray(rawInput.tasks) && rawInput.tasks.length > 0) {
    const defaultAgent = asNonEmptyString(rawInput.agent) ?? "subagent"
    const out: ChatSubagentRecord[] = []
    for (let i = 0; i < rawInput.tasks.length; i++) {
      const item = rawInput.tasks[i]
      if (!isRecord(item)) continue
      const id = asNonEmptyString(item.id) ?? `task-${i + 1}`
      const agent = asNonEmptyString(item.agent) ?? defaultAgent
      const description = asNonEmptyString(item.description) ?? asNonEmptyString(item.task)
      out.push({
        id,
        agent,
        status: "running",
        ...(description ? { description } : {}),
      })
    }
    return out.length > 0 ? out : undefined
  }
  const singleAgent = asNonEmptyString(rawInput.agent)
  const singleDesc = asNonEmptyString(rawInput.description) ?? asNonEmptyString(rawInput.task)
  if (singleAgent && singleDesc) {
    return [
      {
        id: asNonEmptyString(rawInput.id) ?? singleAgent,
        agent: singleAgent,
        status: "running",
        description: singleDesc,
      },
    ]
  }
  return undefined
}

function extractSubagentsFromOutput(rawOutput: unknown): ChatSubagentRecord[] | undefined {
  if (!isRecord(rawOutput)) return undefined
  const details = isRecord(rawOutput.details) ? rawOutput.details : rawOutput
  return (
    parseAgentProgressList(details.progress) ??
    parseSubagentSnapshots(details.subagents) ??
    parseTaskResults(details.results)
  )
}

/**
 * How long an empty prompt answer waits for skc to announce a retry. skc can
 * answer the failed attempt's prompt before it says it is retrying, and the
 * retry's reply would otherwise land after the turn already ended.
 */
export const EMPTY_TURN_GRACE_MS = 5_000
/** How soon after a turn's end skc says that it is retrying. */
export const RETRY_NOTICE_MS = 300

function isActivePromptConflict(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "")
  return /already has an active prompt/i.test(msg)
}

/** Pure reducer that folds ACP `tool_call` / `tool_call_update` frames into a turn's tool list. */
export function applyToolUpdate(
  list: ChatToolRecord[],
  update: Extract<AcpSessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>,
  now = Date.now(),
): ChatToolRecord[] {
  // A step is timed from when it is first seen until it first finishes.
  const ended = (status: ChatToolRecord["status"]) => status === "completed" || status === "failed"
  const stamp = (record: ChatToolRecord): ChatToolRecord => ({
    ...record,
    startedAt: record.startedAt ?? now,
    ...(record.endedAt === undefined && ended(record.status) ? { endedAt: now } : {}),
  })
  const output = extractToolText(update.content)
  const diffs = extractToolDiffs(update.content)
  const idx = list.findIndex((item) => item.id === update.toolCallId)

  if (update.sessionUpdate === "tool_call") {
    const title = update.title || update.name || "tool"
    const detail = title === "ask" ? askText(update.rawInput) || output : output
    const subagents = extractSubagentsFromInput(update.rawInput)
    const nextRecord: ChatToolRecord = {
      id: update.toolCallId,
      title,
      kind: (update.kind ?? "other") as AcpToolKind,
      status: update.status ?? "in_progress",
      ...(update.locations?.length ? { locations: update.locations } : {}),
      ...(diffs.length ? { diffs } : {}),
      ...(detail ? { output: detail } : {}),
      ...(subagents?.length ? { subagents } : {}),
    }
    if (idx >= 0) {
      const copy = [...list]
      copy[idx] = stamp({ ...copy[idx], ...nextRecord })
      return copy
    }
    return [...list, stamp(nextRecord)]
  }

  const subagents = extractSubagentsFromOutput(update.rawOutput)

  if (idx < 0) {
    return [
      ...list,
      stamp({
        id: update.toolCallId,
        title: update.title ?? "tool",
        kind: (update.kind ?? "other") as AcpToolKind,
        status: update.status ?? "in_progress",
        ...(update.locations?.length ? { locations: update.locations } : {}),
        ...(diffs.length ? { diffs } : {}),
        ...(output ? { output } : {}),
        ...(subagents?.length ? { subagents } : {}),
      }),
    ]
  }

  const prev = list[idx]
  const mergedLocations = mergeLocations(prev.locations, update.locations)
  const mergedDiffs = mergeDiffs(prev.diffs, diffs)
  const updated: ChatToolRecord = {
    ...prev,
    ...(update.title ? { title: update.title } : {}),
    ...(update.kind ? { kind: update.kind } : {}),
    ...(update.status ? { status: update.status } : {}),
    ...(mergedLocations?.length ? { locations: mergedLocations } : {}),
    ...(mergedDiffs?.length ? { diffs: mergedDiffs } : {}),
    ...(output ? { output } : {}),
    ...(subagents?.length ? { subagents } : {}),
  }
  const copy = [...list]
  copy[idx] = stamp(updated)
  return copy
}

type Args = {
  settings: Pick<Settings, "chatCwd" | "chatRecentCwds" | "chatAutoApprove" | "uiLocale">
  updateSettings: (patch: Partial<Settings>) => void
  /** Tell the agent it may end a reply with a schedule line. */
  scheduling?: boolean
  /** A reply's schedule line, already removed from the saved text. */
  onSchedule?: (conversationId: string, draft: unknown) => void
}

export function useCodingChat({ settings, updateSettings, scheduling = false, onSchedule }: Args) {
  const [list, setList] = useState<Conversation[]>(() => codingConversations.list())
  const [currentId, setCurrentId] = useState<string | null>(() => codingConversations.currentId())
  const {
    status: skcStatus,
    installing,
    installStage,
    installLine,
    installError,
    recheck: recheckSkc,
    install: installSkcNow,
  } = useSkcStatus()

  const [sessionId, setSessionId] = useState<string | null>(null)
  const [connecting, setConnecting] = useState(false)
  const [configOptions, setConfigOptions] = useState<AcpConfigOption[]>([])
  const [availableCommands, setAvailableCommands] = useState<AcpAvailableCommand[]>([])
  const [usage, setUsage] = useState<AgentUsage | null>(null)
  const [phase, setPhase] = useState<string>("idle")

  // Turns in progress, by conversation. The one on screen streams; the others only report their tools.
  const [views, setViews] = useState<Record<string, TurnView>>({})
  // Why a conversation's last turn failed; it waits there until the user comes back to it.
  const [turnErrors, setTurnErrors] = useState<Record<string, string>>({})
  const [unread, setUnread] = useState<string[]>([])
  const [plan, setPlan] = useState<AcpPlanEntry[]>([])
  const [permissions, setPermissions] = useState<AcpPermissionRequestEvent[]>([])
  const [panelError, setPanelError] = useState<string | null>(null)

  const sessionIdRef = useRef<string | null>(null)
  const sessionCwdRef = useRef<string | null>(null)
  const sessionConvIdRef = useRef<string | null>(null)
  const openingRef = useRef(new Map<string, Promise<{ sessionId: string; configOptions?: AcpConfigOption[] }>>())
  const sessionInfoRef = useRef(new Map<string, SessionInfo>())
  const currentIdRef = useRef<string | null>(currentId)
  /** Turns in progress, by session id. */
  const turnsRef = useRef(new Map<string, Turn>())
  // Schedule lines from conversations that are not on screen, asked about when the user returns.
  const heldSchedulesRef = useRef(new Map<string, unknown>())
  const autoApproveRef = useRef(settings.chatAutoApprove)
  const onScheduleRef = useRef(onSchedule)
  const schedulingRef = useRef(scheduling)
  useEffect(() => {
    onScheduleRef.current = onSchedule
    schedulingRef.current = scheduling
  })
  const attachSeqRef = useRef(0)
  // Resolved when the ACP bridge drops; a provider login waits on this before re-attaching.
  const disconnectWaitersRef = useRef<Array<() => void>>([])
  const [attachEpoch, setAttachEpoch] = useState(0)

  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])

  useEffect(() => {
    currentIdRef.current = currentId
  }, [currentId])

  useEffect(() => {
    autoApproveRef.current = settings.chatAutoApprove
  }, [settings.chatAutoApprove])

  /** Put a conversation on screen. The ref moves at once: a turn may end before React renders. */
  const goTo = useCallback((id: string | null) => {
    currentIdRef.current = id
    setCurrentId(id)
    if (id) setUnread((prev) => (prev.includes(id) ? prev.filter((u) => u !== id) : prev))
  }, [])

  const refresh = useCallback(() => {
    setList(codingConversations.list())
    goTo(codingConversations.currentId())
  }, [goTo])

  // Cross-window sync for stored coding conversations.
  useEffect(() => {
    function onStorage(e: StorageEvent) {
      if (
        e.key === `sayknow:${codingConversations.listKey}` ||
        e.key === `sayknow:${codingConversations.currentKey}`
      ) {
        refresh()
      }
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [refresh])

  // Scheduled results are stored for reading only; they are never sent into the ACP session.
  useEffect(() => onChatChanged("coding", refresh), [refresh])

  const engineState: SkcEngineState =
    skcStatus === null ? "checking" : skcStatus.installed ? "ready" : "missing"

  const current: Conversation | null = useMemo(
    () => (currentId ? list.find((c) => c.id === currentId) ?? null : null),
    [currentId, list],
  )
  const messages: ChatMsg[] = current?.messages ?? []
  const cwd = current?.cwd || settings.chatCwd || skcStatus?.defaultCwd || ""

  const setError = useCallback((message: string | null) => {
    setPanelError(message)
    const id = currentIdRef.current
    if (message === null && id) setTurnErrors((prev) => omit(prev, id))
  }, [])

  const publish = useCallback((turn: Turn) => {
    const { text, thinking, tools } = turn
    setViews((prev) => ({ ...prev, [turn.convId]: { text, thinking, tools } }))
  }, [])

  const endTurn = useCallback((turn: Turn) => {
    turn.idle()
    if (turnsRef.current.get(turn.sessionId) === turn) turnsRef.current.delete(turn.sessionId)
    setViews((prev) => omit(prev, turn.convId))
    setPermissions((prev) => prev.filter((p) => p.sessionId !== turn.sessionId))
  }, [])

  const patchSessionInfo = useCallback((sid: string, patch: SessionInfo) => {
    const infos = sessionInfoRef.current
    infos.set(sid, { ...infos.get(sid), ...patch })
    if (infos.size <= SESSION_INFO_LIMIT) return
    for (const key of infos.keys()) {
      if (key === sid || key === sessionIdRef.current || turnsRef.current.has(key)) continue
      infos.delete(key)
      return
    }
  }, [])

  /** Ask about a schedule line now, or when its conversation is next on screen. */
  const offerSchedule = useCallback((convId: string, directive: unknown) => {
    if (currentIdRef.current === convId) onScheduleRef.current?.(convId, directive)
    else heldSchedulesRef.current.set(convId, directive)
  }, [])
  useEffect(() => {
    if (!currentId || !heldSchedulesRef.current.has(currentId)) return
    const directive = heldSchedulesRef.current.get(currentId)
    heldSchedulesRef.current.delete(currentId)
    // After this commit's effects, so the panel's handler already targets this conversation.
    queueMicrotask(() => onScheduleRef.current?.(currentId, directive))
  }, [currentId])

  // Subscribe to ACP session updates, permission requests, and disconnects.
  useEffect(() => {
    let disposed = false
    let cleanup: (() => void) | undefined
    void listenSkcEvents({
      onSessionUpdate: (event) => {
        if (disposed || backgroundSkcSessions.has(event.sessionId)) return
        const u = event.update
        const sid = event.sessionId
        const turn = turnsRef.current.get(sid)
        const shown = sid === sessionIdRef.current
        switch (u.sessionUpdate) {
          case "agent_message_chunk":
            if (turn && u.content.type === "text" && u.content.text) {
              turn.text += u.content.text
              if (turn.rerun === "announced") turn.rerun = "started"
              if (shown) publish(turn)
              // Ask for approval the moment the line is complete, not when the turn winds down.
              if (schedulingRef.current && !turn.scheduleFired) {
                const directive = completedScheduleDirective(turn.text)
                if (directive !== undefined) {
                  turn.scheduleFired = true
                  offerSchedule(turn.convId, directive)
                }
              }
            }
            break
          case "agent_thought_chunk":
            if (turn && u.content.type === "text" && u.content.text) {
              turn.thinking += u.content.text
              if (shown) publish(turn)
            }
            break
          case "tool_call":
          case "tool_call_update":
            if (turn) {
              turn.tools = applyToolUpdate(turn.tools, u)
              // Off screen too: a question the agent asks has to reach the lists.
              publish(turn)
            }
            break
          case "plan":
            if (turn) turn.plan = u.entries
            if (shown) setPlan(u.entries)
            break
          case "available_commands_update":
            patchSessionInfo(sid, { availableCommands: u.availableCommands })
            if (shown) setAvailableCommands(u.availableCommands)
            break
          case "config_option_update":
            patchSessionInfo(sid, { configOptions: u.configOptions })
            if (shown) setConfigOptions(u.configOptions)
            break
          case "current_mode_update": {
            const configOptions = sessionInfoRef.current.get(sid)?.configOptions?.map((opt) =>
              opt.id === "mode" ? { ...opt, currentValue: u.currentModeId } : opt,
            )
            if (!configOptions) break
            patchSessionInfo(sid, { configOptions })
            if (shown) setConfigOptions(configOptions)
            break
          }
          case "usage_update": {
            const usage = { used: u.used, size: u.size }
            patchSessionInfo(sid, { usage })
            if (shown) setUsage(usage)
            break
          }
          case "session_info_update": {
            const metaPhase = u._meta?.skcPhase
            if (typeof metaPhase === "string") {
              patchSessionInfo(sid, { phase: metaPhase })
              if (shown) setPhase(metaPhase)
            }
            if (typeof u._meta?.skcRunning === "boolean") {
              patchSessionInfo(sid, { running: u._meta.skcRunning })
              if (turn && u._meta.skcRunning) {
                turn.sawRunning = true
                // Every attempt starts with "working"; compaction also reports running, but may lead nowhere.
                if (metaPhase === "working") turn.gaveUp = false
                // Before its answer, "none" is only the prompt's own first attempt.
                if (metaPhase !== "retrying" && (turn.rerun !== "none" || turn.attached)) turn.rerun = "started"
              }
            }
            if (turn && metaPhase === "retrying") {
              const reason = u._meta?.skcRetryErrorMessage
              turn.retry = typeof reason === "string" ? reason : ""
              turn.rerun = "announced"
            }
            if (turn && metaPhase === "retry_failed") {
              // skc gave up. A retry cancelled while it waited sends no idle of its own.
              turn.rerun = "none"
              turn.gaveUp = true
              if (turn.attached) turn.idle()
            }
            if (turn && metaPhase === "idle" && u._meta?.skcRunning === false && u._meta.running === false) {
              turn.idleSeen = true
              const trailing = turn.rerun === "announced"
              if (!trailing) turn.rerun = hasOutput(turn) ? "ended" : "none"
              // Session bootstrap also emits idle, before a new turn has produced anything.
              // While waiting for a retry, only an idle after new work counts.
              if (
                !trailing &&
                (hasOutput(turn) ||
                  (turn.attached && (!turn.awaitingRetry || turn.retry !== null || turn.sawRunning)))
              ) turn.idle()
            }
            const convId = turn?.convId ?? (shown ? currentIdRef.current : null)
            if (u.title && convId) {
              const conv = codingConversations.get(convId)
              if (conv && !conv.title) {
                codingConversations.updateMeta(conv.id, { title: u.title })
                refresh()
              }
            }
            break
          }
          default:
            break
        }
      },
      onPermissionRequest: (req) => {
        if (disposed) return
        if (backgroundSkcSessions.has(req.sessionId)) return
        if (
          sessionIdRef.current &&
          req.sessionId !== sessionIdRef.current &&
          !turnsRef.current.has(req.sessionId)
        ) return
        if (autoApproveRef.current) {
          const allow =
            req.options.find((o) => o.kind === "allow_once") ??
            req.options.find((o) => o.kind === "allow_always")
          if (allow) {
            void skcRespondPermission(req.requestId, {
              outcome: "selected",
              optionId: allow.optionId,
            }).catch(() => {})
            return
          }
        }
        setPermissions((prev) =>
          prev.some((p) => p.requestId === req.requestId) ? prev : [...prev, req],
        )
      },
      onDisconnected: () => {
        if (disposed) return
        sessionIdRef.current = null
        sessionCwdRef.current = null
        sessionConvIdRef.current = null
        openingRef.current.clear()
        sessionInfoRef.current.clear()
        setSessionId(null)
        setPermissions([])
        setPhase("idle")
        // One bridge carries every session, so all of their turns end here.
        for (const turn of turnsRef.current.values()) {
          turn.lost = true
          turn.idle()
        }
        for (const resolve of disconnectWaitersRef.current.splice(0)) resolve()
      },
    }).then((un) => {
      if (disposed) un()
      else cleanup = un
    })
    return () => {
      disposed = true
      cleanup?.()
    }
  }, [offerSchedule, patchSessionInfo, publish, refresh])

  /** Resume or create a session without touching the screen. Concurrent callers share one attempt. */
  const openSession = useCallback((targetCwd: string, existingSessionId?: string, convId?: string) => {
    const key = `${convId ?? ""}|${targetCwd}|${existingSessionId ?? ""}`
    const opening = openingRef.current.get(key)
    if (opening) return opening
    const run = (async () => {
      if (existingSessionId) {
        // Its turn is still running here, so the bridge already holds it.
        if (turnsRef.current.has(existingSessionId)) return { sessionId: existingSessionId }
        try {
          const resumed = await skcSessionResume(existingSessionId, targetCwd)
          return { sessionId: existingSessionId, configOptions: resumed.configOptions }
        } catch {
          // Session was pruned or belongs to an older broker state — create fresh below.
        }
      }
      const created = await skcSessionNew(targetCwd)
      if (convId) codingConversations.updateMeta(convId, { sessionId: created.sessionId, cwd: targetCwd })
      return created
    })().finally(() => {
      if (openingRef.current.get(key) === run) openingRef.current.delete(key)
    })
    openingRef.current.set(key, run)
    return run
  }, [])

  /**
   * Open a session and put it on screen, unless the user has moved on by then. Its id is returned
   * either way, so a message sent just before switching still goes out.
   */
  const attachSession = useCallback(
    async (targetCwd: string, existingSessionId?: string, convIdToBind?: string) => {
      if (!targetCwd) return null
      const seq = ++attachSeqRef.current
      setConnecting(true)
      setPanelError(null)
      try {
        const { sessionId: sid, configOptions: options } = await openSession(
          targetCwd,
          existingSessionId,
          convIdToBind,
        )
        // Deleted while its session was opening: nothing would ever close it.
        if (convIdToBind && !codingConversations.get(convIdToBind)) {
          void skcSessionClose(sid).catch(() => {})
          return null
        }
        if (options?.length) patchSessionInfo(sid, { configOptions: options })
        if (attachSeqRef.current === seq) {
          const info = sessionInfoRef.current.get(sid)
          const turn = turnsRef.current.get(sid)
          sessionIdRef.current = sid
          sessionCwdRef.current = targetCwd
          sessionConvIdRef.current = convIdToBind ?? null
          setSessionId(sid)
          setConfigOptions(info?.configOptions ?? [])
          if (info?.availableCommands) setAvailableCommands(info.availableCommands)
          setPhase(info?.phase ?? "idle")
          setUsage(info?.usage ?? null)
          setPlan(turn?.plan ?? [])
          if (turn) publish(turn)
        }
        if (convIdToBind && sid !== existingSessionId) refresh()
        return sid
      } catch (e) {
        if (attachSeqRef.current === seq) setPanelError(e instanceof Error ? e.message : String(e))
        return null
      } finally {
        if (attachSeqRef.current === seq) setConnecting(false)
      }
    },
    [openSession, patchSessionInfo, publish, refresh],
  )

  /** Leave the session on screen. Its turn, if any, keeps running. */
  const detachSession = useCallback(() => {
    attachSeqRef.current++
    sessionIdRef.current = null
    sessionCwdRef.current = null
    sessionConvIdRef.current = null
    setSessionId(null)
    setConnecting(false)
    setPlan([])
    setPanelError(null)
  }, [])

  // Auto-attach when skc becomes ready and the active conversation/workspace needs a session.
  // `attachEpoch` re-runs it after a provider login restarted the bridge.
  useEffect(() => {
    if (engineState !== "ready" || !cwd) return
    const convId = current?.id ?? null
    const sameSession =
      !!sessionIdRef.current &&
      sessionCwdRef.current === cwd &&
      (current?.sessionId
        ? sessionIdRef.current === current.sessionId
        : sessionConvIdRef.current === convId)
    if (sameSession) return
    void attachSession(cwd, current?.sessionId, current?.id)
  }, [engineState, cwd, current?.id, current?.sessionId, attachSession, attachEpoch])

  /**
   * A provider login restarts skc so the new credential is loaded. Wait for the
   * old bridge's disconnect (it may already have arrived), then re-attach so the
   * session's model options come from the fresh process.
   */
  const reconnectAfterLogin = useCallback(async (restarted: boolean) => {
    if (restarted && sessionIdRef.current) {
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 3000)
        disconnectWaitersRef.current.push(() => {
          window.clearTimeout(timer)
          resolve()
        })
      })
    }
    setAttachEpoch((n) => n + 1)
  }, [])

  // Re-attach the coding session when credentials change from Settings too.
  useEffect(() => {
    let active = true
    let unlisten: (() => void) | undefined
    void listenSkcAuthChanged((event) => {
      if (!active || !event.restarted) return
      void reconnectAfterLogin(true)
    }).then((un) => {
      if (!active) un()
      else unlisten = un
    })
    return () => {
      active = false
      unlisten?.()
    }
  }, [reconnectAfterLogin])

  const recordRecentWorkspace = useCallback(
    (dir: string) => {
      const nextRecent = [
        dir,
        ...settings.chatRecentCwds.filter((p) => p !== dir),
      ].slice(0, CHAT_RECENT_CWDS_MAX)
      updateSettings({ chatCwd: dir, chatRecentCwds: nextRecent })
    },
    [settings.chatRecentCwds, updateSettings],
  )

  const switchTo = useCallback(
    (id: string) => {
      const target = codingConversations.get(id)
      const targetCwd = target?.cwd || settings.chatCwd || skcStatus?.defaultCwd || ""
      detachSession()
      codingConversations.setCurrent(id)
      goTo(id)
      if (engineState === "ready" && targetCwd) {
        void attachSession(targetCwd, target?.sessionId, id)
      }
    },
    [attachSession, detachSession, engineState, goTo, settings.chatCwd, skcStatus?.defaultCwd],
  )

  /** Switch projects: back to the project's latest conversation, or into a first one. */
  const selectWorkspace = useCallback(
    async (dir: string) => {
      const trimmed = dir.trim()
      if (!trimmed) return
      const latest = codingConversations.list().find((c) => c.cwd === trimmed)
      if (latest) {
        recordRecentWorkspace(trimmed)
        if (latest.id !== currentIdRef.current) switchTo(latest.id)
        return
      }
      const existing = currentIdRef.current ? codingConversations.get(currentIdRef.current) : null
      const reuseEmpty = !!existing && existing.messages.length === 0

      const createdSid = await attachSession(
        trimmed,
        undefined,
        reuseEmpty ? existing.id : undefined,
      )
      // Failed, or the user went elsewhere while it connected.
      if (!createdSid || sessionIdRef.current !== createdSid) return
      recordRecentWorkspace(trimmed)
      if (reuseEmpty) return
      const fresh = codingConversations.create({ cwd: trimmed, sessionId: createdSid })
      sessionConvIdRef.current = fresh.id
      refresh()
    },
    [attachSession, recordRecentWorkspace, refresh, switchTo],
  )

  const pickWorkspace = useCallback(async () => {
    const picked = await pickFolder(cwd || undefined)
    if (picked) {
      await selectWorkspace(picked)
    }
  }, [cwd, selectWorkspace])

  const setConfigOption = useCallback(
    async (configId: string, value: string) => {
      const sid = sessionIdRef.current
      if (!sid) return
      try {
        const res = await skcSessionSetConfig(sid, configId, value)
        if (!res?.configOptions) return
        patchSessionInfo(sid, { configOptions: res.configOptions })
        if (sessionIdRef.current === sid) setConfigOptions(res.configOptions)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      }
    },
    [patchSessionInfo, setError],
  )

  const respondPermission = useCallback(
    async (requestId: string, optionId: string | null) => {
      setPermissions((prev) => prev.filter((p) => p.requestId !== requestId))
      try {
        await skcRespondPermission(
          requestId,
          optionId === null
            ? { outcome: "cancelled" }
            : { outcome: "selected", optionId },
        )
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      }
    },
    [setError],
  )

  const modelOption = useMemo(
    () => configOptions.find((o) => o.id === "model") ?? null,
    [configOptions],
  )
  useEffect(() => {
    recordCodingModel(modelOption?.currentValue)
  }, [modelOption?.currentValue])
  const modeOption = useMemo(
    () => configOptions.find((o) => o.id === "mode") ?? null,
    [configOptions],
  )
  const thinkingOption = useMemo(
    () => configOptions.find((o) => o.id === "thinking") ?? null,
    [configOptions],
  )

  const send = useCallback(
    async (text: string, images: ChatImage[] = [], files: ChatFile[] = []) => {
      const trimmed = text.trim()
      if (!trimmed && images.length === 0 && files.length === 0) return
      if (engineState !== "ready") return
      if (sessionIdRef.current && turnsRef.current.has(sessionIdRef.current)) return "unsent"

      const targetCwd = cwd || skcStatus?.defaultCwd || ""
      if (!targetCwd) {
        setError("No workspace folder is configured.")
        return
      }

      // Interactive priority starts before any async setup and is released on every outcome.
      const endInteractive = beginInteractive()
      try {
        let conv = currentIdRef.current ? codingConversations.get(currentIdRef.current) : null
        if (!conv) {
          conv = codingConversations.create({
            cwd: targetCwd,
            sessionId: sessionIdRef.current ?? undefined,
          })
          refresh()
        } else if (!conv.cwd) {
          codingConversations.updateMeta(conv.id, { cwd: targetCwd })
        }

        // Another window can change the conversation on screen before its session follows.
        const ownsSession = conv.sessionId
          ? conv.sessionId === sessionIdRef.current
          : sessionConvIdRef.current === null || sessionConvIdRef.current === conv.id
        let activeSid = ownsSession && sessionCwdRef.current === targetCwd ? sessionIdRef.current : null
        if (!activeSid) {
          activeSid = await attachSession(targetCwd, conv.sessionId, conv.id)
        } else {
          sessionConvIdRef.current = conv.id
          if (conv.sessionId !== activeSid) {
            codingConversations.updateMeta(conv.id, { sessionId: activeSid, cwd: targetCwd })
          }
        }
        // Deleted while its session was opening.
        if (!codingConversations.get(conv.id)) return "unsent"
        if (!activeSid) {
          // On screen the connection error already says why.
          if (currentIdRef.current !== conv.id) {
            const unsentError = translate(resolveLocale(settings.uiLocale), "chat.unsent")
            const failedId = conv.id
            setTurnErrors((prev) => ({ ...prev, [failedId]: unsentError }))
            setUnread((prev) => (prev.includes(failedId) ? prev : [...prev, failedId]))
          }
          return "unsent"
        }
        // Sent twice while the session was opening: the first one has it now.
        if (turnsRef.current.has(activeSid)) return "unsent"

        const userMsg = codingConversations.appendMessage(conv.id, {
          role: "user",
          content: trimmed,
          ...(images.length ? { images } : {}),
          ...(files.length ? { files } : {}),
        })
        refresh()

        const blocks = buildAcpPromptBlocks(trimmed, images, files)
        // ACP sessions have no per-turn system prompt; the app's note rides ahead of the user's text.
        if (scheduling) {
          const note = scheduleInstructions("coding", Date.now())
          blocks.unshift({ type: "text", text: `[SayKnow app note, not from the user]\n${note}` })
        }

        const convId = conv.id
        const turnModel = modelOption?.currentValue || "skc"
        // Normally one pass. When the session is still busy with an earlier
        // prompt (e.g. one started before a webview reload), the first pass
        // only collects that prompt's output and the next one sends this message.
        for (;;) {
          if (currentIdRef.current === convId) setPanelError(null)
          setTurnErrors((prev) => omit(prev, convId))

          let conflicted = false
          let idle!: () => void
          const idleFrame = new Promise<void>((resolve) => { idle = resolve })
          const turn: Turn = {
            sessionId: activeSid,
            convId,
            idle,
            done: idleFrame,
            text: "",
            thinking: "",
            tools: [],
            plan: [],
            scheduleFired: false,
            awaitingRetry: false,
            sawRunning: false,
            attached: false,
            stopRequested: false,
            lost: false,
            retry: null,
            gaveUp: false,
            idleSeen: false,
            rerun: "none",
            superseded: false,
          }
          turnsRef.current.set(activeSid, turn)
          publish(turn)
          let failed = false
          try {
            turn.done = Promise.race([
              idleFrame,
              skcPrompt(activeSid, blocks).then(
                async () => {
                  // skc answers the prompt when a model call fails, then retries it in the
                  // same session; wait for the retry's answer instead of ending with nothing.
                  if (hasOutput(turn) || turn.stopRequested || turn.superseded) return
                  turn.awaitingRetry = true
                  turn.sawRunning = false
                  turn.attached = true
                  if (turn.retry === null) {
                    // The retry may not be announced yet. Stop and idle still end the wait.
                    let timer: ReturnType<typeof setTimeout> | undefined
                    const quiet = await Promise.race([
                      idleFrame.then(() => false),
                      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), EMPTY_TURN_GRACE_MS) }),
                    ])
                    clearTimeout(timer)
                    // A retry that starts without announcing itself still reports the session running.
                    if (
                      quiet &&
                      turn.retry === null &&
                      !hasOutput(turn) &&
                      !sessionInfoRef.current.get(turn.sessionId)?.running
                    ) return
                    if (!quiet) return
                    // Its running report came before this wait began; the next idle ends it.
                    turn.sawRunning = true
                  } else if (turn.rerun === "none") return // The announced retry is over already.
                  return idleFrame
                },
                (e) => {
                  // Stay attached to the in-flight prompt until it emits idle or the user clicks Stop.
                  if (isActivePromptConflict(e)) {
                    conflicted = true
                    turn.attached = true
                    // The earlier prompt may have ended just before this refusal arrived.
                    return turn.idleSeen ? undefined : idleFrame
                  }
                  throw e
                },
              ),
            ])
            await turn.done
            // A model call that fails mid-answer ends the turn like any other, and skc announces
            // its retry right after. Keep collecting then, or the rest of the answer is lost.
            while (
              !conflicted &&
              !turn.superseded &&
              !turn.stopRequested &&
              !turn.lost &&
              turnsRef.current.get(activeSid) === turn &&
              (hasOutput(turn) || turn.retry !== null)
            ) {
              turn.attached = true
              turn.done = new Promise<void>((resolve) => { turn.idle = resolve })
              if (!reruns(turn)) {
                await new Promise((resolve) => setTimeout(resolve, RETRY_NOTICE_MS))
                if (!reruns(turn)) break
              }
              await turn.done
            }
          } catch (e) {
            failed = true
            if (turnsRef.current.get(activeSid) === turn && !turn.stopRequested) {
              const message = e instanceof Error ? e.message : String(e)
              setTurnErrors((prev) => ({ ...prev, [convId]: message }))
            }
          }
          // Its conversation was deleted.
          if (turnsRef.current.get(activeSid) !== turn) return
          // Deleted in another window, which knows nothing of this turn.
          if (!codingConversations.get(convId)) {
            endTurn(turn)
            return
          }
          // This message still waits: it was never sent, so a stop or a lost session leaves it unsent.
          const unsent = conflicted && (turn.stopRequested || turn.lost)
          // Only part of an answer: the bridge dropped, or skc gave up retrying it.
          const cutOff = turn.lost || turn.gaveUp
          // Stopping a turn or answering its question is not news to the person who did it.
          const endedByUser = turn.stopRequested || (turn.superseded && !cutOff && !failed)
          try {
            const reply = scheduling
              ? takeScheduleDirective(turn.text.trim())
              : { text: turn.text.trim(), directive: undefined }
            const finalText = reply.text
            const finalThinking = turn.thinking.trim()
            const finalTools = turn.tools
            const finalPlan = turn.plan
            if (finalText || finalThinking || finalTools.length > 0) {
              const saved = codingConversations.appendMessage(convId, {
                role: "assistant",
                content: finalText,
                model: turnModel,
                ...(finalThinking ? { thinking: finalThinking } : {}),
                ...(finalTools.length ? { tools: finalTools } : {}),
                ...(finalPlan.length ? { plan: finalPlan } : {}),
              })
              if (!cutOff && !failed && !endedByUser) {
                notifyStored("coding", convId, saved.id, resolveLocale(settings.uiLocale))
              }
              if (cutOff && !turn.stopRequested) {
                const message = (turn.gaveUp && turn.retry) || translate(resolveLocale(settings.uiLocale), "chat.cutOff")
                setTurnErrors((prev) => ({ [convId]: message, ...prev }))
              }
            } else if (!turn.stopRequested && !conflicted) {
              // Never end a turn silently: the user would see their message with no answer.
              const message = (turn.gaveUp && turn.retry) || translate(resolveLocale(settings.uiLocale), "chat.noReply")
              setTurnErrors((prev) => ({ [convId]: message, ...prev }))
            }
            if (conflicted) {
              // The earlier prompt's answer belongs before this message, which is sent next or dropped.
              const messages = codingConversations.get(convId)?.messages ?? []
              const rest = messages.filter((m) => m.id !== userMsg.id)
              codingConversations.setMessages(convId, unsent ? rest : [...rest, userMsg])
            }
            refresh()
            if (reply.directive !== undefined && !turn.scheduleFired) {
              offerSchedule(convId, reply.directive)
            }
          } finally {
            endTurn(turn)
          }
          if ((unsent || (!conflicted && !endedByUser)) && currentIdRef.current !== convId) {
            setUnread((prev) => (prev.includes(convId) ? prev : [...prev, convId]))
          }
          if (unsent) {
            const message = translate(resolveLocale(settings.uiLocale), "chat.unsent")
            setTurnErrors((prev) => ({ ...prev, [convId]: message }))
            return "unsent"
          }
          if (!conflicted) return
        }
      } finally {
        endInteractive()
      }
    },
    [
      attachSession,
      cwd,
      endTurn,
      engineState,
      modelOption?.currentValue,
      offerSchedule,
      publish,
      refresh,
      scheduling,
      setError,
      settings.uiLocale,
      skcStatus?.defaultCwd,
    ],
  )

  const stop = useCallback(() => {
    const sid = sessionIdRef.current
    if (!sid) return
    const turn = turnsRef.current.get(sid)
    if (turn) turn.stopRequested = true
    setPermissions((prev) => prev.filter((p) => p.sessionId !== sid))
    void skcCancel(sid)
      .catch(() => {})
      .finally(() => {
        if (turn?.attached) turn.idle()
      })
  }, [])

  const view = currentId ? views[currentId] : undefined
  const sending = !!view
  const streamingTools = view?.tools ?? NO_TOOLS
  const pendingPermissions = useMemo(
    () => permissions.filter((p) => p.sessionId === sessionId),
    [permissions, sessionId],
  )

  const activity = useMemo(() => {
    const map: Record<string, ConversationActivity> = {}
    for (const id of unread) map[id] = turnErrors[id] ? "failed" : "done"
    for (const [id, v] of Object.entries(views)) map[id] = pendingQuestion(v.tools) ? "waiting" : "running"
    for (const conv of list) {
      if (permissions.some((p) => p.sessionId === conv.sessionId)) map[conv.id] = "waiting"
    }
    return map
  }, [list, permissions, turnErrors, unread, views])

  /** The most pressing activity in each project. */
  const workspaceActivity = useMemo(() => {
    const map: Record<string, ConversationActivity> = {}
    for (const conv of list) {
      const next = activity[conv.id]
      if (!next || !conv.cwd) continue
      const seen = map[conv.cwd]
      if (!seen || ACTIVITY_ORDER.indexOf(next) < ACTIVITY_ORDER.indexOf(seen)) map[conv.cwd] = next
    }
    return map
  }, [activity, list])

  // Every project with a conversation stays reachable, not only the recently picked folders.
  const recentCwds = useMemo(
    () => [...new Set([...settings.chatRecentCwds, ...list.flatMap((c) => (c.cwd ? [c.cwd] : []))])],
    [list, settings.chatRecentCwds],
  )

  // ACP allows only one prompt per session. Never interrupt a build or a permission request.
  const question = sending && !pendingPermissions.length ? pendingQuestion(streamingTools) : null
  async function endQuestion() {
    const sid = sessionIdRef.current
    const turn = sid ? turnsRef.current.get(sid) : undefined
    if (!turn || !sid || !question || pendingQuestion(turn.tools)?.id !== question.id) return false
    try {
      turn.superseded = true
      await skcCancel(sid)
      await turn.done
      return sessionIdRef.current === sid && !turnsRef.current.has(sid)
    } catch (e) {
      turn.superseded = false
      if (sessionIdRef.current === sid) setError(e instanceof Error ? e.message : String(e))
      return false
    }
  }

  const newConversation = useCallback(() => {
    detachSession()
    // The project on screen, which need not be the folder picked last.
    const conv = codingConversations.create(cwd ? { cwd } : undefined)
    refresh()
    if (engineState === "ready" && cwd) {
      void attachSession(cwd, undefined, conv.id)
    }
  }, [attachSession, cwd, detachSession, engineState, refresh])

  /** Explicit delete: cancel the conversation's schedules first; keep it if that fails. */
  const deleteConversation = useCallback(
    async (id: string) => {
      try {
        await cancelSchedulesForConversation("coding", id)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
        return false
      }
      const victim = codingConversations.get(id)
      if (victim?.sessionId) {
        const turn = turnsRef.current.get(victim.sessionId)
        if (turn) {
          void skcCancel(victim.sessionId).catch(() => {})
          endTurn(turn)
        }
        // Work that outlived a reload can ask for approval without a turn here.
        const sid = victim.sessionId
        setPermissions((prev) => prev.filter((p) => p.sessionId !== sid))
        if (victim.sessionId === sessionIdRef.current) detachSession()
        void skcSessionClose(victim.sessionId).catch(() => {})
      }
      heldSchedulesRef.current.delete(id)
      setUnread((prev) => prev.filter((u) => u !== id))
      setTurnErrors((prev) => omit(prev, id))
      codingConversations.delete(id)
      refresh()
      return true
    },
    [detachSession, endTurn, refresh, setError],
  )

  const rename = useCallback(
    (id: string, title: string) => {
      codingConversations.rename(id, title)
      refresh()
    },
    [refresh],
  )

  return {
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
    /** Any conversation is being answered, on screen or not. */
    busy: Object.keys(views).length > 0,
    /** Any conversation waits for the user's approval. */
    awaitingApproval: permissions.length > 0,
    pickWorkspace,
    selectWorkspace,
    sessionId,
    connecting,
    configOptions,
    modelOption,
    modeOption,
    thinkingOption,
    setConfigOption,
    reconnectAfterLogin,
    availableCommands,
    usage,
    phase,
    autoApprove: settings.chatAutoApprove,
    setAutoApprove: (enabled: boolean) => updateSettings({ chatAutoApprove: enabled }),
    sending,
    question,
    endQuestion,
    streamingText: view?.text ?? "",
    streamingThinking: view?.thinking ?? "",
    streamingTools,
    plan,
    pendingPermissions,
    respondPermission,
    error: panelError ?? (currentId ? turnErrors[currentId] : undefined) ?? null,
    setError,
    send,
    stop,
    newConversation,
    switchTo,
    deleteConversation,
    rename,
  }
}
