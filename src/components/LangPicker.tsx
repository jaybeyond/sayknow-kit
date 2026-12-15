import { useMemo, useState } from "react"
import { Check, ChevronsUpDown, Star } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { LANGS, type LangCode } from "@/lib/openrouter"
import { FAVORITE_LANGS_MAX } from "@/hooks/useSettings"
import { useT, type UILocaleSetting } from "@/i18n"
import { cn } from "@/lib/utils"

type Props = {
  value: LangCode
  onChange: (code: LangCode) => void
  showAuto?: boolean
  uiLocale: UILocaleSetting
  /** "pill" sits in a toolbar; "label" heads a text pane, as in Apple's
   *  Translate: the language name in the pane's own colour, no field. */
  variant?: "pill" | "label"
  className?: string
  /** Starred languages, listed first while browsing; a star on each row
   *  toggles membership through onToggleFavorite. */
  favorites?: LangCode[]
  onToggleFavorite?: (code: LangCode) => void
}

/** Returns the language name localized into `targetLocale`, or the code as fallback. */
function localizedName(code: string, targetLocale: string): string {
  if (typeof Intl === "undefined" || !Intl.DisplayNames) return code
  try {
    return new Intl.DisplayNames([targetLocale], { type: "language" }).of(code) ?? code
  } catch {
    return code
  }
}

export function LangPicker({
  value,
  onChange,
  showAuto,
  uiLocale,
  variant = "pill",
  className,
  favorites,
  onToggleFavorite,
}: Props) {
  const { t, locale } = useT(uiLocale)
  const [open, setOpen] = useState(false)
  // Controlled so the search box can offer a clear button; emptied on every
  // open, as the uncontrolled input used to be.
  const [search, setSearch] = useState("")
  const toggle = (next: boolean) => {
    if (next) setSearch("")
    setOpen(next)
  }
  const items = LANGS.filter((l) => showAuto || l.code !== "auto")

  // Pre-compute localized names for the right column. Keyed on the
  // resolved locale so it updates when the user changes app language.
  const localized = useMemo(() => {
    const map: Record<string, string> = {}
    for (const l of items) {
      if (l.code === "auto") {
        map[l.code] = t("lang.autoDetect")
      } else {
        map[l.code] = localizedName(l.code, locale)
      }
    }
    return map
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locale, showAuto])

  const favoriteSet = new Set(favorites ?? [])
  const pinned = (favorites ?? [])
    .map((code) => items.find((l) => l.code === code))
    .filter((l): l is (typeof items)[number] => !!l)
  const full = (favorites?.length ?? 0) >= FAVORITE_LANGS_MAX

  function renderItem(l: (typeof items)[number], prefix: string) {
    const left = l.code === "auto" ? t("lang.autoDetect") : l.label
    const right = localized[l.code]
    const starred = favoriteSet.has(l.code)
    const canStar = onToggleFavorite && l.code !== "auto" && (starred || !full)
    return (
      <CommandItem
        key={prefix + l.code}
        value={prefix + l.code}
        keywords={[l.label, l.english, l.keywords, right]}
        onSelect={() => {
          onChange(l.code)
          setOpen(false)
        }}
        className="group/lang gap-2 rounded-md py-1.5 pr-1 pl-2 text-[13px]"
      >
        <Check
          className={cn("size-3.5 text-primary-text", l.code === value ? "opacity-100" : "opacity-0")}
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate">{left}</span>
        {right && right !== left && (
          <span className="shrink-0 text-[11px] text-muted-foreground">{right}</span>
        )}
        {canStar && (
          <button
            type="button"
            aria-label={t(starred ? "lang.favoriteRemove" : "lang.favoriteAdd")}
            title={t(starred ? "lang.favoriteRemove" : "lang.favoriteAdd")}
            aria-pressed={starred}
            onPointerDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation()
              onToggleFavorite(l.code)
            }}
            className={cn(
              "flex size-6 shrink-0 items-center justify-center rounded-full transition-[opacity,color,scale] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.9]",
              starred
                ? "text-primary-text"
                : "text-muted-foreground opacity-0 group-data-[selected=true]/lang:opacity-100 hover:text-foreground focus-visible:opacity-100",
            )}
          >
            <Star className={cn("size-3.5 text-current", starred && "fill-current")} />
          </button>
        )}
      </CommandItem>
    )
  }

  const current = items.find((l) => l.code === value)
  const triggerLabel =
    current?.code === "auto"
      ? t("lang.autoDetect")
      : current?.label ?? value

  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          role="combobox"
          aria-expanded={open}
          className={cn(
            variant === "pill"
              ? "h-6 w-[110px] justify-between rounded-full bg-foreground/[0.06] px-2.5 text-[11px] font-medium hover:bg-foreground/10 data-[state=open]:bg-foreground/10 dark:bg-white/[0.08] dark:hover:bg-white/[0.13] dark:data-[state=open]:bg-white/[0.13]"
              : "-mx-1.5 h-6 max-w-[200px] gap-0.5 rounded-md px-1.5 has-[>svg]:px-1.5 text-[12px] font-semibold hover:bg-foreground/[0.06] data-[state=open]:bg-foreground/[0.06] dark:hover:bg-white/[0.08] dark:data-[state=open]:bg-white/[0.08]",
            className,
          )}
        >
          <span className="truncate">{triggerLabel}</span>
          <ChevronsUpDown className={cn("h-3 w-3 shrink-0", variant === "pill" ? "ml-1 opacity-50" : "opacity-60")} />
        </Button>
      </PopoverTrigger>
      {/* Capped at the room Radix measured on the chosen side, so the list
          scrolls inside the window instead of running past its edge. */}
      <PopoverContent
        className="flex max-h-[min(360px,var(--radix-popover-content-available-height))] w-[264px] flex-col overflow-hidden rounded-xl p-0"
        align="start"
        sideOffset={4}
      >
        <Command
          className="min-h-0 flex-1 rounded-none bg-transparent"
          filter={(val, search, keywords) => {
            const haystack = (val + " " + (keywords?.join(" ") ?? "")).toLowerCase()
            return haystack.includes(search.toLowerCase()) ? 1 : 0
          }}
        >
          <CommandInput placeholder={t("lang.search")} className="h-9 text-[13px]" value={search} onValueChange={setSearch} clearLabel={t("search.clear")} />
          <CommandList className="max-h-none min-h-0 flex-1 scroll-py-1">
            <CommandEmpty className="py-6 text-center text-xs text-muted-foreground">{t("common.empty")}</CommandEmpty>
            {/* Only while browsing: a search lists each language once. */}
            {!search && pinned.length > 0 && (
              <CommandGroup heading={t("lang.favorites")}>
                {pinned.map((l) => renderItem(l, "fav:"))}
              </CommandGroup>
            )}
            <CommandGroup heading={search || pinned.length === 0 ? undefined : t("lang.all")}>
              {/* Starred rows stay here too, so starring never pulls a row
                  out from under the pointer. */}
              {items.map((l) => renderItem(l, ""))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
