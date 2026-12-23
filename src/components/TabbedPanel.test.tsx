/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { Settings } from "@/hooks/useSettings"

type Handler = (event: { payload: string }) => void

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async (cmd) => cmd === "is_main_window_visible" ? true : undefined),
  handlers: new Map<string, Handler>(),
  store: new Map<string, unknown>(),
}))

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }))
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: Handler) => {
    mocks.handlers.set(name, handler)
    return () => mocks.handlers.delete(name)
  }),
}))
vi.mock("@/lib/runtime", () => ({ isTauri: () => true }))
vi.mock("@/lib/storage", () => ({
  storage: {
    get: (k: string) => mocks.store.get(k) ?? null,
    set: (k: string, v: unknown) => mocks.store.set(k, v),
  },
}))
vi.mock("@/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }))
vi.mock("./QuickMenu", () => ({ QuickMenu: () => null }))
vi.mock("./TranslatePanel", () => ({
  TranslatePanel: ({ autofillRequest, historyOpen }: { autofillRequest?: number | null; historyOpen?: boolean }) => (
    <div data-testid="panel" data-history={String(!!historyOpen)}>translate:{autofillRequest ? "autofill" : "plain"}</div>
  ),
}))
vi.mock("./ChatPanel", () => ({ ChatPanel: () => <div data-testid="panel">chat</div> }))
vi.mock("./ToolsPanel", () => ({
  ToolsPanel: ({ active }: { active: boolean }) => (
    <div data-testid="panel" data-active={String(active)}>tools</div>
  ),
}))
vi.mock("./ClipboardPanel", () => ({
  ClipboardPanel: ({ composeRequest }: { composeRequest?: number | null }) => (
    <div data-testid="panel">clipboard:{composeRequest ? "compose" : "list"}</div>
  ),
}))

import { TabbedPanel } from "./TabbedPanel"
import { HELD_RETRY_MS, HIDDEN_RELOAD_AFTER_MS, holdReload, page, resetReloadHoldsForTests } from "@/lib/idle-reload"

const update = vi.fn()
const settings = { uiLocale: "en", pinned: false, windowMode: "normal", popoverWidth: 480, popoverHeight: 580 } as unknown as Settings

function mount(tab = "chat") {
  mocks.store.set("active-tab", tab)
  render(
    <TabbedPanel settings={settings} update={update} onLogout={vi.fn()} themeMode="system" setThemeMode={vi.fn()} />,
  )
  return waitFor(() => expect(mocks.handlers.has("sayknow:shortcut")).toBe(true))
}

function emit(name: string, payload: string) {
  act(() => mocks.handlers.get(name)?.({ payload }))
}

const panel = () =>
  waitFor(() => {
    const visible = screen
      .getAllByTestId("panel")
      .filter((el) => !el.closest('[aria-hidden="true"]'))
    expect(visible).toHaveLength(1)
    return visible[0].textContent
  })

beforeEach(() => {
  mocks.store.clear()
  mocks.invoke.mockReset()
  mocks.invoke.mockImplementation(async (cmd) => cmd === "is_main_window_visible" ? true : undefined)
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  mocks.handlers.clear()
})

describe("TabbedPanel native visibility", () => {
  it("keeps a stored tools tab inactive while the native popover is hidden", async () => {
    mocks.invoke.mockImplementation(async (cmd) => cmd === "is_main_window_visible" ? false : undefined)
    await mount("tools")
    await screen.findByTestId("panel")
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("is_main_window_visible"))
    expect(screen.getByTestId("panel").dataset.active).toBe("false")
  })

  it("stops tools on native hide and resumes on native open without DOM focus", async () => {
    await mount("tools")
    await waitFor(() => expect(screen.getByTestId("panel").dataset.active).toBe("true"))
    emit("sayknow:hidden", "")
    expect(screen.getByTestId("panel").dataset.active).toBe("false")
    emit("sayknow:open", "tray")
    expect(screen.getByTestId("panel").dataset.active).toBe("true")
  })

  it("does not let an old visible query restart polling after native hide", async () => {
    let resolve!: (value: boolean) => void
    const pending = new Promise<boolean>((done) => { resolve = done })
    mocks.invoke.mockImplementation(async (cmd) => cmd === "is_main_window_visible" ? pending : undefined)
    await mount("tools")
    await screen.findByTestId("panel")
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("is_main_window_visible"))
    emit("sayknow:hidden", "")
    await act(async () => resolve(true))
    expect(screen.getByTestId("panel").dataset.active).toBe("false")
  })

  it("does not let an old hidden query stop polling after native open", async () => {
    let resolve!: (value: boolean) => void
    const pending = new Promise<boolean>((done) => { resolve = done })
    let queries = 0
    mocks.invoke.mockImplementation(async (cmd) => cmd === "is_main_window_visible" ? ++queries === 1 ? pending : true : undefined)
    await mount("tools")
    await screen.findByTestId("panel")
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("is_main_window_visible"))
    emit("sayknow:open", "tray")
    await act(async () => resolve(false))
    expect(screen.getByTestId("panel").dataset.active).toBe("true")
  })

  it("stops on system occlusion and resumes on restoration without a tray open", async () => {
    let visible = true
    mocks.invoke.mockImplementation(async (cmd) => cmd === "is_main_window_visible" ? visible : undefined)
    await mount("tools")
    await waitFor(() => expect(screen.getByTestId("panel").dataset.active).toBe("true"))
    visible = false
    emit("sayknow:visibility-change", "")
    await waitFor(() => expect(screen.getByTestId("panel").dataset.active).toBe("false"))
    visible = true
    emit("sayknow:visibility-change", "")
    await waitFor(() => expect(screen.getByTestId("panel").dataset.active).toBe("true"))
  })

  it("discards an occlusion query superseded by native hide", async () => {
    let resolve!: (value: boolean) => void
    const pending = new Promise<boolean>((done) => { resolve = done })
    let queries = 0
    mocks.invoke.mockImplementation(async (cmd) => cmd === "is_main_window_visible" ? ++queries === 1 ? true : pending : undefined)
    await mount("tools")
    await waitFor(() => expect(screen.getByTestId("panel").dataset.active).toBe("true"))
    emit("sayknow:visibility-change", "")
    emit("sayknow:hidden", "")
    await act(async () => resolve(true))
    expect(screen.getByTestId("panel").dataset.active).toBe("false")
  })

  it("discards an old occlusion query after a newly confirmed native open", async () => {
    let resolve!: (value: boolean) => void
    const pending = new Promise<boolean>((done) => { resolve = done })
    let queries = 0
    mocks.invoke.mockImplementation(async (cmd) => cmd === "is_main_window_visible" ? ++queries === 2 ? pending : true : undefined)
    await mount("tools")
    await waitFor(() => expect(screen.getByTestId("panel").dataset.active).toBe("true"))
    emit("sayknow:visibility-change", "")
    emit("sayknow:open", "tray")
    await act(async () => resolve(false))
    expect(screen.getByTestId("panel").dataset.active).toBe("true")
  })

  it("releases system visibility listeners and ignores a pending query after unmount", async () => {
    let resolve!: (value: boolean) => void
    const pending = new Promise<boolean>((done) => { resolve = done })
    mocks.invoke.mockImplementation(async (cmd) => cmd === "is_main_window_visible" ? pending : undefined)
    await mount("tools")
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("is_main_window_visible"))
    cleanup()
    expect(mocks.handlers.has("sayknow:visibility-change")).toBe(false)
    expect(mocks.handlers.has("sayknow:hidden")).toBe(false)
    await act(async () => resolve(true))
    expect(screen.queryByTestId("panel")).toBeNull()
  })
})

describe("TabbedPanel idle reload", () => {
  afterEach(() => {
    vi.useRealTimers()
    resetReloadHoldsForTests()
  })

  async function mountUsedThenHidden() {
    await mount("chat")
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("is_main_window_visible"))
    vi.useFakeTimers()
    emit("sayknow:hidden", "")
  }

  it("reloads once the popover has stayed hidden long enough after being used", async () => {
    const reload = vi.spyOn(page, "reload").mockImplementation(() => {})
    await mountUsedThenHidden()
    act(() => vi.advanceTimersByTime(HIDDEN_RELOAD_AFTER_MS - 1))
    expect(reload).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it("does not reload when it is opened again in time", async () => {
    const reload = vi.spyOn(page, "reload").mockImplementation(() => {})
    await mountUsedThenHidden()
    act(() => vi.advanceTimersByTime(HIDDEN_RELOAD_AFTER_MS - 1))
    emit("sayknow:open", "tray")
    act(() => vi.advanceTimersByTime(HIDDEN_RELOAD_AFTER_MS * 2))
    expect(reload).not.toHaveBeenCalled()
  })

  it("never reloads a page that has not been shown since it loaded", async () => {
    const reload = vi.spyOn(page, "reload").mockImplementation(() => {})
    mocks.invoke.mockImplementation(async (cmd) => cmd === "is_main_window_visible" ? false : undefined)
    await mount("chat")
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("is_main_window_visible"))
    vi.useFakeTimers()
    act(() => vi.advanceTimersByTime(HIDDEN_RELOAD_AFTER_MS * 3))
    expect(reload).not.toHaveBeenCalled()
  })

  it("waits for held work to settle, then reloads", async () => {
    const reload = vi.spyOn(page, "reload").mockImplementation(() => {})
    await mountUsedThenHidden()
    const release = holdReload()
    act(() => vi.advanceTimersByTime(HIDDEN_RELOAD_AFTER_MS + HELD_RETRY_MS * 3))
    expect(reload).not.toHaveBeenCalled()
    release()
    act(() => vi.advanceTimersByTime(HELD_RETRY_MS))
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
describe("TabbedPanel global shortcuts", () => {
  it("shows the requested panel when a panel shortcut opened the popover", async () => {
    await mount("chat")
    emit("sayknow:open", "shortcut:clipboard")
    await waitFor(async () => expect(await panel()).toBe("clipboard:list"))
    // Chat stays mounted (hidden) so active prompts and drafts survive tab switches.
    const hiddenChat = screen
      .getAllByTestId("panel")
      .find((el) => el.textContent === "chat" && el.closest('[aria-hidden="true"]'))
    expect(hiddenChat).toBeTruthy()
  })

  it("asks translate to pull in the clipboard when opened on it by shortcut", async () => {
    await mount("chat")
    emit("sayknow:open", "shortcut:translate")
    expect(await panel()).toBe("translate:autofill")
  })

  it("keeps the plain toggle's autofill on the translate tab only", async () => {
    await mount("chat")
    emit("sayknow:open", "shortcut")
    expect(await panel()).toBe("chat")
    emit("sayknow:open", "tray")
    expect(await panel()).toBe("chat")
  })

  it("opens a new memo on the clipboard tab", async () => {
    await mount("tools")
    emit("sayknow:open", "shortcut:newMemo")
    expect(await panel()).toBe("clipboard:compose")
  })

  it("hides when the shortcut names the panel already in front, switches otherwise", async () => {
    await mount("chat")
    emit("sayknow:shortcut", "tools")
    expect(await panel()).toBe("tools")
    expect(mocks.invoke).not.toHaveBeenCalledWith("hide_window")

    emit("sayknow:shortcut", "tools")
    expect(mocks.invoke).toHaveBeenCalledWith("hide_window")
    expect(await panel()).toBe("tools")
  })

  it("ignores unknown targets", async () => {
    await mount("chat")
    emit("sayknow:shortcut", "settings")
    emit("sayknow:open", "shortcut:nope")
    expect(await panel()).toBe("chat")
    expect(mocks.invoke).not.toHaveBeenCalledWith("hide_window")
  })
})

describe("TabbedPanel in-app shortcuts", () => {
  // jsdom is not a Mac, so the Mod key is Ctrl here.
  it("switches tabs with Mod+1..4 and remembers the choice", async () => {
    await mount("chat")
    fireEvent.keyDown(window, { code: "Digit3", ctrlKey: true })
    expect(await panel()).toBe("clipboard:list")
    expect(mocks.store.get("active-tab")).toBe("clipboard")
  })

  it("opens settings, or settings at the shortcuts page", async () => {
    await mount()
    fireEvent.keyDown(window, { code: "Comma", ctrlKey: true })
    fireEvent.keyDown(window, { code: "Slash", ctrlKey: true })
    expect(mocks.invoke).toHaveBeenCalledWith("open_settings", {})
    expect(mocks.invoke).toHaveBeenCalledWith("open_settings", { section: "shortcuts" })
  })

  it("toggles pin and the history menu", async () => {
    await mount()
    fireEvent.keyDown(window, { code: "KeyP", ctrlKey: true, shiftKey: true })
    expect(update).toHaveBeenCalledWith({ pinned: true })
    // From another tab, the history shortcut lands on translate with the menu open.
    fireEvent.keyDown(window, { code: "KeyY", ctrlKey: true })
    expect(await panel()).toBe("translate:plain")
    const translate = () => screen.getAllByTestId("panel").find((el) => el.textContent?.startsWith("translate"))!
    expect(translate().dataset.history).toBe("true")
    fireEvent.keyDown(window, { code: "KeyY", ctrlKey: true })
    await waitFor(() => expect(translate().dataset.history).toBe("false"))
  })

  it("hides on Escape unless an overlay owns it", async () => {
    await mount()
    const overlay = document.createElement("div")
    overlay.setAttribute("role", "dialog")
    document.body.appendChild(overlay)
    fireEvent.keyDown(window, { code: "Escape" })
    expect(mocks.invoke).not.toHaveBeenCalledWith("hide_window")
    overlay.remove()
    fireEvent.keyDown(window, { code: "Escape" })
    expect(mocks.invoke).toHaveBeenCalledWith("hide_window")
  })
})

describe("TabbedPanel tab strip fit", () => {
  // jsdom has no layout, so the overflow the 480px popover shows in es/de/vi
  // (settings pushed off the edge, Vietnamese labels on two lines) is stood in
  // for by the two widths the measurement compares.
  function sizeTabs(content: number, box: number) {
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.querySelector("[data-pill-active]") ? content : 0
    })
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.querySelector("[data-pill-active]") ? box : 0
    })
  }
  const tabs = () => document.querySelector<HTMLElement>("[data-tabs-fit]")!
  const label = (name: string) => screen.getByRole("button", { name }).querySelector("span")!

  afterEach(() => vi.restoreAllMocks())

  it("keeps every label when the tabs fit", async () => {
    sizeTabs(329, 329)
    await mount("chat")
    expect(tabs().dataset.tabsFit).toBe("labels")
  })

  it("folds inactive tabs to their icon, keeping the label for screen readers, when they do not fit", async () => {
    sizeTabs(413, 360)
    await mount("chat")
    expect(tabs().dataset.tabsFit).toBe("icons")
    // The rule hides only the inactive labels, and only while folded.
    expect(label("tab.chat").className).not.toMatch(/sr-only/)
    expect(label("tab.translate").className).toContain("in-data-[tabs-fit=icons]:sr-only")
    // The label still names the button, so it stays reachable by name.
    expect(screen.getByRole("button", { name: "tab.clipboard" })).toBeTruthy()
  })
})

describe("popover size", () => {
  it("keeps the size an edge was dragged to without asking for it again", async () => {
    const panelFor = (next: Partial<Settings>) => (
      <TabbedPanel settings={{ ...settings, ...next }} update={update} onLogout={vi.fn()} themeMode="system" setThemeMode={vi.fn()} />
    )
    const resizes = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === "resize_main_window").map(([, args]) => args)
    const { rerender } = render(panelFor({}))
    await waitFor(() => expect(mocks.handlers.has("sayknow:resized")).toBe(true))
    expect(resizes()).toEqual([{ width: 480, height: 580, resizable: true }])

    act(() => {
      mocks.handlers.get("sayknow:resized")?.({ payload: [650, 700] as never })
      mocks.handlers.get("sayknow:resized")?.({ payload: [700.4, 800.5] as never })
    })
    await waitFor(() => expect(update).toHaveBeenCalledWith({ popoverWidth: 700, popoverHeight: 801 }))
    expect(update).toHaveBeenCalledTimes(1)
    rerender(panelFor({ popoverWidth: 700, popoverHeight: 801 }))
    expect(resizes()).toHaveLength(1)

    rerender(panelFor({ popoverWidth: 700, popoverHeight: 801, windowMode: "compact" }))
    rerender(panelFor({ popoverWidth: 700, popoverHeight: 801 }))
    expect(resizes().slice(1)).toEqual([
      { width: 720, height: 240, resizable: false },
      { width: 700, height: 801, resizable: true },
    ])
  })
})
