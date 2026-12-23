import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react"
import { Check, Copy } from "lucide-react"
import { openExternal } from "@/lib/runtime"
import { isSafeHttpUrl, looksLikePath, openChatPath, PROSE_LINK_RE, trimTrailingPunctuation, useResolvedPath } from "@/lib/chat-paths"
import { cn } from "@/lib/utils"
import { IconSwap } from "./motion"

type Block =
  | { kind: "code"; lang: string; code: string }
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] }
  | { kind: "quote"; lines: string[] }
  | { kind: "hr" }
  | { kind: "p"; lines: string[] }

const OPEN_FENCE_RE = /^\s*(`{3,})([^`]*)$/
const HR_RE = /^[-*_]{3,}$/
const HEADING_RE = /^(#{1,3})\s+(\S.*)$/
const QUOTE_RE = /^\s*>\s?/
const UL_RE = /^\s*[-*+]\s+/
const OL_RE = /^\s*\d+\.\s+/

function isClosingFence(line: string, minTicks: number): boolean {
  const trimmed = line.trim()
  return trimmed.length >= minTicks && /^`+$/.test(trimmed)
}

function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n/g, "\n").split("\n")
  const blocks: Block[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    const fence = line.match(OPEN_FENCE_RE)
    if (fence) {
      const minTicks = fence[1].length
      const lang = fence[2].trim().split(/\s+/)[0] ?? ""
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !isClosingFence(lines[i], minTicks)) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ kind: "code", lang, code: codeLines.join("\n") })
      continue
    }

    if (HR_RE.test(trimmed)) {
      blocks.push({ kind: "hr" })
      i += 1
      continue
    }

    const heading = line.match(HEADING_RE)
    if (heading) {
      blocks.push({
        kind: "heading",
        level: heading[1].length as 1 | 2 | 3,
        text: heading[2].trim(),
      })
      i += 1
      continue
    }

    if (QUOTE_RE.test(line)) {
      const qLines: string[] = []
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        qLines.push(lines[i].replace(QUOTE_RE, ""))
        i += 1
      }
      blocks.push({ kind: "quote", lines: qLines })
      continue
    }

    if (UL_RE.test(line)) {
      const items: string[] = []
      while (i < lines.length && UL_RE.test(lines[i])) {
        items.push(lines[i].replace(UL_RE, ""))
        i += 1
      }
      blocks.push({ kind: "ul", items })
      continue
    }

    if (OL_RE.test(line)) {
      const items: string[] = []
      while (i < lines.length && OL_RE.test(lines[i])) {
        items.push(lines[i].replace(OL_RE, ""))
        i += 1
      }
      blocks.push({ kind: "ol", items })
      continue
    }

    const pLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !OPEN_FENCE_RE.test(lines[i]) &&
      !HEADING_RE.test(lines[i]) &&
      !QUOTE_RE.test(lines[i]) &&
      !UL_RE.test(lines[i]) &&
      !OL_RE.test(lines[i]) &&
      !HR_RE.test(lines[i].trim())
    ) {
      pLines.push(lines[i])
      i += 1
    }
    if (pLines.length > 0) {
      blocks.push({ kind: "p", lines: pLines })
    } else {
      blocks.push({ kind: "p", lines: [lines[i]] })
      i += 1
    }
  }

  return blocks
}

// Every branch stops at its own opening character or a bound, so a long run of
// backticks or brackets cannot make a match quadratic. A lone backtick run is text.
const INLINE_RE = /(`+)(?:[^`]+\1)?|\*\*[^*]+\*\*|\[[^[\]]+\]\([^)\s]{1,2048}\)|\*[^*\n]+\*/g

const LINK_CLASS =
  "inline max-w-full cursor-pointer text-left wrap-anywhere underline decoration-muted-foreground/60 underline-offset-2 outline-none transition-colors duration-150 focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none [@media(hover:hover)]:hover:text-primary-text [@media(hover:hover)]:hover:decoration-current"

function UrlLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <button type="button" title={href} onClick={() => void openExternal(href)} className={LINK_CLASS}>
      {children}
    </button>
  )
}

/** A local file or folder named in chat: a link once the disk confirms it exists, plain text otherwise. */
export function FileLink({
  path,
  cwd,
  children,
  className,
}: {
  path: string
  cwd?: string
  children: React.ReactNode
  className?: string
}) {
  const resolved = useResolvedPath(path, cwd)
  if (!resolved) return <>{children}</>
  return (
    <button
      type="button"
      title={resolved}
      onClick={() => void openChatPath(resolved)}
      className={cn(LINK_CLASS, className)}
    >
      {children}
    </button>
  )
}

/** `package.json:12` reads like a URL scheme but names a line in a file. */
const FILE_LINE_RE = /^[^/:\s]+\.[a-z\d]{1,10}(?::\d+){1,2}$/i

const NAMES_URL_RE = /^(?:[a-z][a-z\d+.-]*:\/\/|www\.)/i

/** A label as the reader takes it: code and emphasis marks do not change what it names. */
const plainLabel = (label: string) => label.replace(/[`*]/g, "").trim()

/** Where a web link really goes, when its label names a file or another site. */
function disguisedHost(label: string, href: string): string | null {
  const { host } = new URL(href)
  const text = plainLabel(label).toLowerCase()
  if (!looksLikePath(text) && !NAMES_URL_RE.test(text)) return null
  const named = text.replace(/^[a-z][a-z\d+.-]*:\/\//, "").split(/[/?#]/)[0]
  return named === host || named === host.replace(/^www\./, "") ? null : host
}

/** Whether a file link's label names some other file, or a web site. */
function disguisesPath(label: string, path: string): boolean {
  const text = plainLabel(label)
  if (NAMES_URL_RE.test(text)) return true
  if (!looksLikePath(text)) return false
  const bare = (s: string) => s.replace(/(?:#L.*|(?::\d+){1,2})$/, "").replace(/^\.\//, "").replace(/\/$/, "")
  return !`/${bare(path)}`.endsWith(`/${bare(text)}`)
}

/** Bare URLs and absolute paths in prose become links; the rest stays text. */
function linkifyProse(text: string, cwd: string | undefined, key: () => number): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  let last = 0
  let match: RegExpExecArray | null
  PROSE_LINK_RE.lastIndex = 0
  while ((match = PROSE_LINK_RE.exec(text)) !== null) {
    const [, lead, url, path] = match
    const start = match.index + lead.length
    const target = trimTrailingPunctuation(url ?? path)
    if (start > last) nodes.push(text.slice(last, start))
    if (url && isSafeHttpUrl(target)) {
      nodes.push(<UrlLink key={key()} href={target}>{target}</UrlLink>)
    } else if (url) {
      nodes.push(target)
    } else {
      nodes.push(<FileLink key={key()} path={target} cwd={cwd}>{target}</FileLink>)
    }
    last = start + target.length
    PROSE_LINK_RE.lastIndex = last
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

function renderInline(text: string, cwd?: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  let last = 0
  let match: RegExpExecArray | null
  let k = 0
  const key = () => k++
  INLINE_RE.lastIndex = 0

  while ((match = INLINE_RE.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(...linkifyProse(text.slice(last, match.index), cwd, key))
    }
    const token = match[0]
    if (match[1] === token) {
      nodes.push(token)
    } else if (token.startsWith("`") && token.endsWith("`")) {
      const ticks = match[1]?.length ?? 1
      const inner = token.slice(ticks, -ticks)
      const code = (
        <code
          key={key()}
          className="wrap-anywhere rounded bg-foreground/[0.07] px-1 py-px font-mono text-[11.5px] dark:bg-white/[0.09]"
        >
          {inner}
        </code>
      )
      nodes.push(
        isSafeHttpUrl(inner) && /^https?:\/\/\S+$/.test(inner) ? (
          <UrlLink key={key()} href={inner}>{code}</UrlLink>
        ) : (
          <FileLink key={key()} path={inner} cwd={cwd}>{code}</FileLink>
        ),
      )
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key()} className="font-semibold">
          {token.slice(2, -2)}
        </strong>,
      )
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key()}>{token.slice(1, -1)}</em>)
    } else if (token.startsWith("[")) {
      const [, label, href] = token.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/)!
      if (/^https?:\/\//i.test(href)) {
        const host = isSafeHttpUrl(href) ? disguisedHost(label, href) : null
        nodes.push(
          isSafeHttpUrl(href) ? (
            <UrlLink key={key()} href={href.replace(/^https?/i, (scheme) => scheme.toLowerCase())}>{host ? `${label} (${host})` : label}</UrlLink>
          ) : (
            token
          ),
        )
      } else if (/^[a-z][a-z\d+.-]*:/i.test(href) && !href.startsWith("file://") && !FILE_LINE_RE.test(href)) {
        // javascript:, data: and the like never become anything clickable.
        nodes.push(token)
      } else {
        const path = href.startsWith("file://") ? safeDecode(href.slice("file://".length)) : href
        // A label naming one file must not open another.
        nodes.push(
          <FileLink key={key()} path={path} cwd={cwd}>
            {disguisesPath(label, path) ? `${label} (${path})` : label}
          </FileLink>,
        )
      }
    }
    last = match.index + token.length
  }

  if (last < text.length) nodes.push(...linkifyProse(text.slice(last), cwd, key))
  return nodes
}

function safeDecode(s: string): string {
  try {
    return decodeURI(s)
  } catch {
    return s
  }
}

function CodeBlock({
  lang,
  code,
  copyLabel,
  copiedLabel,
}: {
  lang: string
  code: string
  copyLabel: string
  copiedLabel: string
}) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    },
    [],
  )

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        setCopied(false)
      }, 1200)
    } catch {
      /* clipboard blocked */
    }
  }

  return (
    <div className="my-1.5 max-w-full overflow-hidden rounded-[10px] border border-border/70 bg-foreground/[0.04] dark:bg-black/25">
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border/50 px-2.5 py-1 text-[10.5px] text-muted-foreground">
        <span className="min-w-0 truncate font-mono uppercase tracking-wide">{lang || "code"}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label={copied ? copiedLabel : copyLabel}
          title={copied ? copiedLabel : copyLabel}
          className="inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-[10.5px] text-muted-foreground outline-none transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground"
        >
          <IconSwap
            on={copied}
            a={<Copy className="size-3" />}
            b={<Check className="size-3 text-emerald-500" />}
          />
        </button>
      </div>
      <pre className="max-w-full overflow-x-auto px-2.5 py-2 font-mono text-[11.5px] leading-[1.5]">
        <code>{code}</code>
      </pre>
    </div>
  )
}

export const ChatMarkdown = memo(function ChatMarkdown({
  content,
  cwd,
  copyLabel = "Copy",
  copiedLabel = "Copied",
}: {
  content: string
  /** Workspace that relative file paths in the answer are resolved against. */
  cwd?: string
  copyLabel?: string
  copiedLabel?: string
}) {
  const blocks = useMemo(() => parseBlocks(content), [content])
  return (
    <div className="min-w-0 max-w-full space-y-1.5 wrap-anywhere text-[13px] leading-[1.5]">
      {blocks.map((block, idx) => {
        switch (block.kind) {
          case "code":
            return (
              <CodeBlock
                key={idx}
                lang={block.lang}
                code={block.code}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
              />
            )
          case "heading":
            return (
              <div
                key={idx}
                className={
                  block.level === 1
                    ? "min-w-0 pt-1 text-[14.5px] font-semibold tracking-tight"
                    : block.level === 2
                      ? "min-w-0 pt-0.5 text-[13.5px] font-semibold tracking-tight"
                      : "min-w-0 text-[13px] font-semibold"
                }
              >
                {renderInline(block.text, cwd)}
              </div>
            )
          case "ul":
            return (
              <ul key={idx} className="min-w-0 list-disc space-y-1 pl-4">
                {block.items.map((item, j) => (
                  <li key={j}>{renderInline(item, cwd)}</li>
                ))}
              </ul>
            )
          case "ol":
            return (
              <ol key={idx} className="min-w-0 list-decimal space-y-1 pl-4">
                {block.items.map((item, j) => (
                  <li key={j}>{renderInline(item, cwd)}</li>
                ))}
              </ol>
            )
          case "quote":
            return (
              <blockquote
                key={idx}
                className="min-w-0 border-l-2 border-border pl-2.5 text-muted-foreground"
              >
                {block.lines.map((line, j) => (
                  <Fragment key={j}>
                    {j > 0 && <br />}
                    {renderInline(line, cwd)}
                  </Fragment>
                ))}
              </blockquote>
            )
          case "hr":
            return <hr key={idx} className="border-border/70" />
          case "p":
            return (
              <p key={idx} className="min-w-0 whitespace-pre-wrap">
                {block.lines.map((line, j) => (
                  <Fragment key={j}>
                    {j > 0 && <br />}
                    {renderInline(line, cwd)}
                  </Fragment>
                ))}
              </p>
            )
        }
      })}
    </div>
  )
})
