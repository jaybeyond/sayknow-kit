import type { ReactNode } from "react"

/** A quiet placeholder for a list with nothing in it. */
export function EmptyState({
  icon,
  text,
  hint,
}: {
  icon?: ReactNode
  text: string
  hint?: string
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 py-12 text-center text-muted-foreground">
      {icon}
      <div className="mt-1 text-[13px] font-medium text-foreground/80">{text}</div>
      {hint && <div className="max-w-[260px] text-[12px] leading-snug">{hint}</div>}
    </div>
  )
}
