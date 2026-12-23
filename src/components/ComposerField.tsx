// Chips pop in inside the field and shrink away, after DesignBookmark's Tag Input
// (https://designbookmark.com/motion#db-tag-input), done with CSS transitions and WAAPI.
import { Quote, Reply, X } from "lucide-react"
import { useLayoutEffect, useRef, useState, type ReactNode } from "react"

import { replyExcerpt, type ComposerRef } from "@/lib/message-quote"
import { cn } from "@/lib/utils"

const EASE = "cubic-bezier(0.23, 1, 0.32, 1)"
/** px: the row's gap and the field's inner padding, as in the classes below. */
const GAP = 4
const PAD = 8
/** px: the textarea's own side padding plus the caret. */
const TEXT_PAD = 14

let canvas: HTMLCanvasElement | null = null
function textWidth(text: string, font: string): number {
  canvas ??= document.createElement("canvas")
  const ctx = canvas.getContext("2d")
  if (!ctx) return 0
  ctx.font = font
  return ctx.measureText(text).width
}

/**
 * The composer's one rounded field. Quote and reply chips get a row of their own on top;
 * below them it reads `[attach] [text] [send]`, and once the text no longer fits beside the
 * buttons it takes the whole row from the field's left edge, the buttons moving under it.
 */
export function ComposerField({
  attach,
  action,
  draft,
  refs,
  onRemoveRef,
  removeLabel,
  textareaRef,
  dragOver,
  children,
}: {
  attach: ReactNode
  action: ReactNode
  draft: string
  refs: readonly ComposerRef[]
  onRemoveRef: (ref: ComposerRef) => void
  removeLabel: (ref: ComposerRef) => string
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  dragOver?: boolean
  /** The textarea. */
  children: ReactNode
}) {
  const shellRef = useRef<HTMLDivElement>(null)
  const attachRef = useRef<HTMLDivElement>(null)
  const actionRef = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(false)
  const [width, setWidth] = useState(0)

  useLayoutEffect(() => {
    const shell = shellRef.current
    if (!shell || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => setWidth(shell.clientWidth))
    ro.observe(shell)
    return () => ro.disconnect()
  }, [])

  // Decided from widths, not from the textarea's own wrapping: the wide layout gives the
  // text more room, so asking the textarea would flip back and forth on the boundary.
  useLayoutEffect(() => {
    const shell = shellRef.current
    const ta = textareaRef.current
    if (!shell || !ta) return
    const room =
      shell.clientWidth - PAD - (attachRef.current?.offsetWidth ?? 0) - (actionRef.current?.offsetWidth ?? 0) - GAP * 2
    const text = textWidth(draft, getComputedStyle(ta).font) + TEXT_PAD
    setWide(draft.includes("\n") || text > room)
  }, [draft, width, textareaRef])

  return (
    <div
      ref={shellRef}
      data-wide={wide || undefined}
      className={cn(
        "group/field glass-sheet grid grid-cols-[auto_minmax(0,1fr)_auto] items-end gap-x-1 rounded-[20px] p-1 transition-[border-color,outline-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] outline-3 outline-transparent focus-within:border-ring focus-within:outline-ring/50",
        dragOver && "border-primary/70 outline-primary/25",
      )}
    >
      {/* Chips always sit on their own row above the text, never beside it. */}
      {refs.length > 0 && (
        <div className="col-span-3 row-start-1 flex min-w-0 flex-wrap items-center gap-1 px-0.5 pt-0.5 pb-1">
          {refs.map((ref) => (
            <RefChip key={`${ref.kind}:${ref.id}:${ref.text}`} item={ref} label={removeLabel(ref)} onRemove={onRemoveRef} />
          ))}
        </div>
      )}
      <div ref={attachRef} className="col-start-1 row-start-2 flex group-data-wide/field:row-start-3">
        {attach}
      </div>
      <div className="col-start-2 row-start-2 flex min-w-0 group-data-wide/field:col-span-3 group-data-wide/field:col-start-1">
        {children}
      </div>
      <div ref={actionRef} className="col-start-3 row-start-2 flex group-data-wide/field:row-start-3">
        {action}
      </div>
    </div>
  )
}

function RefChip({
  item,
  label,
  onRemove,
}: {
  item: ComposerRef
  label: string
  onRemove: (ref: ComposerRef) => void
}) {
  const ref = useRef<HTMLSpanElement>(null)
  const leaving = useRef(false)
  const Icon = item.kind === "reply" ? Reply : Quote
  // Quotes keep their markdown for sending; the chip shows it plain, like a reply.
  const text = replyExcerpt(item.text).replace(/\s+/g, " ")

  function remove() {
    const el = ref.current
    if (leaving.current) return
    leaving.current = true
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    if (!el || reduce || typeof el.animate !== "function") {
      onRemove(item)
      return
    }
    // Shrinks its width away so the chips and text after it slide over.
    const anim = el.animate(
      [
        { width: `${el.offsetWidth}px`, opacity: 1, transform: "scale(1)", marginRight: "0px" },
        { width: "0px", opacity: 0, transform: "scale(0.9)", marginRight: `-${GAP}px` },
      ],
      { duration: 180, easing: EASE, fill: "forwards" },
    )
    anim.onfinish = () => onRemove(item)
  }

  return (
    <span
      ref={ref}
      title={item.text}
      className="inline-flex h-6 max-w-[180px] shrink-0 items-center gap-1 overflow-hidden whitespace-nowrap rounded-[8px] bg-foreground/[0.07] pl-2 pr-0.5 text-[12px] font-medium text-foreground transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] starting:scale-90 starting:opacity-0 motion-reduce:transition-none dark:bg-white/[0.09]"
    >
      <Icon className="size-3 shrink-0 text-muted-foreground" strokeWidth={2} aria-hidden="true" />
      <span className="min-w-0 truncate">{text}</span>
      <button
        type="button"
        onClick={remove}
        aria-label={`${label}: ${text}`}
        className="flex size-5 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-foreground/[0.08] [@media(hover:hover)]:hover:text-foreground"
      >
        <X className="size-3" strokeWidth={2.2} aria-hidden="true" />
      </button>
    </span>
  )
}
