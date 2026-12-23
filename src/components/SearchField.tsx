import { useRef, type Ref } from "react"
import { Search, X } from "lucide-react"
import { Input } from "@/components/ui/input"
import { dissolveClear } from "@/lib/dissolve-clear"
import { cn } from "@/lib/utils"

/** A compact search box with a clear button that dissolves the query away. */
export function SearchField({
  value,
  onChange,
  placeholder,
  clearLabel,
  ref,
  inputClassName,
}: {
  value: string
  onChange: (next: string) => void
  placeholder: string
  clearLabel: string
  ref?: Ref<HTMLInputElement>
  inputClassName?: string
}) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const setRef = (el: HTMLInputElement | null) => {
    inputRef.current = el
    if (typeof ref === "function") ref(el)
    else if (ref) ref.current = el
  }
  return (
    <div className="relative min-w-0 flex-1">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={setRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={cn("pl-8 pr-8", inputClassName)}
      />
      {value && (
        <button
          type="button"
          aria-label={clearLabel}
          title={clearLabel}
          // Keep focus in the field, so the next query can be typed at once.
          onPointerDown={(e) => {
            if (document.activeElement === inputRef.current) e.preventDefault()
          }}
          onClick={() => dissolveClear(inputRef.current, () => onChange(""))}
          className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-foreground/10 hover:text-foreground active:scale-[0.97] motion-reduce:transition-none"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  )
}
