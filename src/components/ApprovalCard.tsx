// Adapted from Kokonut UI's AI Tool Approval (https://kokonutui.com), MIT licence:
// one card per decision, the input shown as code or fields, Deny beside Allow,
// and a press-and-hold Allow for destructive calls. Restyled to the app's
// glass and tokens; motion is CSS instead of motion/react.
import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

const HOLD_MS = 900

const press = "active:scale-[0.97] motion-reduce:active:scale-100"

/** Allow for destructive calls: the red fill wipes across while held and runs
 *  back quickly when let go early, so a slip never confirms. */
function HoldToAllow({
  label,
  ariaLabel,
  disabled,
  onConfirm,
}: {
  label: string
  ariaLabel: string
  disabled?: boolean
  onConfirm: () => void
}) {
  const [holding, setHolding] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const stop = () => {
    setHolding(false)
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }
  const start = () => {
    // A key and a pointer can both start a hold; keep only one timer.
    if (timer.current) clearTimeout(timer.current)
    setHolding(true)
    timer.current = setTimeout(() => {
      timer.current = null
      setHolding(false)
      onConfirm()
    }, HOLD_MS)
  }
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
  }, [])
  // A disabled button gets no pointer or key events, so nothing else would end the hold.
  if (disabled && holding) setHolding(false)
  useEffect(() => {
    if (disabled && timer.current) clearTimeout(timer.current)
  }, [disabled])

  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={ariaLabel}
      onBlur={stop}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key !== " " && e.key !== "Enter") return
        // Repeats too: a held Enter would otherwise click the button, skipping the hold.
        e.preventDefault()
        if (!e.repeat) start()
      }}
      onKeyUp={(e) => {
        if (e.key !== " " && e.key !== "Enter") return
        e.preventDefault()
        stop()
      }}
      // VoiceOver, Voice Control and switches cannot hold: they send one bare click (detail 0).
      onClick={(e) => {
        if (e.detail === 0) onConfirm()
      }}
      onPointerDown={(e) => {
        // A right click or a pen's barrel button is not a hold.
        if (e.button === 0) start()
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      className={cn(
        "relative h-8 select-none overflow-hidden rounded-lg bg-destructive/10 px-3 text-[12px] font-medium text-destructive outline-none ring-1 ring-destructive/20 transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:ring-2 focus-visible:ring-destructive/60 disabled:pointer-events-none disabled:opacity-50",
        press,
      )}
    >
      {label}
      <span
        aria-hidden="true"
        className="absolute inset-0 flex items-center justify-center bg-destructive text-white"
        style={{
          clipPath: holding ? "inset(0 0 0 0)" : "inset(0 100% 0 0)",
          transition: holding
            ? `clip-path ${HOLD_MS}ms linear`
            : "clip-path 200ms cubic-bezier(0.23, 1, 0.32, 1)",
        }}
      >
        {label}
      </span>
    </button>
  )
}

/** A command or text shows in a well; label/value pairs show as fields. */
export type ApprovalInput = string | [label: string, value: ReactNode][]

/** How a string input reads: a shell command (with `$`), other code, or plain text. */
type InputStyle = "command" | "code" | "text"

const well =
  "rounded-lg bg-foreground/[0.04] ring-1 ring-foreground/[0.06] dark:bg-white/[0.05] dark:ring-white/10"

function InputWell({ input, style }: { input: ApprovalInput; style: InputStyle }) {
  if (typeof input === "string") {
    return (
      <pre
        className={cn(
          well,
          "max-h-28 overflow-auto px-3 py-2 leading-relaxed whitespace-pre-wrap text-foreground",
          // Commands and paths read as code; a prompt or message reads as text.
          style === "text" ? "font-sans text-[12.5px] wrap-anywhere" : "font-mono text-[12px] break-all",
        )}
      >
        {style === "command" && (
          <span aria-hidden="true" className="select-none text-muted-foreground/70">
            ${" "}
          </span>
        )}
        {/* skc sends commands already prompted ("$ cmd"); the prompt is drawn above, muted. */}
        {style === "command" ? input.replace(/^\$\s*/, "") : input}
      </pre>
    )
  }
  return <ApprovalFields fields={input} />
}

/** Label/value pairs in the card's well. */
export function ApprovalFields({ fields }: { fields: [label: string, value: ReactNode][] }) {
  return (
    <dl className={cn(well, "grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 px-3 py-2 text-[12px]")}>
      {fields.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="max-h-28 min-w-0 overflow-auto wrap-anywhere text-foreground">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

export type ApprovalCardProps = {
  icon: ReactNode
  /** What is being asked, in plain words. Rendered inside the heading slot. */
  title: ReactNode
  /** Short mono tag beside the title, such as the tool's name. */
  tag?: ReactNode
  destructive?: boolean
  input?: ApprovalInput
  inputStyle?: InputStyle
  /** Why this is being asked, under the input. */
  reason?: ReactNode
  /** Notes, warnings or errors between the reason and the buttons. */
  children?: ReactNode
  /** When set (and not destructive), a "don't ask again" checkbox with this label. */
  alwaysLabel?: ReactNode
  labels: {
    allow: string
    deny: string
    hold: string
    holdAria: string
    destructive: string
    asksEveryTime: string
  }
  allowDisabled?: boolean
  denyDisabled?: boolean
  /** Escape on the card denies. Off inside a dialog, which owns Escape itself. */
  escapeDenies?: boolean
  denyRef?: React.Ref<HTMLButtonElement>
  onRespond: (approved: boolean, always: boolean) => void
  className?: string
} & Omit<React.HTMLAttributes<HTMLElement>, "title" | "children" | "className">

export function ApprovalCard({
  icon,
  title,
  tag,
  destructive = false,
  input,
  inputStyle = "code",
  reason,
  children,
  alwaysLabel,
  labels,
  allowDisabled,
  denyDisabled,
  escapeDenies = true,
  denyRef,
  onRespond,
  className,
  ...rest
}: ApprovalCardProps) {
  const [always, setAlways] = useState(false)
  const alwaysId = useId()
  const titleId = useId()

  return (
    <section
      aria-labelledby={titleId}
      tabIndex={-1}
      {...rest}
      onKeyDown={(e) => {
        rest.onKeyDown?.(e)
        if (escapeDenies && e.key === "Escape" && !denyDisabled) {
          e.stopPropagation()
          onRespond(false, false)
        }
      }}
      className={cn("glass-sheet rounded-xl p-3 outline-none", className)}
    >
      <header className="mb-2.5 flex min-w-0 items-center gap-2">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-foreground/[0.06] text-muted-foreground dark:bg-white/[0.08] [&_svg]:size-4">
          {icon}
        </span>
        <div id={titleId} className="min-w-0 truncate text-[13px] font-medium text-foreground">
          {title}
        </div>
        {tag && (
          <span className="min-w-0 shrink truncate font-mono text-[11px] text-muted-foreground">{tag}</span>
        )}
        {destructive && (
          <span className="ml-auto shrink-0 rounded-md bg-destructive/10 px-1.5 py-0.5 text-[11px] font-medium text-destructive">
            {labels.destructive}
          </span>
        )}
      </header>
      {input !== undefined && <InputWell input={input} style={inputStyle} />}
      {reason && <div className="mt-2 text-[11.5px] leading-relaxed text-muted-foreground">{reason}</div>}
      {children && <div className="mt-2 space-y-2">{children}</div>}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {destructive ? (
          <span className="text-[11.5px] text-muted-foreground">{labels.asksEveryTime}</span>
        ) : (
          alwaysLabel && (
            <label
              htmlFor={alwaysId}
              className="flex min-w-0 cursor-pointer select-none items-center gap-2 text-[11.5px] text-muted-foreground"
            >
              <input
                id={alwaysId}
                type="checkbox"
                checked={always}
                onChange={(e) => setAlways(e.target.checked)}
                className="size-3.5 shrink-0 cursor-pointer accent-primary dark:scheme-dark"
              />
              <span className="min-w-0 truncate">{alwaysLabel}</span>
            </label>
          )
        )}
        <div className="ml-auto flex items-center gap-1.5">
          <Button
            ref={denyRef}
            type="button"
            variant="ghost"
            size="sm"
            disabled={denyDisabled}
            onClick={() => onRespond(false, false)}
            className={cn("h-8 rounded-lg px-3 text-[12px]", press)}
          >
            {labels.deny}
          </Button>
          {destructive ? (
            <HoldToAllow
              label={labels.hold}
              ariaLabel={labels.holdAria}
              disabled={allowDisabled}
              onConfirm={() => onRespond(true, false)}
            />
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={allowDisabled}
              onClick={() => onRespond(true, always)}
              className={cn("h-8 rounded-lg px-3 text-[12px]", press)}
            >
              {labels.allow}
            </Button>
          )}
        </div>
      </div>
    </section>
  )
}
