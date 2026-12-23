import type { ReactNode } from "react"
import { splitQuote } from "@/lib/message-quote"
import { cn } from "@/lib/utils"

export function MsgActionButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  children: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      // Keeps a text selection alive so Quote and Reply can take just the selected part.
      onMouseDown={(e) => e.preventDefault()}
      disabled={disabled}
      title={label}
      aria-label={label}
      className="rounded-md p-1 text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
    >
      {children}
    </button>
  )
}

/** User bubble text; a leading quote shows as a block that leads back to its source. */
export function UserMessageText({
  content,
  className,
  jumpLabel,
  onJump,
}: {
  content: string
  className: string
  jumpLabel: string
  onJump?: () => void
}) {
  const split = splitQuote(content)
  if (!split) return <div className={className}>{content}</div>
  const quoteClass =
    "block w-full border-l-2 border-primary-foreground/45 pl-2 text-left text-[12px] leading-snug opacity-75"
  const quote = <span className="line-clamp-3">{split.quote}</span>
  return (
    <div className={className}>
      {onJump ? (
        <button
          type="button"
          onClick={onJump}
          title={jumpLabel}
          aria-label={`${jumpLabel}: ${split.quote}`}
          className={cn(
            quoteClass,
            "rounded-r-[4px] transition-opacity duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)]:hover:opacity-100",
          )}
        >
          {quote}
        </button>
      ) : (
        <div className={quoteClass}>{quote}</div>
      )}
      {split.body && <div className="mt-1">{split.body}</div>}
    </div>
  )
}
