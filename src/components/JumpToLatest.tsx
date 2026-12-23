import { ArrowDown } from "lucide-react"
import { cn } from "@/lib/utils"

/** A small arrow over the composer while older messages are on screen. */
export function JumpToLatest({ show, label, onJump }: { show: boolean; label: string; onJump: () => void }) {
  return (
    <div className="pointer-events-none relative z-10 h-0">
      <button
        type="button"
        onClick={onJump}
        aria-label={label}
        title={label}
        inert={!show}
        className={cn(
          "absolute bottom-1.5 left-1/2 flex size-6 -translate-x-1/2 items-center justify-center rounded-full border border-foreground/10 bg-(--glass-float-plain) text-muted-foreground shadow-sm outline-none transition-[opacity,translate,scale,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:ring-2 focus-visible:ring-ring/50 motion-safe:active:scale-[0.97] motion-reduce:transition-[opacity] [@media(hover:hover)]:hover:text-foreground",
          show ? "pointer-events-auto opacity-100" : "opacity-0 motion-safe:translate-y-1",
        )}
      >
        <ArrowDown className="size-3" strokeWidth={2} />
      </button>
    </div>
  )
}
