import { useMemo, type ReactNode } from "react"
import { Gauge, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useAgentUsage } from "@/hooks/useAgentUsage"
import { useUsage } from "@/hooks/useUsage"
import type { Settings } from "@/hooks/useSettings"
import { useT } from "@/i18n"
import {
  activeBlock,
  burnRate,
  formatTokens,
  formatUsd,
  modelsInWindow,
  recentHours,
  windowIsCurrent,
  windowsOf,
  type AgentReport,
  type Block,
  type RateLimits,
  type RateWindow,
} from "@/lib/agent-usage"
import { formatCost, formatTokens as formatAppTokens, modelsFromDay, shortenModelName } from "@/lib/usage"
import { formatCharacters, type DeeplUsage } from "@/lib/deepl"
import { cn } from "@/lib/utils"
import { Shimmer } from "./motion"

type Props = {
  settings: Settings
  /** Only scan while the hosting tab is visible; the scan is disk-heavy. */
  active: boolean
}

export function UsagePanel({ settings, active }: Props) {
  const { t, locale } = useT(settings.uiLocale)
  const {
    agents,
    loading,
    error,
    scannedAt,
    supported,
    refresh,
    deepl,
    deeplError,
  } = useAgentUsage(active, settings.deeplKey)
  const appUsage = useUsage()

  // Recomputed per scan rather than per render: reading the clock during
  // render is impure, and "3 minutes ago" only needs to be as fresh as the
  // data it labels.
  const lastActive = useMemo(() => {
    const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" })
    const labels = new Map<string, string | null>()
    // Nothing has been scanned yet, so there is nothing to label.
    if (scannedAt === null) return labels
    const now = scannedAt
    for (const a of agents) {
      labels.set(a.id, label(a.last_ts))
    }
    return labels

    function label(iso: string | null): string | null {
      if (!iso) return null
      const ms = Date.parse(iso)
      if (Number.isNaN(ms)) return null
      const diffMin = Math.round((ms - now) / 60000)
      // Intl renders 0 minutes as "this minute" / "현재 분", which reads like
      // a label rather than a timestamp. Say "just now" ourselves.
      if (diffMin === 0) return t("usage.justNow")
      if (Math.abs(diffMin) < 60) return relative.format(diffMin, "minute")
      const diffHour = Math.round(diffMin / 60)
      if (Math.abs(diffHour) < 24) return relative.format(diffHour, "hour")
      return relative.format(Math.round(diffHour / 24), "day")
    }
  }, [agents, scannedAt, locale, t])

  // The Tools panel already gates on the desktop runtime; nothing to add here.
  if (!supported) return null

  const refreshButton = (
    <Button
      variant="ghost"
      size="sm"
      className="h-7 w-7 px-0 text-muted-foreground active:scale-[0.97] motion-reduce:active:scale-100"
      onClick={() => void refresh(true)}
      disabled={loading}
      title={t("usage.refresh")}
    >
      <RefreshCw className={cn("size-3.5", loading && "animate-spin motion-reduce:animate-none")} />
    </Button>
  )

  const body = (
    <>
      {/* This app's own API spend — separate from the CLI agents below. */}
      <Group label={t("usage.appOwn")}>
        <div className="grid grid-cols-2 gap-3 px-3 py-2.5">
          <Stat
            label={t("usage.window.today")}
            value={formatAppTokens(
              appUsage.today.promptTokens + appUsage.today.completionTokens,
            )}
            sub={`${appUsage.today.calls} · ${formatCost(appUsage.today.costUsd)}`}
          />
          <Stat
            label={t("usage.window.month")}
            value={formatAppTokens(
              appUsage.month.promptTokens + appUsage.month.completionTokens,
            )}
            sub={`${appUsage.month.calls} · ${formatCost(appUsage.month.costUsd)}`}
          />
        </div>
        {modelsFromDay(appUsage.month).length > 0 && (
          <ModelBreakdown
            rows={modelsFromDay(appUsage.month).map((m) => ({
              model: m.model,
              tokens: m.tokens,
              promptTokens: m.promptTokens,
              completionTokens: m.completionTokens,
              costUsd: m.costUsd,
            }))}
            t={t}
            formatTokens={formatAppTokens}
            showCost
          />
        )}
      </Group>

      {(deepl || deeplError) && (
        <DeeplCard usage={deepl} error={deeplError} t={t} />
      )}

      {agents.map((a) => (
        <AgentCard
          key={a.id}
          agent={a}
          t={t}
          nowMs={scannedAt ?? 0}
          lastActive={lastActive.get(a.id) ?? null}
        />
      ))}

      {agents.length === 0 && loading && (
        <div className="py-8 text-center text-[12px] text-muted-foreground">
          <Shimmer text={t("usage.scanning")} />
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px] text-destructive">
          {error}
        </div>
      )}

      <p className="px-3 text-[11px] leading-relaxed text-muted-foreground">
        {t("usage.sourceNote")}
      </p>
    </>
  )

  // The Tools panel owns the scroll container and the outer padding, so only
  // the heading row and the cards belong here.
  return (
    <section aria-label={t("usage.heading")} className="space-y-4">
      <div className="flex items-center justify-between gap-2 pl-3 pr-1">
        <div className="flex items-center gap-1.5 text-[13px] font-semibold">
          <Gauge aria-hidden="true" className="size-4 text-muted-foreground" />
          {t("usage.heading")}
        </div>
        <div className="flex min-w-0 items-center gap-1">
          {/* How fresh the numbers are, so a stale screen can be told from a quiet day.
              The spinning refresh icon shows a scan in flight; the time stays put. */}
          {scannedAt !== null && (
            <span className="truncate text-[11px] tabular-nums text-muted-foreground">
              {t("usage.updated").replace("{time}", formatClock(scannedAt))}
            </span>
          )}
          {refreshButton}
        </div>
      </div>
      {body}
    </section>
  )
}

/** Local wall-clock time of a scan, to the second: scans can be seconds apart. */
function formatClock(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** DeepL's character quota. The one number on this panel that is actually
 *  live — the CLI figures are whatever their last session left behind. */
function DeeplCard({
  usage,
  error,
  t,
}: {
  usage: DeeplUsage | null
  error: string | null
  t: (k: string) => string
}) {
  if (!usage) {
    return (
      <Group label="DeepL">
        <p className="px-3 py-2.5 text-[12px] text-destructive">{error}</p>
      </Group>
    )
  }
  // "No limit" comes back as 1e12; a bar against that is meaningless.
  const capped = usage.characterLimit > 0 && usage.characterLimit < 1e12
  const pct = capped
    ? Math.min(100, (usage.characterCount / usage.characterLimit) * 100)
    : null
  const left = capped ? usage.characterLimit - usage.characterCount : null

  return (
    <Group
      label="DeepL"
      meta={`${t(usage.plan === "free" ? "usage.deepl.planFree" : "usage.deepl.planPro")} · ${t("usage.deepl.live")}`}
    >
      <div className="px-3 py-2.5">
        <div className="grid grid-cols-3 gap-3">
          <Stat
            label={t("usage.deepl.used")}
            value={formatCharacters(usage.characterCount)}
            accent
          />
          <Stat
            label={t("usage.deepl.limit")}
            value={formatCharacters(usage.characterLimit)}
          />
          <Stat
            label={t("usage.deepl.left")}
            value={left === null ? "∞" : formatCharacters(left)}
            sub={pct === null ? undefined : `${pct.toFixed(1)}%`}
          />
        </div>

        {pct !== null && (
          <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-foreground/10">
            <div
              className={cn(
                "h-full",
                pct >= 90 ? "bg-destructive" : "bg-primary",
              )}
              style={{ width: `${pct}%` }}
            />
          </div>
        )}

        <p className="mt-2 text-[11px] leading-snug text-muted-foreground">
          {pct !== null && pct >= 90
            ? t("usage.deepl.nearLimit")
            : t("usage.deepl.body")}
        </p>
      </div>
    </Group>
  )
}

function AgentCard({
  agent,
  t,
  nowMs,
  lastActive,
}: {
  agent: AgentReport
  t: (k: string) => string
  /** Scan timestamp used as the reference clock for every window. */
  nowMs: number
  lastActive: string | null
}) {
  const w = useMemo(() => windowsOf(agent.hours, nowMs), [agent.hours, nowMs])
  // Subscription usage is metered in 5-hour billing blocks, so the headline is
  // the block you're actually inside — not a rolling 5-hour sum.
  const block = useMemo(
    () => activeBlock(agent.hours, nowMs),
    [agent.hours, nowMs],
  )
  // Same 30-day window as the widest total above, so the chips can never sum
  // to more than the number they sit under.
  const models = useMemo(
    () => modelsInWindow(agent.model_days, nowMs, 30),
    [agent.model_days, nowMs],
  )
  const spark = useMemo(
    () => recentHours(agent.hours, nowMs, 24),
    [agent.hours, nowMs],
  )
  const peak = Math.max(1, ...spark.map((s) => s.bucket.total))
  // Gate on the whole scan window, not on the 30-day total: an agent last used
  // 38 days ago still has real numbers to show, and hiding them behind
  // "no records" while the scan window is 45 days was simply wrong.
  const hasAny = Object.keys(agent.hours).length > 0

  return (
    <Group
      label={agent.label}
      // Last activity is the most useful fact even when every window reads
      // zero, so it outranks the empty-state label.
      meta={lastActive ?? (agent.detected ? t("usage.noRecent") : t("usage.notDetected"))}
    >
      {agent.detected && hasAny ? (
        <>
          {agent.auth?.expired && (
            <p className="px-3 py-2 text-[12px] text-destructive">
              {t("usage.auth.expired")} · {agent.auth.expires_at.slice(0, 10)}
            </p>
          )}
          {agent.rate_limits ? (
            <RateLimitRows
              limits={agent.rate_limits}
              t={t}
              nowMs={nowMs}
              authExpired={agent.auth?.expired ?? false}
            />
          ) : (
            <BlockRow
              block={block}
              nowMs={nowMs}
              hasCost={agent.has_cost}
              t={t}
            />
          )}

          <div className="px-3 py-2.5">
            <div className="grid grid-cols-3 gap-3">
              <Stat
                label={t("usage.window.today")}
                value={formatTokens(w.today.total)}
                sub={agent.has_cost ? formatUsd(w.today.cost_usd) : undefined}
              />
              <Stat
                label={t("usage.window.week")}
                value={formatTokens(w.week.total)}
                sub={agent.has_cost ? formatUsd(w.week.cost_usd) : undefined}
              />
              <Stat
                label={t("usage.window.month")}
                value={formatTokens(w.month.total)}
                sub={agent.has_cost ? formatUsd(w.month.cost_usd) : undefined}
              />
            </div>

            {/* 24h shape — relative bars, no axis. Enough to spot a burn spike. */}
            <div className="mt-2.5 flex h-6 items-end gap-[1px]">
              {spark.map((s) => (
                <div
                  key={s.key}
                  title={`${s.key}Z · ${formatTokens(s.bucket.total)}`}
                  className="flex-1 rounded-sm bg-primary/25"
                  style={{
                    height: `${Math.max(2, (s.bucket.total / peak) * 100)}%`,
                  }}
                />
              ))}
            </div>

            {!agent.has_cost && (
              <p className="mt-2 text-[11px] text-muted-foreground">
                {t("usage.tokensOnly")}
              </p>
            )}
          </div>

          {models.length > 0 && (
            <ModelBreakdown
              rows={models.map((m) => ({ model: m.model, tokens: m.tokens }))}
              t={t}
              formatTokens={formatTokens}
            />
          )}
        </>
      ) : (
        <p className="px-3 py-2.5 text-[12px] text-muted-foreground">
          {agent.detected ? t("usage.noRecentBody") : t("usage.notDetectedBody")}
        </p>
      )}
    </Group>
  )
}

/** Remaining time rendered as "2시간 12분" / "12분". */
function formatRemaining(ms: number, t: (k: string) => string): string {
  if (ms <= 0) return t("usage.block.expired")
  const totalMin = Math.floor(ms / 60_000)
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return h > 0 ? `${h}${t("usage.unit.hour")} ${m}${t("usage.unit.min")}` : `${m}${t("usage.unit.min")}`
}

/** The 5-hour billing block the user is currently inside, derived from
 *  timestamps because these agents log no quota headers. */
function BlockRow({
  block,
  nowMs,
  hasCost,
  t,
}: {
  block: Block | null
  nowMs: number
  hasCost: boolean
  t: (k: string) => string
}) {
  if (!block) {
    return (
      <div className="flex items-baseline justify-between gap-3 px-3 py-2.5">
        <span className="text-[13px]">{t("usage.block.label")}</span>
        <span className="text-[12px] text-muted-foreground">{t("usage.block.idle")}</span>
      </div>
    )
  }
  const elapsed = nowMs - block.startMs
  const span = block.endMs - block.startMs
  const pct = Math.min(100, Math.max(0, (elapsed / span) * 100))
  const rate = burnRate(block, nowMs)
  return (
    <div className="px-3 py-2.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[13px]">{t("usage.block.label")}</span>
        <span className="text-[12px] tabular-nums text-muted-foreground">
          {t("usage.block.remaining")} {formatRemaining(block.endMs - nowMs, t)}
        </span>
      </div>
      <div className="mt-1 flex items-baseline gap-2">
        <span className="text-[15px] font-semibold tabular-nums">
          {formatTokens(block.bucket.total)}
        </span>
        {hasCost && (
          <span className="text-[12px] tabular-nums text-muted-foreground">
            {formatUsd(block.bucket.cost_usd)}
          </span>
        )}
        <span className="ml-auto text-[12px] tabular-nums text-muted-foreground">
          {formatTokens(Math.round(rate))}/{t("usage.unit.min")}
        </span>
      </div>
      {/* Elapsed share of the 5-hour window, not a quota bar — these agents
          don't publish a quota to measure against. */}
      <div className="mt-2 h-1 overflow-hidden rounded-full bg-foreground/10">
        <div className="h-full bg-primary/60" style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

/** Name a quota window from its length rather than its position in the
 *  payload — 300 minutes is the 5-hour window, 10080 the weekly one. */
function windowLabel(minutes: number, t: (k: string) => string): string {
  if (minutes === 300) return t("usage.limit.short")
  if (minutes === 10080) return t("usage.limit.long")
  if (minutes % 1440 === 0) return `${minutes / 1440}${t("usage.unit.day")}`
  if (minutes % 60 === 0) return `${minutes / 60}${t("usage.unit.hour")}`
  return `${minutes}${t("usage.unit.min")}`
}

/** When a reading was taken, in local time: these refresh within minutes, so
 *  the date alone hid whether the numbers were from this morning or just now. */
function formatCapturedAt(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Provider-reported quota windows. Codex writes real percentages into its
 *  logs, so we show those verbatim rather than guessing from token counts. The
 *  Claude app records percentages only; its reset times are estimates and say
 *  so. */
function RateLimitRows({
  limits,
  t,
  nowMs,
  authExpired,
}: {
  limits: RateLimits
  t: (k: string) => string
  nowMs: number
  /** When the CLI is signed out, "just run it again" is not the fix. */
  authExpired: boolean
}) {
  // Label by the window the provider reports, never by field position:
  // Codex puts the weekly window in `primary` when no 5-hour window applies,
  // so keying off "primary = 5 hours" mislabels the row outright.
  const rows: { label: string; w: RateWindow }[] = []
  for (const w of [limits.primary, limits.secondary, ...limits.scoped]) {
    if (!w) continue
    const label = windowLabel(w.window_minutes, t)
    rows.push({ label: w.scope ? `${label} · ${w.scope}` : label, w })
  }

  // Every window is judged on its own. Once it has renewed, the recorded
  // percentage describes a window that no longer exists — it must not be drawn
  // as if it were the current level.
  const current = (w: RateWindow) => windowIsCurrent(w, limits.captured_at, nowMs, limits.source)
  const allExpired = rows.every((r) => !current(r.w))
  const fromApp = limits.source === "claude_app"
  const fromLive = limits.source === "live_api"

  return (
    <div className="px-3 py-2.5">
      <div className="mb-1.5 flex items-baseline justify-between gap-3">
        <span className="text-[11px] text-muted-foreground">
          {allExpired ? t("usage.limit.lastSeen") : t("usage.limit.label")}
          {fromApp ? ` · ${t("usage.limit.fromClaudeApp")}` : ""}
          {fromLive ? ` · ${t("usage.deepl.live")}` : ""}
          {limits.plan_type ? ` · ${limits.plan_type}` : ""}
        </span>
        <span className="text-[11px] tabular-nums text-muted-foreground">
          {formatCapturedAt(limits.captured_at)}
        </span>
      </div>
      {rows.map((r) => {
        const expired = !current(r.w)
        return (
          <div key={r.label} className="mb-2 last:mb-0">
            <div className="flex items-baseline justify-between gap-3 text-[13px]">
              <span>{r.label}</span>
              <span
                className={cn(
                  "font-medium tabular-nums",
                  expired && "text-muted-foreground line-through",
                )}
              >
                {r.w.used_percent.toFixed(1)}%
              </span>
            </div>
            {expired ? (
              // No bar: a filled bar reads as "this is where you are now".
              <div className="text-[12px] text-muted-foreground">
                {t("usage.limit.notCurrent")}
              </div>
            ) : (
              <>
                <div className="mt-1 h-1 overflow-hidden rounded-full bg-foreground/10">
                  <div
                    className={cn(
                      "h-full",
                      r.w.used_percent >= 90 ? "bg-destructive" : "bg-primary",
                    )}
                    style={{ width: `${Math.min(100, r.w.used_percent)}%` }}
                  />
                </div>
                {/* An unknown reset gets no countdown rather than a made-up one. */}
                {r.w.resets_at > 0 && (
                  <div className="mt-0.5 text-right text-[11px] tabular-nums text-muted-foreground">
                    {r.w.resets_estimated
                      ? t("usage.limit.resetInAbout")
                      : t("usage.limit.resetIn")}{" "}
                    {formatRemaining(r.w.resets_at * 1000 - nowMs, t)}
                  </div>
                )}
              </>
            )}
          </div>
        )
      })}
      {(allExpired || fromApp) && (
        <p className="mt-1 text-[11px] leading-snug text-muted-foreground">
          {fromApp
            ? t("usage.limit.claudeAppHint")
            : authExpired
              ? t("usage.limit.signInHint")
              : t("usage.limit.refreshHint")}
        </p>
      )}
    </div>
  )
}

function Stat({
  label,
  value,
  sub,
  accent,
}: {
  label: string
  value: string
  sub?: string
  accent?: boolean
}) {
  return (
    <div>
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div
        className={cn(
          "mt-0.5 text-[15px] font-semibold tabular-nums",
          accent && "text-primary-text",
        )}
      >
        {value}
      </div>
      {sub && (
        <div className="text-[11px] tabular-nums text-muted-foreground">{sub}</div>
      )}
    </div>
  )
}
function ModelBreakdown({
  rows,
  t,
  formatTokens,
  showCost = false,
}: {
  rows: {
    model: string
    tokens: number
    promptTokens?: number
    completionTokens?: number
    costUsd?: number
  }[]
  t: (k: string) => string
  formatTokens: (n: number) => string
  showCost?: boolean
}) {
  const max = Math.max(1, ...rows.map((r) => r.tokens))
  return (
    <div className="space-y-2 px-3 py-2.5">
      <div className="text-[11px] text-muted-foreground">{t("usage.models")}</div>
      {rows.slice(0, 8).map((row) => {
        const prompt = row.promptTokens ?? 0
        const completion = row.completionTokens ?? 0
        const known = prompt + completion
        const promptPct = known > 0 ? (prompt / known) * 100 : 100
        return (
          <div key={row.model}>
            <div className="mb-1 flex items-baseline justify-between gap-3 text-[12px]">
              <span className="min-w-0 truncate font-medium">{shortenModelName(row.model)}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {formatTokens(row.tokens)}
                {showCost && row.costUsd != null ? ` · ${formatCost(row.costUsd)}` : ""}
              </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-foreground/10">
              <div
                className="flex h-full"
                style={{ width: `${Math.max(6, (row.tokens / max) * 100)}%` }}
              >
                <div className="h-full bg-primary" style={{ width: `${promptPct}%` }} />
                <div className="h-full bg-primary/40" style={{ width: `${100 - promptPct}%` }} />
              </div>
            </div>
            {known > 0 && (
              <div className="mt-0.5 flex gap-2 text-[11px] text-muted-foreground">
                <span>
                  {t("usage.model.input")} {formatTokens(prompt)}
                </span>
                <span>
                  {t("usage.model.output")} {formatTokens(completion)}
                </span>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** One inset-grouped sheet with its label above, inset to the row text. */
function Group({ label, meta, children }: { label: string; meta?: string; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3 px-3 text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate font-medium">{label}</span>
        {meta && <span className="shrink-0 tabular-nums">{meta}</span>}
      </div>
      <div className="glass-group">{children}</div>
    </section>
  )
}
