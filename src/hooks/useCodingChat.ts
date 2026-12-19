import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  codingConversations,
  type ChatMsg,
  type ChatToolDiff,
  type ChatToolRecord,
  type Conversation,
} from "@/lib/chat-history"
import { buildAcpPromptBlocks, type ChatFile } from "@/lib/chat-file"
import type { ChatImage } from "@/lib/chat-image"
import { CHAT_RECENT_CWDS_MAX, type Settings } from "@/hooks/useSettings"
import { useSkcStatus } from "@/hooks/useSkcStatus"
import {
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

type BootstrapCacheEntry = {
  availableCommands?: AcpAvailableCommand[]
  phase?: string
  configOptions?: AcpConfigOption[]
  usage?: AgentUsage
}

const BOOTSTRAP_CACHE_LIMIT = 8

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

/** Pure reducer that folds ACP `tool_call` / `tool_call_update` frames into a turn's tool list. */
export function applyToolUpdate(
  list: ChatToolRecord[],
  update: Extract<AcpSessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>,
): ChatToolRecord[] {
  const output = extractToolText(update.content)
  const diffs = extractToolDiffs(update.content)
  const idx = list.findIndex((item) => item.id === update.toolCallId)

  if (update.sessionUpdate === "tool_call") {
    const nextRecord: ChatToolRecord = {
      id: update.toolCallId,
      title: update.title || update.name || "tool",
      kind: (update.kind ?? "other") as AcpToolKind,
      status: update.status ?? "in_progress",
      ...(update.locations?.length ? { locations: update.locations } : {}),
      ...(diffs.length ? { diffs } : {}),
      ...(output ? { output } : {}),
    }
    if (idx >= 0) {
      const copy = [...list]
      copy[idx] = { ...copy[idx], ...nextRecord }
      return copy
    }
    return [...list, nextRecord]
  }

  if (idx < 0) {
    return [
      ...list,
      {
        id: update.toolCallId,
        title: update.title ?? "tool",
        kind: (update.kind ?? "other") as AcpToolKind,
        status: update.status ?? "in_progress",
        ...(update.locations?.length ? { locations: update.locations } : {}),
        ...(diffs.length ? { diffs } : {}),
        ...(output ? { output } : {}),
      },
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
  }
  const copy = [...list]
  copy[idx] = updated
  return copy
}

type Args = {
  settings: Pick<Settings, "chatCwd" | "chatRecentCwds" | "chatAutoApprove">
  updateSettings: (patch: Partial<Settings>) => void
}

export function useCodingChat({ settings, updateSettings }: Args) {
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

  const [sending, setSending] = useState(false)
  const [streamingText, setStreamingText] = useState("")
  const [streamingThinking, setStreamingThinking] = useState("")
  const [streamingTools, setStreamingTools] = useState<ChatToolRecord[]>([])
  const [plan, setPlan] = useState<AcpPlanEntry[]>([])
  const [pendingPermissions, setPendingPermissions] = useState<AcpPermissionRequestEvent[]>([])
  const [error, setError] = useState<string | null>(null)

  const sessionIdRef = useRef<string | null>(null)
  const sessionCwdRef = useRef<string | null>(null)
  const sessionConvIdRef = useRef<string | null>(null)
  const inflightAttachRef = useRef<{ key: string; promise: Promise<string | null> } | null>(null)
  const bootstrapCacheRef = useRef<Map<string, BootstrapCacheEntry>>(new Map())
  const currentIdRef = useRef<string | null>(currentId)
  const sendingRef = useRef(false)
  const autoApproveRef = useRef(settings.chatAutoApprove)
  const turnTextRef = useRef("")
  const turnThinkingRef = useRef("")
  const turnToolsRef = useRef<ChatToolRecord[]>([])
  const turnPlanRef = useRef<AcpPlanEntry[]>([])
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
    sendingRef.current = sending
  }, [sending])

  useEffect(() => {
    autoApproveRef.current = settings.chatAutoApprove
  }, [settings.chatAutoApprove])

  const refresh = useCallback(() => {
    setList(codingConversations.list())
    setCurrentId(codingConversations.currentId())
  }, [])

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

  const engineState: SkcEngineState =
    skcStatus === null ? "checking" : skcStatus.installed ? "ready" : "missing"

  const current: Conversation | null = useMemo(
    () => (currentId ? list.find((c) => c.id === currentId) ?? null : null),
    [currentId, list],
  )
  const messages: ChatMsg[] = current?.messages ?? []
  const cwd = current?.cwd || settings.chatCwd || skcStatus?.defaultCwd || ""

  const resetTurnBuffers = useCallback(() => {
    turnTextRef.current = ""
    turnThinkingRef.current = ""
    turnToolsRef.current = []
    turnPlanRef.current = []
    setStreamingText("")
    setStreamingThinking("")
    setStreamingTools([])
  }, [])

  // Subscribe to ACP session updates, permission requests, and disconnects.
  useEffect(() => {
    let disposed = false
    let cleanup: (() => void) | undefined
    void listenSkcEvents({
      onSessionUpdate: (event) => {
        if (disposed) return
        const u = event.update
        if (!sessionIdRef.current || event.sessionId !== sessionIdRef.current) {
          if (
            u.sessionUpdate === "available_commands_update" ||
            u.sessionUpdate === "session_info_update" ||
            u.sessionUpdate === "config_option_update" ||
            u.sessionUpdate === "usage_update"
          ) {
            const cache = bootstrapCacheRef.current
            const entry = cache.get(event.sessionId) ?? {}
            if (u.sessionUpdate === "available_commands_update") {
              entry.availableCommands = u.availableCommands
            } else if (u.sessionUpdate === "session_info_update") {
              const metaPhase = u._meta?.skcPhase
              if (typeof metaPhase === "string") entry.phase = metaPhase
            } else if (u.sessionUpdate === "config_option_update") {
              entry.configOptions = u.configOptions
            } else if (u.sessionUpdate === "usage_update") {
              entry.usage = { used: u.used, size: u.size }
            }
            cache.set(event.sessionId, entry)
            if (cache.size > BOOTSTRAP_CACHE_LIMIT) {
              const oldest = cache.keys().next().value
              if (oldest) cache.delete(oldest)
            }
          }
          return
        }
        switch (u.sessionUpdate) {
          case "agent_message_chunk":
            if (u.content.type === "text" && u.content.text) {
              turnTextRef.current += u.content.text
              setStreamingText(turnTextRef.current)
            }
            break
          case "agent_thought_chunk":
            if (u.content.type === "text" && u.content.text) {
              turnThinkingRef.current += u.content.text
              setStreamingThinking(turnThinkingRef.current)
            }
            break
          case "tool_call":
          case "tool_call_update":
            turnToolsRef.current = applyToolUpdate(turnToolsRef.current, u)
            setStreamingTools(turnToolsRef.current)
            break
          case "plan":
            turnPlanRef.current = u.entries
            setPlan(u.entries)
            break
          case "available_commands_update":
            setAvailableCommands(u.availableCommands)
            break
          case "config_option_update":
            setConfigOptions(u.configOptions)
            break
          case "current_mode_update":
            setConfigOptions((prev) =>
              prev.map((opt) =>
                opt.id === "mode" ? { ...opt, currentValue: u.currentModeId } : opt,
              ),
            )
            break
          case "usage_update":
            setUsage({ used: u.used, size: u.size })
            break
          case "session_info_update": {
            const metaPhase = u._meta?.skcPhase
            if (typeof metaPhase === "string") setPhase(metaPhase)
            if (u.title && currentIdRef.current) {
              const conv = codingConversations.get(currentIdRef.current)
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
        if (sessionIdRef.current && req.sessionId !== sessionIdRef.current) return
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
        setPendingPermissions((prev) =>
          prev.some((p) => p.requestId === req.requestId) ? prev : [...prev, req],
        )
      },
      onDisconnected: () => {
        if (disposed) return
        sessionIdRef.current = null
        sessionCwdRef.current = null
        sessionConvIdRef.current = null
        inflightAttachRef.current = null
        setSessionId(null)
        setPendingPermissions([])
        setPhase("idle")
        if (sendingRef.current) {
          setSending(false)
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
  }, [refresh])

  // Attach or create an ACP session for a target cwd (and optional existing sessionId).
  const attachSession = useCallback(
    async (targetCwd: string, existingSessionId?: string, convIdToBind?: string) => {
      if (!targetCwd) return null
      const attachKey = `${convIdToBind ?? ""}|${targetCwd}|${existingSessionId ?? ""}`
      if (inflightAttachRef.current?.key === attachKey) {
        return inflightAttachRef.current.promise
      }

      const seq = ++attachSeqRef.current
      const hydrateBootstrap = (sid: string, returnedOptions?: AcpConfigOption[]) => {
        const buffered = bootstrapCacheRef.current.get(sid)
        bootstrapCacheRef.current.delete(sid)
        setConfigOptions(
          returnedOptions && returnedOptions.length > 0
            ? returnedOptions
            : (buffered?.configOptions ?? []),
        )
        if (buffered?.availableCommands) {
          setAvailableCommands(buffered.availableCommands)
        }
        setPhase(buffered?.phase ?? "idle")
        setUsage(buffered?.usage ?? null)
      }

      const run = (async (): Promise<string | null> => {
        setConnecting(true)
        setError(null)
        try {
          if (existingSessionId) {
            try {
              const resumed = await skcSessionResume(existingSessionId, targetCwd)
              if (attachSeqRef.current !== seq) return null
              sessionIdRef.current = existingSessionId
              sessionCwdRef.current = targetCwd
              sessionConvIdRef.current = convIdToBind ?? null
              setSessionId(existingSessionId)
              hydrateBootstrap(existingSessionId, resumed.configOptions)
              return existingSessionId
            } catch {
              // Session was pruned or belongs to an older broker state — create fresh below.
            }
          }
          const created = await skcSessionNew(targetCwd)
          if (attachSeqRef.current !== seq) return null
          sessionIdRef.current = created.sessionId
          sessionCwdRef.current = targetCwd
          sessionConvIdRef.current = convIdToBind ?? null
          setSessionId(created.sessionId)
          hydrateBootstrap(created.sessionId, created.configOptions)
          if (convIdToBind) {
            codingConversations.updateMeta(convIdToBind, {
              sessionId: created.sessionId,
              cwd: targetCwd,
            })
            refresh()
          }
          return created.sessionId
        } catch (e) {
          if (attachSeqRef.current === seq) {
            setError(e instanceof Error ? e.message : String(e))
          }
          return null
        } finally {
          if (inflightAttachRef.current?.key === attachKey) {
            inflightAttachRef.current = null
          }
          if (attachSeqRef.current === seq) setConnecting(false)
        }
      })()

      inflightAttachRef.current = { key: attachKey, promise: run }
      return run
    },
    [refresh],
  )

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
    const attachKey = `${convId ?? ""}|${cwd}|${current?.sessionId ?? ""}`
    if (inflightAttachRef.current?.key === attachKey) return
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

  const selectWorkspace = useCallback(
    async (dir: string) => {
      const trimmed = dir.trim()
      if (!trimmed) return
      const existing = currentIdRef.current ? codingConversations.get(currentIdRef.current) : null
      const reuseEmpty = !!existing && existing.messages.length === 0
      const prevSid = sessionIdRef.current

      const createdSid = await attachSession(
        trimmed,
        undefined,
        reuseEmpty ? existing.id : undefined,
      )
      if (!createdSid) return

      if (sendingRef.current && prevSid && prevSid !== createdSid) {
        void skcCancel(prevSid).catch(() => {})
      }
      setSending(false)
      setPendingPermissions([])
      setPlan([])
      resetTurnBuffers()
      setError(null)
      recordRecentWorkspace(trimmed)

      if (reuseEmpty) {
        codingConversations.updateMeta(existing.id, { cwd: trimmed, sessionId: createdSid })
        sessionConvIdRef.current = existing.id
        refresh()
        return
      }
      const fresh = codingConversations.create({ cwd: trimmed, sessionId: createdSid })
      sessionConvIdRef.current = fresh.id
      setCurrentId(fresh.id)
      setList(codingConversations.list())
    },
    [attachSession, recordRecentWorkspace, refresh, resetTurnBuffers],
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
        if (res?.configOptions) setConfigOptions(res.configOptions)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      }
    },
    [],
  )

  const respondPermission = useCallback(
    async (requestId: string, optionId: string | null) => {
      setPendingPermissions((prev) => prev.filter((p) => p.requestId !== requestId))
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
    [],
  )

  const modelOption = useMemo(
    () => configOptions.find((o) => o.id === "model") ?? null,
    [configOptions],
  )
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

      const targetCwd = cwd || skcStatus?.defaultCwd || ""
      if (!targetCwd) {
        setError("No workspace folder is configured.")
        return
      }

      let conv = currentIdRef.current ? codingConversations.get(currentIdRef.current) : null
      if (!conv) {
        conv = codingConversations.create({
          cwd: targetCwd,
          sessionId: sessionIdRef.current ?? undefined,
        })
        setCurrentId(conv.id)
        setList(codingConversations.list())
      } else if (!conv.cwd) {
        codingConversations.updateMeta(conv.id, { cwd: targetCwd })
      }

      let activeSid = sessionCwdRef.current === targetCwd ? sessionIdRef.current : null
      if (!activeSid) {
        activeSid = await attachSession(targetCwd, conv.sessionId, conv.id)
      } else {
        sessionConvIdRef.current = conv.id
        if (conv.sessionId !== activeSid) {
          codingConversations.updateMeta(conv.id, { sessionId: activeSid, cwd: targetCwd })
        }
      }
      if (!activeSid) return

      codingConversations.appendMessage(conv.id, {
        role: "user",
        content: trimmed,
        ...(images.length ? { images } : {}),
        ...(files.length ? { files } : {}),
      })
      refresh()

      const blocks = buildAcpPromptBlocks(trimmed, images, files)

      resetTurnBuffers()
      setError(null)
      setSending(true)
      const convId = conv.id
      const turnModel = modelOption?.currentValue || "skc"

      try {
        await skcPrompt(activeSid, blocks)
        const finalText = turnTextRef.current.trim()
        const finalThinking = turnThinkingRef.current.trim()
        const finalTools = turnToolsRef.current
        const finalPlan = turnPlanRef.current
        if (finalText || finalThinking || finalTools.length > 0) {
          codingConversations.appendMessage(convId, {
            role: "assistant",
            content: finalText,
            model: turnModel,
            ...(finalThinking ? { thinking: finalThinking } : {}),
            ...(finalTools.length ? { tools: finalTools } : {}),
            ...(finalPlan.length ? { plan: finalPlan } : {}),
          })
          refresh()
        }
      } catch (e) {
        const partialText = turnTextRef.current.trim()
        const partialThinking = turnThinkingRef.current.trim()
        const partialTools = turnToolsRef.current
        if (partialText || partialTools.length > 0) {
          codingConversations.appendMessage(convId, {
            role: "assistant",
            content: partialText,
            model: turnModel,
            ...(partialThinking ? { thinking: partialThinking } : {}),
            ...(partialTools.length ? { tools: partialTools } : {}),
          })
          refresh()
        }
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        resetTurnBuffers()
        setPendingPermissions((prev) => prev.filter((p) => p.sessionId !== activeSid))
        setSending(false)
      }
    },
    [
      attachSession,
      cwd,
      engineState,
      modelOption?.currentValue,
      refresh,
      resetTurnBuffers,
      skcStatus?.defaultCwd,
    ],
  )

  const stop = useCallback(() => {
    const sid = sessionIdRef.current
    setPendingPermissions([])
    if (sid) {
      void skcCancel(sid).catch(() => {})
    }
  }, [])

  const newConversation = useCallback(() => {
    if (sendingRef.current && sessionIdRef.current) {
      void skcCancel(sessionIdRef.current).catch(() => {})
    }
    setSending(false)
    setPendingPermissions([])
    setPlan([])
    resetTurnBuffers()
    setError(null)
    const targetCwd = settings.chatCwd || cwd || skcStatus?.defaultCwd || ""
    const conv = codingConversations.create(targetCwd ? { cwd: targetCwd } : undefined)
    setCurrentId(conv.id)
    setList(codingConversations.list())
    sessionIdRef.current = null
    sessionCwdRef.current = null
    sessionConvIdRef.current = null
    setSessionId(null)
    if (engineState === "ready" && targetCwd) {
      void attachSession(targetCwd, undefined, conv.id)
    }
  }, [attachSession, cwd, engineState, resetTurnBuffers, settings.chatCwd, skcStatus?.defaultCwd])

  const switchTo = useCallback(
    (id: string) => {
      if (sendingRef.current && sessionIdRef.current) {
        void skcCancel(sessionIdRef.current).catch(() => {})
      }
      setSending(false)
      setPendingPermissions([])
      setPlan([])
      resetTurnBuffers()
      setError(null)
      codingConversations.setCurrent(id)
      setCurrentId(id)
      const target = codingConversations.get(id)
      const targetCwd = target?.cwd || settings.chatCwd || skcStatus?.defaultCwd || ""
      sessionIdRef.current = null
      sessionCwdRef.current = null
      sessionConvIdRef.current = null
      setSessionId(null)
      if (engineState === "ready" && targetCwd) {
        void attachSession(targetCwd, target?.sessionId, id)
      }
    },
    [attachSession, engineState, resetTurnBuffers, settings.chatCwd, skcStatus?.defaultCwd],
  )

  const deleteConversation = useCallback(
    (id: string) => {
      const victim = codingConversations.get(id)
      const isCurrent = id === currentIdRef.current
      if (victim?.sessionId) {
        if (victim.sessionId === sessionIdRef.current) {
          if (sendingRef.current) {
            void skcCancel(victim.sessionId).catch(() => {})
          }
          sessionIdRef.current = null
          sessionCwdRef.current = null
          sessionConvIdRef.current = null
          setSessionId(null)
        }
        void skcSessionClose(victim.sessionId).catch(() => {})
      }
      if (isCurrent) {
        setSending(false)
        setPendingPermissions([])
        setPlan([])
        resetTurnBuffers()
      }
      codingConversations.delete(id)
      refresh()
    },
    [refresh, resetTurnBuffers],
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
    recentCwds: settings.chatRecentCwds,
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
    rename,
  }
}
