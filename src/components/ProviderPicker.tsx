import { useEffect, useRef } from "react"
import { Check, Loader2 } from "lucide-react"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { OAuthProviderCard } from "@/components/OAuthProviderCard"
import {
  endpointPreset,
  oauthProviderRef,
  parseOAuthProvider,
  PROVIDER_PRESETS,
  ZAI_BASE,
  ZAI_CODING_BASE,
  type EndpointProviderId,
  type ProviderId,
} from "@/lib/openrouter"
import { OAUTH_PROVIDER_IDS } from "@/lib/oauth/registry"
import { defaultOAuthModel } from "@/lib/oauth/models"
import { useT, type UILocaleSetting } from "@/i18n"
import { useProviderProbe, type ProbeStatus } from "@/hooks/useProviderProbe"
import { cn } from "@/lib/utils"

type Props = {
  provider: ProviderId
  baseURL: string
  apiKey?: string
  uiLocale: UILocaleSetting
  onChange: (next: {
    provider: ProviderId
    baseURL: string
    model?: string
    /** Cleared along with the model: another provider's id means nothing here. */
    fallbackModel?: string
  }) => void
  /** Called once when the selected provider becomes reachable without auth.
   * The parent can use this for one-tap login (custom open-mode endpoint). */
  onAutoReachable?: () => void
  /** Raised after an OAuth sign-in or sign-out so settings re-derive state. */
  onAuthChanged?: () => void
  compact?: boolean
}

const PROVIDER_ORDER: EndpointProviderId[] = ["openrouter", "nvidia", "zai", "custom"]

/** z.ai bills the same key two ways, each on its own path. */
const ZAI_PLANS = [
  { base: ZAI_BASE, label: "provider.zai.plan.api" },
  { base: ZAI_CODING_BASE, label: "provider.zai.plan.coding" },
] as const

export function ProviderPicker({
  provider,
  baseURL,
  apiKey = "",
  uiLocale,
  onChange,
  onAutoReachable,
  onAuthChanged,
  compact,
}: Props) {
  const { t } = useT(uiLocale)

  function pick(id: EndpointProviderId) {
    if (id === provider) return
    const preset = PROVIDER_PRESETS[id]
    // The previous provider's model id would be rejected here, so switch to
    // this provider's default and drop the fallback with it.
    onChange({
      provider: id,
      baseURL: preset.baseURL,
      ...(preset.defaultModel ? { model: preset.defaultModel, fallbackModel: "" } : {}),
    })
  }

  const activePreset = endpointPreset(provider)

  // Probe only providers that are "self-detectable" — a custom endpoint may
  // be a local server that answers `/v1/models` without auth.
  const shouldProbe = provider === "custom" && baseURL.length > 0
  const status: ProbeStatus = useProviderProbe(baseURL, apiKey, shouldProbe)

  // Fire onAutoReachable once per ready edge so the parent can auto-login.
  const lastFiredFor = useRef<string>("")
  useEffect(() => {
    if (status !== "ready") return
    const sig = `${provider}|${baseURL}`
    if (lastFiredFor.current === sig) return
    lastFiredFor.current = sig
    onAutoReachable?.()
  }, [status, provider, baseURL, onAutoReachable])

  return (
    <div className={compact ? "space-y-3" : "space-y-5"}>
      <section className="space-y-1.5">
        <Label className="px-3 text-[11px] font-medium text-muted-foreground">{t("provider.label")}</Label>
        <div className="glass-group">
          {PROVIDER_ORDER.map((id) => {
            const active = provider === id
            const showStatus = active && id === "custom"
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                onClick={() => pick(id)}
                className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left transition-[background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] [@media(hover:hover)]:hover:bg-accent/50"
              >
                <span
                  aria-hidden
                  className={cn(
                    "mt-px flex size-4 shrink-0 items-center justify-center rounded-full border transition-[background-color,border-color] duration-150",
                    active
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-foreground/25",
                  )}
                >
                  {active && <Check className="size-2.5" strokeWidth={3} />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="text-[13px] font-medium leading-snug">
                      {t(`provider.preset.${id}`)}
                    </span>
                    {showStatus && (
                      <StatusBadge status={status} uiLocale={uiLocale} />
                    )}
                  </span>
                  <span className="mt-0.5 line-clamp-2 block text-[12px] leading-snug text-muted-foreground">
                    {t(`provider.${id}.body`)}
                  </span>
                </span>
              </button>
            )
          })}

          {provider === "zai" && (
            <div className="px-3 py-2.5">
              <div
                role="radiogroup"
                aria-label={t("provider.zai.plan.label")}
                className="grid h-7 grid-cols-2 gap-0.5 rounded-full bg-foreground/[0.06] p-0.5 dark:bg-white/[0.06]"
              >
                {ZAI_PLANS.map((plan) => {
                  const selected = baseURL === plan.base
                  return (
                    <button
                      key={plan.base}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => onChange({ provider, baseURL: plan.base })}
                      className={cn(
                        "relative h-6 rounded-full px-2 text-[12px] font-medium whitespace-nowrap transition-[color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100",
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
            </div>
          )}

          <div className="px-3 py-2.5">
            <Label htmlFor="provider-base-url" className="text-[12px] font-normal text-muted-foreground">
              {t("provider.baseURL")}
            </Label>
            <Input
              id="provider-base-url"
              value={baseURL}
              onChange={(e) =>
                onChange({ provider, baseURL: e.target.value })
              }
              readOnly={provider !== "custom"}
              placeholder={
                provider === "custom" || !activePreset
                  ? "https://your-endpoint/v1"
                  : activePreset.baseURL
              }
              className={cn(
                "mt-1.5 font-mono text-[12px]",
                provider !== "custom" && "text-muted-foreground",
              )}
            />
          </div>
        </div>
      </section>

      <section className="space-y-1.5">
        <Label className="px-3 text-[11px] font-medium text-muted-foreground">
          {t("provider.oauth.label")}
        </Label>
        <div className="glass-group">
          {OAUTH_PROVIDER_IDS.map((id) => (
            <OAuthProviderCard
              key={id}
              provider={id}
              active={parseOAuthProvider(provider) === id}
              uiLocale={uiLocale}
              // OAuth providers carry no endpoint of their own; the base URL
              // stays whatever the key-based provider had, unused.
              onSelect={() => {
                // Carry the model over too. Leaving the previous provider's id
                // in place is what sent an OpenRouter model name to Anthropic.
                onChange({
                  provider: oauthProviderRef(id),
                  baseURL,
                  model: defaultOAuthModel(id),
                })
              }}
              onAuthChanged={() => onAuthChanged?.()}
            />
          ))}
        </div>
      </section>
    </div>
  )
}

function StatusBadge({
  status,
  uiLocale,
}: {
  status: ProbeStatus
  uiLocale: UILocaleSetting
}) {
  const { t } = useT(uiLocale)
  if (status === "idle") return null
  const map: Record<
    Exclude<ProbeStatus, "idle">,
    { label: string; color: string }
  > = {
    checking: {
      label: t("provider.status.checking"),
      color: "bg-muted-foreground/30 text-muted-foreground",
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
        "inline-flex items-center gap-1 rounded-full px-1.5 py-px text-[11px] font-medium",
        v.color,
      )}
    >
      {status === "checking" && <Loader2 className="size-2.5 animate-spin" />}
      {v.label}
    </span>
  )
}
