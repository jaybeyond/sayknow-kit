import { useEffect, useId, useMemo, useRef, useState } from "react"
import {
  ArrowRightLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Copy,
  FilePen,
  FileText,
  Globe,
  ListChecks,
  Loader2,
  Minus,
  Pause,
  Search,
  Terminal,
  Trash2,
  Workflow,
  Wrench,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import type { ChatSubagentRecord, ChatToolDiff, ChatToolRecord } from "@/lib/chat-history"
import {
  relativeToCwd,
  type AcpPermissionOption,
  type AcpPermissionRequestEvent,
  type AcpPlanEntry,
  type AcpToolKind,
} from "@/lib/skc"
import { cn } from "@/lib/utils"
import { ApprovalCard, type ApprovalInput } from "./ApprovalCard"
import { FileLink } from "./ChatMarkdown"
import { IconSwap, Shimmer } from "./motion"

function ToolKindIcon({ kind }: { kind: AcpToolKind }) {
  const cls = "size-3.5 shrink-0 text-muted-foreground"
  switch (kind) {
    case "read":
      return <FileText className={cls} strokeWidth={1.75} />
    case "edit":
      return <FilePen className={cls} strokeWidth={1.75} />
    case "delete":
      return <Trash2 className={cls} strokeWidth={1.75} />
    case "move":
      return <ArrowRightLeft className={cls} strokeWidth={1.75} />
    case "execute":
      return <Terminal className={cls} strokeWidth={1.75} />
    case "search":
      return <Search className={cls} strokeWidth={1.75} />
    case "fetch":
      return <Globe className={cls} strokeWidth={1.75} />
    case "think":
      return <ListChecks className={cls} strokeWidth={1.75} />
    default:
      return <Wrench className={cls} strokeWidth={1.75} />
  }
}

type DiffLine = { type: "ctx" | "add" | "del"; text: string }

/** Simple line-level diff capped for responsiveness inside a 480px popover. */
function computeLineDiff(oldText: string | null, newText: string): {
  lines: DiffLine[]
  added: number
  removed: number
} {
  const a = oldText ? oldText.replace(/\r\n/g, "\n").split("\n") : []
  const b = newText ? newText.replace(/\r\n/g, "\n").split("\n") : []

  if (oldText === null) {
    return {
      lines: b.slice(0, 120).map((text) => ({ type: "add", text })),
      added: b.length,
      removed: 0,
    }
  }

  // Trim shared prefix and suffix before DP so large files stay instant.
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }

  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  const lines: DiffLine[] = []
  let added = 0
  let removed = 0

  if (start > 0) {
    lines.push({ type: "ctx", text: a[start - 1] })
  }

  // Use LCS for bounded hunks; fall back to block del/add if huge.
  if (midA.length * midB.length <= 40_000) {
    const m = midA.length
    const n = midB.length
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] =
          midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        lines.push({ type: "ctx", text: midA[i] })
        i += 1
        j += 1
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        lines.push({ type: "del", text: midA[i] })
        removed += 1
        i += 1
      } else {
        lines.push({ type: "add", text: midB[j] })
        added += 1
        j += 1
      }
    }
    while (i < m) {
      lines.push({ type: "del", text: midA[i++] })
      removed += 1
    }
    while (j < n) {
      lines.push({ type: "add", text: midB[j++] })
      added += 1
    }
  } else {
    for (const l of midA) {
      lines.push({ type: "del", text: l })
      removed += 1
    }
    for (const l of midB) {
      lines.push({ type: "add", text: l })
      added += 1
    }
  }

  if (endA < a.length) {
    lines.push({ type: "ctx", text: a[endA] })
  }

  return { lines: lines.slice(0, 140), added, removed }
}

function DiffBlock({ diff, cwd }: { diff: ChatToolDiff; cwd: string }) {
  const { lines, added, removed } = useMemo(
    () => computeLineDiff(diff.oldText, diff.newText),
    [diff.oldText, diff.newText],
  )
  return (
    <div className="overflow-hidden rounded-lg border border-border/70 bg-background/60">
      <div className="flex items-center justify-between gap-2 border-b border-border/50 px-2 py-1 text-[10.5px]">
        <span className="min-w-0 truncate font-mono text-muted-foreground">
          <FileLink path={diff.path} cwd={cwd}>{relativeToCwd(diff.path, cwd)}</FileLink>
        </span>
        <span className="shrink-0 font-mono tabular-nums">
          {added > 0 && <span className="text-emerald-600 dark:text-emerald-400">+{added}</span>}
          {added > 0 && removed > 0 && " "}
          {removed > 0 && <span className="text-destructive">-{removed}</span>}
        </span>
      </div>
      <div className="max-h-48 overflow-auto py-1 font-mono text-[11px] leading-[1.45]">
        {lines.map((line, i) => (
          <div
            key={i}
            className={cn(
              "whitespace-pre px-2",
              line.type === "add" && "bg-emerald-500/12 text-emerald-800 dark:text-emerald-300",
              line.type === "del" && "bg-destructive/12 text-destructive",
              line.type === "ctx" && "text-muted-foreground",
            )}
          >
            <span className="mr-1.5 inline-block w-2.5 select-none opacity-65">
              {line.type === "add" ? "+" : line.type === "del" ? "-" : " "}
            </span>
            {line.text}
          </div>
        ))}
      </div>
    </div>
  )
}

export function ThinkingBlock({
  text,
  streaming,
  label,
}: {
  text: string
  streaming?: boolean
  label: string
}) {
  const [open, setOpen] = useState(false)
  if (!text) return null

  return (
    <div className="w-full px-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex items-center gap-1 rounded-md py-0.5 text-[11.5px] text-muted-foreground transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)]:hover:text-foreground"
      >
        <ChevronRight
          className={cn(
            "size-3 shrink-0 transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        {streaming ? <Shimmer text={label} /> : <span>{label}</span>}
      </button>
      {open && (
        <div className="mt-1 max-h-44 overflow-y-auto border-l-2 border-border/80 pl-2.5 text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
          {text}
        </div>
      )}
    </div>
  )
}

type StepState = "pending" | "running" | "done" | "error" | "skipped" | "stopped"

/** skc's whole result for a call it dropped, unrun, because a new message came first. ACP can only say "failed". */
const SKIPPED_RESULT = "Skipped due to queued user message."
/** Its results for a call that was stopped or cancelled, which ACP also calls "failed". */
const STOPPED_RESULT =
  /^(?:Command aborted|\[Command cancelled\]|(?:Tool execution was aborted: )?Operation aborted|Tool execution was aborted|Aborted: The operation was aborted\.|Ask input was cancelled|Ask tool was cancelled by the user|Permission request cancelled|request_cancelled)$/

function stepState(tool: ChatToolRecord, streaming: boolean): StepState {
  if (tool.status === "completed") return "done"
  // A command's text starts with the command itself, so only the last line is the result.
  if (tool.status === "failed") {
    const result = tool.output?.trimEnd().split(/\r?\n/).at(-1) ?? ""
    if (result === SKIPPED_RESULT) return "skipped"
    return STOPPED_RESULT.test(result) ? "stopped" : "error"
  }
  // Not started yet, or still open after the turn ended (cut off): waiting, not running.
  return streaming && tool.status === "in_progress" ? "running" : "pending"
}

/** The rail's mark for a step. A new state crossfades in through a soft blur. */
export function StepIcon({ state }: { state: StepState }) {
  return (
    <span className="relative flex size-4 shrink-0 items-center justify-center">
      <span
        key={state}
        className="absolute inset-0 flex items-center justify-center animate-in fade-in-0 blur-in-2 duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:blur-in-0"
      >
        {state === "pending" && <span className="size-1.5 rounded-full bg-muted-foreground/40" />}
        {state === "running" && (
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            fill="none"
            className="size-3.5 motion-safe:animate-spin"
            style={{ animationDuration: "0.8s" }}
          >
            <circle cx="8" cy="8" r="6.25" strokeWidth="1.5" className="stroke-border" />
            <path
              d="M8 1.75a6.25 6.25 0 0 1 6.25 6.25"
              strokeWidth="1.5"
              strokeLinecap="round"
              className="stroke-foreground/80"
            />
          </svg>
        )}
        {state === "done" && (
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="size-3.5 text-foreground/75">
            <path
              d="M3.5 8.5 6.5 11.5 12.5 4.5"
              pathLength={1}
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="t-check-draw"
            />
          </svg>
        )}
        {(state === "skipped" || state === "stopped") && (
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="size-3.5 text-muted-foreground/70">
            <path d="M4.5 8h7" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
          </svg>
        )}
        {state === "error" && (
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="size-3.5 text-destructive">
            <path d="M4.5 4.5l7 7m0-7-7 7" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
          </svg>
        )}
      </span>
    </span>
  )
}

const LOG_LINE = 18
const LOG_LINES = 3

/** A running step's latest output lines, scrolling up as new ones arrive. */
function StepLog({ text }: { text: string }) {
  const lines = text.split("\n").filter((line) => line.trim())
  if (lines.length === 0) return null
  const offset = Math.max(0, lines.length - LOG_LINES)
  const fade = lines.length >= LOG_LINES ? "linear-gradient(to bottom, rgb(0 0 0 / 0.25), #000 70%)" : undefined
  return (
    <div
      aria-hidden="true"
      className="relative mt-0.5 overflow-hidden font-mono text-[11px] transition-[height] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none"
      style={{ height: LOG_LINE * Math.min(lines.length, LOG_LINES), maskImage: fade, WebkitMaskImage: fade }}
    >
      <div
        className="transition-transform duration-300 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none"
        style={{ transform: `translateY(${-offset * LOG_LINE}px)` }}
      >
        {lines.map((line, index) => (
          <div
            // Lines only ever append, so the index is stable.
            key={index}
            className="flex items-center gap-2 text-muted-foreground animate-in fade-in-0 duration-200"
            style={{ height: LOG_LINE }}
          >
            <span className="w-4 shrink-0 select-none text-right tabular-nums text-muted-foreground/50">
              {index + 1}
            </span>
            <span className="truncate">{line}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function formatStepTime(ms: number): string {
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`
}

const LABEL_TONE: Record<StepState, string> = {
  pending: "text-muted-foreground/70",
  running: "text-foreground",
  done: "text-muted-foreground",
  error: "text-destructive",
  skipped: "text-muted-foreground/70",
  stopped: "text-muted-foreground/70",
}

function ToolCallRow({
  tool,
  streaming,
  cwd,
  copyLabel,
  copiedLabel,
  skippedLabel,
  skippedHint,
  stoppedLabel,
}: {
  tool: ChatToolRecord
  streaming: boolean
  cwd: string
  copyLabel: string
  copiedLabel: string
  skippedLabel: string
  skippedHint: string
  stoppedLabel: string
}) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const state = stepState(tool, streaming)
  const running = state === "running"
  const skipped = state === "skipped"
  const title = skipped || state === "stopped" ? tool.title.replace(/^Failed: /, "") : tool.title
  const output = skipped ? tool.output?.replace(SKIPPED_RESULT, skippedHint) : tool.output
  const hasDetails = !!(output || tool.diffs?.length || tool.locations?.length)
  const time = skipped
    ? skippedLabel
    : state === "stopped"
      ? stoppedLabel
      : tool.startedAt !== undefined && tool.endedAt !== undefined
      ? formatStepTime(tool.endedAt - tool.startedAt)
      : null
  // Keep the filename visible when several reads share a long directory.
  const split = tool.kind === "read" && tool.locations?.length === 1
    ? title.lastIndexOf("/") + 1
    : 0

  async function copyOutput() {
    if (!output) return
    try {
      await navigator.clipboard.writeText(output)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    } catch {
      /* clipboard blocked */
    }
  }

  return (
    <div className="min-w-0">
      <button
        type="button"
        disabled={!hasDetails}
        onClick={() => hasDetails && setOpen((v) => !v)}
        aria-expanded={hasDetails ? open : undefined}
        className="group/step flex min-h-5 w-full min-w-0 items-center gap-2 rounded-md text-left text-[11.5px] leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default"
      >
        <span
          title={title}
          className={cn("flex min-w-0 flex-1 font-mono transition-colors duration-200", LABEL_TONE[state])}
        >
          {running ? (
            <Shimmer text={title} className="truncate" />
          ) : (
            <>
              {split > 0 && <span className="truncate">{title.slice(0, split)}</span>}
              <span className="max-w-full shrink-0 truncate">{title.slice(split)}</span>
            </>
          )}
        </span>
        {tool.diffs && tool.diffs.length > 0 && (
          <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-px text-[10px] font-medium tabular-nums text-primary-text">
            {tool.diffs.length} diff
          </span>
        )}
        {time && (
          <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/70 animate-in fade-in-0 duration-200">
            {time}
          </span>
        )}
        {hasDetails && (
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none [@media(hover:hover)]:group-hover/step:text-foreground",
              open && "rotate-90",
            )}
          />
        )}
      </button>

      {running && !open && output && <StepLog text={output} />}

      {open && hasDetails && (
        <div className="mt-1 mb-1 space-y-2">
          {tool.locations && tool.locations.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {tool.locations.map((loc) => (
                <span
                  key={loc.path}
                  className="max-w-full rounded bg-foreground/[0.06] px-1.5 py-0.5 font-mono text-[11px] wrap-anywhere text-muted-foreground dark:bg-white/[0.07]"
                >
                  <FileLink path={loc.path} cwd={cwd}>
                    {relativeToCwd(loc.path, cwd)}
                    {loc.line ? `:${loc.line}` : ""}
                  </FileLink>
                </span>
              ))}
            </div>
          )}

          {tool.diffs?.map((diff) => (
            <DiffBlock key={diff.path} diff={diff} cwd={cwd} />
          ))}

          {output && (
            <div className="flex items-start gap-1 rounded-lg bg-foreground/[0.04] px-2 py-1 pr-1 ring-1 ring-foreground/[0.06] dark:bg-white/[0.05] dark:ring-white/10">
              <pre className="min-w-0 flex-1 max-h-44 overflow-auto py-1 font-mono text-[11px] leading-4 whitespace-pre-wrap wrap-anywhere text-muted-foreground">
                {output}
              </pre>
              <Button
                size="icon-xs"
                variant="ghost"
                type="button"
                onClick={() => void copyOutput()}
                aria-label={copied ? copiedLabel : copyLabel}
                title={copied ? copiedLabel : copyLabel}
                className="text-muted-foreground active:scale-[0.97] motion-reduce:active:scale-100"
              >
                <IconSwap
                  on={copied}
                  a={<Copy className="size-3" />}
                  b={<Check className="size-3 text-emerald-500" />}
                />
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function formatShortDuration(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null
  const secs = Math.floor(ms / 1000)
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
}

function shortModelName(model: string | undefined): string | null {
  if (!model) return null
  const slash = model.lastIndexOf("/")
  return slash >= 0 ? model.slice(slash + 1) : model
}

function SubagentStatusIcon({ status, streaming }: { status: ChatSubagentRecord["status"]; streaming: boolean }) {
  switch (status) {
    case "running":
      return streaming ? (
        <Loader2 className="mt-0.5 size-3 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
      ) : (
        <Circle className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
      )
    case "pending":
    case "queued":
      return <Clock className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
    case "paused":
      return <Pause className="mt-0.5 size-3 shrink-0 text-amber-600 dark:text-amber-400" />
    case "completed":
      return <Check className="mt-0.5 size-3 shrink-0 text-emerald-600 dark:text-emerald-400" strokeWidth={2.25} />
    case "failed":
    case "aborted":
      return <X className="mt-0.5 size-3 shrink-0 text-destructive" strokeWidth={2.25} />
    case "cancelled":
      return <Minus className="mt-0.5 size-3 shrink-0 text-muted-foreground" strokeWidth={2.25} />
  }
}

function SubagentItem({
  subagent,
  streaming,
  depth = 0,
}: {
  subagent: ChatSubagentRecord
  streaming: boolean
  depth?: number
}) {
  const duration = formatShortDuration(subagent.durationMs)
  const model = shortModelName(subagent.model)
  const active = subagent.status === "running" || subagent.status === "pending" || subagent.status === "queued"
  const activity = subagent.currentTool
    ? subagent.currentToolArgs
      ? `${subagent.currentTool} ${subagent.currentToolArgs}`
      : subagent.currentTool
    : subagent.lastIntent

  return (
    <div className={cn("space-y-1", depth > 0 && "ml-3 border-l border-border/60 pl-2")}>
      <div className="flex items-start gap-1.5 text-[11px] leading-snug">
        <SubagentStatusIcon status={subagent.status} streaming={streaming} />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded bg-foreground/[0.07] px-1.5 py-px font-mono text-[10.5px] font-medium text-foreground dark:bg-white/[0.09]">
              {subagent.label && subagent.label !== subagent.agent
                ? `${subagent.agent} · ${subagent.label}`
                : subagent.agent}
            </span>
            {model && (
              <span className="truncate font-mono text-[10px] text-muted-foreground/80">
                {model}
              </span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-[10px] tabular-nums text-muted-foreground">
              {typeof subagent.toolCount === "number" && subagent.toolCount > 0 && (
                <span>{subagent.toolCount}t</span>
              )}
              {duration && <span>{duration}</span>}
            </span>
          </div>

          {subagent.description && (
            <div className="line-clamp-2 break-words text-[11px] text-foreground/85">
              {subagent.description}
            </div>
          )}

          {subagent.retryMessage && (
            <div className="truncate font-mono text-[10.5px] text-amber-700 dark:text-amber-400">
              {subagent.retryMessage}
            </div>
          )}

          {active && activity && (
            <div className="truncate font-mono text-[10.5px] text-muted-foreground">
              ↳ {activity}
            </div>
          )}

          {!active && !subagent.errorText && subagent.recentTools && subagent.recentTools.length > 0 && (
            <div className="truncate font-mono text-[10px] text-muted-foreground/80">
              {subagent.recentTools[subagent.recentTools.length - 1]}
            </div>
          )}

          {subagent.errorText && (
            <div className="line-clamp-2 break-words text-[10.5px] text-destructive">
              {subagent.errorText}
            </div>
          )}
        </div>
      </div>

      {subagent.children && subagent.children.length > 0 && (
        <div className="space-y-1 pt-0.5">
          {subagent.children.map((child) => (
            <SubagentItem key={child.id} subagent={child} streaming={streaming} depth={depth + 1} />
          ))}
        </div>
      )}
    </div>
  )
}

/** "aborted" also covers a subagent that gave up or ran out of time; under a stopped call it was only stopped. */
function asCancelled(subagents: ChatSubagentRecord[]): ChatSubagentRecord[] {
  return subagents.map((s) => ({
    ...s,
    ...(s.status === "aborted" ? { status: "cancelled" as const, errorText: undefined } : {}),
    ...(s.children ? { children: asCancelled(s.children) } : {}),
  }))
}

function SubagentGroupCard({
  tool,
  streaming,
  cwd,
  copyLabel,
  copiedLabel,
  subagentSummary,
}: {
  tool: ChatToolRecord
  streaming: boolean
  cwd: string
  copyLabel: string
  copiedLabel: string
  subagentSummary?: (running: number, done: number, total: number) => string
}) {
  const state = stepState(tool, streaming)
  const subagents = state === "stopped" ? asCancelled(tool.subagents ?? []) : (tool.subagents ?? [])
  const running = tool.status === "pending" || tool.status === "in_progress"
  // Nothing runs once the turn is over, whatever the last snapshot said.
  const activeCount = streaming
    ? subagents.filter(
        (s) => s.status === "running" || s.status === "pending" || s.status === "queued" || s.status === "paused",
      ).length
    : 0
  const doneCount = subagents.filter((s) => s.status === "completed").length
  const failed =
    state === "error" || subagents.some((s) => s.status === "failed" || s.status === "aborted")
  const stopped =
    tool.status === "failed" || (!streaming && running) || subagents.some((s) => s.status !== "completed")
  const title = state === "stopped" || state === "skipped" ? tool.title.replace(/^Failed: /, "") : tool.title
  const [userToggled, setUserToggled] = useState<boolean | null>(null)
  const open = userToggled ?? streaming
  const [showRaw, setShowRaw] = useState(false)
  const [copied, setCopied] = useState(false)

  const badgeText = subagentSummary
    ? subagentSummary(activeCount, doneCount, subagents.length)
    : activeCount > 0
      ? `${activeCount} running · ${doneCount}/${subagents.length}`
      : `${doneCount}/${subagents.length}`

  async function copyOutput() {
    if (!tool.output) return
    try {
      await navigator.clipboard.writeText(tool.output)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    } catch {
      /* clipboard blocked */
    }
  }

  return (
    <div className="w-full rounded-[10px] border border-border/70 bg-foreground/[0.025] dark:bg-white/[0.035]">
      <button
        type="button"
        onClick={() => setUserToggled(!open)}
        aria-expanded={open}
        className={cn(
          "flex min-h-8 w-full items-center gap-2 rounded-[inherit] px-2.5 py-1.5 text-left text-[11.5px] transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)]:hover:bg-accent/40",
          open && "rounded-b-none",
        )}
      >
        <Workflow className="size-3.5 shrink-0 text-primary-text" strokeWidth={1.75} />
        <span title={title} className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-foreground/90">
          {title}
        </span>
        <span
          className={cn(
            "shrink-0 rounded-full px-1.5 py-px text-[10px] font-medium tabular-nums",
            streaming && (activeCount > 0 || running)
              ? "bg-primary/12 text-primary-text"
              : failed
                ? "bg-destructive/12 text-destructive"
                : stopped
                  ? "bg-muted text-muted-foreground"
                  : "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400",
          )}
        >
          {badgeText}
        </span>
        <span className="shrink-0">
          {streaming && (running || activeCount > 0) ? (
            <Loader2 className="size-3 animate-spin text-primary motion-reduce:animate-none" />
          ) : failed ? (
            <X className="size-3 text-destructive" strokeWidth={2.25} />
          ) : stopped ? (
            <Minus className="size-3 text-muted-foreground" strokeWidth={2.25} />
          ) : (
            <Check className="size-3 text-emerald-600 dark:text-emerald-400" strokeWidth={2.25} />
          )}
        </span>
        <ChevronRight
          className={cn(
            "size-3 shrink-0 text-muted-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
      </button>

      {open && (
        <div className="space-y-1.5 border-t border-border/50 px-2.5 py-2">
          {subagents.map((subagent) => (
            <SubagentItem key={subagent.id} subagent={subagent} streaming={streaming} />
          ))}

          {tool.diffs?.map((diff) => (
            <DiffBlock key={diff.path} diff={diff} cwd={cwd} />
          ))}

          {tool.output && (
            <div className="pt-0.5">
              <button
                type="button"
                onClick={() => setShowRaw((v) => !v)}
                aria-expanded={showRaw}
                className="inline-flex items-center gap-1 text-[10.5px] text-muted-foreground [@media(hover:hover)]:hover:text-foreground"
              >
                <ChevronRight className={cn("size-3 transition-transform motion-reduce:transition-none", showRaw && "rotate-90")} />
                <span>Output</span>
              </button>
              {showRaw && (
                <div className="mt-1 flex items-start gap-1 rounded-lg border border-border/60 bg-background/60 px-2 py-1 pr-1">
                  <pre className="min-w-0 flex-1 max-h-40 overflow-auto py-1 font-mono text-[11px] leading-4 whitespace-pre-wrap wrap-anywhere text-muted-foreground">
                    {tool.output}
                  </pre>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    type="button"
                    onClick={() => void copyOutput()}
                    aria-label={copied ? copiedLabel : copyLabel}
                    title={copied ? copiedLabel : copyLabel}
                    className="text-muted-foreground active:scale-[0.97] motion-reduce:active:scale-100"
                  >
                    <IconSwap
                      on={copied}
                      a={<Copy className="size-3" />}
                      b={<Check className="size-3 text-emerald-500" />}
                    />
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function formatElapsed(seconds: number): string {
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
}

/** Seconds since this list mounted, ticking while the turn runs. */
function useElapsed(active: boolean): number {
  const [start] = useState(() => Date.now())
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    if (!active) return
    const id = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 500)
    return () => clearInterval(id)
  }, [active, start])
  return seconds
}

/**
 * The agent's steps as a rail (after Kokonut UI's AI Loading State, MIT): a
 * header that says what is happening and for how long, and one line per tool
 * call whose mark fills the rail as it completes. Open while the turn runs;
 * folded to "N steps" on finished turns until the user opens it.
 */
export function ToolCallList({
  tools,
  streaming = false,
  showEmpty = false,
  cwd,
  copyLabel,
  copiedLabel,
  skippedLabel,
  skippedHint,
  stoppedLabel,
  phaseLabel,
  stepsLabel,
  parallelLabel,
  subagentSummary,
}: {
  tools: ChatToolRecord[]
  streaming?: boolean
  /** While streaming with no steps yet, still show the header with phaseLabel. */
  showEmpty?: boolean
  cwd: string
  copyLabel: string
  copiedLabel: string
  /** Shown in place of the time on a call that was never run, and why when opened. */
  skippedLabel: string
  skippedHint: string
  stoppedLabel: string
  /** What the header says while the agent works and no step is running. */
  phaseLabel: string
  stepsLabel: (count: number) => string
  parallelLabel?: (count: number) => string
  subagentSummary?: (running: number, done: number, total: number) => string
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null)
  const seconds = useElapsed(streaming)
  const listId = useId()
  if (tools.length === 0 && !(streaming && showEmpty)) return null

  const running = streaming ? tools.filter((t) => t.status === "pending" || t.status === "in_progress") : []
  const open = userOpen ?? streaming
  const first = tools[0]?.startedAt
  const last = tools.reduce<number | undefined>(
    (max, t) => (t.endedAt === undefined || max === undefined ? undefined : Math.max(max, t.endedAt)),
    first === undefined ? undefined : first,
  )
  const span = !streaming && first !== undefined && last !== undefined ? Math.round((last - first) / 1000) : null

  let title: string
  if (!streaming) title = stepsLabel(tools.length)
  else if (running.length > 1 && parallelLabel) title = parallelLabel(running.length)
  else if (running.length === 1) title = running[0].title
  else title = phaseLabel

  return (
    <div className="w-full px-1">
      {/* A live status, so the current step is announced as it changes. Text in a button is not. */}
      <output className="sr-only">{title}</output>
      <button
        type="button"
        disabled={tools.length === 0}
        aria-expanded={tools.length > 0 ? open : undefined}
        aria-controls={tools.length > 0 ? listId : undefined}
        onClick={() => setUserOpen(!open)}
        className="group/header flex w-full min-w-0 items-center gap-2 rounded-md py-0.5 text-left text-[12px] font-medium text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default"
      >
        <span className="min-w-0 truncate">{streaming ? <Shimmer text={title} /> : title}</span>
        {streaming ? (
          <span className="shrink-0 tabular-nums text-muted-foreground/70">{formatElapsed(seconds)}</span>
        ) : (
          span !== null && span > 0 && (
            <span className="shrink-0 tabular-nums text-muted-foreground/70">· {formatElapsed(span)}</span>
          )
        )}
        {tools.length > 0 && (
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "ml-auto size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none [@media(hover:hover)]:group-hover/header:text-foreground",
              open && "rotate-180",
            )}
          />
        )}
      </button>

      {tools.length > 0 && (
        <div
          id={listId}
          inert={!open}
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-250 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
            open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
          )}
        >
          <ol className="min-h-0 overflow-hidden">
            {tools.map((tool, i) => {
              const state = stepState(tool, streaming)
              return (
                <li key={tool.id} className="relative flex gap-2.5 pt-3">
                  {/* The rail between marks fills in as each step completes. */}
                  {i < tools.length - 1 && (
                    <span
                      aria-hidden="true"
                      className="absolute top-[31px] bottom-[-9px] left-[7.5px] w-px overflow-hidden bg-border"
                    >
                      <span
                        className={cn(
                          "block h-full w-full origin-top bg-muted-foreground/50 transition-transform duration-300 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
                          state === "done" ? "scale-y-100" : "scale-y-0",
                        )}
                      />
                    </span>
                  )}
                  <StepIcon state={state} />
                  <div className="-mt-0.5 min-w-0 flex-1">
                    {tool.subagents && tool.subagents.length > 0 && state !== "skipped" ? (
                      <SubagentGroupCard
                        tool={tool}
                        streaming={streaming}
                        cwd={cwd}
                        copyLabel={copyLabel}
                        copiedLabel={copiedLabel}
                        subagentSummary={subagentSummary}
                      />
                    ) : (
                      <ToolCallRow
                        tool={tool}
                        streaming={streaming}
                        cwd={cwd}
                        copyLabel={copyLabel}
                        copiedLabel={copiedLabel}
                        skippedLabel={skippedLabel}
                        skippedHint={skippedHint}
                        stoppedLabel={stoppedLabel}
                      />
                    )}
                  </div>
                </li>
              )
            })}
          </ol>
        </div>
      )}
    </div>
  )
}

/**
 * A short fixed sequence as the same rail (after Kokonut UI's AI Loading
 * State, MIT): what is happening now and for how long, each step's mark
 * filling the rail as it completes.
 */
export function StatusSteps({
  steps,
  className,
}: {
  steps: { id: string; label: string; state: StepState }[]
  className?: string
}) {
  const [open, setOpen] = useState(true)
  const listId = useId()
  const current = steps.find((s) => s.state === "running") ?? steps.find((s) => s.state === "error")
  const active = current?.state === "running"
  const seconds = useElapsed(active)
  const title = current?.label ?? steps.at(-1)?.label ?? ""
  return (
    <div className={cn("w-full", className)}>
      <output className="sr-only">{title}</output>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen(!open)}
        className="group/header flex w-full min-w-0 items-center gap-2 rounded-md py-0.5 text-left text-[12px] font-medium text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <span className="min-w-0 truncate">{active ? <Shimmer text={title} /> : title}</span>
        {active && <span className="shrink-0 tabular-nums text-muted-foreground/70">{formatElapsed(seconds)}</span>}
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "ml-auto size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none [@media(hover:hover)]:group-hover/header:text-foreground",
            open && "rotate-180",
          )}
        />
      </button>
      <div
        id={listId}
        inert={!open}
        className={cn(
          "grid transition-[grid-template-rows,opacity] duration-250 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
          open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        )}
      >
        <ol className="min-h-0 overflow-hidden">
          {steps.map((step, i) => (
            <li key={step.id} className="relative flex gap-2.5 pt-2.5">
              {i < steps.length - 1 && (
                <span aria-hidden="true" className="absolute top-[27px] bottom-[-7px] left-[7.5px] w-px overflow-hidden bg-border">
                  <span
                    className={cn(
                      "block h-full w-full origin-top bg-muted-foreground/50 transition-transform duration-300 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
                      step.state === "done" ? "scale-y-100" : "scale-y-0",
                    )}
                  />
                </span>
              )}
              <StepIcon state={step.state} />
              <span
                className={cn(
                  "-mt-0.5 min-w-0 flex-1 truncate text-[12px] leading-5 transition-colors duration-200",
                  LABEL_TONE[step.state],
                )}
              >
                {step.state === "running" ? <Shimmer text={step.label} /> : step.label}
              </span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  )
}

export function PlanStrip({
  entries,
  label,
}: {
  entries: AcpPlanEntry[]
  label: string
}) {
  const [open, setOpen] = useState(false)
  if (entries.length === 0) return null
  const completed = entries.filter((e) => e.status === "completed").length
  const active = entries.find((e) => e.status === "in_progress")

  return (
    <div className="mx-3 mb-2 overflow-hidden rounded-[12px] border border-border/70 bg-foreground/[0.03] dark:bg-white/[0.04]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[11.5px] transition-colors duration-150 [@media(hover:hover)]:hover:bg-accent/40"
      >
        <ListChecks className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
        <span className="font-medium">{label}</span>
        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
          {completed}/{entries.length}
        </span>
        {active && (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            · {active.content}
          </span>
        )}
        <ChevronRight
          className={cn(
            "ml-auto size-3 shrink-0 text-muted-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
      </button>
      {open && (
        <div className="space-y-1 border-t border-border/50 px-2.5 py-2">
          {entries.map((entry, idx) => (
            <div key={idx} className="flex items-start gap-2 text-[11.5px] leading-snug">
              {entry.status === "completed" ? (
                <Check className="mt-0.5 size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
              ) : entry.status === "in_progress" ? (
                <Loader2 className="mt-0.5 size-3 shrink-0 animate-spin text-primary-text motion-reduce:animate-none" />
              ) : (
                <Circle className="mt-0.5 size-3 shrink-0 text-muted-foreground/50" />
              )}
              <span
                className={cn(
                  "min-w-0 flex-1 break-words",
                  entry.status === "completed" && "text-muted-foreground line-through",
                )}
              >
                {entry.content}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function previewPermissionDetail(req: AcpPermissionRequestEvent, cwd: string): ApprovalInput | null {
  const contentText = req.toolCall.content
    ?.filter(
      (c): c is Extract<typeof c, { type: "content" }> =>
        c.type === "content" && c.content.type === "text",
    )
    .map((c) => (c.content.type === "text" ? c.content.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim()
  if (contentText) return contentText

  if (req.toolCall.locations && req.toolCall.locations.length > 0) {
    return req.toolCall.locations
      .map((l) => relativeToCwd(l.path, cwd))
      .join("\n")
  }

  const raw = req.toolCall.rawInput
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    // A flat object reads as label/value fields, like the card's other inputs.
    const entries = Object.entries(raw as Record<string, unknown>)
    const flat = entries.every(([, v]) => v === null || ["string", "number", "boolean"].includes(typeof v))
    if (flat && entries.length > 0 && entries.length <= 6) {
      return entries.map(([k, v]) => [k, <span className="font-mono">{String(v)}</span>])
    }
  }
  if (raw && typeof raw === "object") {
    try {
      // Whole, however long: it is what the user approves, and the card scrolls.
      return JSON.stringify(raw, null, 2)
    } catch {
      return null
    }
  }
  return null
}

export function PermissionApprovalCard({
  queue,
  cwd,
  t,
  onRespond,
}: {
  queue: AcpPermissionRequestEvent[]
  cwd: string
  t: (key: string) => string
  onRespond: (requestId: string, optionId: string | null) => void
}) {
  const req = queue[0]
  const rootRef = useRef<HTMLDivElement>(null)
  // Decisions made while more requests kept the tray open, oldest first; they
  // fold into one line each above the next card, and clear when the tray closes.
  const [decided, setDecided] = useState<{ id: string; summary: string; approved: boolean }[]>([])
  if (!req && decided.length > 0) setDecided([])
  // Set when the user decides with focus inside the card, so the next request
  // takes focus instead of it falling back to the page.
  const refocusRef = useRef(false)
  const requestId = req?.requestId
  useEffect(() => {
    if (!requestId || !refocusRef.current) return
    refocusRef.current = false
    rootRef.current?.querySelector<HTMLElement>("section")?.focus()
  }, [requestId])
  if (!req) return null

  const detail = previewPermissionDetail(req, cwd)
  const title = req.toolCall.title || req.toolCall.toolName || t("chat.permission.toolFallback")
  const tool = req.toolCall.toolName || req.toolCall.kind
  const find = (kind: AcpPermissionOption["kind"]) => req.options.find((o) => o.kind === kind)
  const allowOnce = find("allow_once") ?? find("allow_always")
  const allowAlways = find("allow_always")
  const reject = find("reject_once") ?? find("reject_always")
  const [before, after] = t("approval.dontAsk").split("{tool}")

  return (
    <div
      ref={rootRef}
      role="alertdialog"
      aria-label={t("chat.permission.title")}
      // A recessed tray in the pane: the card is the one lit sheet on it.
      className="mx-3 mb-2 rounded-2xl bg-foreground/[0.04] p-1.5 ring-1 ring-foreground/[0.04] dark:bg-black/20 dark:ring-white/[0.04]"
    >
      {decided.length > 0 && (
        <ul className="px-2.5 pt-0.5 pb-1">
          {decided.map((d) => (
            <li
              key={d.id}
              className="flex min-w-0 items-center gap-2.5 py-1 text-[12px] leading-5 animate-in fade-in-0 slide-in-from-top-1 duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:slide-in-from-top-0"
            >
              {d.approved ? (
                <StepIcon state="done" />
              ) : (
                <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground/70">
                  <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                </span>
              )}
              <span className={cn("shrink-0", d.approved ? "text-foreground/80" : "text-muted-foreground")}>
                {t(d.approved ? "approval.allowed" : "approval.denied")}
              </span>
              <code
                className={cn(
                  "min-w-0 truncate font-mono text-[11.5px]",
                  d.approved ? "text-foreground" : "text-muted-foreground line-through decoration-muted-foreground/50",
                )}
              >
                {d.summary}
              </code>
            </li>
          ))}
        </ul>
      )}
      {queue.length > 1 && (
        <p className="px-2.5 pb-1.5 text-[11.5px] tabular-nums text-muted-foreground">
          {t("approval.waiting").replace("{count}", String(queue.length))}
        </p>
      )}
      <ApprovalCard
        // A new request is a new card: it enters, and its checkbox starts clear.
        key={req.requestId}
        className="animate-in fade-in-0 slide-in-from-bottom-2 blur-in-2 duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:slide-in-from-bottom-0 motion-reduce:blur-in-0"
        icon={<ToolKindIcon kind={(req.toolCall.kind ?? "other") as AcpToolKind} />}
        title={title}
        tag={tool && tool !== title ? tool : undefined}
        destructive={req.toolCall.kind === "delete"}
        input={detail ?? undefined}
        inputStyle={req.toolCall.kind === "execute" ? "command" : "code"}
        alwaysLabel={
          allowAlways && allowOnce !== allowAlways && tool ? (
            <>
              {before}
              <code className="font-mono">{tool}</code>
              {after}
            </>
          ) : undefined
        }
        labels={{
          allow: t("approval.allow"),
          deny: t("approval.deny"),
          hold: t("approval.hold"),
          holdAria: t("approval.holdAria"),
          destructive: t("approval.destructive"),
          asksEveryTime: t("approval.asksEveryTime"),
        }}
        allowDisabled={!allowOnce}
        onRespond={(approved, always) => {
          refocusRef.current = !!rootRef.current?.contains(document.activeElement)
          if (queue.length > 1) {
            const raw = req.toolCall.rawInput as Record<string, unknown> | undefined
            const named = ["command", "cmd", "path", "file_path", "url", "pattern"]
              .map((k) => raw?.[k])
              .find((v): v is string => typeof v === "string" && v.trim() !== "")
            const path = req.toolCall.locations?.[0]?.path
            const summary = named?.trim() || (path ? relativeToCwd(path, cwd) : title)
            setDecided((list) => [...list.filter((d) => d.id !== req.requestId), { id: req.requestId, summary, approved }])
          }
          const option = approved ? (always && allowAlways ? allowAlways : allowOnce) : reject
          onRespond(req.requestId, option?.optionId ?? null)
        }}
      />
    </div>
  )
}
