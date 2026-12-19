import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  Loader2,
  Plus,
  Search,
} from "lucide-react"
import { Command as CommandPrimitive } from "cmdk"
import { ProviderMark } from "@/components/ProviderMark"
import { Button } from "@/components/ui/button"
import { Command, CommandEmpty, CommandItem, CommandList } from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { openExternal } from "@/lib/runtime"
import {
  listenSkcLoginOutput,
  loadSkcAvailableModels,
  loadSkcLoginProviders,
  parseSkcLoginTranscript,
  skcLogin,
  skcLoginCancel,
  skcLoginInput,
  type AcpConfigOption,
  type SkcLoginProvider,
  type SkcModelItem,
} from "@/lib/skc"
import { cn } from "@/lib/utils"

type T = (key: string) => string

type PickerModel = { value: string; name: string }

type Loadable<V> =
  | { status: "loading" }
  | { status: "ready"; data: V }
  | { status: "error"; message: string }

type LoginState =
  | { phase: "idle" }
  | { phase: "running"; provider: string; transcript: string }
  | { phase: "done"; provider: string }
  | { phase: "error"; provider: string; message: string }

type View = "models" | "connect" | "login"

/** Rail order for well-known providers; the rest follow alphabetically. */
const PROVIDER_ORDER = [
  "anthropic",
  "openai-codex",
  "openai",
  "google",
  "google-gemini-cli",
  "google-antigravity",
  "antigravity-acp",
  "cursor",
  "github-copilot",
  "xai",
  "grok-build",
  "zai",
  "deepseek",
  "kimi-code",
  "moonshot",
  "openrouter",
  "ollama",
  "lm-studio",
]

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Claude",
  "openai-codex": "Codex",
  openai: "OpenAI",
  google: "Gemini",
  "google-gemini-cli": "Gemini CLI",
  "google-vertex": "Vertex AI",
  "google-antigravity": "Antigravity",
  "antigravity-acp": "Antigravity ACP",
  cursor: "Cursor",
  "github-copilot": "GitHub Copilot",
  xai: "xAI",
  "grok-build": "Grok Build",
  zai: "Z.AI",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  ollama: "Ollama",
  "lm-studio": "LM Studio",
}

/** Login providers that power web search, not chat models. */
const SEARCH_ONLY_PROVIDERS = new Set(["kagi", "tavily", "parallel", "perplexity"])

const SECRET_PROMPT_RE = /key|token|secret|password/i

function providerOf(value: string): string {
  const slash = value.indexOf("/")
  return slash > 0 ? value.slice(0, slash) : value
}

function modelIdOf(value: string): string {
  const slash = value.indexOf("/")
  return slash > 0 ? value.slice(slash + 1) : value
}

function providerRank(id: string): number {
  const index = PROVIDER_ORDER.indexOf(id)
  return index < 0 ? PROVIDER_ORDER.length : index
}

function compareProviders(a: string, b: string): number {
  return providerRank(a) - providerRank(b) || a.localeCompare(b)
}

/**
 * Version numbers in a model id, e.g. `claude-opus-4-6` → [4, 6] and
 * `gpt-5.3-codex` → [5, 3]. Snapshot dates (`-20251001`) are not versions.
 */
function modelVersion(value: string): number[] {
  return (modelIdOf(value).match(/\d+/g) ?? []).filter((d) => d.length < 6).map(Number)
}

/** Newest version first; equal versions keep skc's order (base id before snapshots). */
function compareModels(a: PickerModel, b: PickerModel): number {
  const va = modelVersion(a.value)
  const vb = modelVersion(b.value)
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const diff = (vb[i] ?? -1) - (va[i] ?? -1)
    if (diff) return diff
  }
  return 0
}

function providerLabel(id: string, loginNames: ReadonlyMap<string, string>): string {
  // "Anthropic (Claude Pro/Max)" → "Anthropic"
  return PROVIDER_LABELS[id] ?? loginNames.get(id)?.replace(/\s*\(.*\)$/, "") ?? id
}

function thinkingLabel(value: string, t: T): string {
  const key = `chat.effort.${value}`
  const label = t(key)
  return label === key ? value : label
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function useLoadable<V>(load: (() => Promise<V>) | null): [Loadable<V>, (next: Promise<V>) => void] {
  const [state, setState] = useState<Loadable<V>>({ status: "loading" })
  const latest = useRef<Promise<V> | null>(null)
  const track = useCallback((next: Promise<V>) => {
    latest.current = next
    next.then(
      (data) => {
        if (latest.current === next) setState({ status: "ready", data })
      },
      (e) => {
        if (latest.current === next) setState({ status: "error", message: errorMessage(e) })
      },
    )
  }, [])
  useEffect(() => {
    if (load) track(load())
    return () => {
      latest.current = null
    }
  }, [load, track])
  return [state, track]
}

/**
 * Coding-mode model picker: a provider rail beside the selected provider's
 * models, with the reasoning effort below, plus provider sign-in through skc's
 * own login helper. Model names come from the ACP session; which providers are
 * usable comes from `skc --list-models`, because the ACP option is the whole
 * (page-capped) catalog and says nothing about credentials.
 */
export function CodingModelPicker({
  modelOption,
  thinkingOption,
  disabled,
  t,
  onSelectModel,
  onSelectThinking,
  onLoggedIn,
}: {
  modelOption: AcpConfigOption | null
  thinkingOption: AcpConfigOption | null
  disabled?: boolean
  t: T
  onSelectModel: (value: string) => void
  onSelectThinking: (value: string) => void
  /** Re-attach the session after a login restarted skc. */
  onLoggedIn: (restarted: boolean) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<View>("models")
  const [railProvider, setRailProvider] = useState<string | null>(null)
  const [search, setSearch] = useState("")
  const [available, trackAvailable] = useLoadable(loadSkcAvailableModels)
  const [loginProviders, setLoginProviders] = useState<Loadable<SkcLoginProvider[]> | null>(null)
  const [login, setLogin] = useState<LoginState>({ phase: "idle" })
  const loginCancelled = useRef(false)

  const currentValue = modelOption?.currentValue ?? ""
  const currentProvider = currentValue ? providerOf(currentValue) : null

  const acpNames = useMemo(
    () => new Map((modelOption?.options ?? []).map((o) => [o.value, o.name] as const)),
    [modelOption],
  )
  const loginNames = useMemo(
    () =>
      new Map(
        loginProviders?.status === "ready"
          ? loginProviders.data.map((p) => [p.id, p.name] as const)
          : [],
      ),
    [loginProviders],
  )

  const connected = useMemo(
    () =>
      available.status === "ready"
        ? new Set(available.data.map((m: SkcModelItem) => providerOf(m.id)))
        : null,
    [available],
  )

  const modelsByProvider = useMemo(() => {
    const acpModels = (modelOption?.options ?? []).map((o) => ({ value: o.value, name: o.name }))
    const source: PickerModel[] =
      available.status === "ready"
        ? available.data.map((m) => ({ value: m.id, name: acpNames.get(m.id) ?? m.name }))
        : available.status === "error"
          ? acpModels
          : acpModels.filter((m) => providerOf(m.value) === currentProvider)
    const groups = new Map<string, PickerModel[]>()
    for (const model of source) {
      const provider = providerOf(model.value)
      const group = groups.get(provider)
      if (group) group.push(model)
      else groups.set(provider, [model])
    }
    if (currentValue && currentProvider) {
      const group = groups.get(currentProvider) ?? []
      if (!group.some((m) => m.value === currentValue)) {
        group.push({ value: currentValue, name: acpNames.get(currentValue) ?? modelIdOf(currentValue) })
        groups.set(currentProvider, group)
      }
    }
    for (const group of groups.values()) {
      group.sort(compareModels)
    }
    return groups
  }, [available, acpNames, modelOption, currentValue, currentProvider])

  const providers = useMemo(() => [...modelsByProvider.keys()].sort(compareProviders), [modelsByProvider])
  const selectedProvider =
    railProvider && modelsByProvider.has(railProvider)
      ? railProvider
      : (currentProvider ?? providers[0] ?? null)

  const ensureLoginProviders = useCallback(() => {
    if (loginProviders?.status === "ready" || loginProviders?.status === "loading") return
    setLoginProviders({ status: "loading" })
    loadSkcLoginProviders().then(
      (data) => setLoginProviders({ status: "ready", data }),
      (e) => setLoginProviders({ status: "error", message: errorMessage(e) }),
    )
  }, [loginProviders])

  const startLogin = useCallback(
    async (provider: string) => {
      loginCancelled.current = false
      setView("login")
      setLogin({ phase: "running", provider, transcript: "" })
      const unlisten = await listenSkcLoginOutput((text) =>
        setLogin((s) =>
          s.phase === "running" && s.provider === provider
            ? { ...s, transcript: s.transcript + text }
            : s,
        ),
      )
      try {
        const restarted = await skcLogin(provider)
        setLogin({ phase: "done", provider })
        const refreshed = loadSkcAvailableModels(true)
        trackAvailable(refreshed)
        await Promise.allSettled([refreshed, onLoggedIn(restarted)])
        setLogin({ phase: "idle" })
        setRailProvider(provider)
        setSearch("")
        setView("models")
      } catch (e) {
        setLogin(
          loginCancelled.current
            ? { phase: "idle" }
            : { phase: "error", provider, message: errorMessage(e) },
        )
      } finally {
        unlisten()
      }
    },
    [onLoggedIn, trackAvailable],
  )

  const cancelLogin = useCallback(() => {
    loginCancelled.current = true
    void skcLoginCancel()
  }, [])

  const answerLogin = useCallback((text: string) => {
    // The answered question stays on the transcript's last, unterminated line;
    // drop it so it is not mistaken for the next prompt.
    setLogin((s) =>
      s.phase === "running"
        ? { ...s, transcript: s.transcript.slice(0, s.transcript.lastIndexOf("\n") + 1) }
        : s,
    )
    void skcLoginInput(text).catch(() => {})
  }, [])

  const loginBusy = login.phase === "running" || login.phase === "done"

  const openConnect = useCallback(() => {
    ensureLoginProviders()
    setView(login.phase === "idle" ? "connect" : "login")
  }, [ensureLoginProviders, login.phase])

  const label = currentValue ? (acpNames.get(currentValue) ?? modelIdOf(currentValue)) : t("chat.model.choose")
  const effort = thinkingOption?.currentValue ? thinkingLabel(thinkingOption.currentValue, t) : null
  const triggerLabel = effort ? `${label}, ${t("chat.agent.thinkingLevel")}: ${effort}` : label

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) return
        setSearch("")
        setRailProvider(null)
        if (login.phase === "idle") setView("models")
        else setView("login")
        if (available.status === "error") trackAvailable(loadSkcAvailableModels(true))
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          title={currentValue || t("chat.model.choose")}
          aria-label={triggerLabel}
          className="inline-flex h-6 min-w-0 max-w-[220px] items-center gap-1.5 rounded-full px-2 text-[11px] font-medium text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 disabled:opacity-50 data-[state=open]:bg-accent data-[state=open]:text-foreground [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground"
        >
          {currentProvider && <ProviderMark provider={currentProvider} className="size-3" />}
          <span className="truncate text-foreground/85">{label}</span>
          {effort && <span className="shrink-0 font-normal">{effort}</span>}
          {loginBusy ? (
            <Loader2 className="size-3 shrink-0 animate-spin opacity-70 motion-reduce:animate-none" />
          ) : (
            <ChevronDown className="size-3 shrink-0 opacity-65" />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="top"
        sideOffset={6}
        className="w-[316px] overflow-hidden p-0"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <div className="flex h-[min(420px,calc(var(--radix-popover-content-available-height,420px)-4px))]">
          <div className="flex w-12 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-foreground/[0.07] bg-foreground/[0.025] py-2 [scrollbar-width:none] dark:bg-white/[0.02]">
            {providers.map((provider) => (
              <RailButton
                key={provider}
                label={providerLabel(provider, loginNames)}
                pressed={view === "models" && provider === selectedProvider}
                onClick={() => {
                  setRailProvider(provider)
                  setSearch("")
                  setView("models")
                }}
              >
                <ProviderMark provider={provider} className="size-[18px]" />
              </RailButton>
            ))}
            {available.status === "loading" && (
              <Loader2 className="my-2 size-3.5 shrink-0 animate-spin opacity-40 motion-reduce:animate-none" />
            )}
            <RailButton label={t("chat.provider.connect")} pressed={view !== "models"} onClick={openConnect}>
              {loginBusy && view === "models" ? (
                <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
              ) : (
                <Plus className="size-4" strokeWidth={1.75} />
              )}
            </RailButton>
          </div>

          <div
            key={view === "models" ? `models:${selectedProvider}` : view}
            className="flex min-w-0 flex-1 flex-col animate-in fade-in duration-150 motion-reduce:animate-none"
          >
            {view === "models" && (
              <ModelsPane
                provider={selectedProvider}
                label={selectedProvider ? providerLabel(selectedProvider, loginNames) : t("chat.model.choose")}
                models={selectedProvider ? (modelsByProvider.get(selectedProvider) ?? []) : []}
                currentValue={currentValue}
                loginRequired={!!selectedProvider && !!connected && !connected.has(selectedProvider)}
                loading={available.status === "loading" && providers.length === 0}
                canSelect={!!modelOption && !disabled}
                search={search}
                onSearch={setSearch}
                onSelect={(value) => {
                  if (value !== currentValue) onSelectModel(value)
                  setOpen(false)
                }}
                onLogin={() => selectedProvider && void startLogin(selectedProvider)}
                thinkingOption={thinkingOption}
                onSelectThinking={onSelectThinking}
                disabled={disabled}
                t={t}
              />
            )}
            {view === "connect" && (
              <ConnectPane
                providers={loginProviders}
                connected={connected}
                onRetry={() => {
                  setLoginProviders(null)
                  setLoginProviders({ status: "loading" })
                  loadSkcLoginProviders().then(
                    (data) => setLoginProviders({ status: "ready", data }),
                    (e) => setLoginProviders({ status: "error", message: errorMessage(e) }),
                  )
                }}
                onLogin={(provider) => void startLogin(provider)}
                t={t}
              />
            )}
            {view === "login" && (
              <LoginPane
                state={login}
                label={(provider) => providerLabel(provider, loginNames)}
                onAnswer={answerLogin}
                onCancel={cancelLogin}
                onRetry={(provider) => void startLogin(provider)}
                onBack={() => {
                  if (login.phase === "running") cancelLogin()
                  else if (login.phase === "error") setLogin({ phase: "idle" })
                  ensureLoginProviders()
                  setView("connect")
                }}
                t={t}
              />
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

function RailButton({
  label,
  pressed,
  onClick,
  children,
}: {
  label: string
  pressed: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      onClick={onClick}
      className="grid size-8 shrink-0 place-items-center rounded-[10px] text-foreground/60 transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 aria-pressed:bg-foreground/[0.09] aria-pressed:text-foreground [@media(hover:hover)]:hover:bg-foreground/[0.06] [@media(hover:hover)]:hover:text-foreground dark:aria-pressed:bg-white/[0.12]"
    >
      {children}
    </button>
  )
}

function PaneHeader({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <div className="shrink-0 px-3 pt-2.5 pb-2">
      <div className="truncate text-[13px] leading-5 font-semibold">{title}</div>
      {subtitle && <div className="truncate text-[11px] text-muted-foreground">{subtitle}</div>}
    </div>
  )
}

function SearchField({
  value,
  onChange,
  placeholder,
}: {
  value: string
  onChange: (value: string) => void
  placeholder: string
}) {
  return (
    <div className="shrink-0 px-2.5 pb-1.5">
      <label className="flex h-7 items-center gap-1.5 rounded-[8px] bg-foreground/[0.055] px-2 dark:bg-white/[0.07]">
        <Search className="size-3.5 shrink-0 opacity-50" />
        <CommandPrimitive.Input
          autoFocus
          value={value}
          onValueChange={onChange}
          placeholder={placeholder}
          className="h-full w-full min-w-0 bg-transparent text-[12px] outline-hidden placeholder:text-muted-foreground"
        />
      </label>
    </div>
  )
}

function RadioDot({ selected }: { selected: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-[15px] shrink-0 place-items-center rounded-full border transition-colors duration-150",
        selected ? "border-foreground bg-foreground text-background" : "border-foreground/25",
      )}
    >
      {selected && <Check className="size-2.5" strokeWidth={3.25} />}
    </span>
  )
}

function ModelsPane({
  provider,
  label,
  models,
  currentValue,
  loginRequired,
  loading,
  canSelect,
  search,
  onSearch,
  onSelect,
  onLogin,
  thinkingOption,
  onSelectThinking,
  disabled,
  t,
}: {
  provider: string | null
  label: string
  models: readonly PickerModel[]
  currentValue: string
  loginRequired: boolean
  loading: boolean
  canSelect: boolean
  search: string
  onSearch: (value: string) => void
  onSelect: (value: string) => void
  onLogin: () => void
  thinkingOption: AcpConfigOption | null
  onSelectThinking: (value: string) => void
  disabled?: boolean
  t: T
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const query = search.trim().toLowerCase()
  const visible = query
    ? models.filter((m) => m.name.toLowerCase().includes(query) || m.value.toLowerCase().includes(query))
    : models

  useEffect(() => {
    listRef.current?.querySelector('[data-current="true"]')?.scrollIntoView({ block: "nearest" })
  }, [])

  return (
    <>
      <PaneHeader
        title={label}
        subtitle={
          provider ? `${provider} · ${t("chat.model.count").replace("{count}", String(models.length))}` : undefined
        }
      />
      {loginRequired ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 px-6 pb-6 text-center">
          {provider && <ProviderMark provider={provider} className="mb-1.5 size-7 text-foreground/70" />}
          <p className="text-[12.5px] font-medium">{t("chat.provider.loginRequired")}</p>
          <p className="text-[11.5px] leading-snug text-muted-foreground">
            {t("chat.provider.loginRequiredHint")}
          </p>
          <Button size="sm" className="mt-2.5 h-7 rounded-[9px] text-[12px]" onClick={onLogin}>
            {t("chat.provider.login")}
          </Button>
        </div>
      ) : (
        <Command shouldFilter={false} defaultValue={currentValue} className="min-h-0 flex-1 rounded-none bg-transparent">
          <SearchField value={search} onChange={onSearch} placeholder={t("model.search")} />
          <CommandList ref={listRef} className="max-h-none min-h-0 flex-1 px-1.5 pb-1.5">
            {loading ? (
              <div className="flex items-center justify-center gap-2 py-6 text-[12px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                {t("chat.model.loading")}
              </div>
            ) : (
              <CommandEmpty className="py-6 text-center text-[12px] text-muted-foreground">
                {t("model.empty")}
              </CommandEmpty>
            )}
            {visible.map((model) => {
              const selected = model.value === currentValue
              return (
                <CommandItem
                  key={model.value}
                  value={model.value}
                  disabled={!canSelect}
                  data-current={selected}
                  title={model.value}
                  onSelect={() => onSelect(model.value)}
                  className="gap-2.5 rounded-[8px] px-2 py-1.5 text-[12.5px]"
                >
                  <RadioDot selected={selected} />
                  <span className={cn("min-w-0 flex-1 truncate", selected && "font-medium")}>{model.name}</span>
                </CommandItem>
              )
            })}
          </CommandList>
        </Command>
      )}
      {thinkingOption && thinkingOption.options.length > 1 && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-foreground/[0.07] px-3 py-2">
          <span className="text-[12px] text-muted-foreground">{t("chat.agent.thinkingLevel")}</span>
          <Select value={thinkingOption.currentValue} onValueChange={onSelectThinking} disabled={disabled}>
            <SelectTrigger
              size="sm"
              aria-label={t("chat.agent.thinkingLevel")}
              className="h-7 min-w-[108px] rounded-[8px] border-transparent bg-foreground/[0.055] text-[12px] shadow-none dark:bg-white/[0.07]"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" side="top" align="end" className="min-w-[132px]">
              {thinkingOption.options.map((choice) => (
                <SelectItem key={choice.value} value={choice.value} className="text-[12.5px]">
                  {thinkingLabel(choice.value, t)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
    </>
  )
}

function ConnectPane({
  providers,
  connected,
  onRetry,
  onLogin,
  t,
}: {
  providers: Loadable<SkcLoginProvider[]> | null
  connected: ReadonlySet<string> | null
  onRetry: () => void
  onLogin: (provider: string) => void
  t: T
}) {
  const [search, setSearch] = useState("")
  const query = search.trim().toLowerCase()
  const visible =
    providers?.status === "ready"
      ? providers.data
          .filter((p) => !SEARCH_ONLY_PROVIDERS.has(p.id))
          .filter((p) => !query || p.name.toLowerCase().includes(query) || p.id.includes(query))
          .sort((a, b) => compareProviders(a.id, b.id))
      : []

  return (
    <>
      <PaneHeader title={t("chat.provider.connect")} subtitle={t("chat.provider.connectHint")} />
      {providers?.status === "error" ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-5 pb-6 text-center">
          <CircleAlert className="size-5 text-destructive" strokeWidth={1.75} />
          <p className="text-[11.5px] leading-snug text-muted-foreground break-words">{providers.message}</p>
          <Button size="sm" variant="secondary" className="h-7 rounded-[9px] text-[12px]" onClick={onRetry}>
            {t("chat.provider.retry")}
          </Button>
        </div>
      ) : (
        <Command shouldFilter={false} className="min-h-0 flex-1 rounded-none bg-transparent">
          <SearchField value={search} onChange={setSearch} placeholder={t("chat.provider.search")} />
          <CommandList className="max-h-none min-h-0 flex-1 px-1.5 pb-1.5">
            {providers?.status === "ready" ? (
              <CommandEmpty className="py-6 text-center text-[12px] text-muted-foreground">
                {t("common.empty")}
              </CommandEmpty>
            ) : (
              <div className="flex justify-center py-6">
                <Loader2 className="size-4 animate-spin text-muted-foreground motion-reduce:animate-none" />
              </div>
            )}
            {visible.map((provider) => (
              <CommandItem
                key={provider.id}
                value={provider.id}
                title={provider.id}
                onSelect={() => onLogin(provider.id)}
                className="gap-2.5 rounded-[8px] px-2 py-1.5 text-[12.5px]"
              >
                <ProviderMark provider={provider.id} className="size-4 text-foreground/75" />
                <span className="min-w-0 flex-1 truncate">{provider.name}</span>
                {connected?.has(provider.id) ? (
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    {t("chat.provider.connected")}
                  </span>
                ) : (
                  <ChevronRight className="size-3.5 opacity-40" />
                )}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      )}
    </>
  )
}

function LoginPane({
  state,
  label,
  onAnswer,
  onCancel,
  onRetry,
  onBack,
  t,
}: {
  state: LoginState
  label: (provider: string) => string
  onAnswer: (text: string) => void
  onCancel: () => void
  onRetry: (provider: string) => void
  onBack: () => void
  t: T
}) {
  const [answer, setAnswer] = useState("")
  if (state.phase === "idle") return null
  const name = label(state.provider)
  const transcript = state.phase === "running" ? parseSkcLoginTranscript(state.transcript) : null
  const secret = !!transcript?.prompt && SECRET_PROMPT_RE.test(transcript.prompt)

  return (
    <>
      <div className="flex shrink-0 items-center gap-1.5 px-2 pt-2 pb-1.5">
        <button
          type="button"
          onClick={onBack}
          aria-label={t("chat.provider.back")}
          title={t("chat.provider.back")}
          className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground"
        >
          <ArrowLeft className="size-3.5" />
        </button>
        <ProviderMark provider={state.provider} className="size-4" />
        <div className="min-w-0 truncate text-[13px] font-semibold">
          {t("chat.provider.loginTitle").replace("{name}", name)}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 pt-1 pb-3">
        {transcript && (
          <>
            {transcript.notes.map((note, i) => (
              <p key={i} className="text-[11.5px] leading-snug text-muted-foreground break-words">
                {note}
              </p>
            ))}
            {transcript.url && (
              <Button
                size="sm"
                className="h-8 w-full rounded-[10px] text-[12.5px]"
                title={transcript.url}
                onClick={() => void openExternal(transcript.url!)}
              >
                <ExternalLink className="size-3.5" />
                {t("chat.provider.openBrowser")}
              </Button>
            )}
            {!transcript.prompt && (
              <p className="flex items-center gap-2 text-[12px] text-muted-foreground">
                <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
                {transcript.notes.length === 0 && !transcript.url
                  ? t("chat.provider.starting")
                  : t("chat.provider.waiting")}
              </p>
            )}
            {transcript.prompt && (
              <form
                className="flex flex-col gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault()
                  onAnswer(answer)
                  setAnswer("")
                }}
              >
                <label htmlFor="skc-login-answer" className="text-[11.5px] leading-snug font-medium break-words">
                  {transcript.prompt}
                </label>
                <div className="flex gap-1.5">
                  <input
                    id="skc-login-answer"
                    type={secret ? "password" : "text"}
                    autoFocus
                    autoComplete="off"
                    spellCheck={false}
                    value={answer}
                    onChange={(e) => setAnswer(e.target.value)}
                    className="h-8 min-w-0 flex-1 rounded-[8px] bg-foreground/[0.055] px-2.5 font-mono text-[12px] outline-hidden transition-shadow duration-150 focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-white/[0.07]"
                  />
                  <Button type="submit" size="sm" variant="secondary" className="h-8 rounded-[8px] text-[12px]">
                    {t("chat.provider.submit")}
                  </Button>
                </div>
              </form>
            )}
          </>
        )}
        {state.phase === "done" && (
          <div className="flex flex-col items-center gap-2 py-6 text-center">
            <span className="grid size-8 place-items-center rounded-full bg-foreground text-background">
              <Check className="size-4" strokeWidth={2.75} />
            </span>
            <p className="text-[12.5px] font-medium">{t("chat.provider.success").replace("{name}", name)}</p>
            <p className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
              <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
              {t("chat.model.loading")}
            </p>
          </div>
        )}
        {state.phase === "error" && (
          <div className="flex flex-col gap-2.5">
            <div
              role="alert"
              className="flex items-start gap-2 rounded-[10px] bg-destructive/10 px-2.5 py-2 text-[12px] leading-snug text-destructive"
            >
              <CircleAlert className="mt-px size-3.5 shrink-0" strokeWidth={1.75} />
              <span className="min-w-0 break-words">
                {t("chat.provider.failed")}: {state.message}
              </span>
            </div>
            <Button
              size="sm"
              variant="secondary"
              className="h-7 self-start rounded-[9px] text-[12px]"
              onClick={() => onRetry(state.provider)}
            >
              {t("chat.provider.retry")}
            </Button>
          </div>
        )}
      </div>

      {state.phase === "running" && (
        <div className="flex shrink-0 justify-end border-t border-foreground/[0.07] px-3 py-2">
          <Button size="sm" variant="ghost" className="h-7 rounded-[9px] text-[12px]" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
        </div>
      )}
    </>
  )
}
