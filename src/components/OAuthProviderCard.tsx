import { useCallback, useEffect, useRef, useState } from "react"
import { Check, Loader2, LogIn, LogOut } from "lucide-react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { useT, type UILocaleSetting } from "@/i18n"
import { Input } from "@/components/ui/input"
import { ensureAccessToken, OAUTH_PROVIDERS, signIn, signOut } from "@/lib/oauth/registry"
import { setGeminiProjectOverride } from "@/lib/oauth/google-gemini-cli"
import { OAUTH_MODELS } from "@/lib/oauth/models"
import type { OAuthProvider } from "@/lib/oauth/types"
import { openExternal } from "@/lib/runtime"
import { storage } from "@/lib/storage"

const GEMINI_PROJECT_KEY = "gemini:project"

type Props = {
  provider: OAuthProvider
  active: boolean
  uiLocale: UILocaleSetting
  onSelect: () => void
  /** Raised after a sign-in or sign-out so settings can re-derive login state. */
  onAuthChanged: () => void
}

type State =
  | { kind: "checking" }
  | { kind: "signed-in"; email?: string }
  | { kind: "signed-out" }
  | { kind: "working"; message: string }
  | { kind: "error"; message: string }

/**
 * One provider row: shows whether we hold a usable token, and runs the
 * browser sign-in.
 *
 * The flow opens the provider's page in the user's real browser and waits on
 * the loopback listener in Rust. Nothing here ever sees a password, and the
 * tokens go straight to the Keychain via the store.
 */
export function OAuthProviderCard({
  provider,
  active,
  uiLocale,
  onSelect,
  onAuthChanged,
}: Props) {
  const { t } = useT(uiLocale)
  const definition = OAUTH_PROVIDERS[provider]
  const [state, setState] = useState<State>({ kind: "checking" })
  // Lets an in-flight login be cancelled when the card unmounts.
  const abortRef = useRef<AbortController | null>(null)
  // Workspace and paid Google accounts get no Cloud project provisioned for
  // them, so sign-in needs the user's own project id. Kept across sign-ins.
  const needsProject = provider === "google-gemini-cli"
  const [project, setProject] = useState(() => storage.get<string>(GEMINI_PROJECT_KEY) ?? "")

  // Resolves to the card's state rather than setting it, so the effect below
  // only ever writes from inside an async callback.
  const resolveState = useCallback(async (): Promise<State> => {
    try {
      const result = await ensureAccessToken(provider)
      if (result.status === "ready") {
        return { kind: "signed-in", email: result.credentials.email }
      }
      if (result.status === "signed-out") return { kind: "signed-out" }
      return { kind: "error", message: result.reason }
    } catch {
      return { kind: "signed-out" }
    }
  }, [provider])

  useEffect(() => {
    let cancelled = false
    void resolveState().then((next) => {
      if (!cancelled) setState(next)
    })
    return () => {
      cancelled = true
    }
  }, [resolveState])

  useEffect(
    () => () => {
      abortRef.current?.abort()
    },
    [],
  )

  async function handleSignIn() {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    if (needsProject) {
      storage.set(GEMINI_PROJECT_KEY, project.trim())
      setGeminiProjectOverride(project)
    }
    setState({ kind: "working", message: t("provider.oauth.opening") })
    try {
      const credentials = await signIn(provider, {
        signal: controller.signal,
        // The provider page must open in the user's browser, not in the
        // popover webview — that is where their session already lives.
        onAuth: ({ url }) => {
          setState({ kind: "working", message: t("provider.oauth.waiting") })
          void openExternal(url)
        },
        onProgress: (message) => setState({ kind: "working", message }),
      })
      setState({ kind: "signed-in", email: credentials.email })
      onSelect()
      onAuthChanged()
    } catch (error) {
      if (controller.signal.aborted) return
      setState({
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async function handleSignOut() {
    await signOut(provider)
    setState({ kind: "signed-out" })
    onAuthChanged()
  }

  const signedIn = state.kind === "signed-in"
  const busy = state.kind === "working" || state.kind === "checking"
  // Signing in works for every provider, but only some have a chat request
  // path. Selecting one without it would leave the app "connected" to
  // something that refuses every request.
  const chatReady = OAUTH_MODELS[provider].length > 0

  return (
    <div className="px-3 py-2.5">
      <div className="flex min-h-7 items-center gap-3">
        <button
          type="button"
          // Needs both a token and a usable request path; either missing
          // means selecting this would be a dead end.
          disabled={!signedIn || !chatReady}
          onClick={onSelect}
          aria-pressed={active}
          className="group flex min-w-0 flex-1 items-center gap-2.5 text-left disabled:cursor-default"
        >
          {/* Same radio as the API key list: signing in is not the same as
              choosing — this marks which one chat and translation use. The
              selected one stays marked while signed out or failing to refresh. */}
          <span
            aria-hidden
            className={cn(
              "flex size-4 shrink-0 items-center justify-center rounded-full border transition-[background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]",
              active
                ? signedIn
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-foreground/25 bg-foreground/10 text-muted-foreground"
                : "border-foreground/25 group-disabled:border-foreground/10 [@media(hover:hover)]:group-enabled:group-hover:border-foreground/50",
            )}
          >
            {active && <Check className="size-2.5" strokeWidth={3} />}
          </span>
          <span className="truncate text-[13px] font-medium">{definition.name}</span>
        </button>

        {signedIn ? (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 gap-1 px-2.5 text-[12px] active:scale-[0.97]"
            onClick={handleSignOut}
          >
            <LogOut className="size-3.5" />
            {t("provider.oauth.signOut")}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1 px-2.5 text-[12px] active:scale-[0.97]"
            disabled={busy}
            onClick={handleSignIn}
          >
            {busy ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <LogIn className="size-3.5" />
            )}
            {t("provider.oauth.signIn")}
          </Button>
        )}
      </div>
      {needsProject && !signedIn && (
        <Input
          value={project}
          onChange={(e) => setProject(e.target.value)}
          placeholder={t("provider.oauth.geminiProject")}
          aria-label={t("provider.oauth.geminiProject")}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          className="mt-2 ml-[26px] w-[calc(100%-26px)] text-[12px]"
        />
      )}

      {state.kind === "signed-in" && state.email && (
        <p className="mt-0.5 pl-[26px] text-[12px] text-muted-foreground">{state.email}</p>
      )}
      {!chatReady && (
        <p className="mt-0.5 pl-[26px] text-[12px] leading-snug text-muted-foreground">
          {t("provider.oauth.chatUnsupported")}
        </p>
      )}
      {state.kind === "working" && (
        <p className="mt-0.5 pl-[26px] text-[12px] leading-snug text-muted-foreground">{state.message}</p>
      )}
      {state.kind === "error" && (
        <p className="mt-0.5 pl-[26px] text-[12px] leading-snug break-words text-destructive">{state.message}</p>
      )}
    </div>
  )
}
