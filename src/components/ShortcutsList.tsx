import { useEffect, useState } from "react"
import { invoke } from "@tauri-apps/api/core"
import { useT, type UILocaleSetting } from "@/i18n"
import { isTauri } from "@/lib/runtime"
import {
  SHORTCUT_GROUPS,
  SHORTCUTS,
  comboKeys,
  isMacPlatform,
  type ShortcutDef,
} from "@/lib/shortcuts"

type GlobalStatus = { id: string; registered: boolean }

/** The settings page listing: every shortcut, grouped by where it works. */
export function ShortcutsList({
  uiLocale,
  mac = isMacPlatform(),
}: {
  uiLocale: UILocaleSetting
  mac?: boolean
}) {
  const { t } = useT(uiLocale)
  // Ids the OS refused at startup. Unknown (outside Tauri) means none flagged.
  const [refused, setRefused] = useState<ReadonlySet<string>>(new Set())

  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    void invoke<GlobalStatus[]>("get_global_shortcuts")
      .then((list) => {
        if (!cancelled) setRefused(new Set(list.filter((s) => !s.registered).map((s) => s.id)))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="space-y-5">
      <p className="px-3 text-[12px] leading-snug break-keep text-muted-foreground">{t("shortcuts.intro")}</p>
      {SHORTCUT_GROUPS.map((group) => (
        <section key={group} aria-labelledby={`shortcuts-${group}`} className="space-y-1.5">
          <h3
            id={`shortcuts-${group}`}
            className="px-3 text-[11px] font-medium text-muted-foreground"
          >
            {t(`shortcuts.group.${group}`)}
          </h3>
          <ul className="glass-group">
            {SHORTCUTS.filter((s) => s.group === group).map((s) => (
              <ShortcutRow
                key={s.id}
                def={s}
                label={t(s.label)}
                keys={comboKeys(s.combo, mac)}
                refusedNote={refused.has(s.id) ? t("shortcuts.unregistered") : null}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}

function ShortcutRow({
  def,
  label,
  keys,
  refusedNote,
}: {
  def: ShortcutDef
  label: string
  keys: string[]
  refusedNote: string | null
}) {
  return (
    <li data-shortcut={def.id} className="flex min-h-11 items-center justify-between gap-4 px-3 py-2.5">
      <div className="min-w-0">
        <div className="text-[13px] leading-snug">{label}</div>
        {refusedNote && (
          <div className="mt-0.5 text-[12px] leading-snug text-amber-700 dark:text-amber-400">{refusedNote}</div>
        )}
      </div>
      <kbd
        aria-label={keys.join(" ")}
        className={
          "flex shrink-0 items-center gap-1 font-sans" + (refusedNote ? " opacity-50" : "")
        }
      >
        {keys.map((k, i) => (
          <span
            key={`${k}-${i}`}
            aria-hidden
            className="inline-flex h-6 min-w-6 items-center justify-center rounded-md border border-border bg-background/70 px-1.5 text-[12px] font-medium text-foreground shadow-[0_1px_0_var(--border)] dark:bg-white/[0.06]"
          >
            {k}
          </span>
        ))}
      </kbd>
    </li>
  )
}
