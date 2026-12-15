import { useState } from "react"
import { Plus, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { GlossaryTerm } from "@/hooks/useSettings"
import { useT, type UILocaleSetting } from "@/i18n"

type Props = {
  value: GlossaryTerm[]
  onChange: (next: GlossaryTerm[]) => void
  uiLocale: UILocaleSetting
}

export function GlossaryEditor({ value, onChange, uiLocale }: Props) {
  const { t } = useT(uiLocale)
  const [src, setSrc] = useState("")
  const [tgt, setTgt] = useState("")

  function add() {
    const s = src.trim()
    const t = tgt.trim()
    if (!s || !t) return
    if (value.some((g) => g.source.toLowerCase() === s.toLowerCase())) {
      // already exists; replace
      onChange(
        value.map((g) =>
          g.source.toLowerCase() === s.toLowerCase()
            ? { source: s, target: t }
            : g,
        ),
      )
    } else {
      onChange([...value, { source: s, target: t }])
    }
    setSrc("")
    setTgt("")
  }

  function remove(i: number) {
    onChange(value.filter((_, idx) => idx !== i))
  }

  return (
    <section className="space-y-1.5">
      <div className="glass-group">
        {value.map((g, i) => (
          <div
            key={`${g.source}-${i}`}
            className="group flex min-h-11 items-center gap-2 px-3 py-2.5 text-[13px]"
          >
            <span className="min-w-0 flex-1 truncate">{g.source}</span>
            <span aria-hidden className="shrink-0 text-muted-foreground">→</span>
            <span className="min-w-0 flex-1 truncate text-foreground">{g.target}</span>
            <button
              type="button"
              onClick={() => remove(i)}
              className="-my-0.5 shrink-0 rounded-md p-1 text-muted-foreground transition-[opacity,color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:opacity-100 group-hover:opacity-100 hover:bg-destructive/10 hover:text-destructive [@media(hover:hover)]:opacity-0"
              aria-label={t("common.delete")}
            >
              <X className="size-3.5" />
            </button>
          </div>
        ))}
        <div className="flex items-center gap-2 px-3 py-2.5">
          <Input
            value={src}
            onChange={(e) => setSrc(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") add()
            }}
            placeholder={t("settings.glossary.source")}
          />
          <span aria-hidden className="shrink-0 text-[13px] text-muted-foreground">→</span>
          <Input
            value={tgt}
            onChange={(e) => setTgt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") add()
            }}
            placeholder={t("settings.glossary.target")}
          />
          <Button
            size="icon"
            variant="ghost"
            onClick={add}
            disabled={!src.trim() || !tgt.trim()}
            className="size-8 shrink-0 active:scale-[0.97]"
            aria-label={t("common.add")}
          >
            <Plus className="size-4" />
          </Button>
        </div>
      </div>
      <p className="px-3 text-[11px] leading-snug break-keep text-muted-foreground">
        {t("settings.glossary.example")}
      </p>
    </section>
  )
}
