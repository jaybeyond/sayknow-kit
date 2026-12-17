import { invoke } from "@tauri-apps/api/core"
import { httpFetch } from "./http"
import { isTauri } from "./runtime"
import { storage } from "./storage"
import { isNewer, parseVersion } from "./update"

export const SKC_INSTALL_COMMAND = "bun install -g sayknow-cli"
export const SKC_REPO_URL = "https://github.com/jaybeyond/Sayknow_CLI"

const SKC_LATEST_API = "https://registry.npmjs.org/sayknow-cli/latest"
const SKC_LATEST_CACHE_KEY = "skc.latestCheck"
const SKC_LATEST_TIMEOUT_MS = 8_000
/** Refresh npm version metadata at most once per hour unless forced. */
export const SKC_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000

export type SkcUpdateStatus =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "current"; latest: string }
  | { state: "outdated"; latest: string }
  | { state: "failed" }

export type SkcStatus = {
  installed: boolean
  path: string | null
  version: string | null
  defaultCwd: string
}

export type SkcInstallStage =
  | "checking"
  | "installing-bun"
  | "installing-skc"
  | "verifying"
  | "done"
  | "error"

export type SkcInstallProgress = {
  stage: SkcInstallStage
  line?: string
}

export type AcpConfigOptionChoice = {
  value: string
  name: string
}

export type AcpConfigOption = {
  id: string
  name: string
  type: "select"
  currentValue: string
  options: AcpConfigOptionChoice[]
}

export type AcpSessionMode = {
  id: string
  name: string
}

export type AcpSessionState = {
  sessionId: string
  configOptions?: AcpConfigOption[]
  modes?: {
    availableModes: AcpSessionMode[]
    currentModeId: string
  }
}

export type AcpToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "other"

export type AcpToolStatus = "pending" | "in_progress" | "completed" | "failed"

export type AcpToolLocation = {
  path: string
  line?: number
}

export type AcpToolDiff = {
  type: "diff"
  path: string
  oldText: string | null
  newText: string
}

export type AcpToolContent =
  | {
      type: "content"
      content:
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
        | { type: "resource_link"; uri: string; name: string; title?: string; description?: string }
        | { type: "resource"; resource: { uri: string; text?: string; mimeType?: string } }
    }
  | AcpToolDiff
  | { type: "terminal"; terminalId: string }

export type AcpPlanEntry = {
  content: string
  priority?: "high" | "medium" | "low"
  status: "pending" | "in_progress" | "completed"
}

export type AcpAvailableCommand = {
  name: string
  description: string
  input?: { hint: string }
}

export type AcpSessionUpdate =
  | {
      sessionUpdate: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk"
      content: { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
      messageId?: string | null
    }
  | {
      sessionUpdate: "tool_call"
      toolCallId: string
      title: string
      name?: string | null
      kind?: AcpToolKind
      status?: AcpToolStatus
      rawInput?: unknown
      content?: AcpToolContent[]
      locations?: AcpToolLocation[]
    }
  | {
      sessionUpdate: "tool_call_update"
      toolCallId: string
      title?: string
      kind?: AcpToolKind
      status?: AcpToolStatus
      rawOutput?: unknown
      content?: AcpToolContent[]
      locations?: AcpToolLocation[]
    }
  | {
      sessionUpdate: "plan"
      entries: AcpPlanEntry[]
    }
  | {
      sessionUpdate: "available_commands_update"
      availableCommands: AcpAvailableCommand[]
    }
  | {
      sessionUpdate: "current_mode_update"
      currentModeId: string
    }
  | {
      sessionUpdate: "config_option_update"
      configOptions: AcpConfigOption[]
    }
  | {
      sessionUpdate: "session_info_update"
      title?: string
      updatedAt?: string
      _meta?: Record<string, unknown>
    }
  | {
      sessionUpdate: "usage_update"
      size: number
      used: number
    }

export type AcpSessionUpdateEvent = {
  sessionId: string
  update: AcpSessionUpdate
}

export type AcpPermissionOptionKind =
  | "allow_once"
  | "allow_always"
  | "reject_once"
  | "reject_always"

export type AcpPermissionOption = {
  optionId: string
  name: string
  kind: AcpPermissionOptionKind
}

export type AcpPermissionToolCall = {
  toolCallId: string
  toolName?: string
  title?: string
  kind?: string
  status?: AcpToolStatus
  rawInput?: unknown
  content?: AcpToolContent[]
  locations?: AcpToolLocation[]
}

export type AcpPermissionRequestEvent = {
  requestId: string
  sessionId: string
  toolCall: AcpPermissionToolCall
  options: AcpPermissionOption[]
}

export type AcpPermissionOutcome =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" }

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string }
  | {
      type: "resource_link"
      uri: string
      name: string
      title?: string
      description?: string
      mimeType?: string
      size?: number
    }
  | {
      type: "resource"
      resource: {
        uri: string
        text: string
        mimeType?: string
      }
    }

export type AcpSessionSummary = {
  sessionId: string
  cwd: string
  title: string
  updatedAt?: string
}

export type SkcModelItem = {
  id: string
  name: string
  context_length?: number
}

const OFFLINE_STATUS: SkcStatus = {
  installed: false,
  path: null,
  version: null,
  defaultCwd: "",
}

export async function getSkcStatus(): Promise<SkcStatus> {
  if (!isTauri()) return OFFLINE_STATUS
  return invoke<SkcStatus>("skc_status")
}

export async function installSkc(): Promise<SkcStatus> {
  if (!isTauri()) {
    throw new Error("One-click installation requires the desktop app.")
  }
  return invoke<SkcStatus>("skc_install")
}

type CachedSkcLatest = { checkedAt: number; latest: string }
let latestInFlight: Promise<string> | null = null

export function resolveSkcUpdateStatus(
  installedVersion: string | null,
  latestVersion: string,
): SkcUpdateStatus {
  if (!installedVersion || !parseVersion(installedVersion)) {
    return { state: "outdated", latest: latestVersion }
  }
  return isNewer(latestVersion, installedVersion)
    ? { state: "outdated", latest: latestVersion }
    : { state: "current", latest: latestVersion }
}

/**
 * Fetches the latest published `sayknow-cli` version from npm, caching for an
 * hour unless `force` is set.
 */
export function fetchLatestSkcVersion(
  options: { force?: boolean; now?: number } = {},
): Promise<string> {
  if (latestInFlight) return latestInFlight
  const now = options.now ?? Date.now()
  if (!options.force) {
    const cached = storage.get<CachedSkcLatest>(SKC_LATEST_CACHE_KEY)
    if (
      cached &&
      typeof cached.checkedAt === "number" &&
      typeof cached.latest === "string" &&
      parseVersion(cached.latest) &&
      now - cached.checkedAt < SKC_UPDATE_CHECK_INTERVAL_MS
    ) {
      return Promise.resolve(cached.latest)
    }
  }

  const run = (async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), SKC_LATEST_TIMEOUT_MS)
    try {
      const res = await httpFetch(SKC_LATEST_API, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      })
      if (!res.ok) throw new Error(`npm_status_${res.status}`)
      const body = (await res.json()) as { version?: unknown }
      const raw = typeof body.version === "string" ? body.version.trim() : ""
      if (!parseVersion(raw)) throw new Error("unreadable_npm_version")
      const version = raw.replace(/^v/, "")
      storage.set(SKC_LATEST_CACHE_KEY, { checkedAt: now, latest: version })
      return version
    } finally {
      clearTimeout(timer)
      latestInFlight = null
    }
  })()

  latestInFlight = run
  return run
}

export async function listenSkcInstallProgress(
  onProgress: (progress: SkcInstallProgress) => void,
): Promise<() => void> {
  if (!isTauri()) return () => {}
  const { listen } = await import("@tauri-apps/api/event")
  return listen<SkcInstallProgress>("skc:install-progress", (e) =>
    onProgress(e.payload),
  )
}

export async function listenSkcStatusChanged(
  onStatus: (status: SkcStatus) => void,
): Promise<() => void> {
  if (!isTauri()) return () => {}
  const { listen } = await import("@tauri-apps/api/event")
  return listen<SkcStatus>("skc:status-changed", (e) => onStatus(e.payload))
}

export async function pickFolder(defaultPath?: string): Promise<string | null> {
  if (!isTauri()) return null
  return invoke<string | null>("pick_folder", {
    defaultPath: defaultPath ?? null,
  })
}

export async function skcSessionNew(cwd: string): Promise<AcpSessionState> {
  return invoke<AcpSessionState>("skc_session_new", { cwd })
}

export async function skcSessionResume(
  sessionId: string,
  cwd: string,
): Promise<Omit<AcpSessionState, "sessionId">> {
  return invoke<Omit<AcpSessionState, "sessionId">>("skc_session_resume", {
    sessionId,
    cwd,
  })
}

export async function skcSessionLoad(
  sessionId: string,
  cwd: string,
): Promise<Omit<AcpSessionState, "sessionId">> {
  return invoke<Omit<AcpSessionState, "sessionId">>("skc_session_load", {
    sessionId,
    cwd,
  })
}

export async function skcSessionList(
  cwd?: string,
): Promise<{ sessions: AcpSessionSummary[]; nextCursor?: string }> {
  return invoke<{ sessions: AcpSessionSummary[]; nextCursor?: string }>(
    "skc_session_list",
    { cwd: cwd ?? null },
  )
}

export async function skcSessionClose(sessionId: string): Promise<void> {
  await invoke("skc_session_close", { sessionId })
}

export async function skcSessionDelete(sessionId: string): Promise<void> {
  await invoke("skc_session_delete", { sessionId })
}

export async function skcSessionSetConfig(
  sessionId: string,
  configId: string,
  value: string,
): Promise<{ configOptions: AcpConfigOption[] }> {
  return invoke<{ configOptions: AcpConfigOption[] }>("skc_session_set_config", {
    sessionId,
    configId,
    value,
  })
}

export async function skcSessionSetMode(
  sessionId: string,
  modeId: string,
): Promise<void> {
  await invoke("skc_session_set_mode", { sessionId, modeId })
}

export async function skcPrompt(
  sessionId: string,
  prompt: AcpPromptBlock[],
): Promise<{ stopReason: string }> {
  return invoke<{ stopReason: string }>("skc_prompt", { sessionId, prompt })
}

export async function skcCancel(sessionId: string): Promise<void> {
  await invoke("skc_cancel", { sessionId })
}

export async function skcRespondPermission(
  requestId: string,
  outcome: AcpPermissionOutcome,
): Promise<void> {
  await invoke("skc_respond_permission", { requestId, outcome })
}

export async function skcListModels(): Promise<SkcModelItem[]> {
  if (!isTauri()) return []
  return invoke<SkcModelItem[]>("skc_list_models")
}

export async function skcPromptOneshot(opts: {
  systemPrompt: string
  userPrompt: string
  model?: string
  signal?: AbortSignal
}): Promise<string> {
  if (!isTauri()) {
    throw new Error("Sayknow-CLI (skc) requires the desktop app.")
  }
  if (opts.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError")
  }
  const requestId = crypto.randomUUID()
  const onAbort = () => {
    void invoke("skc_cancel_oneshot", { requestId }).catch(() => {})
  }
  opts.signal?.addEventListener("abort", onAbort, { once: true })
  try {
    return await invoke<string>("skc_prompt_oneshot", {
      req: {
        requestId,
        systemPrompt: opts.systemPrompt,
        userPrompt: opts.userPrompt,
        model: opts.model?.trim() || null,
      },
    })
  } finally {
    opts.signal?.removeEventListener("abort", onAbort)
  }
}

export async function listenSkcEvents(handlers: {
  onSessionUpdate: (event: AcpSessionUpdateEvent) => void
  onPermissionRequest: (event: AcpPermissionRequestEvent) => void
  onDisconnected?: () => void
}): Promise<() => void> {
  if (!isTauri()) return () => {}
  const { listen } = await import("@tauri-apps/api/event")
  const unlisteners = await Promise.all([
    listen<AcpSessionUpdateEvent>("skc:session-update", (e) =>
      handlers.onSessionUpdate(e.payload),
    ),
    listen<AcpPermissionRequestEvent>("skc:permission-request", (e) =>
      handlers.onPermissionRequest(e.payload),
    ),
    listen("skc:disconnected", () => handlers.onDisconnected?.()),
  ])
  return () => {
    for (const un of unlisteners) un()
  }
}

/** Short display label for a workspace directory path. */
export function workspaceBasename(dir: string): string {
  const cleaned = dir.replace(/[\\/]+$/, "")
  if (!cleaned) return dir || "~"
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] || cleaned
}

/** Format an absolute path relative to `cwd` when inside it. */
export function relativeToCwd(filePath: string, cwd: string): string {
  const normFile = filePath.replace(/\\/g, "/")
  const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "")
  if (normCwd && normFile.startsWith(normCwd + "/")) {
    return normFile.slice(normCwd.length + 1)
  }
  return filePath
}
