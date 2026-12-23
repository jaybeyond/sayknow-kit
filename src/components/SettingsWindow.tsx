import { useEffect, useRef, useState } from "react"
import appIcon from "../../src-tauri/icons/icon.png"
import { useSlidingPill } from "@/hooks/useSlidingPill"
import {
  Activity,
  BookText,
  Bot,
  Check,
  Copy,
  Download,
  ExternalLink,
  Gauge,
  Loader2,
  Play,
  RefreshCw,
  Zap,
  Eye,
  EyeOff,
  Info,
  Keyboard,
  KeyRound,
  LogOut,
  Plug,
  Plus,
  Power,
  Settings as SettingsIcon,
  ScrollText,
  UserCheck,
  X,
} from "lucide-react"
import { invoke } from "@tauri-apps/api/core"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Slider } from "@/components/ui/slider"
import { ScrollArea } from "@/components/ui/scroll-area"
import { ModelPicker } from "./ModelPicker"
import { ProviderPicker } from "./ProviderPicker"
import { SkcCodingProvidersSection } from "./SkcProviderLogin"
import { GlossaryEditor } from "./GlossaryEditor"
import { ShortcutsList } from "./ShortcutsList"
import { useModels } from "@/hooks/useModels"
import {
  AUTO_DELAYS,
  CHAT_MODES,
  GLASS_TONES,
  POPOVER_OPACITY_MAX,
  POPOVER_OPACITY_MIN,
  POPOVER_SIZES,
  SURFACE_OPACITY,
  SURFACE_STYLES,
  popoverOpacity,
  type ChatMode,
  type GlassTone,
  type Settings,
  type SurfaceStyle,
} from "@/hooks/useSettings"
import { useSkcStatus } from "@/hooks/useSkcStatus"
import { SKC_INSTALL_COMMAND, SKC_REPO_URL, type SkcInstallStage } from "@/lib/skc"
import { IconSwap } from "./motion"
import { UpdateRow } from "./UpdateRow"
import type { ThemeMode } from "@/hooks/useTheme"
import {
  DEFAULT_REFINE_PROMPT,
  DEFAULT_TRANSLATE_PROMPT,
  endpointPreset,
  isOAuthProvider,
} from "@/lib/openrouter"
import {
  UI_LOCALES,
  UI_LOCALE_LABELS,
  useT,
  type UILocaleSetting,
} from "@/i18n"
import { cn } from "@/lib/utils"
import { CUSTOM_REWRITE_MAX } from "@/lib/rewrite"
import { isMaterialOnly, isTauri, openExternal } from "@/lib/runtime"
import {
  deeplUsage,
  deeplTranslate,
  formatCharacters,
  type DeeplUsage,
} from "@/lib/deepl"
import { translationMemory } from "@/lib/translation-memory"
import { isMacPlatform } from "@/lib/shortcuts"
import {
  MENU_BAR_READOUTS,
  SYSTEM_ALERT_KINDS,
  type MenuBarReadout,
  type SystemAlertKind,
} from "@/lib/system-monitor"

type Props = {
  settings: Settings
  update: (patch: Partial<Settings>) => void
  onLogout: () => void
  themeMode: ThemeMode
  setThemeMode: (m: ThemeMode) => void
  /** Set when a stored credential could not be read out of the Keychain. */
  credentialError?: string | null
  /** Re-checks OAuth connection state after a sign-in or sign-out. */
  refreshOAuth?: () => void
}

type Section =
  | "general"
  | "shortcuts"
  | "connection"
  | "glossary"
  | "prompt"
  | "monitor"
  | "about"

const SECTIONS: readonly Section[] = ["general", "shortcuts", "connection", "glossary", "prompt", "monitor", "about"]

function isSection(v: string): v is Section {
  return (SECTIONS as readonly string[]).includes(v)
}

function initialSection(): Section {
  const requested = new URLSearchParams(window.location.search).get("section") ?? ""
  return isSection(requested) ? requested : "general"
}

export function SettingsWindow({
  settings,
  update,
  onLogout,
  themeMode,
  setThemeMode,
  credentialError,
  refreshOAuth,
}: Props) {
  const { t } = useT(settings.uiLocale)
  const [section, setSection] = useState<Section>(initialSection)
  const [providerTab, setProviderTab] = useState<ProviderTab>(() =>
    isOAuthProvider(settings.provider) ? "account" : "api",
  )
  const navRef = useRef<HTMLElement>(null)
  const navPillRef = useRef<HTMLSpanElement>(null)
  useSlidingPill(navRef, navPillRef, section)

  // The popover's ⌘/ opens this window straight at the shortcuts page; when
  // the window already exists the section arrives as an event instead.
  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    let unlisten: (() => void) | undefined
    void import("@tauri-apps/api/event").then(({ listen }) =>
      listen<string>("settings:section", (event) => {
        if (isSection(event.payload)) setSection(event.payload)
      }).then((un) => {
        if (cancelled) un()
        else unlisten = un
      }),
    )
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [])
  const { models, loading: modelsLoading } = useModels(
    settings.apiKey,
    settings.baseURL,
    settings.provider,
  )

  const NAV: { id: Section; label: string; icon: typeof SettingsIcon }[] = [
    { id: "general", label: t("settings.section.general"), icon: SettingsIcon },
    { id: "shortcuts", label: t("settings.section.shortcuts"), icon: Keyboard },
    { id: "connection", label: t("settings.section.connection"), icon: Plug },
    { id: "glossary", label: t("settings.section.glossary"), icon: BookText },
    { id: "prompt", label: t("settings.section.prompt"), icon: ScrollText },
    { id: "monitor", label: t("settings.section.monitor"), icon: Activity },
    { id: "about", label: t("settings.section.about"), icon: Info },
  ]

  return (
    <div className="flex h-svh w-svw bg-background text-foreground">
      {/* Sidebar */}
      <aside className="flex w-[200px] shrink-0 flex-col border-r bg-muted/30">
        <div
          className="flex items-center gap-2.5 px-4 pb-2 pt-4"
          data-tauri-drag-region
        >
          <img
            src={appIcon}
            alt=""
            className="size-8 shrink-0 object-contain"
          />
          <div className="min-w-0">
            <div className="truncate text-[13px] font-semibold leading-tight">SayKnow Kit</div>
            <div className="text-[11px] leading-tight text-muted-foreground">{t("settings.title")}</div>
          </div>
        </div>
        <nav ref={navRef} className="relative flex-1 space-y-0.5 px-2 py-2">
          {/* An accent wash on glass; the native look keeps its plain white chip. */}
          <span
            ref={navPillRef}
            aria-hidden
            className="t-pill rounded-lg bg-accent [.surface-native_&]:glass-raised"
          />
          {NAV.map((n) => {
            const Icon = n.icon
            const active = section === n.id
            return (
              <button
                key={n.id}
                onClick={() => setSection(n.id)}
                data-pill-active={active}
                className={cn(
                  "relative z-[1] flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[13px] transition-[color,background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100",
                  active
                    ? "font-medium text-foreground"
                    : "text-muted-foreground [@media(hover:hover)]:hover:bg-accent/60 [@media(hover:hover)]:hover:text-foreground",
                )}
              >
                <Icon className="size-4 shrink-0" />
                <span className="truncate">{n.label}</span>
              </button>
            )
          })}
        </nav>
      </aside>

      {/* Content */}
      <main className="flex-1 overflow-hidden">
        <ScrollArea className="h-full">
          <div className="mx-auto max-w-2xl px-6 pb-8 pt-5">
            {section === "general" && (
              <GeneralSection
                settings={settings}
                update={update}
                themeMode={themeMode}
                setThemeMode={setThemeMode}
                onOpenCodingProviders={() => {
                  setProviderTab("bot")
                  setSection("connection")
                }}
              />
            )}
            {section === "shortcuts" && (
              <div className="space-y-5">
                <SectionHeader title={t("settings.section.shortcuts")} />
                <ShortcutsList uiLocale={settings.uiLocale} />
              </div>
            )}
            {section === "connection" && (
              <ConnectionSection
                settings={settings}
                update={update}
                onLogout={onLogout}
                models={models}
                modelsLoading={modelsLoading}
                credentialError={credentialError}
                refreshOAuth={refreshOAuth}
                onOpenGeneral={() => setSection("general")}
                tab={providerTab}
                onTab={setProviderTab}
              />
            )}
            {section === "glossary" && (
              <GlossarySection settings={settings} update={update} />
            )}
            {section === "prompt" && (
              <PromptSection settings={settings} update={update} />
            )}
            {section === "monitor" && (
              <MonitorSection settings={settings} update={update} />
            )}
            {section === "about" && (
              <AboutSection settings={settings} />
            )}
          </div>
        </ScrollArea>
      </main>
    </div>
  )
}

/* Preview of each preset point colour; the values match html[data-tone] in
   index.css. Graphite is dark on light and light on dark, as its accent is. */
const TONE_SWATCH: Record<Exclude<GlassTone, "custom">, string> = {
  ember: "bg-[#c64e0e]",
  ocean: "bg-[#1a6dd4]",
  forest: "bg-[#228249]",
  rose: "bg-[#d13058]",
  graphite: "bg-[#2c2c2e] dark:bg-[#f2f2f7]",
}
const SWATCH =
  "size-6 shrink-0 cursor-pointer rounded-full ring-offset-2 ring-offset-background transition-[box-shadow,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
/* One segmented control for every page: a 28px track, the lit pill on the pick. */
const SEG_TRACK =
  "relative grid h-7 shrink-0 gap-0.5 rounded-full bg-foreground/[0.06] p-0.5 dark:bg-white/[0.06]"
const SEG_ITEM =
  "relative z-[1] h-6 rounded-full px-2 text-[12px] font-medium whitespace-nowrap transition-[color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100"

function ToneSwatches({
  settings,
  update,
  t,
}: {
  settings: Settings
  update: (p: Partial<Settings>) => void
  t: (key: string) => string
}) {
  const picked = (tone: GlassTone) =>
    settings.glassTone === tone && "ring-2 ring-foreground/50 focus-visible:ring-foreground/50"
  return (
    <div role="radiogroup" aria-label={t("settings.tone")} className="flex items-center gap-2">
      {GLASS_TONES.filter((tone) => tone !== "custom").map((tone) => (
        <button
          key={tone}
          type="button"
          role="radio"
          aria-checked={settings.glassTone === tone}
          aria-label={t(`settings.tone.${tone}`)}
          title={t(`settings.tone.${tone}`)}
          className={cn(SWATCH, TONE_SWATCH[tone as Exclude<GlassTone, "custom">], picked(tone))}
          onClick={() => update({ glassTone: tone })}
        />
      ))}
      {/* The system colour picker; choosing from it, or just opening it, makes
          the custom colour the point colour. The plus tells it from the
          presets, since it starts on the brand orange. */}
      <span className="relative flex">
        <input
          type="color"
          role="radio"
          aria-checked={settings.glassTone === "custom"}
          aria-label={t("settings.tone.custom")}
          title={t("settings.tone.custom")}
          value={settings.customAccent}
          className={cn(SWATCH, "tone-picker", picked("custom"))}
          onClick={() => update({ glassTone: "custom" })}
          onChange={(e) => update({ glassTone: "custom", customAccent: e.target.value })}
        />
        <Plus
          aria-hidden
          strokeWidth={2.5}
          className="pointer-events-none absolute inset-0 m-auto size-3 text-white drop-shadow-[0_0_1px_rgb(0_0_0/0.6)]"
        />
      </span>
    </div>
  )
}

/* ─────────── Section: General ─────────── */
function GeneralSection({
  settings,
  update,
  themeMode,
  setThemeMode,
  onOpenCodingProviders,
}: {
  settings: Settings
  update: (p: Partial<Settings>) => void
  themeMode: ThemeMode
  setThemeMode: (m: ThemeMode) => void
  onOpenCodingProviders?: () => void
}) {
  const { t } = useT(settings.uiLocale)
  const modeRef = useRef<HTMLDivElement>(null)
  const modePillRef = useRef<HTMLSpanElement>(null)
  useSlidingPill(modeRef, modePillRef, settings.autoTranslate ? "auto" : "manual")
  const delayRef = useRef<HTMLDivElement>(null)
  const delayPillRef = useRef<HTMLSpanElement>(null)
  useSlidingPill(delayRef, delayPillRef, String(settings.autoTranslateDelay))
  const chatModeRef = useRef<HTMLDivElement>(null)
  const chatModePillRef = useRef<HTMLSpanElement>(null)
  useSlidingPill(chatModeRef, chatModePillRef, settings.chatMode)
  const size = `${settings.popoverWidth}x${settings.popoverHeight}`
  return (
    <div className="space-y-5">
      <SectionHeader title={t("settings.section.general")} />

      <Group>
        <Row label={t("settings.mode")}>
          <div ref={modeRef} className={cn(SEG_TRACK, "w-[210px] grid-cols-2")}>
            <span
              ref={modePillRef}
              aria-hidden
              className="t-pill glass-raised rounded-full"
            />
            {([true, false] as const).map((auto) => {
              const on = settings.autoTranslate === auto
              return (
                <button
                  key={String(auto)}
                  type="button"
                  aria-pressed={on}
                  data-pill-active={on}
                  className={cn(
                    SEG_ITEM,
                    on ? "text-foreground" : "text-muted-foreground [@media(hover:hover)]:hover:text-foreground",
                  )}
                  onClick={() => update({ autoTranslate: auto })}
                >
                  {t(auto ? "settings.mode.auto" : "settings.mode.manual")}
                </button>
              )
            })}
          </div>
        </Row>

        {/* Stays mounted in manual mode: useSlidingPill measures on mount. */}
        <Row label={t("settings.delay")} description={t("settings.delay.body")}>
          <div
            ref={delayRef}
            aria-disabled={!settings.autoTranslate}
            className={cn(
              SEG_TRACK,
              "w-[210px] grid-cols-3 transition-opacity duration-150",
              !settings.autoTranslate && "opacity-50",
            )}
          >
            <span
              ref={delayPillRef}
              aria-hidden
              className="t-pill glass-raised rounded-full"
            />
            {AUTO_DELAYS.map((ms) => {
              const on = settings.autoTranslateDelay === ms
              return (
                <button
                  disabled={!settings.autoTranslate}
                  key={ms}
                  type="button"
                  aria-pressed={on}
                  data-pill-active={on}
                  className={cn(
                    SEG_ITEM,
                    "tabular-nums disabled:pointer-events-none",
                    on ? "text-foreground" : "text-muted-foreground [@media(hover:hover)]:hover:text-foreground",
                  )}
                  onClick={() => update({ autoTranslateDelay: ms })}
                >
                  {ms / 1000}s
                </button>
              )
            })}
          </div>
        </Row>

        <Row
          label={t("settings.clipboard.title")}
          description={t("settings.clipboard.body")}
        >
          <Switch
            checked={settings.clipboardOnHotkey}
            onCheckedChange={(v) => update({ clipboardOnHotkey: v })}
          />
        </Row>

        <Row
          label={t("header.pin")}
          description={t("header.pinned")}
        >
          <Switch
            checked={settings.pinned}
            onCheckedChange={(v) => update({ pinned: v })}
          />
        </Row>
      </Group>

      <Group label={t("tab.chat")}>
        <Row
          label={t("settings.chatMode")}
          description={t("settings.chatMode.body")}
        >
          <div ref={chatModeRef} className={cn(SEG_TRACK, "min-w-[210px] grid-cols-2")}>
            <span
              ref={chatModePillRef}
              aria-hidden
              className="t-pill glass-raised rounded-full"
            />
            {CHAT_MODES.map((mode: ChatMode) => {
              const on = settings.chatMode === mode
              return (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={on}
                  data-pill-active={on}
                  className={cn(
                    SEG_ITEM,
                    "px-2.5",
                    on
                      ? "text-foreground"
                      : "text-muted-foreground [@media(hover:hover)]:hover:text-foreground",
                  )}
                  onClick={() => update({ chatMode: mode })}
                >
                  {t(mode === "coding" ? "settings.chatMode.coding" : "settings.chatMode.standard")}
                </button>
              )
            })}
          </div>
        </Row>

        <SkcEngineRow settings={settings} onOpenCodingProviders={onOpenCodingProviders} />
      </Group>

      <Group>
        <Row label={t("settings.theme")}>
          <Select
            value={themeMode}
            onValueChange={(v) => setThemeMode(v as ThemeMode)}
          >
            <SelectTrigger className="w-[180px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="system">{t("settings.theme.system")}</SelectItem>
              <SelectItem value="light">{t("settings.theme.light")}</SelectItem>
              <SelectItem value="dark">{t("settings.theme.dark")}</SelectItem>
            </SelectContent>
          </Select>
        </Row>

        <Row label={t("settings.surface")} description={t("settings.surface.body")}>
          <Select
            value={settings.surfaceStyle}
            onValueChange={(v) => {
              const surfaceStyle = v as SurfaceStyle
              const popoverOpacity = SURFACE_OPACITY[surfaceStyle]
              update({ surfaceStyle, ...(popoverOpacity !== undefined && { popoverOpacity }) })
              // The macOS look is the system's own panel, so it starts in the
              // system's appearance; the theme row still overrides it after.
              if (v === "native") setThemeMode("system")
            }}
          >
            <SelectTrigger className="w-[180px]" aria-label={t("settings.surface")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SURFACE_STYLES.map((s) => (
                <SelectItem key={s} value={s}>
                  {t(`settings.surface.${s}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Row>

        {settings.surfaceStyle !== "native" && (
          <Row label={t("settings.tone")} description={t("settings.tone.body")}>
            <ToneSwatches settings={settings} update={update} t={t} />
          </Row>
        )}

        {/* The native look in the macOS app has no tint for this to set. */}
        {!isMaterialOnly(settings.surfaceStyle) && (
          <Row label={t("settings.opacity")} description={t("settings.opacity.body")}>
            <div className="flex w-[180px] items-center gap-2.5">
              <Slider
                aria-label={t("settings.opacity")}
                min={POPOVER_OPACITY_MIN}
                max={POPOVER_OPACITY_MAX}
                step={5}
                value={[popoverOpacity(settings.popoverOpacity)]}
                onValueChange={([v]) => update({ popoverOpacity: v })}
              />
              <span className="w-9 shrink-0 text-right text-[12px] tabular-nums text-muted-foreground">
                {popoverOpacity(settings.popoverOpacity)}%
              </span>
            </div>
          </Row>
        )}

        <Row label={t("settings.size")} description={t("settings.size.body")}>
          <Select
            value={size}
            onValueChange={(v) => {
              const [popoverWidth, popoverHeight] = v.split("x").map(Number)
              update({ popoverWidth, popoverHeight, windowMode: "normal" })
            }}
          >
            <SelectTrigger className="w-[180px]" aria-label={t("settings.size")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(POPOVER_SIZES).map(([id, [w, h]]) => (
                <SelectItem key={id} value={`${w}x${h}`}>
                  {t(`settings.size.${id}`)}
                </SelectItem>
              ))}
              {!Object.values(POPOVER_SIZES).some(([w, h]) => size === `${w}x${h}`) && (
                <SelectItem value={size}>{size.replace("x", " × ")}</SelectItem>
              )}
            </SelectContent>
          </Select>
        </Row>
      </Group>

      <Group>
        <Row label={t("settings.uiLocale")}>
          <Select
            value={settings.uiLocale}
            onValueChange={(v) => update({ uiLocale: v as UILocaleSetting })}
          >
            <SelectTrigger className="w-[180px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="system">{t("settings.uiLocale.system")}</SelectItem>
              {UI_LOCALES.map((lc) => (
                <SelectItem key={lc} value={lc}>
                  {UI_LOCALE_LABELS[lc]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Row>
      </Group>
    </div>
  )
}

function skcStageLabel(stage: SkcInstallStage | null, t: (key: string) => string): string {
  switch (stage) {
    case "installing-bun":
      return t("skc.install.stage.bun")
    case "installing-skc":
      return t("skc.install.stage.skc")
    case "verifying":
      return t("skc.install.stage.verifying")
    default:
      return t("skc.install.stage.checking")
  }
}

function SkcEngineRow({
  settings,
  onOpenCodingProviders,
}: {
  settings: Settings
  onOpenCodingProviders?: () => void
}) {
  const { t } = useT(settings.uiLocale)
  const {
    status,
    updateStatus,
    staleUpdate,
    installing,
    installStage,
    installLine,
    installError,
    recheck,
    install,
  } = useSkcStatus({ checkUpdates: true })
  const [copiedCmd, setCopiedCmd] = useState(false)
  const desktop = isTauri()
  const checking = status === null
  const installed = status?.installed === true
  const checkingUpdate = installed && updateStatus.state === "checking"
  const hasUpdate = installed && updateStatus.state === "outdated"
  const upToDate = installed && updateStatus.state === "current"
  const checkFailed = installed && updateStatus.state === "failed"
  const unknownVersion = installed && !status.version && !checkingUpdate
  const staleNotice = staleUpdate
    ? t("skc.install.staleAfterUpdate")
        .replace("{current}", staleUpdate.current)
        .replace("{latest}", staleUpdate.latest)
    : null
  const alertMessage = installError ?? staleNotice

  async function copyInstallCmd() {
    try {
      await navigator.clipboard.writeText(SKC_INSTALL_COMMAND)
      setCopiedCmd(true)
      window.setTimeout(() => setCopiedCmd(false), 1400)
    } catch {
      /* clipboard blocked */
    }
  }

  return (
    <div className="space-y-2 px-3 py-2.5">
      <div className="flex min-h-7 items-center justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Label className="text-[13px] leading-snug font-medium">
              {t("provider.preset.skc")}
            </Label>
            {checking ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[10.5px] text-muted-foreground dark:bg-white/[0.08]">
                <Loader2 className="size-2.5 animate-spin motion-reduce:animate-none" />
                {t("chat.agent.checking")}
              </span>
            ) : installed ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10.5px] font-medium tabular-nums text-emerald-700 dark:text-emerald-400">
                <span className="size-1.5 rounded-full bg-emerald-500" />
                {status.version ? `v${status.version}` : t("skc.install.installed")}
              </span>
            ) : (
              <span className="inline-flex items-center rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[10.5px] text-muted-foreground dark:bg-white/[0.08]">
                {t("provider.skc.notInstalled")}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[12px] leading-snug break-keep text-muted-foreground">
            {t("settings.skc.body")}
          </p>
          {installed && status.path && (
            <p className="mt-0.5 truncate font-mono text-[10.5px] text-muted-foreground/80">
              {status.path}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {installing ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled
              className="h-7 px-2.5 text-[12px]"
            >
              <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
              {skcStageLabel(installStage, t)}
            </Button>
          ) : !checking && (!installed || hasUpdate || unknownVersion) ? (
            <Button
              type="button"
              size="sm"
              variant={unknownVersion && !hasUpdate ? "secondary" : "default"}
              disabled={!desktop}
              onClick={() => void install()}
              className="h-7 px-2.5 text-[12px] tabular-nums active:scale-[0.97] motion-reduce:active:scale-100"
            >
              <Download className="size-3.5" strokeWidth={1.75} />
              {!installed
                ? t("skc.install.button")
                : hasUpdate
                  ? t("skc.install.updateTo").replace("{version}", updateStatus.latest)
                  : t("skc.install.update")}
            </Button>
          ) : upToDate ? (
            <span className="inline-flex items-center gap-1 text-[12px] text-muted-foreground">
              <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" strokeWidth={2} />
              {t("update.upToDate")}
            </span>
          ) : checkingUpdate ? (
            <span className="text-[12px] text-muted-foreground">
              {t("update.checking")}
            </span>
          ) : checkFailed ? (
            <span className="text-[11.5px] text-muted-foreground">
              {t("update.failed")}
            </span>
          ) : null}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            disabled={installing || checking || checkingUpdate}
            onClick={recheck}
            aria-label={t("provider.skc.recheck")}
            title={t("provider.skc.recheck")}
            className="size-7 text-muted-foreground active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:text-foreground"
          >
            <RefreshCw
              className={cn(
                "size-3.5",
                (checking || checkingUpdate) && "animate-spin motion-reduce:animate-none",
              )}
            />
          </Button>
        </div>
      </div>

      {installing && installLine && (
        <div className="truncate rounded-lg border border-border/60 bg-background/60 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
          {installLine}
        </div>
      )}

      {alertMessage && !installing && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[11.5px] leading-snug break-words text-destructive"
        >
          {alertMessage}
        </div>
      )}

      {!checking && installed && desktop && onOpenCodingProviders && (
        <div className="flex items-center justify-between gap-2 border-t border-foreground/[0.06] pt-2 dark:border-white/[0.06]">
          <span className="text-[11.5px] leading-snug break-keep text-muted-foreground">
            {t("settings.skc.providersHint")}
          </span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-7 shrink-0 px-2.5 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
            onClick={onOpenCodingProviders}
          >
            {t("chat.provider.connect")}
          </Button>
        </div>
      )}

      {!checking && (!installed || alertMessage) && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <span className="text-[11px] leading-snug break-keep text-muted-foreground">
            {t("skc.install.hint")}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void copyInstallCmd()}
              className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/70 px-2 py-0.5 font-mono text-[10.5px] text-muted-foreground transition-[color,transform] duration-150 active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:text-foreground"
              title={copiedCmd ? t("copied") : t("copy")}
            >
              <span>{SKC_INSTALL_COMMAND}</span>
              <IconSwap
                on={copiedCmd}
                a={<Copy className="size-3" />}
                b={<Check className="size-3 text-emerald-500" />}
              />
            </button>
            <button
              type="button"
              onClick={() => openExternal(SKC_REPO_URL)}
              className="inline-flex items-center gap-1 text-[11px] text-muted-foreground underline-offset-2 [@media(hover:hover)]:hover:text-foreground [@media(hover:hover)]:hover:underline"
            >
              GitHub
              <ExternalLink className="size-3" />
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/* ─────────── Section: System monitor ─────────── */
function MonitorSection({
  settings,
  update,
}: {
  settings: Settings
  update: (p: Partial<Settings>) => void
}) {
  const { t } = useT(settings.uiLocale)
  // Stored prefs may predate the field or come from another build; anything
  // unrecognised reads as off rather than as a broken control.
  const readout: MenuBarReadout = (MENU_BAR_READOUTS as readonly string[]).includes(settings.menuBarReadout)
    ? settings.menuBarReadout
    : "off"
  const alerts = Array.isArray(settings.systemAlerts) ? settings.systemAlerts : []
  const toggle = (kind: SystemAlertKind, on: boolean) =>
    update({
      systemAlerts: SYSTEM_ALERT_KINDS.filter((k) => (k === kind ? on : alerts.includes(k))),
    })

  return (
    <div className="space-y-5">
      <SectionHeader title={t("settings.section.monitor")} />

      <Group>
        <Row
          label={t("monitor.readout.label")}
          description={
            isMacPlatform()
              ? t("monitor.readout.desc")
              : `${t("monitor.readout.desc")} ${t("monitor.readout.macOnly")}`
          }
        >
          <Select value={readout} onValueChange={(v) => update({ menuBarReadout: v as MenuBarReadout })}>
            <SelectTrigger className="w-[180px]" aria-label={t("monitor.readout.label")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MENU_BAR_READOUTS.map((r) => (
                <SelectItem key={r} value={r}>
                  {t(`monitor.readout.${r}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Row>
      </Group>

      <Group label={t("monitor.alerts.label")} footer={t("monitor.alerts.desc")}>
        {SYSTEM_ALERT_KINDS.map((kind) => (
          <Row key={kind} label={t(`monitor.alert.${kind}.label`)} description={t(`monitor.alert.${kind}.hint`)}>
            <Switch
              aria-label={t(`monitor.alert.${kind}.label`)}
              checked={alerts.includes(kind)}
              onCheckedChange={(v) => toggle(kind, v)}
            />
          </Row>
        ))}
      </Group>
    </div>
  )
}

/* ─────────── Section: Connection ─────────── */
type ProviderTab = "api" | "account" | "bot"

const PROVIDER_TABS = [
  { id: "api", icon: KeyRound, label: "settings.providerTab.api" },
  { id: "account", icon: UserCheck, label: "settings.providerTab.account" },
  { id: "bot", icon: Bot, label: "settings.providerTab.bot" },
] as const satisfies readonly { id: ProviderTab; icon: unknown; label: string }[]

function ConnectionSection({
  settings,
  update,
  onLogout,
  models,
  modelsLoading,
  credentialError,
  refreshOAuth,
  onOpenGeneral,
  tab,
  onTab,
}: {
  tab: ProviderTab
  onTab: (tab: ProviderTab) => void
  settings: Settings
  update: (p: Partial<Settings>) => void
  onLogout: () => void
  models: import("@/lib/openrouter").OpenRouterModel[]
  modelsLoading: boolean
  credentialError?: string | null
  refreshOAuth?: () => void
  onOpenGeneral?: () => void
}) {
  const { t } = useT(settings.uiLocale)
  const { status: skcStatus } = useSkcStatus({ checkUpdates: false })
  const tabTrackRef = useRef<HTMLDivElement>(null)
  const tabPillRef = useRef<HTMLSpanElement>(null)
  useSlidingPill(tabTrackRef, tabPillRef, tab)
  // API keys and account sign-ins are one choice: the app uses exactly one.
  const inUse: ProviderTab = isOAuthProvider(settings.provider) ? "account" : "api"
  return (
    <div className="space-y-5">
      <SectionHeader title={t("settings.section.connection")} />

      {credentialError && (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2.5">
          <p className="text-[12px] font-medium text-destructive">
            {t("settings.credentialError")}
          </p>
          <p className="mt-0.5 text-[12px] text-destructive/80">
            {credentialError}
          </p>
        </div>
      )}

      <div className="space-y-2">
        <div
          ref={tabTrackRef}
          role="tablist"
          aria-label={t("provider.label")}
          className="relative grid h-8 grid-cols-3 gap-0.5 rounded-full bg-foreground/[0.06] p-0.5 dark:bg-white/[0.06]"
        >
          <span ref={tabPillRef} aria-hidden className="t-pill glass-raised rounded-full" />
          {PROVIDER_TABS.map(({ id, icon: Icon, label }) => {
            const active = tab === id
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                data-pill-active={active}
                onClick={() => onTab(id)}
                className={cn(
                  "relative z-[1] inline-flex h-7 min-w-0 items-center justify-center gap-1.5 rounded-full px-3 text-[12px] font-medium whitespace-nowrap transition-[color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100",
                  active ? "text-foreground" : "text-muted-foreground [@media(hover:hover)]:hover:text-foreground",
                )}
              >
                <Icon className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span className="truncate">{t(label)}</span>
                {id === inUse && (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-emerald-500"
                    title={t("settings.providerTab.inUse")}
                  >
                    <span className="sr-only">{t("settings.providerTab.inUse")}</span>
                  </span>
                )}
              </button>
            )
          })}
        </div>
        <p className="px-3 text-[11.5px] leading-snug break-keep text-muted-foreground">
          {t(`settings.providerTab.${tab}.body`)}
        </p>
      </div>

      {tab === "bot" ? (
        <SkcCodingProvidersSection
          installed={skcStatus?.installed === true}
          checking={skcStatus === null}
          desktop={isTauri()}
          onOpenInstall={onOpenGeneral}
          t={t}
        />
      ) : (
        <>
          <ProviderPicker
            section={tab === "account" ? "oauth" : "endpoint"}
            provider={settings.provider}
            baseURL={settings.baseURL}
            apiKey={settings.apiKey}
            uiLocale={settings.uiLocale}
            onChange={(next) => update(next)}
            // Signing in or out changes whether the app is connected, and that is
            // derived in useSettings from the Keychain — nudge it to re-read.
            onAuthChanged={refreshOAuth}
          />

          {tab === "api" && !isOAuthProvider(settings.provider) && (
            <Group>
              <ApiKeyRow
                provider={settings.provider}
                apiKey={settings.apiKey}
                onChange={(v) => update({ apiKey: v })}
                uiLocale={settings.uiLocale}
              />
            </Group>
          )}

          <Group>
            <Row label={t("settings.model")}>
              <div className="w-[260px]">
                <ModelPicker
                  clearLabel={t("search.clear")}
                  value={settings.model}
                  onChange={(id) => update({ model: id })}
                  models={models}
                  loading={modelsLoading}
                />
                <p className="mt-1 truncate px-0.5 text-[11px] tabular-nums text-muted-foreground">
                  {models.length > 0
                    ? `${models.length} ${t("settings.model.count")} · ${t(
                        `provider.preset.${settings.provider}`,
                      )}`
                    : t("settings.model.loading")}
                </p>
              </div>
            </Row>

            <Row label={t("settings.fallback")} description={t("settings.fallback.body")}>
              <div className="flex w-[260px] items-center gap-2">
                <div className="min-w-0 flex-1">
                  <ModelPicker
                    clearLabel={t("search.clear")}
                    value={settings.fallbackModel}
                    onChange={(id) => update({ fallbackModel: id })}
                    models={models}
                    loading={modelsLoading}
                    placeholder={t("settings.fallback.empty")}
                  />
                </div>
                {settings.fallbackModel && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => update({ fallbackModel: "" })}
                    className="h-7 px-2 text-[12px]"
                  >
                    {t("settings.fallback.clear")}
                  </Button>
                )}
              </div>
            </Row>
          </Group>

          <Group>
            <DeeplRow settings={settings} update={update} />
          </Group>

          <Button
            variant="ghost"
            size="sm"
            className="h-8 px-3 text-[13px] text-destructive active:scale-[0.97] [@media(hover:hover)]:hover:bg-destructive/10 [@media(hover:hover)]:hover:text-destructive"
            onClick={onLogout}
          >
            <LogOut className="size-4" />
            {t("settings.logout")}
          </Button>
        </>
      )}
    </div>
  )
}

/**
 * DeepL lives next to the model settings because it is the other half of the
 * same decision: which engine answers a translation. It is configured *and*
 * exercised here — paste the key, hit run, and the live quota comes back in
 * place, rather than having to go and try a translation to find out whether it
 * works.
 */
function DeeplRow({
  settings,
  update,
}: {
  settings: Settings
  update: (p: Partial<Settings>) => void
}) {
  const { t } = useT(settings.uiLocale)
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [usage, setUsage] = useState<DeeplUsage | null>(null)
  const [sample, setSample] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const enabled = settings.translateEngine === "deepl"

  async function run() {
    const key = settings.deeplKey.trim()
    if (!key || busy) return
    setBusy(true)
    setError(null)
    setSample(null)
    try {
      // Two calls on purpose: the quota proves the key, the translation proves
      // the whole path end to end, which is what "does it work" actually means.
      const [quota, probe] = await Promise.all([
        deeplUsage(key),
        deeplTranslate({
          key,
          text: "안녕하세요",
          from: "ko",
          to: settings.to === "ko" ? "en" : settings.to,
        }),
      ])
      setUsage(quota)
      setSample(probe.text)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setUsage(null)
    } finally {
      setBusy(false)
    }
  }

  const pct =
    usage && usage.characterLimit > 0 && usage.characterLimit < 1e12
      ? Math.min(100, (usage.characterCount / usage.characterLimit) * 100)
      : null

  return (
    <>
      <Row
        label={t("settings.engine")}
        description={t("settings.engine.body")}
      >
        <div className={cn(SEG_TRACK, "w-[210px] grid-cols-2")}>
          {([false, true] as const).map((deepl) => {
            const on = enabled === deepl
            return (
              <button
                key={String(deepl)}
                type="button"
                aria-pressed={on}
                className={cn(
                  SEG_ITEM,
                  "inline-flex items-center justify-center gap-1",
                  on
                    ? "glass-raised text-foreground"
                    : "text-muted-foreground [@media(hover:hover)]:hover:text-foreground",
                )}
                onClick={() => update({ translateEngine: deepl ? "deepl" : "llm" })}
              >
                {deepl && <Zap className="size-3" />}
                {deepl ? "DeepL" : t("settings.engine.llm")}
              </button>
            )
          })}
        </div>
      </Row>

      <Row stack label={t("settings.deepl.key")} description={t("settings.deepl.key.body")}>
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Input
                type={show ? "text" : "password"}
                value={settings.deeplKey}
                onChange={(e) => update({ deeplKey: e.target.value })}
                placeholder="xxxxxxxx-xxxx-...:fx"
                className="pr-8 font-mono text-[12px]"
                spellCheck={false}
              />
              <button
                type="button"
                onClick={() => setShow((v) => !v)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground [@media(hover:hover)]:hover:text-foreground"
                aria-label={t(show ? "login.hide" : "login.show")}
              >
                {show ? (
                  <EyeOff className="size-3.5" />
                ) : (
                  <Eye className="size-3.5" />
                )}
              </button>
            </div>
            <Button
              size="sm"
              className="h-8 shrink-0 text-[12px] active:scale-[0.97]"
              disabled={!settings.deeplKey.trim() || busy}
              onClick={run}
            >
              {busy ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Play className="size-3.5" />
              )}
              {t("settings.deepl.run")}
            </Button>
          </div>

          {error && (
            <p className="text-[12px] text-destructive">
              {error}
            </p>
          )}

          {sample && (
            <p className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
              <Check className="size-3.5 shrink-0 text-primary" />
              {t("settings.deepl.probeOk")}{" "}
              <span className="font-mono text-[12px] text-foreground">
                안녕하세요 → {sample}
              </span>
            </p>
          )}

          {usage && (
            <div className="pt-0.5">
              <div className="flex items-baseline justify-between text-[12px]">
                <span className="flex items-center gap-1 text-muted-foreground">
                  <Gauge className="size-3.5" />
                  {t("settings.deepl.quota")} · {usage.plan}
                </span>
                <span className="tabular-nums">
                  {formatCharacters(usage.characterCount)} /{" "}
                  {formatCharacters(usage.characterLimit)}
                </span>
              </div>
              {pct !== null && (
                <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-foreground/10">
                  <div
                    className="h-full rounded-full bg-primary"
                    style={{ width: `${pct}%` }}
                  />
                </div>
              )}
            </div>
          )}

          <div className="flex items-center justify-between pt-0.5">
            <button
              type="button"
              onClick={() => openExternal("https://www.deepl.com/your-account/keys")}
              className="text-[12px] text-muted-foreground underline-offset-2 [@media(hover:hover)]:hover:text-foreground [@media(hover:hover)]:hover:underline"
            >
              {t("settings.deepl.getKey")}
            </button>
            <button
              type="button"
              onClick={() => translationMemory.clear()}
              className="text-[12px] text-muted-foreground underline-offset-2 [@media(hover:hover)]:hover:text-foreground [@media(hover:hover)]:hover:underline"
            >
              {t("settings.deepl.clearCache")}
            </button>
          </div>
        </div>
      </Row>
    </>
  )
}

/* ─────────── Section: Glossary ─────────── */
function GlossarySection({
  settings,
  update,
}: {
  settings: Settings
  update: (p: Partial<Settings>) => void
}) {
  const { t } = useT(settings.uiLocale)
  return (
    <div className="space-y-5">
      <SectionHeader title={t("settings.section.glossary")} />

      <Group>
        <Row
          stack
          label={t("settings.glossary.intro.title")}
          description={t("settings.glossary.intro.body")}
        />
        <Row
          stack
          label={t("settings.glossary.example.title")}
          description={t("settings.glossary.example.body")}
        />
      </Group>

      <GlossaryEditor
        value={settings.glossary}
        onChange={(g) => update({ glossary: g })}
        uiLocale={settings.uiLocale}
      />
    </div>
  )
}

/* ─────────── Section: Prompt ─────────── */
function PromptSection({
  settings,
  update,
}: {
  settings: Settings
  update: (p: Partial<Settings>) => void
}) {
  const { t } = useT(settings.uiLocale)

  function resetTranslate() {
    update({ customTranslatePrompt: "" })
  }
  function resetRefine() {
    update({ customRefinePrompt: "" })
  }

  return (
    <div className="space-y-5">
      <SectionHeader title={t("settings.section.prompt")} />

      <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-[12px] leading-snug break-keep text-amber-700 dark:text-amber-400">
        {t("settings.prompt.warning")}
      </div>

      <Group
        label={t("settings.prompt.translate")}
        action={
          <PromptReset onClick={resetTranslate} disabled={!settings.customTranslatePrompt}>
            {t("settings.prompt.reset")}
          </PromptReset>
        }
      >
        <div className="px-3 py-3">
          <Textarea
            aria-label={t("settings.prompt.translate")}
            value={settings.customTranslatePrompt}
            onChange={(e) =>
              update({ customTranslatePrompt: e.target.value })
            }
            placeholder={DEFAULT_TRANSLATE_PROMPT}
            className="min-h-[140px] font-mono text-[12px]"
          />
        </div>
      </Group>

      <Group
        label={t("settings.prompt.refine")}
        action={
          <PromptReset onClick={resetRefine} disabled={!settings.customRefinePrompt}>
            {t("settings.prompt.reset")}
          </PromptReset>
        }
      >
        <div className="px-3 py-3">
          <Textarea
            aria-label={t("settings.prompt.refine")}
            value={settings.customRefinePrompt}
            onChange={(e) => update({ customRefinePrompt: e.target.value })}
            placeholder={DEFAULT_REFINE_PROMPT}
            className="min-h-[100px] font-mono text-[12px]"
          />
        </div>
      </Group>

      <CustomRewriteEditor settings={settings} update={update} />
    </div>
  )
}

/** Named rewrite instructions that join the rewrite workspace's chips. */
function CustomRewriteEditor({
  settings,
  update,
}: {
  settings: Settings
  update: (p: Partial<Settings>) => void
}) {
  const { t } = useT(settings.uiLocale)
  const [label, setLabel] = useState("")
  const [instruction, setInstruction] = useState("")
  const list = settings.customRewritePresets
  const full = list.length >= CUSTOM_REWRITE_MAX
  const ready = !!label.trim() && !!instruction.trim() && !full

  function add() {
    if (!ready) return
    const id = `custom-${Date.now()}`
    update({
      customRewritePresets: [...list, { id, label: label.trim(), instruction: instruction.trim() }],
      // A rewrite someone just wrote is one they mean to run.
      rewritePresets: [...settings.rewritePresets, id],
    })
    setLabel("")
    setInstruction("")
  }

  function remove(id: string) {
    update({
      customRewritePresets: list.filter((p) => p.id !== id),
      rewritePresets: settings.rewritePresets.filter((p) => p !== id),
    })
  }

  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) add()
  }

  return (
    <Group label={t("settings.rewrite.custom")} footer={t("settings.rewrite.customBody")}>
      {list.map((p) => (
        <div key={p.id} className="group flex items-start gap-3 px-3 py-2.5 text-[13px]">
          <span className="shrink-0 font-medium">{p.label}</span>
          <span className="min-w-0 flex-1 text-muted-foreground">{p.instruction}</span>
          <button
            type="button"
            onClick={() => remove(p.id)}
            className="-my-0.5 shrink-0 rounded-md p-1 text-muted-foreground transition-[opacity,color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:opacity-100 group-hover:opacity-100 hover:bg-destructive/10 hover:text-destructive [@media(hover:hover)]:opacity-0"
            aria-label={t("common.delete")}
          >
            <X className="size-3.5" />
          </button>
        </div>
      ))}
      <div className="flex items-center gap-2 px-3 py-2.5">
        <Input
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          onKeyDown={onEnter}
          placeholder={t("settings.rewrite.namePlaceholder")}
          maxLength={20}
          disabled={full}
          className="w-36 shrink-0"
        />
        <Input
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          onKeyDown={onEnter}
          placeholder={t("settings.rewrite.instructionPlaceholder")}
          disabled={full}
        />
        <Button
          size="icon"
          variant="ghost"
          onClick={add}
          disabled={!ready}
          className="size-8 shrink-0 active:scale-[0.97]"
          aria-label={t("common.add")}
        >
          <Plus className="size-4" />
        </Button>
      </div>
    </Group>
  )
}


const ABOUT_LINKS = [
  { labelKey: "settings.about.repo", url: "https://github.com/jaybeyond/sayknow-kit" },
  { labelKey: "settings.about.openrouter", url: "https://openrouter.ai/keys" },
  { labelKey: "settings.about.deepl", url: "https://www.deepl.com/your-account" },
] as const

/* ─────────── Section: About ─────────── */
function AboutSection({ settings }: { settings: Settings }) {
  const { t } = useT(settings.uiLocale)
  // The displayed version is read from the running app, not a literal. A
  // literal here is a second copy of the version that nothing updates — the
  // About panel kept showing the launch version long after the manifests
  // moved on.
  // The web-preview case is derived, so the effect only ever writes the
  // settled answer.
  const supported = isTauri()
  const [appVersion, setAppVersion] = useState<string>("")
  useEffect(() => {
    if (!supported) return
    let alive = true
    void import("@tauri-apps/api/app")
      .then((m) => m.getVersion())
      .then((v) => {
        if (alive) setAppVersion(v)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [supported])
  const version = supported ? appVersion : "web"

  return (
    <div className="space-y-5">
      <SectionHeader title={t("settings.section.about")} />

      <div className="flex items-center gap-3 px-1">
        <img
          src={appIcon}
          alt="SayKnow Kit app icon"
          className="size-14 shrink-0 object-contain"
        />
        <div className="min-w-0">
          <div className="text-[15px] font-semibold leading-tight">SayKnow Kit</div>
          <div className="mt-0.5 text-[12px] tabular-nums text-muted-foreground">
            {t("settings.about.version")} {version}
          </div>
          <p className="mt-1 text-[13px] leading-snug break-keep text-muted-foreground">{t("app.tagline")}</p>
        </div>
      </div>

      <Group>
        <UpdateRow supported={supported} t={t} />
        {/* One link per external service the app talks to. DeepL is a
            translation engine of its own, not an OpenRouter model, so its
            account needs its own way in. */}
        {ABOUT_LINKS.map(({ labelKey, url }) => (
          <button
            key={url}
            type="button"
            onClick={() => openExternal(url)}
            className="flex min-h-11 w-full items-center justify-between gap-4 px-3 py-2.5 text-left text-[13px] transition-[background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)]:hover:bg-accent/50"
          >
            {t(labelKey)}
            <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        ))}
      </Group>

      {/* The in-app way out for anyone already looking at the app; the tray's
          right-click menu quits too. */}
      <Button
        variant="ghost"
        size="sm"
        onClick={() => void invoke("quit_app").catch(() => {})}
        className="h-8 px-3 text-[13px] text-destructive active:scale-[0.97] [@media(hover:hover)]:hover:bg-destructive/10 [@media(hover:hover)]:hover:text-destructive"
      >
        <Power className="size-4" />
        {t("tray.quit")}
      </Button>
    </div>
  )
}


/* ─────────── Helpers ─────────── */
function SectionHeader({ title }: { title: string }) {
  return (
    <div className="pb-0.5" data-tauri-drag-region>
      <h2 className="text-[15px] font-semibold leading-tight">{title}</h2>
    </div>
  )
}

/**
 * System Settings' inset group: one sheet with its rows inside, an optional
 * 11px label above (with room for one trailing action) and a footnote below.
 */
function Group({
  label,
  action,
  footer,
  children,
}: {
  label?: string
  action?: React.ReactNode
  footer?: string
  children: React.ReactNode
}) {
  return (
    <section className="space-y-1.5">
      {(label || action) && (
        <div className="flex min-h-6 items-center justify-between gap-2 px-3">
          <h3 className="text-[11px] font-medium text-muted-foreground">{label}</h3>
          {action}
        </div>
      )}
      <div className="glass-group">{children}</div>
      {footer && (
        <p className="px-3 text-[11px] leading-snug break-keep text-muted-foreground">{footer}</p>
      )}
    </section>
  )
}

function PromptReset({
  onClick,
  disabled,
  children,
}: {
  onClick: () => void
  disabled: boolean
  children: React.ReactNode
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      className="-mr-2 h-6 px-2 text-[12px] font-normal text-muted-foreground active:scale-[0.97]"
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </Button>
  )
}

/** One row of a Group: title and note on the left, the control centred on the right. `stack` puts a wide control under the text. */
function Row({
  label,
  description,
  stack,
  children,
}: {
  label: string
  description?: string
  stack?: boolean
  children?: React.ReactNode
}) {
  const text = (
    <>
      <Label className="text-[13px] leading-snug font-medium">{label}</Label>
      {description && (
        <p className="mt-0.5 text-[12px] leading-snug break-keep text-muted-foreground">
          {description}
        </p>
      )}
    </>
  )
  if (stack) {
    return (
      <div className="space-y-2.5 px-3 py-2.5">
        <div>{text}</div>
        {children}
      </div>
    )
  }
  return (
    <div className="flex min-h-11 items-center justify-between gap-4 px-3 py-2.5">
      <div className="min-w-0 flex-1">{text}</div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

function ApiKeyRow({
  provider,
  apiKey,
  onChange,
  uiLocale,
}: {
  provider: Settings["provider"]
  apiKey: string
  onChange: (next: string) => void
  uiLocale: Settings["uiLocale"]
}) {
  const { t } = useT(uiLocale)
  const [show, setShow] = useState(false)
  const [draft, setDraft] = useState(apiKey)

  // Keep the input in sync if the apiKey changes from elsewhere (cross-window).
  if (apiKey !== draft && document.activeElement?.id !== "settings-api-key") {
    setDraft(apiKey)
  }

  // An OAuth provider has no key to enter — its credentials came from the
  // browser sign-in and live in their own Keychain account.
  if (isOAuthProvider(provider)) return null

  const preset = endpointPreset(provider)
  const placeholder = preset?.keyPlaceholder ?? "API key"
  // Custom shares the generic key label; the named providers say whose it is.
  const label =
    preset && provider !== "custom" ? `${preset.label} API Key` : "API Key"

  return (
    <Row label={label}>
      {/* A set width: sized by content, the localized hint below widened the
          field until the provider name beside it broke over two lines. */}
      <div className="w-64">
        <div className="relative">
          <Input
            id="settings-api-key"
            type={show ? "text" : "password"}
            placeholder={placeholder}
            autoComplete="off"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value)
              onChange(e.target.value)
            }}
            className="pr-9"
          />
          <button
            type="button"
            onClick={() => setShow((s) => !s)}
            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground [@media(hover:hover)]:hover:text-foreground"
            aria-label={show ? "hide" : "show"}
          >
            {show ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          </button>
        </div>
        <p className="mt-1 text-[11px] break-keep text-muted-foreground">
          {t("settings.connection.apiKeyShown")}
        </p>
      </div>
    </Row>
  )
}
