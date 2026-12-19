import { useCallback, useEffect, useMemo, useState } from "react"
import {
  ArrowLeft,
  Check,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  Loader2,
  LogOut,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react"
import { ProviderMark } from "@/components/ProviderMark"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { useSkcLoginSession, type SkcLoginState } from "@/hooks/useSkcLogin"
import { openExternal } from "@/lib/runtime"
import {
  SKC_SEARCH_ONLY_PROVIDERS,
  compareSkcProviders,
  listenSkcAuthChanged,
  loadSkcAvailableModels,
  loadSkcLoggedInProviders,
  loadSkcLoginProviders,
  parseSkcLoginTranscript,
  skcErrorMessage,
  skcLogout,
  skcProviderLabel,
  type SkcLoginProvider,
} from "@/lib/skc"

type SkcTranslate = (key: string) => string

const SECRET_PROMPT_RE = /key|token|secret|password/i

/**
 * Renders the interactive login transcript (OAuth browser button, API-key/code
 * prompt, progress, success, error + retry). Shared by chat and Settings.
 */
export function SkcLoginBody({
  state,
  name,
  onAnswer,
  onRetry,
  t,
  inputId = "skc-login-answer",
}: {
  state: SkcLoginState
  name: string
  onAnswer: (text: string) => void
  onRetry: (provider: string) => void
  t: SkcTranslate
  inputId?: string
}) {
  const [answer, setAnswer] = useState("")
  if (state.phase === "idle") return null
  const transcript = state.phase === "running" ? parseSkcLoginTranscript(state.transcript) : null
  const secret = !!transcript?.prompt && SECRET_PROMPT_RE.test(transcript.prompt)

  return (
    <div className="flex flex-col gap-3">
      {transcript && (
        <>
          {transcript.notes.map((note, i) => (
            <p key={i} className="text-[11.5px] leading-snug text-muted-foreground break-words">
              {note}
            </p>
          ))}
          {transcript.url && (
            <Button
              type="button"
              size="sm"
              className="h-8 w-full rounded-[10px] text-[12.5px] active:scale-[0.97] motion-reduce:active:scale-100"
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
              <label htmlFor={inputId} className="text-[11.5px] leading-snug font-medium break-words">
                {transcript.prompt}
              </label>
              <div className="flex gap-1.5">
                <input
                  id={inputId}
                  type={secret ? "password" : "text"}
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  value={answer}
                  onChange={(e) => setAnswer(e.target.value)}
                  className="h-8 min-w-0 flex-1 rounded-[8px] bg-foreground/[0.055] px-2.5 font-mono text-[12px] outline-hidden transition-shadow duration-150 focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-white/[0.07]"
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="secondary"
                  className="h-8 rounded-[8px] text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
                >
                  {t("chat.provider.submit")}
                </Button>
              </div>
            </form>
          )}
        </>
      )}
      {state.phase === "done" && (
        <div className="flex flex-col items-center gap-2 py-4 text-center">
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
            type="button"
            size="sm"
            variant="secondary"
            className="h-7 self-start rounded-[9px] text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
            onClick={() => onRetry(state.provider)}
          >
            {t("chat.provider.retry")}
          </Button>
        </div>
      )}
    </div>
  )
}

/**
 * Settings card for managing Coding Mode (Sayknow-CLI / skc) provider logins.
 * Lives in Settings -> Connection so users can sign in from either Settings or
 * the Coding Chat model picker, with both windows staying in sync via Tauri events.
 */
export function SkcCodingProvidersSection({
  installed,
  checking,
  desktop,
  onOpenInstall,
  t,
}: {
  installed: boolean
  checking: boolean
  desktop: boolean
  onOpenInstall?: () => void
  t: SkcTranslate
}) {
  const [loggedIn, setLoggedIn] = useState<string[] | null>(null)
  const [loginProviders, setLoginProviders] = useState<SkcLoginProvider[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [showConnect, setShowConnect] = useState(false)
  const [search, setSearch] = useState("")
  const [busyLogout, setBusyLogout] = useState<string | null>(null)
  const [logoutError, setLogoutError] = useState<string | null>(null)

  const refreshProviders = useCallback(async (force = false) => {
    if (!desktop || !installed) return
    setLoadError(null)
    try {
      const [signedIn, catalog] = await Promise.all([
        loadSkcLoggedInProviders(force),
        loadSkcLoginProviders(),
      ])
      setLoggedIn(signedIn)
      setLoginProviders(catalog)
    } catch (e) {
      setLoadError(skcErrorMessage(e))
    }
  }, [desktop, installed])

  useEffect(() => {
    if (!desktop || !installed) return
    let active = true
    void Promise.all([loadSkcLoggedInProviders(), loadSkcLoginProviders()]).then(
      ([signedIn, catalog]) => {
        if (!active) return
        setLoggedIn(signedIn)
        setLoginProviders(catalog)
      },
      (e) => {
        if (active) setLoadError(skcErrorMessage(e))
      },
    )
    let unlisten: (() => void) | undefined
    void listenSkcAuthChanged(() => {
      if (!active) return
      void Promise.all([loadSkcLoggedInProviders(true), loadSkcAvailableModels(true)]).then(
        ([signedIn]) => {
          if (active) setLoggedIn(signedIn)
        },
        () => {},
      )
    }).then((un) => {
      if (!active) un()
      else unlisten = un
    })
    return () => {
      active = false
      unlisten?.()
    }
  }, [desktop, installed])

  const { login, loginBusy, startLogin, cancelLogin, answerLogin, resetLogin } =
    useSkcLoginSession({
      onBeforeStart: () => {
        setLogoutError(null)
        setShowConnect(false)
      },
      onSuccess: async () => {
        const [signedIn] = await Promise.all([
          loadSkcLoggedInProviders(true),
          loadSkcAvailableModels(true),
        ])
        setLoggedIn(signedIn)
      },
    })

  const loginNames = useMemo(
    () => new Map((loginProviders ?? []).map((p) => [p.id, p.name] as const)),
    [loginProviders],
  )
  const loginProviderIds = useMemo(
    () => new Set((loginProviders ?? []).map((p) => p.id)),
    [loginProviders],
  )

  const connectedList = useMemo(() => {
    const ids = (loggedIn ?? []).filter((id) => !SKC_SEARCH_ONLY_PROVIDERS.has(id))
    return [...ids].sort(compareSkcProviders)
  }, [loggedIn])

  const connectedSet = useMemo(() => new Set(connectedList), [connectedList])

  const connectChoices = useMemo(() => {
    const query = search.trim().toLowerCase()
    return (loginProviders ?? [])
      .filter((p) => !SKC_SEARCH_ONLY_PROVIDERS.has(p.id))
      .filter((p) => !query || p.name.toLowerCase().includes(query) || p.id.includes(query))
      .sort((a, b) => compareSkcProviders(a.id, b.id))
  }, [loginProviders, search])

  const handleLogout = useCallback(async (provider: string) => {
    setBusyLogout(provider)
    setLogoutError(null)
    try {
      await skcLogout(provider)
      const [signedIn] = await Promise.all([
        loadSkcLoggedInProviders(true),
        loadSkcAvailableModels(true),
      ])
      setLoggedIn(signedIn)
    } catch (e) {
      setLogoutError(skcErrorMessage(e))
    } finally {
      setBusyLogout(null)
    }
  }, [])

  return (
    <section id="settings-skc-providers" className="space-y-1.5">
      <div className="flex items-center justify-between px-3">
        <Label className="text-[11px] font-medium text-muted-foreground">
          {t("settings.skc.providers")}
        </Label>
        {desktop && installed && (
          <div className="flex items-center gap-1">
            {login.phase === "idle" && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 gap-1 px-2 text-[11.5px] text-muted-foreground active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:text-foreground"
                onClick={() => {
                  setShowConnect((v) => !v)
                  setSearch("")
                }}
              >
                <Plus className="size-3" />
                {t("chat.provider.connect")}
              </Button>
            )}
            <Button
              type="button"
              size="icon"
              variant="ghost"
              disabled={loginBusy}
              aria-label={t("provider.skc.recheck")}
              title={t("provider.skc.recheck")}
              className="size-6 text-muted-foreground active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:text-foreground"
              onClick={() => void refreshProviders(true)}
            >
              <RefreshCw className="size-3" />
            </Button>
          </div>
        )}
      </div>

      <div className="glass-group">
        {!desktop || checking ? (
          <div className="flex items-center gap-2 px-3 py-2.5 text-[12px] text-muted-foreground">
            {checking && <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />}
            <span>{checking ? t("chat.agent.checking") : t("settings.skc.providersHint")}</span>
          </div>
        ) : !installed ? (
          <div className="flex items-center justify-between gap-3 px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-[13px] font-medium">{t("provider.preset.skc")}</div>
              <p className="mt-0.5 text-[12px] leading-snug break-keep text-muted-foreground">
                {t("settings.skc.providersNeedInstall")}
              </p>
            </div>
            {onOpenInstall && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-7 shrink-0 px-2.5 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
                onClick={onOpenInstall}
              >
                {t("skc.install.button")}
              </Button>
            )}
          </div>
        ) : login.phase !== "idle" ? (
          <div className="space-y-3 px-3 py-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (login.phase === "running") cancelLogin()
                    else resetLogin()
                  }}
                  aria-label={t("chat.provider.back")}
                  title={t("chat.provider.back")}
                  className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent [@media(hover:hover)]:hover:text-foreground"
                >
                  <ArrowLeft className="size-3.5" />
                </button>
                <ProviderMark provider={login.provider} className="size-4" />
                <span className="truncate text-[13px] font-semibold">
                  {t("chat.provider.loginTitle").replace(
                    "{name}",
                    skcProviderLabel(login.provider, loginNames),
                  )}
                </span>
              </div>
              {login.phase === "running" && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 rounded-[8px] text-[12px]"
                  onClick={cancelLogin}
                >
                  {t("common.cancel")}
                </Button>
              )}
            </div>
            <SkcLoginBody
              state={login}
              name={skcProviderLabel(login.provider, loginNames)}
              onAnswer={answerLogin}
              onRetry={(p) => void startLogin(p)}
              t={t}
              inputId="settings-skc-login-answer"
            />
          </div>
        ) : (
          <>
            {loadError && (
              <div className="flex items-center justify-between gap-2 px-3 py-2.5 text-[12px] text-destructive">
                <span className="min-w-0 break-words">{loadError}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-7 shrink-0 text-[12px]"
                  onClick={() => void refreshProviders(true)}
                >
                  {t("chat.provider.retry")}
                </Button>
              </div>
            )}

            {logoutError && (
              <div
                role="alert"
                className="px-3 py-2 text-[12px] leading-snug text-destructive break-words"
              >
                {logoutError}
              </div>
            )}

            {loggedIn === null && !loadError ? (
              <div className="flex items-center gap-2 px-3 py-2.5 text-[12px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                <span>{t("chat.model.loading")}</span>
              </div>
            ) : connectedList.length === 0 ? (
              <div className="flex items-center justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium">{t("chat.provider.noneConnected")}</div>
                  <p className="mt-0.5 text-[12px] leading-snug break-keep text-muted-foreground">
                    {t("settings.skc.providersHint")}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  className="h-7 shrink-0 px-2.5 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
                  onClick={() => setShowConnect(true)}
                >
                  {t("chat.provider.login")}
                </Button>
              </div>
            ) : (
              connectedList.map((id) => {
                const canManage = loginProviderIds.has(id)
                const loggingOut = busyLogout === id
                return (
                  <div
                    key={id}
                    className="flex items-center justify-between gap-3 px-3 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <ProviderMark provider={id} className="size-4 text-foreground/80" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium">
                            {skcProviderLabel(id, loginNames)}
                          </span>
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-400">
                            <span className="size-1.5 rounded-full bg-emerald-500" />
                            {t("chat.provider.connected")}
                          </span>
                        </div>
                        <div className="truncate font-mono text-[10.5px] text-muted-foreground">
                          {id}
                        </div>
                      </div>
                    </div>
                    {canManage && (
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={loggingOut || loginBusy}
                          className="h-7 px-2 text-[11.5px] text-muted-foreground active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:text-foreground"
                          onClick={() => void startLogin(id)}
                        >
                          {t("chat.provider.login")}
                        </Button>
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          disabled={loggingOut || loginBusy}
                          aria-label={`${skcProviderLabel(id, loginNames)} ${t("chat.provider.logout")}`}
                          title={t("chat.provider.logout")}
                          className="size-7 text-muted-foreground active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-destructive/10 [@media(hover:hover)]:hover:text-destructive"
                          onClick={() => void handleLogout(id)}
                        >
                          {loggingOut ? (
                            <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                          ) : (
                            <LogOut className="size-3.5" />
                          )}
                        </Button>
                      </div>
                    )}
                  </div>
                )
              })
            )}

            {showConnect && (
              <div className="space-y-2 px-3 py-2.5">
                <label className="flex h-7 items-center gap-1.5 rounded-[8px] bg-foreground/[0.055] px-2 dark:bg-white/[0.07]">
                  <Search className="size-3.5 shrink-0 opacity-50" />
                  <input
                    type="text"
                    autoFocus
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={t("chat.provider.search")}
                    className="h-full w-full min-w-0 bg-transparent text-[12px] outline-hidden placeholder:text-muted-foreground"
                  />
                </label>
                <div className="max-h-52 space-y-0.5 overflow-y-auto pr-0.5">
                  {connectChoices.length === 0 ? (
                    <div className="py-4 text-center text-[12px] text-muted-foreground">
                      {t("common.empty")}
                    </div>
                  ) : (
                    connectChoices.map((provider) => (
                      <button
                        key={provider.id}
                        type="button"
                        onClick={() => void startLogin(provider.id)}
                        className="flex w-full items-center gap-2.5 rounded-[8px] px-2 py-1.5 text-left text-[12.5px] transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.99] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-accent"
                      >
                        <ProviderMark provider={provider.id} className="size-4 text-foreground/75" />
                        <span className="min-w-0 flex-1 truncate">{provider.name}</span>
                        {connectedSet.has(provider.id) ? (
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {t("chat.provider.connected")}
                          </span>
                        ) : (
                          <ChevronRight className="size-3.5 opacity-40" />
                        )}
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>
      <p className="px-3 text-[11.5px] leading-snug break-keep text-muted-foreground">
        {t("settings.skc.providersFooter")}
      </p>
    </section>
  )
}
