/** @vitest-environment jsdom */
import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { DEFAULT_REMOTE_SHARE_PREFS, type Settings } from "@/hooks/useSettings"
import type { ChatResult } from "@/lib/openrouter"

const mocks = vi.hoisted(() => ({
  chat: vi.fn(),
  addHistory: vi.fn(),
  recordUsage: vi.fn(),
  writeText: vi.fn(async () => {}),
}))

vi.mock("@/lib/runtime", () => ({ isTauri: () => false }))
vi.mock("@/hooks/useModels", () => ({ useModels: () => ({ models: [] }) }))
vi.mock("@/hooks/useHistory", () => ({ useHistory: () => ({ entries: [], add: mocks.addHistory, remove: vi.fn(), togglePin: vi.fn(), clear: vi.fn() }) }))
vi.mock("@/hooks/useUsage", () => ({ useUsage: () => ({ record: mocks.recordUsage }) }))
vi.mock("@/lib/translation-memory", () => ({
  translationMemory: { get: () => null, put: vi.fn() },
}))
vi.mock("@/lib/openrouter", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/openrouter")>(),
  chat: mocks.chat,
}))

import { TranslatePanel, type TranslateInjection } from "./TranslatePanel"
import { carry, page, reloadNow, resetReloadHoldsForTests, takeCarried } from "@/lib/idle-reload"

const settings: Settings = {
  provider: "openrouter",
  baseURL: "https://example.test/v1",
  apiKey: "test-key",
  model: "test-model",
  fallbackModel: "",
  from: "auto",
  to: "en",
  autoTranslate: false,
  autoTranslateDelay: 800,
  pinned: false,
  clipboardOnHotkey: false,
  glossary: [],
  uiLocale: "en",
  customTranslatePrompt: "",
  customRefinePrompt: "",
  windowMode: "normal",
  popoverWidth: 480,
  popoverHeight: 580,
  translateEngine: "llm",
  deeplFormality: "default",
  deeplKey: "",
  workspaceMode: "rewrite",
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
}

function Harness({
  initial = {},
  injectedInput,
}: {
  initial?: Partial<Settings>
  injectedInput?: TranslateInjection
}) {
  const [current, setCurrent] = useState({ ...settings, ...initial })
  return (
    <TranslatePanel
      settings={current}
      update={(patch) => setCurrent((previous) => ({ ...previous, ...patch }))}
      injectedInput={injectedInput}
    />
  )
}

/** A card's text, which the change marks split across elements. */
const card = (text: string) => (_: string, el: Element | null) => el?.tagName === "P" && el.textContent === text

function result(content: string): ChatResult {
  return { content, model: "test-model" }
}

async function generateCards() {
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Original draft" } })
  fireEvent.click(screen.getByRole("button", { name: "Run" }))
  await screen.findByText(card("Polished draft"))
}

beforeEach(() => {
  mocks.chat.mockReset()
  mocks.chat
    .mockResolvedValueOnce(result("Polished draft"))
    .mockResolvedValueOnce(result("Casual draft"))
    .mockResolvedValue(result("Second revision"))
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: mocks.writeText },
    configurable: true,
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.useRealTimers()
  resetReloadHoldsForTests()
  sessionStorage.clear()
})

describe("idle reload", () => {
  it("carries the draft and its result across the reload without translating again", async () => {
    vi.spyOn(page, "reload").mockImplementation(() => {})
    const { unmount } = render(
      <Harness initial={{ workspaceMode: "translate" }} injectedInput={{ text: "Hello", output: "안녕", nonce: 1 }} />,
    )
    act(() => reloadNow())
    unmount()

    vi.useFakeTimers()
    render(<Harness initial={{ workspaceMode: "translate", autoTranslate: true }} />)
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Hello")
    expect(screen.getByText("안녕")).toBeTruthy()
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(mocks.chat).not.toHaveBeenCalled()
    expect(takeCarried("translate")).toBeNull()
  })

  it("translates a carried draft that had no result yet", async () => {
    carry("translate", { input: "Hello", output: "" })
    vi.useFakeTimers()
    render(<Harness initial={{ workspaceMode: "translate", autoTranslate: true }} />)
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(mocks.chat).toHaveBeenCalledTimes(1)
  })

  it("shows the waiting chip until the configured delay, and ⌘⏎ chip translates at once", async () => {
    vi.useFakeTimers()
    render(<Harness initial={{ workspaceMode: "translate", autoTranslate: true, autoTranslateDelay: 500 }} />)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Hello there" } })
    const chip = screen.getByRole("button", { name: "⌘⏎ translate now" })
    await act(async () => { vi.advanceTimersByTime(499) })
    expect(mocks.chat).not.toHaveBeenCalled()
    fireEvent.click(chip)
    expect(mocks.chat).toHaveBeenCalledTimes(1)
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(screen.queryByRole("button", { name: "⌘⏎ translate now" })).toBeNull()
  })
})

describe("rewrite result actions", () => {
  it.each(["normal", "compact"] as const)(
    "uses a card as editable input and reruns from it in %s layout",
    async (windowMode) => {
      render(<Harness initial={{ windowMode }} />)
      await generateCards()

      fireEvent.click(screen.getAllByRole("button", { name: "Use as input" })[0])

      const input = screen.getByRole<HTMLTextAreaElement>("textbox")
      expect(input.value).toBe("Polished draft")
      expect(document.activeElement).toBe(input)
      expect(screen.getByText(card("Casual draft"))).toBeTruthy()
      expect(screen.getAllByRole("button", { name: "Use as input" })).toHaveLength(2)
      expect(mocks.chat).toHaveBeenCalledTimes(2)
      expect(mocks.writeText).not.toHaveBeenCalled()
      expect(mocks.addHistory).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole("button", { name: "Run" }))
      await screen.findAllByText(card("Second revision"))
      expect(mocks.chat).toHaveBeenCalledTimes(4)
      for (const [request] of mocks.chat.mock.calls.slice(2)) {
        expect(JSON.stringify(request.messages)).toContain("Polished draft")
        expect(JSON.stringify(request.messages)).not.toContain("Original draft")
      }
    },
  )

  it("copies a result without replacing the input", async () => {
    render(<Harness />)
    await generateCards()
    fireEvent.click(screen.getAllByRole("button", { name: "Copy" })[1])
    expect(mocks.writeText).toHaveBeenCalledWith("Casual draft")
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Original draft")
  })

  it("clears the previous translation instead of storing the selected draft as a translation", async () => {
    render(<Harness injectedInput={{ text: "Original draft", output: "Old translation", nonce: 1 }} />)
    fireEvent.click(screen.getByRole("button", { name: "Run" }))
    await screen.findByText(card("Polished draft"))
    fireEvent.click(screen.getAllByRole("button", { name: "Use as input" })[1])
    fireEvent.click(screen.getByRole("button", { name: "Translate" }))

    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Casual draft")
    expect(screen.queryByText("Old translation")).toBeNull()
    expect(screen.queryByText("Casual draft", { selector: "[aria-live]" })).toBeNull()
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Copy" }).disabled).toBe(true)
    expect(mocks.chat).toHaveBeenCalledTimes(2)
  })

  it("cancels an old translation so its late result cannot overwrite the new draft", async () => {
    let finishTranslation!: (value: ChatResult) => void
    mocks.chat.mockReset()
    mocks.chat
      .mockImplementationOnce(() => new Promise<ChatResult>((resolve) => { finishTranslation = resolve }))
      .mockResolvedValueOnce(result("Polished draft"))
      .mockResolvedValueOnce(result("Casual draft"))
    render(<Harness initial={{ workspaceMode: "translate" }} />)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Original draft" } })
    fireEvent.click(screen.getAllByRole("button", { name: "Translate" })[1])
    const signal = mocks.chat.mock.calls[0][0].signal as AbortSignal
    fireEvent.click(screen.getByRole("button", { name: "Rewrite" }))
    fireEvent.click(screen.getByRole("button", { name: "Run" }))
    await screen.findByText(card("Polished draft"))
    fireEvent.click(screen.getAllByRole("button", { name: "Use as input" })[0])
    expect(signal.aborted).toBe(true)

    await act(async () => { finishTranslation(result("Late translation")) })
    fireEvent.click(screen.getByRole("button", { name: "Translate" }))
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Polished draft")
    expect(screen.queryByText("Late translation")).toBeNull()
    expect(mocks.addHistory).not.toHaveBeenCalled()
  })

  it("keeps rewriting manual after replacing input and allows clearing retained cards", async () => {
    render(<Harness initial={{ autoTranslate: true }} />)
    await generateCards()
    fireEvent.click(screen.getAllByRole("button", { name: "Use as input" })[0])
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1600)) })
    expect(mocks.chat).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole("button", { name: "Clear input" }))
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("")
    expect(screen.queryByRole("button", { name: "Use as input" })).toBeNull()
  })

  it.each([
    ["ko", "실행", "원문으로 사용"],
    ["zh", "运行", "用作原文"],
  ] as const)("names the action explicitly in %s", async (uiLocale, run, useAsInput) => {
    render(<Harness initial={{ uiLocale }} />)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Original draft" } })
    fireEvent.click(screen.getByRole("button", { name: run }))
    await screen.findByText(card("Polished draft"))
    fireEvent.click(screen.getAllByRole("button", { name: useAsInput })[0])
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Polished draft")
  })

  it("marks what the rewrite added, and strikes what it removed on request", async () => {
    render(<Harness />)
    await generateCards()
    const added = screen.getAllByText("Polished", { selector: "mark" })
    expect(added).toHaveLength(1)
    expect(screen.queryByText("Original", { selector: "del" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Show removed" }))
    expect(screen.getAllByText("Original", { selector: "del" })).toHaveLength(2)
  })

  it("reruns one card from the draft, and reworks a card's own text on a follow-up", async () => {
    render(<Harness />)
    await generateCards()
    fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[1])
    await screen.findByText(card("Second revision"))
    expect(screen.getByText(card("Polished draft"))).toBeTruthy()
    const retry = mocks.chat.mock.calls[2][0]
    expect(JSON.stringify(retry.messages)).toContain("Original draft")
    expect(JSON.stringify(retry.messages)).toContain("conversational")

    fireEvent.click(screen.getAllByRole("button", { name: "Even shorter" })[0])
    await screen.findAllByText(card("Second revision"))
    const followUp = JSON.stringify(mocks.chat.mock.calls[3][0].messages)
    expect(followUp).toContain("Polished draft")
    expect(followUp).toContain("Make it shorter")
    expect(screen.getByText(/· Even shorter/)).toBeTruthy()
  })

  it("remembers the ticked rewrites and runs custom ones by name", async () => {
    const mine = { id: "custom-1", label: "Slack", instruction: "Write it as a Slack reply." }
    render(<Harness initial={{ rewritePresets: ["custom-1"], customRewritePresets: [mine] }} />)
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Original draft" } })
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", metaKey: true })
    await screen.findByText(card("Polished draft"))
    expect(mocks.chat).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(mocks.chat.mock.calls[0][0].messages)).toContain("Slack reply")
    expect(screen.getByText("Slack", { selector: "span" })).toBeTruthy()
  })
})

describe("input placeholder", () => {
  it("asks for text to rewrite in rewrite mode and to translate otherwise", () => {
    render(<Harness />)
    expect(screen.getByPlaceholderText("Type text to rewrite, then ⌘⏎")).toBeTruthy()
    cleanup()
    render(<Harness initial={{ workspaceMode: "translate", autoTranslate: true }} />)
    expect(screen.getByPlaceholderText("Type text to translate")).toBeTruthy()
  })
})
