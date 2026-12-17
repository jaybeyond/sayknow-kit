import { useMemo, useState } from "react"
import {
  ArrowRightLeft,
  Check,
  ChevronRight,
  Circle,
  Copy,
  FilePen,
  FileText,
  Globe,
  ListChecks,
  Loader2,
  Search,
  ShieldAlert,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import type { ChatToolDiff, ChatToolRecord } from "@/lib/chat-history"
import {
  relativeToCwd,
  type AcpPermissionOption,
  type AcpPermissionRequestEvent,
  type AcpPlanEntry,
  type AcpToolKind,
} from "@/lib/skc"
import { cn } from "@/lib/utils"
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
          {relativeToCwd(diff.path, cwd)}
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

function ToolCallRow({
  tool,
  cwd,
  copyLabel,
  copiedLabel,
}: {
  tool: ChatToolRecord
  cwd: string
  copyLabel: string
  copiedLabel: string
}) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const hasDetails = !!(tool.output || tool.diffs?.length || tool.locations?.length)
  const running = tool.status === "pending" || tool.status === "in_progress"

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
    <div className="w-full rounded-[10px] border border-border/60 bg-foreground/[0.025] dark:bg-white/[0.03]">
      <button
        type="button"
        disabled={!hasDetails}
        onClick={() => hasDetails && setOpen((v) => !v)}
        aria-expanded={hasDetails ? open : undefined}
        className={cn(
          "flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[11.5px] transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]",
          hasDetails && "[@media(hover:hover)]:hover:bg-accent/40",
        )}
      >
        <ToolKindIcon kind={tool.kind} />
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-foreground/90">
          {tool.title}
        </span>
        {tool.diffs && tool.diffs.length > 0 && (
          <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-px text-[10px] font-medium tabular-nums text-primary-text">
            {tool.diffs.length} diff
          </span>
        )}
        <span className="shrink-0">
          {running ? (
            <Loader2 className="size-3 animate-spin text-muted-foreground motion-reduce:animate-none" />
          ) : tool.status === "failed" ? (
            <X className="size-3 text-destructive" strokeWidth={2.25} />
          ) : (
            <Check className="size-3 text-emerald-600 dark:text-emerald-400" strokeWidth={2.25} />
          )}
        </span>
        {hasDetails && (
          <ChevronRight
            className={cn(
              "size-3 shrink-0 text-muted-foreground transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
        )}
      </button>

      {open && hasDetails && (
        <div className="space-y-2 border-t border-border/50 px-2.5 py-2">
          {tool.locations && tool.locations.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {tool.locations.map((loc) => (
                <span
                  key={loc.path}
                  className="max-w-full truncate rounded bg-foreground/[0.06] px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground dark:bg-white/[0.07]"
                >
                  {relativeToCwd(loc.path, cwd)}
                  {loc.line ? `:${loc.line}` : ""}
                </span>
              ))}
            </div>
          )}

          {tool.diffs?.map((diff) => (
            <DiffBlock key={diff.path} diff={diff} cwd={cwd} />
          ))}

          {tool.output && (
            <div className="relative overflow-hidden rounded-lg border border-border/60 bg-background/60">
              <button
                type="button"
                onClick={() => void copyOutput()}
                aria-label={copied ? copiedLabel : copyLabel}
                title={copied ? copiedLabel : copyLabel}
                className="absolute right-1.5 top-1.5 rounded p-1 text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground"
              >
                <IconSwap
                  on={copied}
                  a={<Copy className="size-3" />}
                  b={<Check className="size-3 text-emerald-500" />}
                />
              </button>
              <pre className="max-h-44 overflow-auto px-2 py-1.5 pr-8 font-mono text-[11px] leading-[1.45] whitespace-pre-wrap break-words text-muted-foreground">
                {tool.output}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function ToolCallList({
  tools,
  cwd,
  copyLabel,
  copiedLabel,
}: {
  tools: ChatToolRecord[]
  cwd: string
  copyLabel: string
  copiedLabel: string
}) {
  if (tools.length === 0) return null
  return (
    <div className="w-full space-y-1 px-0.5">
      {tools.map((tool) => (
        <ToolCallRow
          key={tool.id}
          tool={tool}
          cwd={cwd}
          copyLabel={copyLabel}
          copiedLabel={copiedLabel}
        />
      ))}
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

function previewPermissionDetail(req: AcpPermissionRequestEvent, cwd: string): string | null {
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

  if (req.toolCall.rawInput && typeof req.toolCall.rawInput === "object") {
    try {
      const json = JSON.stringify(req.toolCall.rawInput, null, 2)
      return json.length > 400 ? json.slice(0, 399) + "…" : json
    } catch {
      return null
    }
  }
  return null
}

function optionLabel(opt: AcpPermissionOption, t: (key: string) => string): string {
  switch (opt.kind) {
    case "allow_once":
      return t("chat.permission.allowOnce")
    case "allow_always":
      return t("chat.permission.allowAlways")
    case "reject_once":
      return t("chat.permission.rejectOnce")
    case "reject_always":
      return t("chat.permission.rejectAlways")
    default:
      return opt.name
  }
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
  if (!req) return null
  const detail = previewPermissionDetail(req, cwd)
  const title = req.toolCall.title || req.toolCall.toolName || t("chat.permission.toolFallback")

  return (
    <div
      role="alertdialog"
      aria-label={t("chat.permission.title")}
      className="mx-3 mb-2 rounded-[14px] border border-amber-500/45 bg-popover/95 p-2.5 shadow-sm animate-in fade-in zoom-in-95 duration-150 motion-reduce:animate-none"
    >
      <div className="flex items-center gap-1.5">
        <ShieldAlert
          className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
          strokeWidth={2}
        />
        <span className="text-[12px] font-semibold leading-tight text-foreground">
          {t("chat.permission.title")}
        </span>
        {req.toolCall.toolName && (
          <span className="rounded border border-border/60 bg-background/70 px-1.5 py-px font-mono text-[10.5px] font-medium text-foreground/85">
            {req.toolCall.toolName}
          </span>
        )}
        {queue.length > 1 && (
          <span className="ml-auto rounded-full bg-amber-500/20 px-1.5 py-px text-[10.5px] font-medium tabular-nums text-amber-800 dark:text-amber-300">
            1 / {queue.length}
          </span>
        )}
      </div>

      <p className="mt-1 break-words text-[12px] font-medium leading-snug text-foreground/95">
        {title}
      </p>

      {detail && (
        <pre className="mt-1.5 max-h-24 overflow-auto rounded-lg border border-border/70 bg-foreground/[0.04] px-2 py-1.5 font-mono text-[11px] leading-[1.45] whitespace-pre-wrap break-all text-foreground/90 dark:bg-black/30">
          {detail}
        </pre>
      )}

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {req.options.map((opt) => {
          const isPrimary = opt.kind === "allow_once"
          const isSecondary = opt.kind === "allow_always"
          const isReject = opt.kind === "reject_once" || opt.kind === "reject_always"
          return (
            <Button
              key={opt.optionId}
              type="button"
              size="sm"
              variant={isPrimary ? "default" : isSecondary ? "secondary" : "ghost"}
              onClick={() => onRespond(req.requestId, opt.optionId)}
              className={cn(
                "h-7 rounded-lg px-2.5 text-[11.5px] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100",
                isReject &&
                  "text-destructive [@media(hover:hover)]:hover:bg-destructive/12 [@media(hover:hover)]:hover:text-destructive",
              )}
            >
              {optionLabel(opt, t)}
            </Button>
          )
        })}
      </div>
    </div>
  )
}
