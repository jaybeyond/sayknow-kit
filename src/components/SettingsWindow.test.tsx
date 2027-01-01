/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { SkcInstallProgress, SkcStatus } from "@/lib/skc"

const mocks = vi.hoisted(() => ({
  desktop: false,
  status: {
    installed: false,
    path: null,
    version: null,
    defaultCwd: "/Users/test",
  } as SkcStatus,
  getSkcStatus: vi.fn(),
  installSkc: vi.fn(),
  fetchLatestSkcVersion: vi.fn(),
  loadSkcLoggedInProviders: vi.fn(),
  loadSkcAvailableModels: vi.fn(),
  loadSkcLoginProviders: vi.fn(),
  skcLogin: vi.fn(),
  skcLogout: vi.fn(),
  skcLoginInput: vi.fn(),
  onLoginOutput: null as ((text: string) => void) | null,
  onProgress: null as ((p: SkcInstallProgress) => void) | null,
  onStatusChanged: null as ((s: SkcStatus) => void) | null,
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}))
vi.mock("@/lib/runtime", () => ({
  isTauri: () => mocks.desktop,
  isMaterialOnly: () => false,
  openExternal: vi.fn(),
}))
vi.mock("@/hooks/useModels", () => ({ useModels: () => ({ models: [], loading: false }) }))
vi.mock("@/hooks/useProviderProbe", () => ({ useProviderProbe: () => "idle" }))
vi.mock("@/components/OAuthProviderCard", () => ({ OAuthProviderCard: () => null }))
vi.mock("@/lib/skc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/skc")>()
  return {
    ...actual,
    getSkcStatus: () => mocks.getSkcStatus(),
    installSkc: () => mocks.installSkc(),
    fetchLatestSkcVersion: (opts?: { force?: boolean; now?: number }) =>
      mocks.fetchLatestSkcVersion(opts),
    listenSkcInstallProgress: async (cb: (p: SkcInstallProgress) => void) => {
      mocks.onProgress = cb
      return () => {
        if (mocks.onProgress === cb) mocks.onProgress = null
      }
    },
    listenSkcStatusChanged: async (cb: (s: SkcStatus) => void) => {
      mocks.onStatusChanged = cb
      return () => {
        if (mocks.onStatusChanged === cb) mocks.onStatusChanged = null
      }
    },
    loadSkcLoggedInProviders: (force?: boolean) => mocks.loadSkcLoggedInProviders(force),
    loadSkcAvailableModels: (force?: boolean) => mocks.loadSkcAvailableModels(force),
    loadSkcLoginProviders: () => mocks.loadSkcLoginProviders(),
    skcLogin: (provider: string) => mocks.skcLogin(provider),
    skcLogout: (provider: string) => mocks.skcLogout(provider),
    skcLoginInput: (text: string) => mocks.skcLoginInput(text),
    skcLoginCancel: async () => {},
    listenSkcLoginOutput: async (cb: (text: string) => void) => {
      mocks.onLoginOutput = cb
      return () => {
        if (mocks.onLoginOutput === cb) mocks.onLoginOutput = null
      }
    },
    listenSkcAuthChanged: async () => () => {},
  }
})

import { SettingsWindow } from "./SettingsWindow"
import { UI_STRINGS } from "@/i18n/strings"
import { DEFAULT_REMOTE_SHARE_PREFS, type Settings } from "@/hooks/useSettings"

beforeEach(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
  mocks.desktop = false
  mocks.onProgress = null
  mocks.onStatusChanged = null
  mocks.status = {
    installed: false,
    path: null,
    version: null,
    defaultCwd: "/Users/test",
  }
  mocks.getSkcStatus.mockReset().mockImplementation(() => Promise.resolve(mocks.status))
  mocks.installSkc.mockReset()
  mocks.fetchLatestSkcVersion.mockReset().mockResolvedValue("0.9.6")
  mocks.loadSkcLoggedInProviders.mockReset().mockResolvedValue(["anthropic"])
  mocks.loadSkcAvailableModels.mockReset().mockResolvedValue([])
  mocks.loadSkcLoginProviders.mockReset().mockResolvedValue([
    { id: "anthropic", name: "Anthropic (Claude Pro/Max)" },
    { id: "deepseek", name: "DeepSeek" },
  ])
  mocks.skcLogin.mockReset().mockResolvedValue(true)
  mocks.skcLogout.mockReset().mockResolvedValue(true)
  mocks.skcLoginInput.mockReset().mockResolvedValue(undefined)
  mocks.onLoginOutput = null
})

afterEach(() => {
  cleanup()
  window.history.replaceState(null, "", "/")
})

const settings = {
  provider: "openrouter",
  baseURL: "https://openrouter.ai/api/v1",
  model: "openai/gpt-4o-mini",
  fallbackModel: "",
  from: "auto",
  to: "en",
  autoTranslate: true,
  autoTranslateDelay: 800,
  pinned: false,
  clipboardOnHotkey: false,
  glossary: [],
  uiLocale: "es",
  customTranslatePrompt: "",
  customRefinePrompt: "",
  windowMode: "normal",
  popoverWidth: 480,
  popoverHeight: 580,
  translateEngine: "llm",
  deeplFormality: "default",
  workspaceMode: "translate",
  menuBarReadout: "off",
  systemAlerts: [],
  popoverOpacity: 95,
  surfaceGeneration: 2,
  surfaceStyle: "glass",
  glassTone: "ember",
  customAccent: "#c64e0e",
  favoriteLangs: ["en", "ko", "ja"],
  rewritePresets: ["polish", "casual"],
  customRewritePresets: [],
  chatMode: "standard",
  chatCwd: "",
  chatRecentCwds: [],
  chatAutoApprove: false,
  setupSkipped: false,
  remoteShare: DEFAULT_REMOTE_SHARE_PREFS,
  apiKey: "",
  deeplKey: "",
} as Settings

describe("SettingsWindow API key row", () => {
  it("keeps the key field at a set width so a long localized hint cannot widen it", () => {
    window.history.replaceState(null, "", "/?section=connection")
    render(
      <SettingsWindow
        settings={settings}
        update={vi.fn()}
        onLogout={vi.fn()}
        themeMode="system"
        setThemeMode={vi.fn()}
      />,
    )
    const field = document.getElementById("settings-api-key")
    expect(field).not.toBeNull()
    const column = field!.parentElement!.parentElement!
    expect(column.className.split(/\s+/)).toContain("w-64")
    expect(column.className).not.toMatch(/\bw-full\b|max-w-/)
    const hint = screen.getByText(UI_STRINGS.es["settings.connection.apiKeyShown"])
    expect(hint.className.split(/\s+/)).toContain("break-keep")
  })
})

describe("SettingsWindow chat mode & skc one-click installer", () => {
  it("switches chat mode and runs one-click skc installation with live progress", async () => {
    mocks.desktop = true
    const update = vi.fn()
    let resolveInstall!: (status: SkcStatus) => void
    mocks.installSkc.mockImplementationOnce(
      () =>
        new Promise<SkcStatus>((res) => {
          resolveInstall = res
        }),
    )

    render(
      <SettingsWindow
        settings={{ ...settings, uiLocale: "en", chatMode: "standard" }}
        update={update}
        onLogout={vi.fn()}
        themeMode="system"
        setThemeMode={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole("button", { name: "Bot" }))
    expect(update).toHaveBeenCalledWith({ chatMode: "coding" })

    const installBtn = await screen.findByRole("button", { name: "One-click install" })
    fireEvent.click(installBtn)
    expect(mocks.installSkc).toHaveBeenCalledTimes(1)

    act(() => {
      mocks.onProgress?.({ stage: "installing-skc", line: "installed sayknow-cli@0.9.6" })
    })
    expect(screen.getByText("Installing skc…")).toBeTruthy()
    expect(screen.getByText("installed sayknow-cli@0.9.6")).toBeTruthy()

    await act(async () => {
      resolveInstall({
        installed: true,
        path: "/Users/test/.bun/bin/skc",
        version: "0.9.6",
        defaultCwd: "/Users/test",
      })
    })

    await waitFor(() => expect(screen.getByText("v0.9.6")).toBeTruthy())
    expect(screen.getByText("/Users/test/.bun/bin/skc")).toBeTruthy()
    await waitFor(() => expect(screen.getByText("Up to date")).toBeTruthy())
    expect(screen.queryByRole("button", { name: /Update/ })).toBeNull()
  })

  it("hides the update button when installed skc already matches npm latest", async () => {
    mocks.desktop = true
    mocks.status = {
      installed: true,
      path: "/Users/test/.bun/bin/skc",
      version: "0.9.6",
      defaultCwd: "/Users/test",
    }
    mocks.fetchLatestSkcVersion.mockResolvedValue("0.9.6")

    render(
      <SettingsWindow
        settings={{ ...settings, uiLocale: "en", chatMode: "coding" }}
        update={vi.fn()}
        onLogout={vi.fn()}
        themeMode="system"
        setThemeMode={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByText("Up to date")).toBeTruthy())
    expect(screen.queryByRole("button", { name: /Update/ })).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: UI_STRINGS.en["provider.skc.recheck"] }))
    await waitFor(() =>
      expect(mocks.fetchLatestSkcVersion).toHaveBeenCalledWith({ force: true }),
    )
  })

  it("shows versioned update button when outdated and clears it once upgraded", async () => {
    mocks.desktop = true
    mocks.status = {
      installed: true,
      path: "/Users/test/.bun/bin/skc",
      version: "0.9.5",
      defaultCwd: "/Users/test",
    }
    mocks.fetchLatestSkcVersion.mockResolvedValue("0.9.6")
    mocks.installSkc.mockResolvedValueOnce({
      installed: true,
      path: "/Users/test/.bun/bin/skc",
      version: "0.9.6",
      defaultCwd: "/Users/test",
    })

    render(
      <SettingsWindow
        settings={{ ...settings, uiLocale: "en", chatMode: "coding" }}
        update={vi.fn()}
        onLogout={vi.fn()}
        themeMode="system"
        setThemeMode={vi.fn()}
      />,
    )

    const updateBtn = await screen.findByRole("button", { name: "Update to v0.9.6" })
    fireEvent.click(updateBtn)
    expect(mocks.installSkc).toHaveBeenCalledTimes(1)

    await waitFor(() => expect(screen.getByText("v0.9.6")).toBeTruthy())
    expect(screen.getByText("Up to date")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /Update/ })).toBeNull()
  })

  it("alerts when the installer finishes but the active skc binary stays on an older version", async () => {
    mocks.desktop = true
    mocks.status = {
      installed: true,
      path: "/Users/test/.local/bin/skc",
      version: "0.9.5",
      defaultCwd: "/Users/test",
    }
    mocks.fetchLatestSkcVersion.mockResolvedValue("0.9.6")
    mocks.installSkc.mockResolvedValueOnce({
      installed: true,
      path: "/Users/test/.local/bin/skc",
      version: "0.9.5",
      defaultCwd: "/Users/test",
    })

    render(
      <SettingsWindow
        settings={{ ...settings, uiLocale: "en", chatMode: "coding" }}
        update={vi.fn()}
        onLogout={vi.fn()}
        themeMode="system"
        setThemeMode={vi.fn()}
      />,
    )

    fireEvent.click(await screen.findByRole("button", { name: "Update to v0.9.6" }))

    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toContain("v0.9.5")
    expect(alert.textContent).toContain("v0.9.6")
  })

  it("splits Connection into API key, Account and Bot tabs, opening on the one in use", () => {
    window.history.replaceState(null, "", "/?section=connection")
    render(
      <SettingsWindow
        settings={{ ...settings, uiLocale: "en" }}
        update={vi.fn()}
        onLogout={vi.fn()}
        themeMode="system"
        setThemeMode={vi.fn()}
      />,
    )
    const apiTab = screen.getByRole("tab", { name: /^API key/ })
    expect(apiTab.getAttribute("aria-selected")).toBe("true")
    expect(apiTab.textContent).toContain("In use")
    expect(screen.getByText(UI_STRINGS.en["provider.preset.openrouter"])).toBeTruthy()

    fireEvent.click(screen.getByRole("tab", { name: "Account" }))
    expect(screen.queryByText(UI_STRINGS.en["provider.preset.openrouter"])).toBeNull()
    expect(screen.getByText(UI_STRINGS.en["settings.providerTab.account.body"])).toBeTruthy()
    expect(screen.getByText(UI_STRINGS.en["settings.model"])).toBeTruthy()

    fireEvent.click(screen.getByRole("tab", { name: "Bot" }))
    expect(screen.queryByText(UI_STRINGS.en["settings.model"])).toBeNull()
    expect(document.getElementById("settings-skc-providers")).toBeTruthy()
  })

  it("lets users sign in and sign out of Coding mode (skc) providers from Settings -> Connection", async () => {
    mocks.desktop = true
    mocks.status = {
      installed: true,
      path: "/Users/test/.bun/bin/skc",
      version: "0.9.6",
      defaultCwd: "/Users/test",
    }
    window.history.replaceState(null, "", "/?section=connection")

    let finishLogin: (restarted: boolean) => void = () => {}
    mocks.skcLogin.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (finishLogin = resolve)),
    )

    render(
      <SettingsWindow
        settings={{ ...settings, uiLocale: "en", chatMode: "coding" }}
        update={vi.fn()}
        onLogout={vi.fn()}
        themeMode="system"
        setThemeMode={vi.fn()}
      />,
    )

    // Connected provider appears under Settings -> Connection -> Bot.
    fireEvent.click(screen.getByRole("tab", { name: "Bot" }))
    const skcSection = document.getElementById("settings-skc-providers")!
    expect(await within(skcSection).findByText("Claude")).toBeTruthy()

    // Open connect list and sign in to DeepSeek inline inside Settings.
    fireEvent.click(within(skcSection).getByRole("button", { name: "Connect provider" }))
    fireEvent.click(await within(skcSection).findByRole("button", { name: "DeepSeek" }))
    await waitFor(() => expect(mocks.skcLogin).toHaveBeenCalledWith("deepseek"))

    act(() => {
      mocks.onLoginOutput?.("Paste your DeepSeek API key: ")
    })
    const keyInput = within(skcSection).getByLabelText("Paste your DeepSeek API key")
    fireEvent.change(keyInput, { target: { value: "sk-settings-test" } })
    fireEvent.click(within(skcSection).getByRole("button", { name: "Submit" }))
    expect(mocks.skcLoginInput).toHaveBeenCalledWith("sk-settings-test")

    mocks.loadSkcLoggedInProviders.mockResolvedValueOnce(["anthropic", "deepseek"])
    await act(async () => {
      finishLogin(true)
    })
    expect(await within(skcSection).findByText("DeepSeek")).toBeTruthy()

    // Sign out of DeepSeek from Settings.
    mocks.loadSkcLoggedInProviders.mockResolvedValueOnce(["anthropic"])
    fireEvent.click(within(skcSection).getByRole("button", { name: "DeepSeek Sign out" }))
    await waitFor(() => expect(mocks.skcLogout).toHaveBeenCalledWith("deepseek"))
    await waitFor(() => expect(within(skcSection).queryByText("DeepSeek")).toBeNull())
  })
})
