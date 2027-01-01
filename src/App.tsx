import { lazy, Suspense, useCallback, useEffect, useRef } from "react"
import { Loader2 } from "lucide-react"
import { invoke } from "@tauri-apps/api/core"
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow"
import { popoverOpacity, type Settings, useSettings } from "./hooks/useSettings"
import { useScheduleExecutor } from "./hooks/useScheduleExecutor"
import { useTheme } from "./hooks/useTheme"
import { useDocumentLang, useT } from "./i18n"
import { LoginPanel } from "./components/LoginPanel"
import { BootSplash } from "./components/BootSplash"
import { TabbedPanel } from "./components/TabbedPanel"
// The settings screen lives in its own window, so the popover should not pay
// for it in the chunk it loads on every open.
const SettingsWindow = lazy(() =>
  import("./components/SettingsWindow").then((m) => ({
    default: m.SettingsWindow,
  })),
)
const RemoteViewerWindow = lazy(() =>
  import("./components/RemoteViewerWindow").then((m) => ({
    default: m.RemoteViewerWindow,
  })),
)
const RemoteIndicator = lazy(() =>
  import("./components/RemoteIndicator").then((m) => ({
    default: m.RemoteIndicator,
  })),
)
import { isMaterialOnly, isTauri } from "./lib/runtime"
import { monitorConfig } from "./lib/system-monitor"

/** Puts the chosen look and point colour on <html>, for both windows. */
function useSurfaceStyle({
  surfaceStyle: style,
  glassTone,
  customAccent,
}: Pick<Settings, "surfaceStyle" | "glassTone" | "customAccent">): boolean {
  const materialOnly = isMaterialOnly(style)
  useEffect(() => {
    const root = document.documentElement
    root.classList.toggle("surface-native", style === "native")
    root.classList.toggle("surface-clear", style === "clear")
    root.classList.toggle("material-only", materialOnly)
    if (glassTone === "ember") delete root.dataset.tone
    else root.dataset.tone = glassTone
    root.style.setProperty("--tone-custom", customAccent)
  }, [style, materialOnly, glassTone, customAccent])
  return materialOnly
}

function windowKind(): string | null {
  if (typeof window === "undefined") return null
  return new URLSearchParams(window.location.search).get("window")
}

function App() {
  const kind = windowKind()
  if (kind === "settings") return <SettingsRoot />
  if (kind === "remote-viewer") return <RemoteViewerRoot />
  if (kind === "remote-indicator") return <RemoteIndicatorRoot />
  return <MainRoot />
}

function MainRoot() {
  const { settings, update, clearKey, isLoggedIn, loaded, refreshOAuth } = useSettings()
  useScheduleExecutor(settings, loaded, isLoggedIn)
  const { mode: themeMode, setMode: setThemeMode } = useTheme()
  const { t } = useT(settings.uiLocale)
  useDocumentLang(settings.uiLocale)
  const materialOnly = useSurfaceStyle(settings)
  const contentRef = useRef<HTMLDivElement>(null)

  const clearGlass = settings.surfaceStyle === "clear"
  useEffect(() => {
    if (isTauri()) void invoke("set_window_glass", { clear: clearGlass }).catch(() => {})
  }, [clearGlass])

  // Push the tray tooltip and the right-click menu's quit label whenever the
  // UI locale settles. The Rust side only bakes in locale-neutral defaults;
  // this localizes them for all 8 locales.
  useEffect(() => {
    if (!isTauri() || !loaded) return
    const tagline = t("app.tagline")
    if (tagline) {
      void invoke("set_tray_tooltip", { tooltip: `SayKnow Kit — ${tagline}` }).catch(() => {})
    }
    const quit = t("tray.quit")
    if (quit) {
      void invoke("set_tray_quit_label", { label: quit }).catch(() => {})
    }
    const remoteDisconnect = t("tray.remoteDisconnect")
    if (remoteDisconnect) {
      void invoke("set_tray_remote_disconnect_label", { label: remoteDisconnect }).catch(() => {})
    }
  }, [t, loaded])

  // The menu bar readout and system alerts run in Rust even while this window
  // is hidden, so the choice (and the alert text, in the user's language) is
  // handed over whenever it changes — including from the settings window,
  // whose writes reach this one as a storage event.
  const alertsKey = JSON.stringify(settings.systemAlerts)
  useEffect(() => {
    if (!isTauri() || !loaded) return
    const config = monitorConfig(settings.menuBarReadout, JSON.parse(alertsKey), t)
    void invoke("set_system_monitor_config", { config }).catch(() => {})
  }, [t, loaded, settings.menuBarReadout, alertsKey])

  useEffect(() => {
    function play() {
      const el = contentRef.current
      if (!el) return
      el.classList.remove("appear")
      void el.offsetWidth
      el.classList.add("appear")
    }
    play()
    // Animation is decorative: content stays visible even without show/focus.
    let disposed = false
    let unlistenOpen: (() => void) | undefined
    if (isTauri()) {
      void import("@tauri-apps/api/event")
        .then(({ listen }) => listen("sayknow:open", () => play()))
        .then((un) => {
          if (disposed) un()
          else unlistenOpen = un
        })
        .catch(() => {})
    }
    window.addEventListener("focus", play)
    return () => {
      disposed = true
      unlistenOpen?.()
      window.removeEventListener("focus", play)
    }
  }, [])


  return (
    // Outer shell — the glass pane. macOS blurs the desktop behind the window
    // natively (windowEffects in tauri.conf.json); this lays the tint, at the
    // user's chosen opacity, and the gradient light over it. A CSS backdrop
    // blur here would cost a full-window filter pass on every repaint. The
    // entry animation lives on the inner content layer, so the pane itself
    // never flickers.
    <div
      className="glass-ground glass-window h-svh w-svw overflow-hidden rounded-2xl"
      style={
        materialOnly
          ? undefined
          : ({ "--glass-tint": `${popoverOpacity(settings.popoverOpacity)}%` } as React.CSSProperties)
      }
    >
      <div
        ref={contentRef}
        className="popover-content appear h-full w-full"
      >
        {!loaded ? (
          <BootSplash label={t("clipboard.loading")} />
        ) : isLoggedIn || settings.setupSkipped ? (
          <TabbedPanel
            settings={settings}
            update={update}
            onLogout={clearKey}
            themeMode={themeMode}
            setThemeMode={setThemeMode}
            providerConnected={isLoggedIn}
          />
        ) : (
          <LoginPanel
            update={update}
            uiLocale={settings.uiLocale}
            onAuthChanged={refreshOAuth}
          />
        )}
      </div>
    </div>
  )
}

function SettingsRoot() {
  const { settings, update, clearKey, loaded, credentialError, refreshOAuth } =
    useSettings()
  const { mode: themeMode, setMode: setThemeMode } = useTheme()
  useSurfaceStyle(settings)
  useDocumentLang(settings.uiLocale)

  // Settings window has no logged-out UI of its own; the only visible signal
  // is the main popover flipping back to LoginPanel. To make logout feel
  // responsive in *this* window too, close it after the Keychain write +
  // rev-signal has fully completed.
  const handleLogout = useCallback(async () => {
    await clearKey()
    if (isTauri()) {
      try {
        await getCurrentWebviewWindow().close()
      } catch {
        /* window already gone */
      }
    }
  }, [clearKey])

  if (!loaded) {
    return (
      <div className="flex h-svh items-center justify-center bg-background">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      </div>
    )
  }

  return (
    <Suspense
      fallback={
        <div className="flex h-svh items-center justify-center bg-background">
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        </div>
      }
    >
      <SettingsWindow
        settings={settings}
        update={update}
        onLogout={handleLogout}
        themeMode={themeMode}
        setThemeMode={setThemeMode}
        credentialError={credentialError}
        refreshOAuth={refreshOAuth}
      />
    </Suspense>
  )
}

function RemoteViewerRoot() {
  const { settings, update } = useSettings()
  useTheme()
  useSurfaceStyle(settings)
  useDocumentLang(settings.uiLocale)

  return (
    <Suspense
      fallback={
        <div className="flex h-svh items-center justify-center bg-neutral-950">
          <Loader2 className="h-4 w-4 animate-spin text-neutral-400" />
        </div>
      }
    >
      <RemoteViewerWindow settings={settings} update={update} />
    </Suspense>
  )
}

function RemoteIndicatorRoot() {
  const { settings } = useSettings()
  useTheme()
  useDocumentLang(settings.uiLocale)

  return (
    <Suspense fallback={null}>
      <RemoteIndicator settings={settings} />
    </Suspense>
  )
}

export default App
