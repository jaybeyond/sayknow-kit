import { useCallback, useEffect, useRef, useState } from "react"
import { isMacPlatform } from "@/lib/shortcuts"
import { storage } from "@/lib/storage"
import {
  DEEPL_ACCOUNT,
  DEEPL_REV_KEY,
  namedSecret,
  secrets,
  SECRETS_REV_KEY,
} from "@/lib/secrets"
import {
  endpointPreset,
  isOAuthProvider,
  OPENROUTER_BASE,
  PROVIDER_PRESETS,
  parseOAuthProvider,
  LANGS,
  type LangCode,
  type ProviderId,
} from "@/lib/openrouter"
import {
  DEFAULT_REWRITE_SELECTION,
  sanitizeCustomPresets,
  sanitizeRewriteSelection,
  type CustomRewritePreset,
} from "@/lib/rewrite"
import { ensureAccessToken } from "@/lib/oauth/registry"
import { OAUTH_REV_KEY, oauthStore } from "@/lib/oauth/store"
import type { UILocaleSetting } from "@/i18n"
import type { MenuBarReadout, SystemAlertKind } from "@/lib/system-monitor"

export type GlossaryTerm = { source: string; target: string }

export type RemoteSharePrefs = {
  deviceName: string
  clipboardSync: boolean
  autoApproveTrusted: boolean
  trustedAutoMode: "view" | "control"
  swapCmdCtrl: boolean
  naturalScroll: boolean
  koreanToggle: "tis" | "ctrlSpace"
  killShortcut: string
}

export const DEFAULT_REMOTE_SHARE_PREFS: RemoteSharePrefs = {
  deviceName: "",
  clipboardSync: false,
  autoApproveTrusted: false,
  trustedAutoMode: "control",
  swapCmdCtrl: true,
  naturalScroll: false,
  koreanToggle: "tis",
  killShortcut: isMacPlatform() ? "Ctrl+Opt+Shift+Esc" : "Ctrl+Alt+Shift+Esc",
}

export type Prefs = {
  provider: ProviderId
  /** OpenAI-compatible endpoint base URL (e.g. https://openrouter.ai/api/v1). */
  baseURL: string
  model: string
  fallbackModel: string
  from: LangCode
  to: LangCode
  autoTranslate: boolean
  /** Typing pause, in ms, before auto-translate fires. One of AUTO_DELAYS. */
  autoTranslateDelay: AutoDelay
  pinned: boolean
  /** When true, opening the window via global shortcut auto-fills clipboard text. */
  clipboardOnHotkey: boolean
  /** Term consistency rules. Injected into system prompt. */
  glossary: GlossaryTerm[]
  /** UI language. "system" follows OS locale; otherwise explicit override. */
  uiLocale: UILocaleSetting
  /** Optional override for the translate system prompt. Empty = use default. */
  customTranslatePrompt: string
  /** Optional override for the refine system prompt. Empty = use default. */
  customRefinePrompt: string
  /** Compact mode shrinks the popover; useful when pinned alongside other apps. */
  windowMode: "compact" | "normal"
  /** Normal mode's size in points: a preset, or wherever its edge was dragged. */
  popoverWidth: number
  popoverHeight: number
  /**
   * Which engine answers the translate tab. "deepl" is a dedicated MT
   * endpoint — far faster per call, but billed per source character against a
   * monthly cap, so it falls back to the LLM when the quota is gone. Refine
   * always uses the LLM: free-form instructions are not something MT does.
   */
  translateEngine: "llm" | "deepl"
  /** DeepL renders tone natively instead of being asked for it in prose. */
  deeplFormality: "default" | "more" | "less"
  /** Translate tab job: translation, or retone-style rewrite of the same draft. */
  workspaceMode: "translate" | "rewrite"
  /** Figure shown next to the menu bar icon (macOS). "off" samples nothing
   *  while the popover is closed. */
  menuBarReadout: MenuBarReadout
  /** System alerts the user turned on. */
  systemAlerts: SystemAlertKind[]
  /** Tint over the glass in percent; the blurred desktop shows through the
   *  rest. macOS blurs what is behind the window, so 0 is still readable. */
  popoverOpacity: number
  /** Which glass the stored popoverOpacity was chosen for. 1 (or absent) is
   *  the flat, unblurred popover whose default was 95%. */
  surfaceGeneration: number

  /** Look of the popover and settings window. "glass" lays the brand-lit
   *  gradient and the tint over the blur; "clear" is neutral see-through glass
   *  (Liquid Glass on macOS 26+); "native" is macOS's own panel: the
   *  system material alone, grey fills, the system accent colour. */
  surfaceStyle: SurfaceStyle

  /** The app's point colour: the accent, and the light in the glass look. */
  glassTone: GlassTone
  /** The colour behind glassTone "custom", as #rrggbb. */
  customAccent: string

  /** Target languages pinned for one-click switching in the translate header,
   *  in the order they were starred. At most FAVORITE_LANGS_MAX. */
  favoriteLangs: LangCode[]

  /** Rewrite jobs ticked in the rewrite workspace, built-in or custom ids. */
  rewritePresets: string[]
  /** Rewrites the user named and wrote, listed after the built-in ones. */
  customRewritePresets: CustomRewritePreset[]

  /** Chat tab engine: standard LLM chat or local Sayknow-CLI (`skc`) coding agent. */
  chatMode: ChatMode
  /** Active workspace folder for the skc coding agent chat mode. Empty = default home. */
  chatCwd: string
  /** Recently used workspace folders (most recent first, at most CHAT_RECENT_CWDS_MAX). */
  chatRecentCwds: string[]
  /** When true, skc tool permission requests are auto-approved instead of prompting. */
  chatAutoApprove: boolean
  /** When true, the user deferred AI provider setup on the welcome screen. */
  setupSkipped: boolean
  /** LAN screen sharing & remote control preferences (shared across all windows). */
  remoteShare: RemoteSharePrefs
}
export const FAVORITE_LANGS_MAX = 5
export const CHAT_RECENT_CWDS_MAX = 6
export const CHAT_MODES = ["standard", "coding"] as const
export type ChatMode = (typeof CHAT_MODES)[number]
export const SURFACE_STYLES = ["glass", "clear", "native"] as const
export type SurfaceStyle = (typeof SURFACE_STYLES)[number]
export const GLASS_TONES = ["ember", "ocean", "forest", "rose", "graphite", "custom"] as const
export type GlassTone = (typeof GLASS_TONES)[number]
export const AUTO_DELAYS = [500, 800, 1500] as const
export type AutoDelay = (typeof AUTO_DELAYS)[number]

/** Only macOS blurs what is behind the window; elsewhere the tint is all that
 *  keeps the text readable, so it cannot go all the way down. */
export const POPOVER_OPACITY_MIN = isMacPlatform() ? 0 : 50
export const POPOVER_OPACITY_MAX = 100
/** The tint each look starts from when it is chosen. */
export const SURFACE_OPACITY: Partial<Record<SurfaceStyle, number>> = { glass: 72, clear: 20 }

export const POPOVER_SIZES = {
  default: [480, 580],
  large: [640, 780],
  xlarge: [860, 980],
} as const

/** A stored value from an older build, or a hand-edited one, still renders. */
export function popoverOpacity(value: unknown, min = POPOVER_OPACITY_MIN): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULTS.popoverOpacity
  return Math.min(POPOVER_OPACITY_MAX, Math.max(min, Math.round(value)))
}

const DEFAULTS: Prefs = {
  provider: "openrouter",
  baseURL: OPENROUTER_BASE,
  model: "openai/gpt-4o-mini",
  fallbackModel: "",
  from: "auto",
  to: "en",
  autoTranslate: true,
  autoTranslateDelay: 800,
  pinned: false,
  clipboardOnHotkey: false,
  glossary: [],
  uiLocale: "system",
  customTranslatePrompt: "",
  customRefinePrompt: "",
  windowMode: "normal",
  popoverWidth: POPOVER_SIZES.default[0],
  popoverHeight: POPOVER_SIZES.default[1],
  translateEngine: "llm",
  deeplFormality: "default",
  workspaceMode: "translate",
  menuBarReadout: "off",
  systemAlerts: [],
  popoverOpacity: 72,
  surfaceGeneration: 2,
  surfaceStyle: "glass",
  glassTone: "ember",
  customAccent: "#c64e0e",
  favoriteLangs: ["en", "ko", "ja"],
  rewritePresets: DEFAULT_REWRITE_SELECTION,
  customRewritePresets: [],
  chatMode: "standard",
  chatCwd: "",
  chatRecentCwds: [],
  chatAutoApprove: false,
  setupSkipped: false,
  remoteShare: DEFAULT_REMOTE_SHARE_PREFS,
}

const PREFS_KEY = "prefs"

export type Settings = Prefs & { apiKey: string; deeplKey: string }

/** Keychain accounts of the providers that keep their own key. */
const PROVIDER_KEY_ACCOUNTS: string[] = Object.values(PROVIDER_PRESETS)
  .map((p) => p.keyAccount)
  .filter((a): a is string => !!a)

async function readProviderKeys(): Promise<Record<string, string>> {
  const entries = await Promise.all(
    PROVIDER_KEY_ACCOUNTS.map(async (account) => [account, await namedSecret.get(account)] as const),
  )
  return Object.fromEntries(entries)
}

/** Where `provider`'s key lives: its own account, or null for the shared one. */
function keyAccountFor(provider: string): string | null {
  return endpointPreset(provider)?.keyAccount ?? null
}

function sanitizeRecentCwds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= CHAT_RECENT_CWDS_MAX) break
  }
  return out
}

export function sanitizeRemoteSharePrefs(value: unknown): RemoteSharePrefs {
  const raw = typeof value === "object" && value !== null ? (value as Partial<RemoteSharePrefs>) : {}
  const deviceName =
    typeof raw.deviceName === "string"
      ? [...raw.deviceName]
          .filter((ch) => {
            const code = ch.charCodeAt(0)
            return code >= 0x20 && code !== 0x7f
          })
          .join("")
          .trim()
          .slice(0, 64)
      : DEFAULT_REMOTE_SHARE_PREFS.deviceName
  const trustedAutoMode =
    raw.trustedAutoMode === "view" || raw.trustedAutoMode === "control"
      ? raw.trustedAutoMode
      : DEFAULT_REMOTE_SHARE_PREFS.trustedAutoMode
  const koreanToggle =
    raw.koreanToggle === "tis" || raw.koreanToggle === "ctrlSpace"
      ? raw.koreanToggle
      : DEFAULT_REMOTE_SHARE_PREFS.koreanToggle
  const killShortcut =
    typeof raw.killShortcut === "string" && raw.killShortcut.trim()
      ? raw.killShortcut.trim().slice(0, 48)
      : DEFAULT_REMOTE_SHARE_PREFS.killShortcut
  return {
    deviceName,
    clipboardSync: raw.clipboardSync === true,
    autoApproveTrusted: raw.autoApproveTrusted === true,
    trustedAutoMode,
    swapCmdCtrl: raw.swapCmdCtrl !== false,
    naturalScroll: raw.naturalScroll === true,
    koreanToggle,
    killShortcut,
  }
}

function sanitizePrefs(saved: Partial<Prefs> | null): Prefs {
  const merged: Prefs = { ...DEFAULTS, ...(saved ?? {}) }
  // Any retired or unknown provider id falls back to the default endpoint.
  if (!isOAuthProvider(merged.provider) && !endpointPreset(merged.provider)) {
    merged.provider = DEFAULTS.provider
    merged.baseURL = DEFAULTS.baseURL
    merged.model = DEFAULTS.model
    merged.fallbackModel = DEFAULTS.fallbackModel
  }
  // Every build stores the full prefs, so the flat popover's 95% default
  // was saved for everyone and would hide the glass. Only that old default
  // moves; any other stored opacity is kept.
  if ((saved?.surfaceGeneration ?? 1) < 2 && saved?.popoverOpacity === 95) {
    merged.popoverOpacity = DEFAULTS.popoverOpacity
  }
  // A hand-edited or future value falls back to the default look.
  if (!(merged.popoverWidth >= 400 && merged.popoverHeight >= 420)) {
    merged.popoverWidth = DEFAULTS.popoverWidth
    merged.popoverHeight = DEFAULTS.popoverHeight
  }
  if (!SURFACE_STYLES.includes(merged.surfaceStyle)) merged.surfaceStyle = DEFAULTS.surfaceStyle
  if (!GLASS_TONES.includes(merged.glassTone)) merged.glassTone = DEFAULTS.glassTone
  if (!/^#[0-9a-f]{6}$/i.test(merged.customAccent)) merged.customAccent = DEFAULTS.customAccent
  if (!AUTO_DELAYS.includes(merged.autoTranslateDelay)) merged.autoTranslateDelay = DEFAULTS.autoTranslateDelay
  if (!Array.isArray(merged.favoriteLangs)) merged.favoriteLangs = DEFAULTS.favoriteLangs
  merged.favoriteLangs = [...new Set(merged.favoriteLangs)]
    .filter((c) => c !== "auto" && LANGS.some((l) => l.code === c))
    .slice(0, FAVORITE_LANGS_MAX)
  merged.customRewritePresets = sanitizeCustomPresets(merged.customRewritePresets)
  merged.rewritePresets = sanitizeRewriteSelection(merged.rewritePresets, merged.customRewritePresets)
  if (!CHAT_MODES.includes(merged.chatMode)) merged.chatMode = DEFAULTS.chatMode
  merged.chatCwd = typeof merged.chatCwd === "string" ? merged.chatCwd.trim() : ""
  merged.chatRecentCwds = sanitizeRecentCwds(merged.chatRecentCwds)
  merged.chatAutoApprove = merged.chatAutoApprove === true
  merged.setupSkipped = merged.setupSkipped === true
  merged.remoteShare = sanitizeRemoteSharePrefs(saved?.remoteShare)
  return merged
}

export function useSettings() {
  const [prefs, setPrefs] = useState<Prefs>(() => sanitizePrefs(storage.get<Partial<Prefs>>(PREFS_KEY)))
  // Shared key for OpenRouter / Custom, and one per provider with its
  // own account (NVIDIA, z.ai), so switching back and forth keeps both.
  const [apiKey, setApiKey] = useState<string>("")
  const [providerKeys, setProviderKeys] = useState<Record<string, string>>({})
  const [deeplKey, setDeeplKey] = useState<string>("")
  // update() is stable across renders; it needs the provider a bare
  // `{ apiKey }` patch belongs to.
  const providerRef = useRef(prefs.provider)
  useEffect(() => {
    providerRef.current = prefs.provider
  }, [prefs.provider])
  // A denied or failed Keychain read used to look exactly like "no key saved":
  // an empty field, no message, translation quietly on the LLM. Unsigned
  // rebuilds change the app's identity, so macOS re-asks on every update and
  // a refused prompt lands here.
  const [credentialError, setCredentialError] = useState<string | null>(null)
  // The shared key and the per-provider keys are separate Keychain reads; the
  // window must not decide "signed out" before both have answered.
  const [sharedKeyRead, setSharedKeyRead] = useState(false)
  const [providerKeysRead, setProviderKeysRead] = useState(false)
  // Resolved OAuth connection state, tagged with the provider it belongs to so
  // a stale answer cannot be read as the current provider's.
  const [oauthState, setOauthState] = useState<{ provider: string; ready: boolean } | null>(null)
  // Bumped by the store on sign-in/out so the check re-runs.
  const [oauthRev, setOauthRev] = useState(0)

  useEffect(() => {
    secrets
      .get()
      .then((v) => {
        setApiKey(v)
        setCredentialError(null)
      })
      .catch((e) => setCredentialError(String(e)))
      .finally(() => setSharedKeyRead(true))
    void namedSecret
      .get(DEEPL_ACCOUNT)
      .then(setDeeplKey)
      .catch((e) => setCredentialError(String(e)))
    void readProviderKeys()
      .then(setProviderKeys)
      .catch((e) => setCredentialError(String(e)))
      .finally(() => setProviderKeysRead(true))
  }, [])

  // An OAuth provider is connected when a stored token is live, or can be
  // refreshed. That is a Keychain read plus possibly a network round-trip, so
  // it is resolved here rather than derived inline.
  //
  // The stored record answers first: if one is there the user is signed in,
  // and the window can open on the app while the token is renewed. Waiting
  // for the renewal instead held a relaunch on the splash (or, before, the
  // login screen) for as long as the network took. The renewal then has the
  // last word — a refused token does sign out.
  //
  // The result is tagged with the provider it was resolved for. Without that,
  // switching providers would show the previous one's answer until the new
  // check lands — and clearing it eagerly means a synchronous setState in an
  // effect, which cascades a render.
  useEffect(() => {
    const oauthProvider = parseOAuthProvider(prefs.provider)
    if (!oauthProvider) return
    const provider = prefs.provider
    let cancelled = false
    let renewed = false
    void oauthStore
      .get(oauthProvider)
      .then((stored) => {
        if (!cancelled && !renewed) setOauthState({ provider, ready: stored !== null })
      })
      .catch(() => {})
    void ensureAccessToken(oauthProvider)
      .then((state) => {
        renewed = true
        // "unavailable" is still signed in: the token could not be renewed
        // this moment (no network yet after waking), and is kept.
        if (!cancelled) setOauthState({ provider, ready: state.status === "ready" || state.status === "unavailable" })
      })
      .catch(() => {
        renewed = true
        if (!cancelled) setOauthState({ provider, ready: false })
      })
    return () => {
      cancelled = true
    }
  }, [prefs.provider, oauthRev])

  useEffect(() => {
    storage.set(PREFS_KEY, prefs)
  }, [prefs])

  // Cross-window sync: settings window writes prefs / secrets, main reads on
  // storage event. The actual API key lives in Keychain — localStorage only
  // carries a "rev" timestamp that we treat as a signal to re-fetch.
  useEffect(() => {
    function onStorage(e: StorageEvent) {
      if (e.key === "sayknow:" + PREFS_KEY) {
        const saved = storage.get<Partial<Prefs>>(PREFS_KEY)
        if (saved) setPrefs(sanitizePrefs(saved))
      } else if (e.key === "sayknow:" + SECRETS_REV_KEY) {
        void secrets.get().then(setApiKey)
      } else if (e.key === "sayknow:" + DEEPL_REV_KEY) {
        // Every named account bumps this rev, not only DeepL's.
        void namedSecret.get(DEEPL_ACCOUNT).then(setDeeplKey)
        void readProviderKeys().then(setProviderKeys)
      } else if (e.key === "sayknow:" + OAUTH_REV_KEY) {
        setOauthRev((n) => n + 1)
      }
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [])

  const update = useCallback((patch: Partial<Settings>) => {
    if (patch.apiKey !== undefined) {
      const next = patch.apiKey
      const account = keyAccountFor(patch.provider ?? providerRef.current)
      if (account) {
        setProviderKeys((prev) => ({ ...prev, [account]: next }))
        void (next ? namedSecret.set(account, next) : namedSecret.clear(account))
      } else {
        setApiKey(next)
        void secrets.set(next)
      }
    }
    if (patch.deeplKey !== undefined) {
      const next = patch.deeplKey
      setDeeplKey(next)
      void (next
        ? namedSecret.set(DEEPL_ACCOUNT, next)
        : namedSecret.clear(DEEPL_ACCOUNT))
    }
    const { apiKey: _omit, deeplKey: _omitDeepl, ...rest } = patch
    void _omitDeepl
    void _omit
    // Saving a key or selecting a signed-in OAuth provider completes setup, so
    // a future sign-out returns to LoginPanel.
    const completesSetup =
      (patch.apiKey !== undefined && patch.apiKey.trim().length > 0) ||
      (patch.provider !== undefined && isOAuthProvider(patch.provider))
    const nextPatch: Partial<Prefs> =
      completesSetup && rest.setupSkipped === undefined
        ? { ...(rest as Partial<Prefs>), setupSkipped: false }
        : (rest as Partial<Prefs>)
    if (Object.keys(nextPatch).length > 0) {
      setPrefs((prev) => ({ ...prev, ...nextPatch }))
    }
  }, [])

  const clearKey = useCallback(async () => {
    // Signing out of a provider with its own key forgets that key only.
    const account = keyAccountFor(providerRef.current)
    if (account) {
      setProviderKeys((prev) => ({ ...prev, [account]: "" }))
      setPrefs((prev) => ({
        ...prev,
        provider: "openrouter",
        baseURL: OPENROUTER_BASE,
        setupSkipped: false,
      }))
      await namedSecret.clear(account)
      return
    }
    setApiKey("")
    // Logging out of Custom only zeroing apiKey isn't enough — Custom doesn't
    // require a key (isConnected falls back to baseURL), so the login screen
    // would never come back up. Reset the provider too.
    setPrefs((prev) => ({
      ...prev,
      provider: "openrouter",
      baseURL: OPENROUTER_BASE,
      setupSkipped: false,
    }))
    // Awaitable so callers can close the settings window AFTER Keychain delete
    // and the rev-signal write, otherwise other windows might miss the event.
    await secrets.clear()
  }, [])

  const activeAccount = keyAccountFor(prefs.provider)
  const activeKey = activeAccount ? (providerKeys[activeAccount] ?? "") : apiKey
  const settings: Settings = { ...prefs, apiKey: activeKey, deeplKey }

  // OAuth providers hold no key and no base URL — a live (or refreshable)
  // token is the whole signal. OpenRouter, NVIDIA and z.ai always need a key.
  // Custom can run in open mode where /models works unauthenticated, so
  // for it a configured baseURL counts as connected.
  const isLoggedIn = isOAuthProvider(prefs.provider)
    ? oauthState?.provider === prefs.provider && oauthState.ready
    : endpointPreset(prefs.provider)?.requiresKey
      ? activeKey.length > 0
      : prefs.baseURL.trim().length > 0

  // Loaded means the sign-in question has an answer: every credential read
  // has come back, and an OAuth provider's token check has finished. Before
  // that, "not signed in" is only "not read yet", and showing the login
  // screen for it is what made a relaunch look like a first run. Once
  // answered it stays answered — later checks (a provider switch, a sign-in
  // in progress) must not swap the screen back to the splash.
  const answered =
    sharedKeyRead &&
    providerKeysRead &&
    (!isOAuthProvider(prefs.provider) || oauthState?.provider === prefs.provider)
  const [loaded, setLoaded] = useState(false)
  if (answered && !loaded) setLoaded(true)

  // Sign-in/out inside *this* window does not raise a `storage` event — that
  // only reaches other windows — so the OAuth check has to be nudged directly.
  const refreshOAuth = useCallback(() => setOauthRev((n) => n + 1), [])

  return {
    settings,
    update,
    clearKey,
    isLoggedIn,
    loaded,
    credentialError,
    refreshOAuth,
  }
}
