import { Fragment, useState } from "react"
import { Check, Copy } from "lucide-react"
import { openExternal } from "@/lib/runtime"
import { IconSwap } from "./motion"

type Block =
  | { kind: "code"; lang: string; code: string }
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] }
  | { kind: "quote"; lines: string[] }
  | { kind: "hr" }
  | { kind: "p"; lines: string[] }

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

    const fence = line.match(/^\s*```([a-zA-Z0-9_+#.-]*)\s*$/)
    if (fence) {
      const lang = fence[1] ?? ""
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ kind: "code", lang, code: codeLines.join("\n") })
      continue
    }

    if (/^[-*_]{3,}$/.test(trimmed)) {
      blocks.push({ kind: "hr" })
      i += 1
      continue
    }

    const heading = line.match(/^(#{1,3})\s+(.+)$/)
    if (heading) {
      blocks.push({
        kind: "heading",
        level: heading[1].length as 1 | 2 | 3,
        text: heading[2].trim(),
      })
      i += 1
      continue
    }

    if (/^\s*>\s?/.test(line)) {
      const qLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ""))
        i += 1
      }
      blocks.push({ kind: "quote", lines: qLines })
      continue
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ""))
        i += 1
      }
      blocks.push({ kind: "ul", items })
      continue
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""))
        i += 1
      }
      blocks.push({ kind: "ol", items })
      continue
    }

    const pLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^#{1,3}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^[-*_]{3,}$/.test(lines[i].trim())
    ) {
      pLines.push(lines[i])
      i += 1
    }
    if (pLines.length > 0) blocks.push({ kind: "p", lines: pLines })
  }

  return blocks
}

const INLINE_RE =
  /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|\*[^*\n]+\*)/g

function renderInline(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  let last = 0
  let match: RegExpExecArray | null
  let key = 0
  INLINE_RE.lastIndex = 0

  while ((match = INLINE_RE.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(text.slice(last, match.index))
    }
    const token = match[0]
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key++}
          className="rounded bg-foreground/[0.07] px-1 py-px font-mono text-[11.5px] dark:bg-white/[0.09]"
        >
          {token.slice(1, -1)}
        </code>,
      )
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key++} className="font-semibold">
          {token.slice(2, -2)}
        </strong>,
      )
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>)
    } else if (token.startsWith("[")) {
      const link = token.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/)
      if (link) {
        const [, label, href] = link
        nodes.push(
          <button
            key={key++}
            type="button"
            onClick={() => openExternal(href)}
            className="underline decoration-muted-foreground/60 underline-offset-2 transition-colors duration-150 [@media(hover:hover)]:hover:text-primary-text [@media(hover:hover)]:hover:decoration-current"
          >
            {label}
          </button>,
        )
      } else {
        nodes.push(token)
      }
    }
    last = match.index + token.length
  }

  if (last < text.length) nodes.push(text.slice(last))
  return nodes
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

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    } catch {
      /* clipboard blocked */
    }
  }

  return (
    <div className="my-1.5 overflow-hidden rounded-[10px] border border-border/70 bg-foreground/[0.04] dark:bg-black/25">
      <div className="flex items-center justify-between border-b border-border/50 px-2.5 py-1 text-[10.5px] text-muted-foreground">
        <span className="font-mono uppercase tracking-wide">{lang || "code"}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label={copied ? copiedLabel : copyLabel}
          title={copied ? copiedLabel : copyLabel}
          className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[10.5px] text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground"
        >
          <IconSwap
            on={copied}
            a={<Copy className="size-3" />}
            b={<Check className="size-3 text-emerald-500" />}
          />
        </button>
      </div>
      <pre className="overflow-x-auto px-2.5 py-2 font-mono text-[11.5px] leading-[1.5]">
        <code>{code}</code>
      </pre>
    </div>
  )
}

export function ChatMarkdown({
  content,
  copyLabel = "Copy",
  copiedLabel = "Copied",
}: {
  content: string
  copyLabel?: string
  copiedLabel?: string
}) {
  const blocks = parseBlocks(content)
  return (
    <div className="space-y-2 break-words text-[13px] leading-[1.55]">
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
                    ? "pt-1 text-[14.5px] font-semibold tracking-tight"
                    : block.level === 2
                      ? "pt-0.5 text-[13.5px] font-semibold tracking-tight"
                      : "text-[13px] font-semibold"
                }
              >
                {renderInline(block.text)}
              </div>
            )
          case "ul":
            return (
              <ul key={idx} className="list-disc space-y-1 pl-4">
                {block.items.map((item, j) => (
                  <li key={j}>{renderInline(item)}</li>
                ))}
              </ul>
            )
          case "ol":
            return (
              <ol key={idx} className="list-decimal space-y-1 pl-4">
                {block.items.map((item, j) => (
                  <li key={j}>{renderInline(item)}</li>
                ))}
              </ol>
            )
          case "quote":
            return (
              <blockquote
                key={idx}
                className="border-l-2 border-border pl-2.5 text-muted-foreground"
              >
                {block.lines.map((line, j) => (
                  <Fragment key={j}>
                    {j > 0 && <br />}
                    {renderInline(line)}
                  </Fragment>
                ))}
              </blockquote>
            )
          case "hr":
            return <hr key={idx} className="border-border/70" />
          case "p":
            return (
              <p key={idx} className="whitespace-pre-wrap">
                {block.lines.map((line, j) => (
                  <Fragment key={j}>
                    {j > 0 && <br />}
                    {renderInline(line)}
                  </Fragment>
                ))}
              </p>
            )
        }
      })}
    </div>
  )
}
