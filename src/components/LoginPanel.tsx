import { useEffect, useRef, useState } from "react"
import {
  ArrowRight,
  Check,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  UserCheck,
} from "lucide-react"
import appIcon from "../../src-tauri/icons/icon.png"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { OAuthProviderCard } from "@/components/OAuthProviderCard"
import { shake } from "@/lib/shake"
import {
  endpointPreset,
  isOAuthProvider,
  oauthProviderRef,
  OPENROUTER_BASE,
  parseOAuthProvider,
  PROVIDER_PRESETS,
  verifyKey,
  ZAI_BASE,
  ZAI_CODING_BASE,
  type EndpointProviderId,
  type ProviderId,
} from "@/lib/openrouter"
import { OAUTH_PROVIDER_IDS } from "@/lib/oauth/registry"
import { defaultOAuthModel } from "@/lib/oauth/models"
import { useProviderProbe, type ProbeStatus } from "@/hooks/useProviderProbe"
import { useSlidingPill } from "@/hooks/useSlidingPill"
import type { Settings } from "@/hooks/useSettings"
import type { UILocaleSetting } from "@/i18n"
import { useT } from "@/i18n"
import { openExternal } from "@/lib/runtime"
import { useUpdateStatus } from "@/hooks/useUpdateStatus"
import { cn } from "@/lib/utils"

type Props = {
  update: (patch: Partial<Settings>) => void
  uiLocale: UILocaleSetting
  /** Raised after an OAuth sign-in inside the main window so useSettings re-reads Keychain. */
  onAuthChanged?: () => void
}

type AuthMethod = "key" | "oauth"

const PROVIDER_ORDER: readonly EndpointProviderId[] = [
  "openrouter",
  "nvidia",
  "zai",
  "custom",
]

const ZAI_PLANS = [
  { base: ZAI_BASE, label: "provider.zai.plan.api" },
  { base: ZAI_CODING_BASE, label: "provider.zai.plan.coding" },
] as const

export function LoginPanel({ update, uiLocale, onAuthChanged }: Props) {
  const { t } = useT(uiLocale)
  const { status: updateStatus } = useUpdateStatus()
  const [method, setMethod] = useState<AuthMethod>("key")
  const [provider, setProvider] = useState<ProviderId>("openrouter")
  const [baseURL, setBaseURL] = useState<string>(OPENROUTER_BASE)
  const [key, setKey] = useState("")
  const [show, setShow] = useState(false)
  const [status, setStatus] = useState<"idle" | "checking" | "error">("idle")
  const [error, setError] = useState<string | null>(null)
  // The key field shakes when a connect attempt is rejected.
  const keyFieldRef = useRef<HTMLDivElement>(null)
  const methodTrackRef = useRef<HTMLDivElement>(null)
  const methodPillRef = useRef<HTMLSpanElement>(null)
  useSlidingPill(methodTrackRef, methodPillRef, method)
  // The picked provider's default model, committed together with the key so
  // the first request does not carry the previous provider's model id.
  const [modelPatch, setModelPatch] = useState<{ model: string; fallbackModel?: string } | null>(null)

  const endpointId: EndpointProviderId = isOAuthProvider(provider) ? "openrouter" : provider
  const preset = endpointPreset(endpointId)
  const needsKey = !!preset?.requiresKey
  const keyUrl = preset?.keyUrl

  const shouldProbe = method === "key" && endpointId === "custom" && baseURL.trim().length > 0
  const probeStatus: ProbeStatus = useProviderProbe(baseURL, key, shouldProbe)
  const lastAutoFired = useRef("")
  useEffect(() => {
    if (probeStatus !== "ready") return
    if (needsKey || isOAuthProvider(provider) || key.trim()) return
    const sig = `${provider}|${baseURL.trim()}`
    if (lastAutoFired.current === sig) return
    lastAutoFired.current = sig
    update({
      provider,
      baseURL: baseURL.trim(),
      apiKey: "",
      setupSkipped: false,
    })
  }, [probeStatus, needsKey, provider, baseURL, key, update])

  function pickEndpoint(id: EndpointProviderId) {
    if (id === provider) return
    const next = PROVIDER_PRESETS[id]
    setProvider(id)
    setBaseURL(next.baseURL)
    setError(null)
    if (status === "error") setStatus("idle")
    if (next.defaultModel) {
      setModelPatch({ model: next.defaultModel, fallbackModel: "" })
    }
  }

  async function handleConnect() {
    if (!baseURL.trim()) return
    if (needsKey && !key.trim()) return
    setStatus("checking")
    setError(null)
    try {
      const ok = await verifyKey(key.trim(), baseURL.trim())
      if (!ok) {
        setStatus("error")
        setError(t("login.invalidKey"))
        shake(keyFieldRef.current)
        return
      }
      update({
        provider: endpointId,
        baseURL: baseURL.trim(),
        apiKey: key.trim(),
        setupSkipped: false,
        ...(modelPatch ?? {}),
      })
    } catch (e) {
      setStatus("error")
      setError(e instanceof Error ? e.message : t("login.connectFail"))
      shake(keyFieldRef.current)
    }
  }

  function handleSkip() {
    update({ setupSkipped: true })
  }

  return (
    <div
      className="flex h-full flex-col overflow-y-auto px-5 pt-4 pb-3"
      data-tauri-drag-region
    >
      {/* Hero — uses the bundled app mark directly so dark glass never washes it out */}
      <div className="shrink-0 text-center" data-tauri-drag-region>
        <img
          src={appIcon}
          alt=""
          width={48}
          height={48}
          draggable={false}
          className="mx-auto size-12 select-none rounded-[12px] shadow-[0_8px_22px_rgb(0_0_0/0.22)] ring-1 ring-black/[0.08] dark:ring-white/[0.12]"
        />
        <h1 className="mt-2 text-[15px] font-semibold leading-tight tracking-tight">
          {t("login.title")}
        </h1>
        <p className="mt-0.5 text-[11.5px] leading-snug text-muted-foreground">
          {t("app.tagline")}
        </p>
      </div>

      {/* Method segmented control */}
      <div
        ref={methodTrackRef}
        role="tablist"
        aria-label={t("provider.label")}
        className="relative mt-3 grid h-8 shrink-0 grid-cols-2 gap-0.5 rounded-full bg-foreground/[0.06] p-0.5 dark:bg-white/[0.06]"
      >
        <span
          ref={methodPillRef}
          aria-hidden
          className="t-pill glass-raised rounded-full"
        />
        {([
          { id: "key" as const, icon: KeyRound, label: t("login.method.apiKey") },
          { id: "oauth" as const, icon: UserCheck, label: t("login.method.account") },
        ]).map((tab) => {
          const active = method === tab.id
          const Icon = tab.icon
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-pill-active={active}
              onClick={() => setMethod(tab.id)}
              className={cn(
                "relative z-[1] inline-flex h-7 items-center justify-center gap-1.5 rounded-full px-3 text-[12px] font-medium whitespace-nowrap transition-[color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100",
                active
                  ? "text-foreground"
                  : "text-muted-foreground [@media(hover:hover)]:hover:text-foreground",
              )}
            >
              <Icon className="size-3.5 shrink-0" strokeWidth={1.75} />
              <span>{tab.label}</span>
            </button>
          )
        })}
      </div>

      {/* Body */}
      <div className="mt-3 flex-1">
        {method === "key" ? (
          <div>
            <div className="glass-group">
              {/* Compact 2x2 provider picker */}
              <div className="px-3 py-2">
                <div className="grid grid-cols-2 gap-1.5">
                  {PROVIDER_ORDER.map((id) => {
                    const active = endpointId === id
                    return (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => pickEndpoint(id)}
                        className={cn(
                          "flex h-8 min-w-0 items-center gap-2 rounded-lg border px-2.5 text-left text-[12px] font-medium transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] motion-reduce:active:scale-100",
                          active
                            ? "border-primary/45 bg-primary/[0.09] text-foreground dark:bg-primary/[0.16]"
                            : "border-border/70 bg-transparent text-muted-foreground [@media(hover:hover)]:hover:border-foreground/20 [@media(hover:hover)]:hover:text-foreground",
                        )}
                      >
                        <span
                          aria-hidden
                          className={cn(
                            "flex size-3.5 shrink-0 items-center justify-center rounded-full border transition-[background-color,border-color] duration-150",
                            active
                              ? "border-primary bg-primary text-primary-foreground"
                              : "border-foreground/25",
                          )}
                        >
                          {active && <Check className="size-2" strokeWidth={3} />}
                        </span>
                        <span className="truncate">{t(`provider.preset.${id}`)}</span>
                      </button>
                    )
                  })}
                </div>

                <div className="mt-2 flex items-center justify-between gap-2 px-0.5">
                  <p className="min-w-0 flex-1 text-[11.5px] leading-snug text-muted-foreground">
                    {t(`provider.${endpointId}.body`)}
                  </p>
                  {endpointId === "custom" && (
                    <ProbeBadge status={probeStatus} uiLocale={uiLocale} />
                  )}
                </div>

                {endpointId === "zai" && (
                  <div
                    role="radiogroup"
                    aria-label={t("provider.zai.plan.label")}
                    className="mt-2 grid h-7 grid-cols-2 gap-0.5 rounded-full bg-foreground/[0.06] p-0.5 dark:bg-white/[0.06]"
                  >
                    {ZAI_PLANS.map((plan) => {
                      const selected = baseURL === plan.base
                      return (
                        <button
                          key={plan.base}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          onClick={() => setBaseURL(plan.base)}
                          className={cn(
                            "h-6 rounded-full px-2 text-[11.5px] font-medium whitespace-nowrap transition-[color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100",
                            selected
                              ? "glass-raised text-foreground"
                              : "text-muted-foreground [@media(hover:hover)]:hover:text-foreground",
                          )}
                        >
                          {t(plan.label)}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>

              {/* Base URL only when custom endpoint is picked */}
              {endpointId === "custom" && (
                <div className="px-3 py-2">
                  <Label htmlFor="login-base-url" className="text-[11.5px] font-medium text-muted-foreground">
                    {t("provider.baseURL")}
                  </Label>
                  <Input
                    id="login-base-url"
                    value={baseURL}
                    onChange={(e) => setBaseURL(e.target.value)}
                    placeholder="https://your-endpoint/v1"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    className="mt-1 h-8 font-mono text-[12px]"
                  />
                </div>
              )}

              {/* API key field */}
              <div className="px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="api-key" className="text-[11.5px] font-medium text-muted-foreground">
                    {endpointId === "openrouter" ? t("login.label") : t("login.method.apiKey")}
                  </Label>
                  {keyUrl && (
                    <button
                      type="button"
                      onClick={() => openExternal(keyUrl)}
                      className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-primary-text transition-opacity hover:opacity-80"
                    >
                      <span>{t("login.getKey").replace("{site}", keyUrl.replace(/^https:\/\//, ""))}</span>
                      <ExternalLink className="size-2.5" />
                    </button>
                  )}
                </div>

                <div ref={keyFieldRef} className="relative mt-1">
                  <Input
                    id="api-key"
                    type={show ? "text" : "password"}
                    placeholder={preset?.keyPlaceholder ?? "API key"}
                    autoComplete="off"
                    value={key}
                    onChange={(e) => {
                      setKey(e.target.value)
                      if (error) setError(null)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleConnect()
                    }}
                    className="h-8.5 pr-9 text-[13px]"
                  />
                  <button
                    type="button"
                    onClick={() => setShow((s) => !s)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground transition-colors [@media(hover:hover)]:hover:text-foreground"
                    aria-label={show ? t("common.close") : t("login.method.apiKey")}
                  >
                    {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </button>
                </div>

                <p className="mt-1.5 flex items-center gap-1 text-[11px] text-muted-foreground/85">
                  <Lock className="size-3 shrink-0 opacity-70" />
                  <span>{t("login.keychainNote")}</span>
                </p>
              </div>
            </div>

            <Button
              onClick={() => void handleConnect()}
              disabled={!baseURL.trim() || (needsKey && !key.trim()) || status === "checking"}
              className="mt-2.5 h-9 w-full text-[13px] font-medium active:scale-[0.97] motion-reduce:active:scale-100"
              size="sm"
            >
              {status === "checking" ? (
                <>
                  <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                  {t("login.connecting")}
                </>
              ) : (
                t("login.connect")
              )}
            </Button>

            {error && (
              <div
                role="alert"
                className="t-error-msg mt-2 rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11.5px] text-destructive"
              >
                {error}
              </div>
            )}
          </div>
        ) : (
          <div className="glass-group">
            {OAUTH_PROVIDER_IDS.map((id) => (
              <OAuthProviderCard
                key={id}
                provider={id}
                active={parseOAuthProvider(provider) === id}
                uiLocale={uiLocale}
                onSelect={() => {
                  const nextProvider = oauthProviderRef(id)
                  setProvider(nextProvider)
                  update({
                    provider: nextProvider,
                    baseURL,
                    apiKey: "",
                    model: defaultOAuthModel(id),
                    setupSkipped: false,
                  })
                }}
                onAuthChanged={() => {
                  onAuthChanged?.()
                  if (isOAuthProvider(provider)) {
                    update({ provider, baseURL, apiKey: "", setupSkipped: false })
                  }
                }}
              />
            ))}
          </div>
        )}
      </div>

      {/* Footer — skip / defer setup is always reachable without scrolling */}
      <div className="mt-auto shrink-0 pt-2">
        <button
          type="button"
          onClick={handleSkip}
          className="inline-flex h-8 w-full items-center justify-center gap-1 rounded-lg text-[12.5px] font-medium text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-foreground/[0.06] [@media(hover:hover)]:hover:text-foreground dark:[@media(hover:hover)]:hover:bg-white/[0.08]"
        >
          <span>{t("login.skip")}</span>
          <ArrowRight className="size-3.5" strokeWidth={1.75} />
        </button>
        <p className="mt-1 text-center text-[11px] leading-snug break-keep text-muted-foreground/80">
          {t("login.skipHint")}
        </p>

        {/* Signed out, the gear and its badge are not on screen at all, so the
            release check would otherwise never reach the one user most likely
            running an old build. */}
        {updateStatus.state === "outdated" && (
          <button
            type="button"
            onClick={() => openExternal(updateStatus.url)}
            className="mt-1.5 inline-flex w-full items-center justify-center gap-1 text-[11px] text-muted-foreground [@media(hover:hover)]:hover:text-foreground"
          >
            {t("update.available").replace("{version}", updateStatus.latest)}
            <ExternalLink className="size-2.5" />
          </button>
        )}
      </div>
    </div>
  )
}

function ProbeBadge({
  status,
  uiLocale,
}: {
  status: ProbeStatus
  uiLocale: UILocaleSetting
}) {
  const { t } = useT(uiLocale)
  if (status === "idle") return null
  const map: Record<Exclude<ProbeStatus, "idle">, { label: string; color: string }> = {
    checking: {
      label: t("provider.status.checking"),
      color: "bg-muted-foreground/20 text-muted-foreground",
    },
    ready: {
      label: t("provider.status.ready"),
      color: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
    },
    "auth-required": {
      label: t("provider.status.authRequired"),
      color: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
    },
    down: {
      label: t("provider.status.down"),
      color: "bg-destructive/15 text-destructive",
    },
  }
  const v = map[status]
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[11px] font-medium",
        v.color,
      )}
    >
      {status === "checking" && <Loader2 className="size-2.5 animate-spin motion-reduce:animate-none" />}
      {v.label}
    </span>
  )
}
