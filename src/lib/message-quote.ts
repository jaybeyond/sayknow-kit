import { useCallback, useEffect, useRef, useState, type RefObject } from "react"

/** A reply carries a short excerpt; the full message is already in the model's context. */
const REPLY_EXCERPT_MAX = 280
/** Leading characters of a quote used to find the message it came from. */
const QUOTE_KEY_LENGTH = 60

/** A quote or reply riding in the composer as a chip, sent ahead of the typed text. */
export type ComposerRef = { kind: "quote" | "reply"; id: string; text: string }

/** Markdown blockquote of `text`. */
export function toQuote(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n")
}

/** The message as sent: every chip's text as one leading quote, then what was typed (if anything). */
export function withRefs(text: string, refs: readonly ComposerRef[]): string {
  if (!refs.length) return text
  const quote = toQuote(refs.map((r) => r.text.trim()).join("\n\n"))
  return text ? `${quote}\n\n${text}` : quote
}

/** Adds a chip: a reply replaces the earlier reply, the same text is never quoted twice. */
export function addRef(refs: readonly ComposerRef[], ref: ComposerRef): ComposerRef[] {
  const rest = refs.filter((r) => (ref.kind === "reply" ? r.kind !== "reply" : r.text !== ref.text))
  return [...rest, ref]
}

/** A sent message opened for editing: its leading quote back as a chip, the rest as the draft. */
export function refsFromMessage(id: string, content: string): { refs: ComposerRef[]; draft: string } {
  const split = splitQuote(content)
  return split ? { refs: [{ kind: "quote", id, text: split.quote }], draft: split.body } : { refs: [], draft: content }
}

/** Short plain excerpt: links keep their label, code and emphasis marks drop. */
export function replyExcerpt(text: string): string {
  const trimmed = text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[`*]+/g, "")
    .trim()
  return trimmed.length > REPLY_EXCERPT_MAX ? `${trimmed.slice(0, REPLY_EXCERPT_MAX).trimEnd()}…` : trimmed
}

/** What the reader selected inside one message, or null when the selection is elsewhere. */
export function selectedTextIn(root: HTMLElement | null, id: string): string | null {
  const el = root?.querySelector(`[data-msg-id="${CSS.escape(id)}"]`)
  const sel = window.getSelection()
  if (!el || !sel || sel.isCollapsed || !el.contains(sel.anchorNode) || !el.contains(sel.focusNode)) return null
  return sel.toString().trim() || null
}

/** A leading blockquote, split from the text after it. */
export function splitQuote(content: string): { quote: string; body: string } | null {
  const lines = content.split("\n")
  let n = 0
  while (n < lines.length && /^>( |$)/.test(lines[n])) n++
  const quote = lines
    .slice(0, n)
    .map((line) => line.replace(/^> ?/, ""))
    .join("\n")
    .trim()
  if (!quote) return null
  return { quote, body: lines.slice(n).join("\n").replace(/^\n+/, "") }
}

/** Markdown marks and spacing dropped, so selected rendered text matches its source. */
function plain(text: string): string {
  return text.replace(/[*_`#>~[\]()]/g, "").replace(/\s+/g, " ").trim().toLowerCase()
}

/** The latest message before `before` whose text contains `quote`. */
export function findQuoted(
  messages: readonly { id: string; content: string }[],
  before: number,
  quote: string,
): string | null {
  const key = plain(quote.replace(/…$/, "")).slice(0, QUOTE_KEY_LENGTH)
  if (!key) return null
  for (let i = before - 1; i >= 0; i--) {
    if (plain(messages[i].content).includes(key)) return messages[i].id
  }
  return null
}

/** Scrolls a message into view and marks it briefly. */
export function useJumpToMessage(scrollRef: RefObject<HTMLElement | null>) {
  const [flashId, setFlashId] = useState<string | null>(null)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const jump = useCallback(
    (id: string) => {
      const el = scrollRef.current?.querySelector(`[data-msg-id="${CSS.escape(id)}"]`)
      if (!el) return
      const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
      el.scrollIntoView?.({ block: "center", behavior: reduce ? "auto" : "smooth" })
      setFlashId(id)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setFlashId((c) => (c === id ? null : c)), 1200)
    },
    [scrollRef],
  )
  return { flashId, jump }
}
