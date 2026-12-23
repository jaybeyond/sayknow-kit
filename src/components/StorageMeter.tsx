// After Storage Meter by DesignBookmark (https://designbookmark.com/motion#db-storage-meter):
// a total that rolls, one bar split into parts, and rows that open onto what fills each part.
// Springs became CSS transitions in the app's ease-out; colours are the app's own accent.
import { useId, useState, type KeyboardEvent, type ReactNode } from "react"
import { cn } from "@/lib/utils"

export type MeterPart = { id: string; name: ReactNode; bytes: number; size: string; body: ReactNode }

/** The three largest parts take the accent in steps; the rest share one quiet tone. */
const TONES = ["bg-primary", "bg-primary/70", "bg-primary/45"]
const ease = "ease-[cubic-bezier(0.23,1,0.32,1)]"
const toneOf = (index: number) => TONES[index] ?? "bg-foreground/25"
const DIGITS = [..."0123456789"]

/** Text whose digits roll to their new value, rightmost first, so a change reads as a count. */
export function Roll({ text, masked }: { text: string; masked?: boolean }) {
  const chars = [...text]
  let digitFromRight = 0
  const cells = chars.map((char, index) => ({ char, fromRight: chars.length - 1 - index }))
  // Each digit keeps an invisible copy in flow, so it sits on the text's baseline;
  // the drum is clipped by mask or clip-path, which leave that baseline alone.
  return <span aria-hidden="true" className="leading-[1.15]">
    {cells.reverse().map(({ char, fromRight }) => {
      if (!/\d/.test(char)) return <span key={`s${fromRight}`} className="whitespace-pre">{char}</span>
      const delay = digitFromRight++ * 35
      return <span key={`d${fromRight}`} className={cn("relative inline-block", masked ? "[mask-image:linear-gradient(180deg,transparent,#000_16%,#000_84%,transparent)]" : "[clip-path:inset(0)]")}>
        <span className="invisible">{char}</span>
        <span className={cn("absolute inset-x-0 top-0 flex flex-col transition-transform duration-[280ms] motion-reduce:transition-none", ease)} style={{ transform: `translateY(${-Number(char) * 1.15}em)`, transitionDelay: `${delay}ms` }}>
          {DIGITS.map((digit) => <span key={digit} className="h-[1.15em] text-center leading-[1.15em]">{digit}</span>)}
        </span>
      </span>
    }).reverse()}
  </span>
}

export function StorageMeter({ label, value, note, parts, listLabel }: { label: string; value: string; note?: ReactNode; parts: MeterPart[]; listLabel: string }) {
  const [picked, setOpen] = useState<string | null>(null)
  // A part that a re-scan removed no longer holds the others dimmed.
  const open = parts.some((part) => part.id === picked) ? picked : null
  const id = useId()
  const split = value.match(/^([\d.,]+)\s+(\S+)$/)
  const arrow = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button[aria-controls]")]
    const at = rows.indexOf(event.target as HTMLButtonElement)
    if (at < 0) return
    event.preventDefault()
    rows[(at + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length].focus()
  }
  return <div className="glass-group">
    <div className="px-3 pb-1.5 pt-3">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="mt-1 flex items-baseline gap-1 font-semibold tabular-nums">
        <span className="sr-only" aria-live="polite">{value}</span>
        {split ? <>
          <span className="text-[28px] tracking-[-0.02em]"><Roll text={split[1]} masked /></span>
          <span aria-hidden="true" className="text-[15px]">{split[2]}</span>
        </> : <span aria-hidden="true" className="text-xl">{value}</span>}
      </div>
      {note}
      {parts.length > 0 && <div aria-hidden="true" className="mt-3 flex h-2.5 gap-[3px] overflow-hidden rounded-full bg-foreground/[0.07]">
        {parts.map((part, index) => part.bytes > 0 && <span key={part.id}
          className={cn("h-full min-w-[3px] rounded-full transition-[flex-grow,opacity] duration-[280ms] motion-reduce:transition-none", ease, toneOf(index), open !== null && open !== part.id && "opacity-30")}
          style={{ flexGrow: part.bytes, flexBasis: 0 }} />)}
      </div>}
      {parts.length > 0 && <ul aria-label={listLabel} className="-mx-1.5 mt-2" onKeyDown={arrow}>
        {parts.map((part, index) => {
          const isOpen = open === part.id
          const panel = `${id}-${index}`
          return <li key={part.id} className={cn("rounded-[10px] transition-[background-color] duration-200", ease, isOpen && "bg-foreground/[0.045]")}>
            <button type="button" aria-expanded={isOpen} aria-controls={panel} onClick={() => setOpen(isOpen ? null : part.id)}
              className={cn("flex min-h-9 w-full items-center gap-2.5 rounded-[10px] px-1.5 py-1.5 text-left text-[13px] transition-[background-color,transform] duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring active:scale-[0.99] motion-reduce:active:scale-100", ease, !isOpen && "[@media(hover:hover)]:hover:bg-foreground/[0.04]")}>
              <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full transition-transform duration-200 motion-reduce:transition-none", ease, toneOf(index), isOpen && "scale-125")} />
              <span className="min-w-0 flex-1 break-words">{part.name}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground"><span className="sr-only">{part.size}</span><Roll text={part.size} /></span>
            </button>
            {/* Rows open on their own height, so nothing is measured and the card never jumps. */}
            <div id={panel} inert={!isOpen} className={cn("grid transition-[grid-template-rows] duration-[240ms] motion-reduce:transition-none", ease, isOpen ? "grid-rows-[1fr]" : "grid-rows-[0fr]")}>
              <div className="min-h-0 overflow-hidden">
                <div className={cn("pb-2.5 pl-[26px] pr-1.5 transition-opacity duration-200 motion-reduce:transition-none", ease, isOpen ? "opacity-100" : "opacity-0")}>{part.body}</div>
              </div>
            </div>
          </li>
        })}
      </ul>}
    </div>
  </div>
}
