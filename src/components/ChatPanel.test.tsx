/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { DEFAULT_REMOTE_SHARE_PREFS, type Settings } from "@/hooks/useSettings"
import type {
  AcpPermissionRequestEvent,
  AcpSessionUpdateEvent,
  SkcStatus,
} from "@/lib/skc"

type EventHandlers = {
  onSessionUpdate: (event: AcpSessionUpdateEvent) => void
  onPermissionRequest: (event: AcpPermissionRequestEvent) => void
  onDisconnected?: () => void
}

type DragDropPayload =
  | { type: "enter"; paths: string[]; position: { x: number; y: number } }
  | { type: "over"; position: { x: number; y: number } }
  | { type: "drop"; paths: string[]; position: { x: number; y: number } }
  | { type: "leave" }

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  handlers: null as EventHandlers | null,
  dragDropHandler: null as ((event: { payload: DragDropPayload }) => void) | null,
  setFocus: vi.fn(async () => {}),
  readAttachmentPaths: vi.fn(),
  pickAttachments: vi.fn(),
  standardChat: vi.fn(),
  encodeImage: vi.fn(),
  status: {
    installed: true,
    path: "/Users/test/.bun/bin/skc",
    version: "0.9.6",
    defaultCwd: "/Users/test/demo-app",
  } as SkcStatus,
  getSkcStatus: vi.fn(),
  installSkc: vi.fn(),
  pickFolder: vi.fn(),
  skcSessionNew: vi.fn(),
  skcSessionResume: vi.fn(),
  skcSessionSetConfig: vi.fn(),
  skcPrompt: vi.fn(),
  skcCancel: vi.fn(),
  skcRespondPermission: vi.fn(),
  loadSkcAvailableModels: vi.fn(),
  loadSkcLoggedInProviders: vi.fn(),
  loadSkcLoginProviders: vi.fn(),
  skcLogin: vi.fn(),
  skcLoginInput: vi.fn(),
  loginOutput: null as ((text: string) => void) | null,
  authChanged: null as ((event: { provider: string; restarted: boolean }) => void) | null,
  standardModels: [
    { id: "openai/gpt-4o-mini", name: "GPT-4o mini" },
    { id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
  ],
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}))
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    setFocus: () => mocks.setFocus(),
    onDragDropEvent: async (cb: (event: { payload: DragDropPayload }) => void) => {
      mocks.dragDropHandler = cb
      return () => {
        if (mocks.dragDropHandler === cb) mocks.dragDropHandler = null
      }
    },
  }),
}))
vi.mock("@/lib/openrouter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/openrouter")>()
  return {
    ...actual,
    chat: (...args: unknown[]) => mocks.standardChat(...args),
  }
})
vi.mock("@/lib/chat-file", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/chat-file")>()
  return {
    ...actual,
    pickAttachments: (allowDirs: boolean) => mocks.pickAttachments(allowDirs),
    readAttachmentPaths: (paths: string[], allowPathOnly: boolean) =>
      mocks.readAttachmentPaths(paths, allowPathOnly),
  }
})
vi.mock("@/lib/chat-image", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/chat-image")>()
  return {
    ...actual,
    encodeImage: (blob: Blob, name?: string) => mocks.encodeImage(blob, name),
  }
})
vi.mock("@/lib/runtime", () => ({ isTauri: () => true, openExternal: vi.fn() }))
vi.mock("@/hooks/useModels", () => ({
  useModels: (apiKey: string, baseURL: string, provider?: string) => ({
    models: apiKey || baseURL || provider ? mocks.standardModels : [],
    loading: false,
    error: null,
  }),
}))
vi.mock("@/lib/skc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/skc")>()
  return {
    ...actual,
    getSkcStatus: () => mocks.getSkcStatus(),
    installSkc: () => mocks.installSkc(),
    listenSkcInstallProgress: async () => () => {},
    listenSkcStatusChanged: async () => () => {},
    pickFolder: (dir?: string) => mocks.pickFolder(dir),
    skcSessionNew: (cwd: string) => mocks.skcSessionNew(cwd),
    skcSessionResume: (id: string, cwd: string) => mocks.skcSessionResume(id, cwd),
    skcSessionSetConfig: (id: string, cfg: string, val: string) =>
      mocks.skcSessionSetConfig(id, cfg, val),
    skcPrompt: (id: string, blocks: unknown) => mocks.skcPrompt(id, blocks),
    skcCancel: (id: string) => mocks.skcCancel(id),
    skcRespondPermission: (reqId: string, outcome: unknown) =>
      mocks.skcRespondPermission(reqId, outcome),
    loadSkcAvailableModels: (force?: boolean) => mocks.loadSkcAvailableModels(force),
    loadSkcLoggedInProviders: (force?: boolean) => mocks.loadSkcLoggedInProviders(force),
    loadSkcLoginProviders: () => mocks.loadSkcLoginProviders(),
    skcLogin: (provider: string) => mocks.skcLogin(provider),
    skcLoginInput: (text: string) => mocks.skcLoginInput(text),
    skcLoginCancel: async () => {},
    listenSkcAuthChanged: async (cb: (event: { provider: string; restarted: boolean }) => void) => {
      mocks.authChanged = cb
      return () => {
        if (mocks.authChanged === cb) mocks.authChanged = null
      }
    },
    listenSkcLoginOutput: async (cb: (text: string) => void) => {
      mocks.loginOutput = cb
      return () => {
        if (mocks.loginOutput === cb) mocks.loginOutput = null
      }
    },
    listenSkcEvents: async (h: EventHandlers) => {
      mocks.handlers = h
      return () => {
        if (mocks.handlers === h) mocks.handlers = null
      }
    },
  }
})

import { UI_STRINGS } from "@/i18n/strings"
import { conversations } from "@/lib/chat-history"
import { openExternal } from "@/lib/runtime"
import { ChatPanel } from "./ChatPanel"

const baseSettings = {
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
  uiLocale: "en",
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
  popoverOpacity: 72,
  surfaceGeneration: 2,
  surfaceStyle: "glass",
  glassTone: "ember",
  customAccent: "#c64e0e",
  favoriteLangs: ["en", "ko", "ja"],
  rewritePresets: ["polish"],
  customRewritePresets: [],
  chatMode: "coding",
  chatCwd: "/Users/test/demo-app",
  chatRecentCwds: ["/Users/test/demo-app"],
  chatAutoApprove: false,
  setupSkipped: false,
  remoteShare: DEFAULT_REMOTE_SHARE_PREFS,
  apiKey: "test-key",
  deeplKey: "",
} as Settings

beforeEach(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {}
  }
  localStorage.clear()
  mocks.invoke.mockReset().mockImplementation(async (cmd: string) => {
    if (cmd === "chat_schedule_list") return { schedules: [] }
    return undefined
  })
  mocks.handlers = null
  mocks.dragDropHandler = null
  mocks.setFocus.mockReset().mockResolvedValue(undefined)
  mocks.readAttachmentPaths.mockReset().mockResolvedValue([])
  mocks.pickAttachments.mockReset().mockResolvedValue([])
  mocks.standardChat.mockReset().mockResolvedValue({ content: "Noted.", model: "openai/gpt-4o-mini" })
  mocks.encodeImage.mockReset().mockImplementation(async (_blob: Blob, name?: string) => ({
    id: `img-${name ?? "paste"}`,
    mimeType: "image/png",
    data: "iVBORw0KGgo=",
    width: 16,
    height: 16,
    name,
  }))
  mocks.getSkcStatus.mockReset().mockResolvedValue(mocks.status)
  mocks.installSkc.mockReset().mockResolvedValue(mocks.status)
  mocks.skcSessionNew.mockReset().mockResolvedValue({
    sessionId: "s-chat-1",
    configOptions: [
      {
        id: "mode",
        name: "Mode",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
        ],
      },
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "anthropic/claude-opus-4-6",
        options: [{ value: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" }],
      },
      {
        id: "thinking",
        name: "Thinking",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "low" },
          { value: "high", name: "high" },
        ],
      },
    ],
  })
  mocks.skcPrompt.mockReset()
  mocks.skcRespondPermission.mockReset().mockResolvedValue(undefined)
  mocks.skcCancel.mockReset().mockResolvedValue(undefined)
  mocks.skcSessionSetConfig.mockReset().mockResolvedValue(undefined)
  mocks.loadSkcAvailableModels.mockReset().mockResolvedValue([
    { id: "anthropic/claude-opus-4-6", name: "claude-opus-4-6", context_length: 1_000_000 },
    { id: "anthropic/claude-sonnet-4-5", name: "claude-sonnet-4-5", context_length: 200_000 },
    { id: "openai-codex/gpt-5.5", name: "gpt-5.5", context_length: 272_000 },
  ])
  mocks.loadSkcLoggedInProviders.mockReset().mockResolvedValue(["anthropic", "openai-codex"])
  mocks.loadSkcLoginProviders.mockReset().mockResolvedValue([
    { id: "anthropic", name: "Anthropic (Claude Pro/Max)" },
    { id: "deepseek", name: "DeepSeek" },
    { id: "tavily", name: "Tavily" },
  ])
  mocks.skcLogin.mockReset()
  mocks.skcLoginInput.mockReset().mockResolvedValue(undefined)
  mocks.loginOutput = null
  mocks.authChanged = null
})

afterEach(() => cleanup())

function pendingPrompt() {
  let finish: (value: { stopReason: string }) => void = () => {}
  mocks.skcPrompt.mockImplementationOnce(
    () => new Promise<{ stopReason: string }>((resolve) => (finish = resolve)),
  )
  return (stopReason = "end_turn") => finish({ stopReason })
}

function emit(update: AcpSessionUpdateEvent["update"]) {
  act(() => {
    mocks.handlers?.onSessionUpdate({ sessionId: "s-chat-1", update })
  })
}

const chunk = (text: string) =>
  emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })

function sendCoding(text: string) {
  const input = screen.getByPlaceholderText("Ask, edit files, run commands, or /skill…")
  fireEvent.change(input, { target: { value: text } })
  fireEvent.keyDown(input, { key: "Enter" })
}

describe("ChatPanel (unified standard & coding mode)", () => {
  it("renders standard chat controls above the composer without probing skc and lets the user switch model or mode", () => {
    const update = vi.fn()
    const { container } = render(
      <ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={update} />,
    )
    const input = screen.getByPlaceholderText("Ask anything...")
    const controls = container.querySelector('[data-slot="chat-composer-controls"]')
    expect(controls).toBeTruthy()
    expect(controls!.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(mocks.getSkcStatus).not.toHaveBeenCalled()

    // Select a different model in standard mode.
    fireEvent.click(screen.getByRole("button", { name: "GPT-4o mini" }))
    fireEvent.click(screen.getByText("Claude Sonnet 4.6"))
    expect(update).toHaveBeenCalledWith({ model: "anthropic/claude-sonnet-4-6" })

    // Switch to coding mode from the controls strip.
    fireEvent.click(screen.getByRole("button", { name: "Standard" }))
    fireEvent.click(screen.getByRole("button", { name: "Bot" }))
    expect(update).toHaveBeenCalledWith({ chatMode: "coding" })
  })

  it("hands the keyboard to the composer when jumping to the latest in standard mode", () => {
    render(<ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} />)
    const button = screen.getByTitle("Jump to latest")
    button.focus()
    expect(document.activeElement).toBe(button)
    fireEvent.click(button)
    expect(document.activeElement).toBe(screen.getByPlaceholderText("Ask anything..."))
  })

  it("hides the standard model picker when disconnected while keeping the mode switcher", () => {
    const update = vi.fn()
    render(
      <ChatPanel
        settings={{ ...baseSettings, chatMode: "standard" }}
        update={update}
        providerConnected={false}
      />,
    )
    expect(screen.queryByRole("button", { name: "GPT-4o mini" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Standard" }))
    fireEvent.click(screen.getByRole("button", { name: "Bot" }))
    expect(update).toHaveBeenCalledWith({ chatMode: "coding" })
  })

  it("renders coding controls above the composer and lets the user switch to standard mode", async () => {
    const update = vi.fn()
    const { container } = render(<ChatPanel settings={baseSettings} update={update} />)
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Claude Opus 4.6, Thinking level: High" })).toBeTruthy(),
    )

    const input = screen.getByPlaceholderText("Ask, edit files, run commands, or /skill…")
    const controls = container.querySelector('[data-slot="chat-composer-controls"]')
    expect(controls).toBeTruthy()
    expect(controls!.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByRole("button", { name: "Ask" })).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Bot" }))
    fireEvent.click(screen.getByRole("button", { name: "Standard" }))
    expect(update).toHaveBeenCalledWith({ chatMode: "standard" })
  })

  it("groups signed-in models by provider and switches model from the provider rail", async () => {
    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    const trigger = await screen.findByRole("button", { name: "Claude Opus 4.6, Thinking level: High" })
    fireEvent.click(trigger)

    expect(await screen.findByRole("button", { name: "Claude", pressed: true })).toBeTruthy()
    expect(screen.getByRole("option", { name: "Claude Opus 4.6" }).getAttribute("data-current")).toBe("true")
    expect(screen.getByRole("option", { name: "claude-sonnet-4-5" })).toBeTruthy()
    expect(screen.queryByRole("option", { name: "gpt-5.5" })).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Codex" }))
    fireEvent.click(await screen.findByRole("option", { name: "gpt-5.5" }))
    await waitFor(() =>
      expect(mocks.skcSessionSetConfig).toHaveBeenCalledWith("s-chat-1", "model", "openai-codex/gpt-5.5"),
    )
  })

  it("hides unauthenticated/unusable providers even if the session was previously on one", async () => {
    mocks.skcSessionNew.mockResolvedValueOnce({
      sessionId: "s-chat-1",
      configOptions: [
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: "lm-studio/zai-org/glm-4.7-flash",
          options: [
            { value: "lm-studio/zai-org/glm-4.7-flash", name: "lm-studio/zai-org/glm-4.7-flash" },
            { value: "anthropic/claude-opus-4-6", name: "anthropic/claude-opus-4-6" },
          ],
        },
      ],
    })
    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    const trigger = await screen.findByRole("button", { name: "Choose model" })
    fireEvent.click(trigger)

    // LM Studio is not logged in / usable, so it must not appear on the rail;
    // the picker opens on the first usable signed-in provider instead.
    expect(await screen.findByRole("button", { name: "Claude", pressed: true })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "LM Studio" })).toBeNull()
    expect(screen.queryByRole("option", { name: /glm-4\.7-flash/ })).toBeNull()
    // Redundant provider prefix is stripped from the display name.
    expect(screen.getByRole("option", { name: "claude-opus-4-6" })).toBeTruthy()
  })

  it("prompts to sign in when no coding providers are signed in", async () => {
    mocks.loadSkcAvailableModels.mockResolvedValueOnce([])
    mocks.loadSkcLoggedInProviders.mockResolvedValueOnce([])
    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    fireEvent.click(await screen.findByRole("button", { name: /Choose model/ }))

    expect(await screen.findByText("Sign-in required")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }))
    expect(await screen.findByRole("option", { name: "DeepSeek" })).toBeTruthy()
  })

  it("signs in to a provider from the picker, answers its prompt, and re-attaches skc", async () => {
    let finishLogin: (restarted: boolean) => void = () => {}
    mocks.skcLogin.mockImplementation(
      () => new Promise<boolean>((resolve) => (finishLogin = resolve)),
    )
    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    fireEvent.click(await screen.findByRole("button", { name: "Claude Opus 4.6, Thinking level: High" }))
    await waitFor(() => expect(mocks.skcSessionNew).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole("button", { name: "Connect provider" }))
    // Web-search-only providers are not offered for chat models.
    expect(screen.queryByRole("option", { name: "Tavily" })).toBeNull()
    expect(within(await screen.findByRole("option", { name: /Anthropic/ })).getByText("Connected")).toBeTruthy()
    fireEvent.click(screen.getByRole("option", { name: "DeepSeek" }))
    await waitFor(() => expect(mocks.skcLogin).toHaveBeenCalledWith("deepseek"))

    act(() => {
      mocks.loginOutput?.("Logging in to deepseek...\nOpen this URL in your browser:\nhttps://platform.deepseek.com/api_keys\n")
      mocks.loginOutput?.("Paste your DeepSeek API key (sk-...): ")
    })
    expect(screen.getByRole("button", { name: "Open in browser" })).toBeTruthy()
    const key = screen.getByLabelText("Paste your DeepSeek API key (sk-...)")
    expect(key.getAttribute("type")).toBe("password")
    fireEvent.change(key, { target: { value: "sk-test" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    expect(mocks.skcLoginInput).toHaveBeenCalledWith("sk-test")
    expect(screen.queryByLabelText("Paste your DeepSeek API key (sk-...)")).toBeNull()

    await act(async () => {
      finishLogin(true)
    })
    await waitFor(() => expect(mocks.loadSkcAvailableModels).toHaveBeenCalledWith(true))
    act(() => mocks.handlers?.onDisconnected?.())
    await waitFor(() => expect(mocks.skcSessionNew).toHaveBeenCalledTimes(2))
  })

  it("points at the macOS prompt while connecting is held up, then clears once connected", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel")
    let connect: (value: unknown) => void = () => {}
    mocks.skcSessionNew.mockReturnValueOnce(new Promise((resolve) => (connect = resolve)))
    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    await waitFor(() => expect(mocks.skcSessionNew).toHaveBeenCalled())
    expect(screen.queryByText(/macOS permission prompt/)).toBeNull()
    expect(await screen.findByText(/macOS permission prompt/, {}, { timeout: 5000 })).toBeTruthy()
    await act(async () => connect({ sessionId: "s-late", configOptions: [] }))
    expect(screen.queryByText(/macOS permission prompt/)).toBeNull()
  }, 10_000)

  it("switches projects without cancelling, keeps each draft, and marks the one still working", async () => {
    mocks.skcSessionNew.mockImplementation(async (cwd: string) => ({ sessionId: `s-${cwd.split("/").pop()}`, configOptions: [] }))
    mocks.skcPrompt.mockReturnValue(new Promise(() => {}))
    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    const composer = () => screen.getAllByRole("textbox").find((el) => el.tagName === "TEXTAREA") as HTMLTextAreaElement
    await waitFor(() => expect(screen.getByText("AI agent ready")).toBeTruthy())
    fireEvent.change(composer(), { target: { value: "build it" } })
    fireEvent.keyDown(composer(), { key: "Enter" })
    await waitFor(() => expect(mocks.skcPrompt).toHaveBeenCalled())
    fireEvent.change(composer(), { target: { value: "next idea" } })

    fireEvent.click(screen.getByRole("button", { name: "demo-app" }))
    fireEvent.change(screen.getByLabelText("Workspace folder path"), { target: { value: "/Users/test/other-app" } })
    fireEvent.click(screen.getByRole("button", { name: "Open" }))
    const other = await screen.findByRole("button", { name: "other-app" })
    expect(composer().value).toBe("")
    expect(mocks.skcCancel).not.toHaveBeenCalled()
    // Leaving the agent would cut the other project off.
    expect((screen.getByTitle("Chat mode") as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(other)
    const row = screen.getByText("/Users/test/demo-app").closest("button") as HTMLButtonElement
    expect(within(row).getByText("Working")).toBeTruthy()
    fireEvent.click(row)
    await screen.findByRole("button", { name: "demo-app" })
    expect(composer().value).toBe("next idea")
    expect(screen.getByText("build it")).toBeTruthy()
  })

  it("offers one-click skc install and mode switch when skc is missing in coding mode", async () => {
    mocks.getSkcStatus.mockResolvedValueOnce({
      installed: false,
      path: null,
      version: null,
      defaultCwd: "/Users/test",
    })
    const update = vi.fn()
    render(<ChatPanel settings={baseSettings} update={update} />)
    await waitFor(() =>
      expect(screen.getByText("Sayknow-CLI (skc) is required")).toBeTruthy(),
    )

    fireEvent.click(screen.getByRole("button", { name: "One-click install" }))
    await waitFor(() => expect(mocks.installSkc).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText("AI agent ready")).toBeTruthy())
  })

  it("renders workspace name, opens left-aligned workspace menu, and responds to permission approval", async () => {
    const update = vi.fn()
    render(<ChatPanel settings={baseSettings} update={update} />)
    const workspaceBtn = await waitFor(() => screen.getByRole("button", { name: "demo-app" }))
    const newBtn = screen.getByRole("button", { name: "New chat" })
    const deleteBtn = screen.getByRole("button", { name: "Delete this conversation?" })
    expect(newBtn.compareDocumentPosition(workspaceBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(workspaceBtn.compareDocumentPosition(deleteBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByText("AI agent ready")).toBeTruthy()

    // Open workspace popover and apply a new folder path.
    fireEvent.click(workspaceBtn)
    expect(screen.getByRole("button", { name: "Choose folder…" })).toBeTruthy()
    const pathInput = screen.getByLabelText("Workspace folder path") as HTMLInputElement
    expect(pathInput.value).toBe("/Users/test/demo-app")
    fireEvent.change(pathInput, { target: { value: "/Users/test/other-app" } })
    fireEvent.click(screen.getByRole("button", { name: "Open" }))
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ chatCwd: "/Users/test/other-app" }),
      ),
    )

    act(() => {
      mocks.handlers?.onPermissionRequest({
        requestId: "perm-ui-1",
        sessionId: "s-chat-1",
        toolCall: {
          toolCallId: "tc-9",
          toolName: "bash",
          title: "Run unit tests",
          kind: "execute",
          content: [{ type: "content", content: { type: "text", text: "$ pnpm test" } }],
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      })
    })

    expect(screen.getByRole("alertdialog", { name: "Permission required" })).toBeTruthy()
    // The prompt skc sends ("$ pnpm test") is drawn as a muted, aria-hidden "$".
    expect(screen.getByText("pnpm test").textContent).toBe("$ pnpm test")

    fireEvent.click(screen.getByRole("button", { name: "Allow" }))
    await waitFor(() =>
      expect(mocks.skcRespondPermission).toHaveBeenCalledWith("perm-ui-1", {
        outcome: "selected",
        optionId: "allow_once",
      }),
    )
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it("auto-approve answers a permission request with Allow once and shows no card; the chip toggles it", async () => {
    const update = vi.fn()
    const { rerender } = render(<ChatPanel settings={{ ...baseSettings, chatAutoApprove: true }} update={update} />)
    await waitFor(() => screen.getByText("AI agent ready"))
    const ask = (requestId: string) =>
      act(() => {
        mocks.handlers?.onPermissionRequest({
          requestId,
          sessionId: "s-chat-1",
          toolCall: { toolCallId: `tc-${requestId}`, toolName: "bash", title: "Run unit tests", kind: "execute" },
          options: [
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          ],
        })
      })

    ask("perm-auto-1")
    await waitFor(() =>
      expect(mocks.skcRespondPermission).toHaveBeenCalledWith("perm-auto-1", { outcome: "selected", optionId: "allow_once" }),
    )
    expect(screen.queryByRole("alertdialog")).toBeNull()

    // Switched back to asking, the next request waits for the user.
    fireEvent.click(screen.getByRole("button", { name: "Auto" }))
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ chatAutoApprove: false }))
    rerender(<ChatPanel settings={{ ...baseSettings, chatAutoApprove: false }} update={update} />)
    ask("perm-auto-2")
    expect(screen.getByRole("alertdialog", { name: "Permission required" })).toBeTruthy()
    expect(mocks.skcRespondPermission).not.toHaveBeenCalledWith("perm-auto-2", expect.anything())
  })

  it("renders tool call cards with expandable diffs and markdown code blocks", async () => {
    mocks.skcPrompt.mockImplementationOnce(async (sid: string) => {
      mocks.handlers?.onSessionUpdate({
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-edit",
          title: "edit: src/index.ts",
          kind: "edit",
          status: "in_progress",
          locations: [{ path: "/Users/test/demo-app/src/index.ts" }],
        },
      })
      mocks.handlers?.onSessionUpdate({
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-edit",
          status: "completed",
          content: [
            {
              type: "diff",
              path: "/Users/test/demo-app/src/index.ts",
              oldText: "export const v = 1",
              newText: "export const v = 2",
            },
          ],
        },
      })
      mocks.handlers?.onSessionUpdate({
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "Done.\n\n```ts\nexport const v = 2\n```",
          },
        },
      })
      return { stopReason: "end_turn" }
    })

    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    await waitFor(() => expect(screen.getByText("demo-app")).toBeTruthy())

    const input = screen.getByPlaceholderText("Ask, edit files, run commands, or /skill…")
    fireEvent.change(input, { target: { value: "bump version" } })
    fireEvent.keyDown(input, { key: "Enter" })

    await waitFor(() => expect(screen.getByText("edit: src/index.ts")).toBeTruthy())
    expect(screen.getByText("Done.")).toBeTruthy()
    expect(screen.getByText("export const v = 2")).toBeTruthy()

    // Expand tool card to inspect relative path and diff lines.
    fireEvent.click(screen.getByRole("button", { name: /edit: src\/index\.ts/ }))
    expect(screen.getAllByText("src/index.ts").length).toBeGreaterThan(0)
    expect(screen.getByText("export const v = 1")).toBeTruthy()
  })

  it("copies the full tool output from an expanded tool row without collapsing it", async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    const output = [
      "/Users/test/demo-app/src/index.ts",
      "/Users/test/demo-app/문서/회의록 정리.md",
      ...Array.from({ length: 40 }, (_, i) => `line ${i + 1}: 결과 output`),
    ].join("\n")
    const finish = pendingPrompt()
    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    await screen.findByText("demo-app")
    sendCoding("list files")
    await waitFor(() => expect(mocks.skcPrompt).toHaveBeenCalledTimes(1))
    emit({
      sessionUpdate: "tool_call",
      toolCallId: "tc-ls",
      title: "bash: ls -R",
      kind: "execute",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: output } }],
    })
    await act(async () => finish())
    const row = screen.getByRole("button", { name: /bash: ls -R/ })
    fireEvent.click(row)
    expect(row.getAttribute("aria-expanded")).toBe("true")

    const details = within(row.parentElement!)
    fireEvent.click(details.getByRole("button", { name: "Copy" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(output))
    expect(await details.findByRole("button", { name: "Copied" })).toBeTruthy()
    expect(row.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByText(/회의록 정리\.md/)).toBeTruthy()
  })

  it("keeps streaming text running until skc reports idle, then accepts a new turn safely", async () => {
    const finishFirst = pendingPrompt()
    const finishSecond = pendingPrompt()
    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    await waitFor(() => expect(screen.getByText("demo-app")).toBeTruthy())

    sendCoding("first question")
    await waitFor(() => expect(mocks.skcPrompt).toHaveBeenCalledTimes(1))
    const idle = () => emit({
      sessionUpdate: "session_info_update",
      _meta: { skcPhase: "idle", skcRunning: false, running: false },
    })
    await act(async () => idle()) // delayed session bootstrap, not a completed answer
    chunk("First answer")
    expect(screen.getByText("First answer")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy()

    idle()
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull())
    expect(screen.getByText("First answer")).toBeTruthy()

    sendCoding("second question")
    await waitFor(() => expect(mocks.skcPrompt).toHaveBeenCalledTimes(2))
    chunk("Second answer")

    await act(async () => finishFirst())
    expect(screen.getByText("First answer")).toBeTruthy()
    expect(screen.getByText("Second answer")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy()

    await act(async () => finishSecond())
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull())
    expect(screen.getByText("Second answer")).toBeTruthy()
  })

  it("ends a pending ask once before submitting a follow-up in the same session", async () => {
    const finishFirst = pendingPrompt()
    mocks.skcPrompt.mockResolvedValueOnce({ stopReason: "end_turn" })
    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    await waitFor(() => expect(screen.getByText("demo-app")).toBeTruthy())

    sendCoding("set up auth")
    await waitFor(() => expect(mocks.skcPrompt).toHaveBeenCalledTimes(1))
    chunk("I need one decision.")
    emit({
      sessionUpdate: "tool_call",
      toolCallId: "tc-ask",
      title: "ask",
      kind: "other",
      status: "pending",
      rawInput: { question: "Choose a provider", options: [{ label: "A" }, { label: "B" }] },
    })
    expect(screen.getByText(/Choose a provider/).textContent).toContain("A · B")

    sendCoding("A")
    await waitFor(() => expect(mocks.skcCancel).toHaveBeenCalledWith("s-chat-1"))
    expect(mocks.skcCancel).toHaveBeenCalledTimes(1)
    expect(mocks.skcPrompt).toHaveBeenCalledTimes(1)

    await act(async () => finishFirst("cancelled"))
    await waitFor(() => expect(mocks.skcPrompt).toHaveBeenCalledTimes(2))
    expect(mocks.skcPrompt.mock.calls[1][0]).toBe("s-chat-1")
    expect(mocks.skcPrompt.mock.calls[1][1]).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: expect.stringContaining("A") })]),
    )
    expect(mocks.skcCancel).toHaveBeenCalledTimes(1)
    expect(screen.getByText("I need one decision.")).toBeTruthy()
  })

  it("does not interrupt another tool and retains the draft if cancellation fails", async () => {
    const finish = pendingPrompt()
    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    await screen.findByText("demo-app")
    sendCoding("build")
    await waitFor(() => expect(mocks.skcPrompt).toHaveBeenCalledTimes(1))
    emit({ sessionUpdate: "tool_call", toolCallId: "build", title: "bash", status: "in_progress" })
    emit({ sessionUpdate: "tool_call", toolCallId: "ask", title: "ask", status: "pending" })
    sendCoding("keep this")
    expect(mocks.skcCancel).not.toHaveBeenCalled()
    emit({ sessionUpdate: "tool_call_update", toolCallId: "build", status: "completed" })
    mocks.skcCancel.mockRejectedValueOnce(new Error("Could not cancel"))
    sendCoding("keep this")
    await screen.findByText("Could not cancel")
    expect(screen.getByDisplayValue("keep this")).toBeTruthy()
    expect(mocks.skcPrompt).toHaveBeenCalledTimes(1)
    await act(async () => finish())
  })

  it("attaches dragged files in standard chat and sends their contents cleanly", async () => {
    const { container } = render(
      <ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} />,
    )
    const panel = container.firstElementChild as HTMLElement
    const note = new File(["hello from dragged file"], "notes.md", { type: "text/markdown" })
    const dataTransfer = {
      types: ["Files"],
      items: [{ kind: "file", getAsFile: () => note }],
      files: [note],
      dropEffect: "copy",
    }

    fireEvent.dragEnter(panel, { dataTransfer })
    expect(container.querySelector('[data-drag-over="true"]')).toBeTruthy()

    fireEvent.drop(panel, { dataTransfer })
    await waitFor(() => expect(screen.getByText("notes.md")).toBeTruthy())

    const input = screen.getByPlaceholderText("Ask anything...")
    fireEvent.change(input, { target: { value: "summarize this" } })
    fireEvent.keyDown(input, { key: "Enter" })

    await waitFor(() => expect(mocks.standardChat).toHaveBeenCalledTimes(1))
    const call = mocks.standardChat.mock.calls[0][0] as {
      messages: Array<{ role: string; content: string }>
    }
    expect(call.messages[1].content).toContain('<attached_file name="notes.md" mime="text/markdown">')
    expect(call.messages[1].content).toContain("hello from dragged file")
    expect(call.messages[1].content).toContain("summarize this")
    // Sent user bubble shows the file chip and the user's clean text.
    await waitFor(() => expect(screen.getByText("Noted.")).toBeTruthy())
    expect(screen.getByText("notes.md")).toBeTruthy()
  })

  it("handles Tauri native drag-and-drop for images and files in coding mode", async () => {
    mocks.readAttachmentPaths.mockResolvedValueOnce([
      {
        kind: "image",
        path: "/Users/test/demo-app/shot.png",
        name: "shot.png",
        mimeType: "image/png",
        size: 120,
        data: "iVBORw0KGgo=",
      },
      {
        kind: "file",
        path: "/Users/test/demo-app/src/app.ts",
        name: "app.ts",
        mimeType: "text/typescript",
        size: 19,
        isDirectory: false,
        text: "export const a = 1\n",
        truncated: false,
      },
      {
        kind: "file",
        path: "/Users/test/demo-app/spec.pdf",
        name: "spec.pdf",
        mimeType: "application/pdf",
        size: 4096,
        isDirectory: false,
        truncated: false,
      },
    ])
    mocks.skcPrompt.mockResolvedValueOnce({ stopReason: "end_turn" })

    const { container } = render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    await waitFor(() => expect(mocks.dragDropHandler).toBeTruthy())

    act(() => {
      mocks.dragDropHandler?.({
        payload: {
          type: "enter",
          paths: ["/Users/test/demo-app/shot.png"],
          position: { x: 100, y: 100 },
        },
      })
    })
    expect(container.querySelector('[data-drag-over="true"]')).toBeTruthy()

    await act(async () => {
      mocks.dragDropHandler?.({
        payload: {
          type: "drop",
          paths: [
            "/Users/test/demo-app/shot.png",
            "/Users/test/demo-app/src/app.ts",
            "/Users/test/demo-app/spec.pdf",
          ],
          position: { x: 100, y: 100 },
        },
      })
    })

    await waitFor(() => expect(screen.getByText("app.ts")).toBeTruthy())
    expect(screen.getByText("spec.pdf")).toBeTruthy()
    expect(screen.getByAltText("shot.png")).toBeTruthy()
    expect(mocks.setFocus).toHaveBeenCalled()

    const sendBtn = screen.getByRole("button", { name: "Send" })
    fireEvent.click(sendBtn)

    await waitFor(() => expect(mocks.skcPrompt).toHaveBeenCalledTimes(1))
    const blocks = mocks.skcPrompt.mock.calls[0][1]
    expect(blocks).toEqual([
      {
        type: "image",
        data: "iVBORw0KGgo=",
        mimeType: "image/png",
        uri: "file:///Users/test/demo-app/shot.png",
      },
      {
        type: "resource",
        resource: {
          uri: "file:///Users/test/demo-app/src/app.ts",
          text: "export const a = 1\n",
          mimeType: "text/typescript",
        },
      },
      {
        type: "resource_link",
        uri: "file:///Users/test/demo-app/spec.pdf",
        name: "spec.pdf",
        title: "/Users/test/demo-app/spec.pdf",
        mimeType: "application/pdf",
        size: 4096,
      },
    ])
  })

  it("shows a clear error when dropping a binary file into standard chat", async () => {
    mocks.readAttachmentPaths.mockResolvedValueOnce([
      {
        kind: "rejected",
        path: "/Users/test/report.pdf",
        name: "report.pdf",
        reason: "unsupported",
      },
    ])

    render(<ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} />)
    await waitFor(() => expect(mocks.dragDropHandler).toBeTruthy())

    await act(async () => {
      mocks.dragDropHandler?.({
        payload: {
          type: "drop",
          paths: ["/Users/test/report.pdf"],
          position: { x: 100, y: 100 },
        },
      })
    })

    await waitFor(() =>
      expect(
        screen.getByText("Standard chat supports images and text/code files only"),
      ).toBeTruthy(),
    )
  })

  it("leaves native drops alone while chat is mounted behind another tab", async () => {
    const view = render(
      <ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} active={false} />,
    )
    await act(async () => {})
    expect(mocks.dragDropHandler).toBeNull()

    view.rerender(<ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} active />)
    await waitFor(() => expect(mocks.dragDropHandler).toBeTruthy())
  })

  it("labels scheduled results separately and only regenerates the interactive answer", async () => {
    const { conversations } = await import("@/lib/chat-history")
    const { deliverScheduledMessage } = await import("@/lib/chat-delivery")
    const { id } = conversations.create()
    conversations.appendMessage(id, { role: "user", content: "Question" })
    conversations.appendMessage(id, { role: "assistant", content: "Interactive" })
    await deliverScheduledMessage({
      mode: "chat", conversationId: id, scheduleId: "s1", occurrenceTs: 1,
      content: "**Follow-up**", outcome: "ok", locale: "en",
    })
    render(<ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} />)
    const row = screen.getByText("Scheduled result").parentElement!
    expect(within(row).getByText("Follow-up").tagName).toBe("STRONG")
    expect(within(row).queryByRole("button", { name: "Regenerate" })).toBeNull()
    expect(screen.getByRole("button", { name: "Regenerate" })).toBeTruthy()
  })
  it("renders standard assistant replies as markdown, keeps user bubbles plain, and copies exact raw markdown", async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    vi.mocked(openExternal).mockClear()

    const rawUser = "**user raw** - not a list `inline` [link](https://example.com)"
    const rawAssistant = [
      "**Summary**",
      "",
      "- First bullet",
      "- Second bullet",
      "",
      "See [Docs](https://example.com/docs) and `pnpm test`.",
      "",
      "```ts",
      "export const answer = 42",
      "```",
    ].join("\n")
    mocks.standardChat.mockResolvedValueOnce({ content: rawAssistant, model: "openai/gpt-4o-mini" })

    render(<ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} />)
    const input = screen.getByPlaceholderText("Ask anything...")
    fireEvent.change(input, { target: { value: rawUser } })
    fireEvent.keyDown(input, { key: "Enter" })

    const strong = await screen.findByText("Summary")
    expect(strong.tagName).toBe("STRONG")

    // No "You" / "AI" header: the bubble side says who spoke.
    expect(screen.queryByText("You")).toBeNull()
    expect(screen.queryByText("AI")).toBeNull()
    const userRow = screen.getByText(rawUser).closest<HTMLElement>(".group")!
    const userText = within(userRow).getByText(rawUser)
    expect(userText.querySelector("strong")).toBeNull()
    expect(userText.querySelector("code")).toBeNull()
    expect(userText.querySelector("ul")).toBeNull()
    expect(userText.querySelector("button")).toBeNull()
    expect(userText.parentElement?.className).toContain("bg-primary")

    const assistantRow = strong.closest<HTMLElement>(".group")!
    const firstBullet = within(assistantRow).getByText("First bullet")
    expect(firstBullet.tagName).toBe("LI")
    expect(firstBullet.parentElement?.tagName).toBe("UL")
    expect(within(assistantRow).getByText("Second bullet").tagName).toBe("LI")
    expect(within(assistantRow).getByText("pnpm test").tagName).toBe("CODE")
    const codeBlock = within(assistantRow).getByText("export const answer = 42")
    expect(codeBlock.tagName).toBe("CODE")
    expect(codeBlock.parentElement?.tagName).toBe("PRE")

    fireEvent.click(within(assistantRow).getByRole("button", { name: "Docs" }))
    expect(vi.mocked(openExternal)).toHaveBeenCalledWith("https://example.com/docs")

    const regenerateBtn = within(assistantRow).getByRole("button", { name: "Regenerate" })
    const assistantActions = regenerateBtn.parentElement!
    fireEvent.click(within(assistantActions).getByRole("button", { name: "Copy" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(rawAssistant))
    expect(await within(assistantActions).findByRole("button", { name: "Copied" })).toBeTruthy()

    fireEvent.click(within(userRow).getByRole("button", { name: "Edit" }))
    expect((input as HTMLTextAreaElement).value).toBe(rawUser)
  })

  it("replies to and quotes earlier messages, and a sent reply leads back to its source", async () => {
    const { conversations } = await import("@/lib/chat-history")
    const { id } = conversations.create()
    conversations.appendMessage(id, { role: "user", content: "Question" })
    conversations.appendMessage(id, { role: "assistant", content: "The **answer** is 42.\n\nSecond line" })
    mocks.standardChat.mockResolvedValueOnce({ content: "Because.", model: "openai/gpt-4o-mini" })
    render(<ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} />)
    const input = screen.getByPlaceholderText("Ask anything...") as HTMLTextAreaElement
    const answerRow = screen.getByText("answer").closest<HTMLElement>("[data-msg-id]")!

    // Quote and Reply ride in the field as chips; the typed text stays the user's own.
    fireEvent.click(within(answerRow).getByRole("button", { name: "Quote" }))
    expect(input.value).toBe("")
    expect(screen.getByRole("button", { name: /^Remove quote: The answer is 42\./ })).toBeTruthy()
    // Backspace at the start of the text takes the last chip, as in a tag field.
    fireEvent.keyDown(input, { key: "Backspace" })
    expect(screen.queryByRole("button", { name: /^Remove quote/ })).toBeNull()

    fireEvent.click(within(answerRow).getByRole("button", { name: "Reply" }))
    expect(screen.getByRole("button", { name: "Cancel reply: The answer is 42. Second line" })).toBeTruthy()
    fireEvent.keyDown(input, { key: "Escape" })
    expect(screen.queryByRole("button", { name: /^Cancel reply/ })).toBeNull()

    fireEvent.click(within(answerRow).getByRole("button", { name: "Reply" }))
    fireEvent.change(input, { target: { value: "why?" } })
    fireEvent.keyDown(input, { key: "Enter" })

    await waitFor(() => expect(mocks.standardChat).toHaveBeenCalledTimes(1))
    const call = mocks.standardChat.mock.calls[0][0] as { messages: Array<{ role: string; content: string }> }
    expect(call.messages.at(-1)?.content).toBe("> The answer is 42.\n>\n> Second line\n\nwhy?")
    await screen.findByText("Because.")
    expect(screen.queryByRole("button", { name: /^Cancel reply/ })).toBeNull()

    // The sent bubble shows the quote apart from the reply, and the quote jumps to the answer.
    expect(screen.getByText("why?")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: /^Go to original/ }))
    await waitFor(() => expect(answerRow.className).toContain("bg-primary/[0.07]"))

    // A quote chip with nothing typed is still a message, sent as the quote alone.
    mocks.standardChat.mockResolvedValueOnce({ content: "Sure.", model: "openai/gpt-4o-mini" })
    fireEvent.click(within(answerRow).getByRole("button", { name: "Quote" }))
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(mocks.standardChat).toHaveBeenCalledTimes(2))
    const alone = mocks.standardChat.mock.calls[1][0] as { messages: Array<{ role: string; content: string }> }
    expect(alone.messages.at(-1)?.content).toBe("> The **answer** is 42.\n>\n> Second line")
    await screen.findByText("Sure.")

    // Editing the sent message gives its quote back as a chip, not as "> " lines in the text.
    const sentRow = screen.getByText("why?").closest<HTMLElement>("[data-msg-id]")!
    fireEvent.click(within(sentRow).getByRole("button", { name: "Edit" }))
    expect(input.value).toBe("why?")
    expect(screen.getByRole("button", { name: /^Remove quote: The answer is 42\. Second line/ })).toBeTruthy()
    // Cancelling the edit takes the quote along instead of leaving it for the next message.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(input.value).toBe("")
    expect(screen.queryByRole("button", { name: /^Remove quote/ })).toBeNull()
  })

  it("renders streaming markdown chunks in standard chat and copies exact raw markdown once finished", async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })

    let emitDelta: ((text: string) => void) | undefined
    let finishStream: ((res: { content: string; model: string }) => void) | undefined
    mocks.standardChat.mockImplementationOnce(
      (opts: { onDelta?: (text: string) => void }) =>
        new Promise((resolve) => {
          emitDelta = opts.onDelta
          finishStream = resolve
        }),
    )

    render(<ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} />)
    const input = screen.getByPlaceholderText("Ask anything...")
    fireEvent.change(input, { target: { value: "stream markdown please" } })
    fireEvent.keyDown(input, { key: "Enter" })

    await waitFor(() => expect(typeof emitDelta).toBe("function"))
    expect(screen.getByText("Thinking...")).toBeTruthy()

    act(() => {
      emitDelta?.("# ")
    })
    act(() => {
      emitDelta?.("Live\n\n- **Streaming** item\n\n```ts\nconst live = 1")
    })

    expect(screen.queryByText("Thinking...")).toBeNull()
    expect(screen.getByText("Live")).toBeTruthy()
    const streamingStrong = screen.getByText("Streaming")
    expect(streamingStrong.tagName).toBe("STRONG")
    expect(streamingStrong.parentElement?.tagName).toBe("LI")
    expect(streamingStrong.parentElement?.textContent).toBe("Streaming item")
    const streamingCode = screen.getByText("const live = 1")
    expect(streamingCode.tagName).toBe("CODE")
    expect(streamingCode.parentElement?.tagName).toBe("PRE")
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy()

    const finalRaw = "# Live\n\n- **Streaming** item\n\n```ts\nconst live = 1\n```"
    await act(async () => {
      finishStream?.({ content: finalRaw, model: "openai/gpt-4o-mini" })
    })

    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull())
    expect(screen.getByText("Streaming").tagName).toBe("STRONG")
    expect(screen.getByText("const live = 1").parentElement?.tagName).toBe("PRE")

    const assistantActions = screen.getByRole("button", { name: "Regenerate" }).parentElement!
    fireEvent.click(within(assistantActions).getByRole("button", { name: "Copy" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(finalRaw))
  })

  it("keeps the standard chat title draggable and a long reply off any sheet", async () => {
    mocks.standardChat.mockResolvedValueOnce({ content: "Long answer. ".repeat(40), model: "openai/gpt-4o-mini" })
    const { container } = render(<ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} />)
    const input = screen.getByPlaceholderText("Ask anything...")
    fireEvent.change(input, { target: { value: "explain it" } })
    fireEvent.keyDown(input, { key: "Enter" })

    const reply = await screen.findByText(/^Long answer/)
    expect(reply.closest(".glass-sheet")).toBeNull()
    // Tauri only drags from the element under the pointer, so the text must not catch it.
    const title = within(container.querySelector<HTMLElement>("div[data-tauri-drag-region]")!).getByText("explain it")
    expect(title.className).toContain("pointer-events-none")
    expect(title.parentElement?.hasAttribute("data-tauri-drag-region")).toBe(true)
    expect(screen.getByTitle("Jump to latest").hasAttribute("inert")).toBe(true)
  })

  it("keeps raw HTML and javascript links inactive and guards long unbroken text in standard chat", async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    vi.mocked(openExternal).mockClear()

    let emitDelta: ((text: string) => void) | undefined
    let finishStream: ((res: { content: string; model: string }) => void) | undefined
    mocks.standardChat.mockImplementationOnce(
      (opts: { onDelta?: (text: string) => void }) =>
        new Promise((resolve) => {
          emitDelta = opts.onDelta
          finishStream = resolve
        }),
    )

    const longToken = `https://example.com/${"x".repeat(180)}`
    const unsafePayload = [
      `<script>window.__xss = 1</script>`,
      `<img src="x" onerror="window.__xss = 2" />`,
      `<a href="javascript:alert(1)">raw-a</a>`,
      `[bad js](javascript:alert(1)) and [bad data](data:text/html,<script>1</script>)`,
      longToken,
    ].join("\n\n")

    const { container } = render(
      <ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} />,
    )
    const input = screen.getByPlaceholderText("Ask anything...")
    fireEvent.change(input, { target: { value: "check safe rendering in standard mode" } })
    fireEvent.keyDown(input, { key: "Enter" })

    await waitFor(() => expect(typeof emitDelta).toBe("function"))
    act(() => {
      emitDelta?.(unsafePayload)
    })

    expect(container.querySelector("script")).toBeNull()
    expect(container.querySelector("img")).toBeNull()
    expect(container.querySelector("a")).toBeNull()
    expect(screen.queryByRole("button", { name: "bad js" })).toBeNull()
    expect(screen.queryByRole("button", { name: "bad data" })).toBeNull()
    expect(container.textContent).toContain(`<script>window.__xss = 1</script>`)
    expect(container.textContent).toContain("[bad js](javascript:alert(1))")

    await act(async () => {
      finishStream?.({ content: unsafePayload, model: "openai/gpt-4o-mini" })
    })
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull())

    expect(container.querySelector("script")).toBeNull()
    expect(container.querySelector("img")).toBeNull()
    expect(container.querySelector("a")).toBeNull()
    expect(screen.queryByRole("button", { name: "bad js" })).toBeNull()
    expect(screen.queryByRole("button", { name: "bad data" })).toBeNull()
    expect(vi.mocked(openExternal)).not.toHaveBeenCalled()

    // A bare URL is a link now; it still wraps inside the guarded markdown root.
    const longLink = screen.getByRole("button", { name: longToken })
    expect(longLink.className.split(" ")).toContain("wrap-anywhere")
    const markdownRoot = longLink.closest("p")!.parentElement!
    expect(markdownRoot.className.split(" ")).toEqual(
      expect.arrayContaining(["min-w-0", "max-w-full", "wrap-anywhere"]),
    )

    const assistantActions = screen.getByRole("button", { name: "Regenerate" }).parentElement!
    fireEvent.click(within(assistantActions).getByRole("button", { name: "Copy" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(unsafePayload))
  })
})

describe("ChatPanel schedule entry", () => {
  it("passes ordinary time mentions and ordinary questions through to the model without intercepting", async () => {
    render(<ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} />)
    const input = screen.getByPlaceholderText("Ask anything...") as HTMLTextAreaElement

    const scheduleCalls = () =>
      mocks.invoke.mock.calls.filter(([cmd]) => String(cmd).startsWith("chat_schedule_"))

    fireEvent.change(input, { target: { value: "내일 오전 9시에 발표할 자료 조사해줘" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(mocks.standardChat).toHaveBeenCalledTimes(1))
    await screen.findByText("Noted.")
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull())
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
    expect(scheduleCalls()).toEqual([])

    fireEvent.change(input, { target: { value: "How do I schedule a daily 9am cron job?" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(mocks.standardChat).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull())
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(scheduleCalls()).toEqual([])

    cleanup()
    localStorage.clear()
    // A turn that answers nothing now waits for a retry, so each prompt replies.
    const answer = async () => {
      emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Looked." } })
      return { stopReason: "end_turn" }
    }
    mocks.skcPrompt.mockImplementationOnce(answer).mockImplementationOnce(answer)

    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    const codingInput = screen.getByPlaceholderText(
      "Ask, edit files, run commands, or /skill…",
    ) as HTMLTextAreaElement
    await waitFor(() => expect(codingInput.disabled).toBe(false))

    sendCoding("Check why the build fails every 15 minutes")
    await waitFor(() => expect(mocks.skcPrompt).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull())

    sendCoding("Why does our cron run every 5 minutes?")
    await waitFor(() => expect(mocks.skcPrompt).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(scheduleCalls()).toEqual([])
  })

  it("does not intercept edits, messages with attachments, or replies to a pending SKC question", async () => {
    const conv = conversations.create()
    conversations.appendMessage(conv.id, { role: "user", content: "Original prompt" })
    conversations.appendMessage(conv.id, { role: "assistant", content: "Original answer" })

    const { container } = render(
      <ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} />,
    )
    const input = screen.getByPlaceholderText("Ask anything...") as HTMLTextAreaElement
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    fireEvent.change(input, {
      target: { value: "Schedule daily at 09:00 to summarize release notes" },
    })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(mocks.standardChat).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull())
    expect(screen.queryByRole("dialog")).toBeNull()

    const panel = container.firstElementChild as HTMLElement
    const note = new File(["release summary"], "notes.md", { type: "text/markdown" })
    const dataTransfer = {
      types: ["Files"],
      items: [{ kind: "file", getAsFile: () => note }],
      files: [note],
      dropEffect: "copy",
    }
    fireEvent.drop(panel, { dataTransfer })
    await waitFor(() => expect(screen.getByText("notes.md")).toBeTruthy())
    fireEvent.change(input, {
      target: { value: "Schedule daily at 09:00 to summarize release notes" },
    })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(mocks.standardChat).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull())
    expect(screen.queryByRole("dialog")).toBeNull()

    cleanup()
    localStorage.clear()
    const finishFirst = pendingPrompt()
    mocks.skcPrompt.mockResolvedValueOnce({ stopReason: "end_turn" })

    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    const codingInput = screen.getByPlaceholderText(
      "Ask, edit files, run commands, or /skill…",
    ) as HTMLTextAreaElement
    await waitFor(() => expect(codingInput.disabled).toBe(false))

    sendCoding("start task")
    await waitFor(() => expect(mocks.skcPrompt).toHaveBeenCalledTimes(1))
    emit({
      sessionUpdate: "tool_call",
      toolCallId: "tc-ask-sched",
      title: "ask",
      kind: "other",
      status: "pending",
      rawInput: { question: "What should happen next?" },
    })

    sendCoding("Schedule daily at 09:00 to summarize release notes")
    await waitFor(() => expect(mocks.skcCancel).toHaveBeenCalledWith("s-chat-1"))
    expect(screen.queryByRole("dialog")).toBeNull()
    await act(async () => finishFirst("cancelled"))
    await waitFor(() => expect(mocks.skcPrompt).toHaveBeenCalledTimes(2))
    expect(
      mocks.invoke.mock.calls.filter(([cmd]) => String(cmd).startsWith("chat_schedule_")),
    ).toEqual([])
  })

  it("exposes the compact Schedules toolbar button in both panels with registration disabled", async () => {
    render(<ChatPanel settings={{ ...baseSettings, chatMode: "standard" }} update={vi.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: UI_STRINGS.en["schedule.title"] }))
    const standardPopup = await screen.findByRole("dialog", {
      name: UI_STRINGS.en["schedule.title"],
    })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("chat_schedule_list"))
    expect(within(standardPopup).getByText(UI_STRINGS.en["schedule.unavailable"])).toBeTruthy()
    expect(await within(standardPopup).findByText(UI_STRINGS.en["schedule.empty"])).toBeTruthy()

    cleanup()
    mocks.invoke.mockClear()

    render(<ChatPanel settings={baseSettings} update={vi.fn()} />)
    fireEvent.click(screen.getByRole("button", { name: UI_STRINGS.en["schedule.title"] }))
    const codingPopup = await screen.findByRole("dialog", {
      name: UI_STRINGS.en["schedule.title"],
    })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("chat_schedule_list"))
    expect(within(codingPopup).getByText(UI_STRINGS.en["schedule.unavailable"])).toBeTruthy()
    expect(await within(codingPopup).findByText(UI_STRINGS.en["schedule.empty"])).toBeTruthy()
    expect(mocks.invoke).not.toHaveBeenCalledWith("chat_schedule_create", expect.anything())
    expect(mocks.invoke).not.toHaveBeenCalledWith("chat_schedule_resume", expect.anything())
  })
})
