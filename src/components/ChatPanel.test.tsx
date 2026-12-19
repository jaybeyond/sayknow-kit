/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { Settings } from "@/hooks/useSettings"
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
    fireEvent.click(screen.getByRole("button", { name: "Coding (SKC)" }))
    expect(update).toHaveBeenCalledWith({ chatMode: "coding" })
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
    fireEvent.click(screen.getByRole("button", { name: "Coding (SKC)" }))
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

    fireEvent.click(screen.getByRole("button", { name: "Coding" }))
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
    expect(screen.getByText("$ pnpm test")).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Allow once" }))
    await waitFor(() =>
      expect(mocks.skcRespondPermission).toHaveBeenCalledWith("perm-ui-1", {
        outcome: "selected",
        optionId: "allow_once",
      }),
    )
    expect(screen.queryByRole("alertdialog")).toBeNull()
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
})
