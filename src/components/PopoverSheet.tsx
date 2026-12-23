import type { ReactNode } from "react"
import { SearchField } from "@/components/SearchField"
import { cn } from "@/lib/utils"

/** A small icon button at the end of a sheet row, shown on hover or focus. */
export const sheetRowAction =
  "flex size-6 items-center justify-center rounded-md text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)]:hover:bg-foreground/10 [@media(hover:hover)]:hover:text-foreground active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"

/** One row inside the glass-group; its main button carries data-row-main. */
export const sheetRow =
  "group relative transition-[background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none [@media(hover:hover)]:hover:bg-accent [&:has([data-row-main]:active)]:bg-foreground/10"

export const sheetRowMain =
  "flex w-full flex-col gap-0.5 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"

/** The row's hover actions, pinned to its bottom-right corner. */
export const sheetRowActions =
  "absolute right-1.5 bottom-1.5 flex items-center opacity-0 transition-opacity duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:opacity-100 group-focus-within:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100"

/** A text action in the sheet's header, such as Clear or New chat. */
export function SheetHeaderAction({
  icon,
  label,
  title,
  destructive = false,
  disabled,
  onClick,
}: {
  icon: ReactNode
  label: string
  title?: string
  destructive?: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      disabled={disabled}
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40 motion-reduce:transition-none motion-reduce:active:scale-100 [&_svg]:size-3",
        destructive
          ? "text-muted-foreground [@media(hover:hover)]:hover:bg-destructive/10 [@media(hover:hover)]:hover:text-destructive"
          : "font-medium text-primary-text [@media(hover:hover)]:hover:bg-primary/10",
      )}
    >
      {icon}
      <span>{label}</span>
    </button>
  )
}

/**
 * The body of a list popover: a title with its count and actions, an optional
 * search field, and a scrolling list whose edges fade into the glass. Put an
 * EmptyState or a `glass-group` of `sheetRow`s inside.
 */
export function PopoverSheet({
  title,
  titleId,
  count,
  actions,
  search,
  top,
  children,
}: {
  title: string
  titleId?: string
  count?: number
  actions?: ReactNode
  search?: { value: string; onChange: (value: string) => void; placeholder: string; clearLabel: string }
  /** Anything between the header and the list, such as a form. */
  top?: ReactNode
  children: ReactNode
}) {
  return (
    <>
      <div className="flex min-h-6 items-center gap-2 px-3 pt-2.5">
        <h2 className="min-w-0 flex-1 truncate text-[12px] font-semibold text-foreground">
          {/* The count stays out of the name a labelled popover takes from here. */}
          <span id={titleId}>{title}</span>
          {count !== undefined && count > 0 && (
            <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">{count}</span>
          )}
        </h2>
        {actions}
      </div>
      {search && (
        <div className="flex px-3 pt-2 pb-2">
          <SearchField
            value={search.value}
            onChange={search.onChange}
            placeholder={search.placeholder}
            clearLabel={search.clearLabel}
          />
        </div>
      )}
      {top}
      <div
        className={cn(
          "flex max-h-[340px] flex-col overflow-y-auto px-3 pt-1 pb-3 [mask-image:linear-gradient(to_bottom,transparent,#000_6px,#000_calc(100%-16px),transparent)]",
          !search && !top && "pt-2",
        )}
      >
        {children}
      </div>
    </>
  )
}
