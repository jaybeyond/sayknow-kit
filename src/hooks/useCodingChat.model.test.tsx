/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  onSessionUpdate: null as ((event: unknown) => void) | null,
  onPermissionRequest: null as ((event: unknown) => void) | null,
  onDisconnected: null as (() => void) | null,
  sessionNew: vi.fn(),
  sessionResume: vi.fn(),
  sessionClose: vi.fn(),
  sessionSetConfig: vi.fn(),
  prompt: vi.fn(),
  cancel: vi.fn(),
  notifyStored: vi.fn(),
  skcStatus: { installed: true, path: "/bin/skc", version: "0.9.9", defaultCwd: "/work/repo" },
}))

vi.mock("@/hooks/useSkcStatus", () => ({
  useSkcStatus: () => ({ status: mocks.skcStatus, loading: false, refresh: vi.fn() }),
}))

vi.mock("@/lib/skc", () => ({
  backgroundSkcSessions: new Set<string>(),
  listenSkcAuthChanged: vi.fn(async () => () => {}),
  listenSkcEvents: vi.fn(async (handlers: {
    onSessionUpdate?: (e: unknown) => void
    onPermissionRequest?: (e: unknown) => void
    onDisconnected?: () => void
  }) => {
    mocks.onSessionUpdate = handlers.onSessionUpdate ?? null
    mocks.onPermissionRequest = handlers.onPermissionRequest ?? null
    mocks.onDisconnected = handlers.onDisconnected ?? null
    return () => { mocks.onSessionUpdate = null }
  }),
  pickFolder: vi.fn(),
  skcCancel: mocks.cancel,
  skcPrompt: mocks.prompt,
  skcRespondPermission: vi.fn(),
  skcSessionClose: mocks.sessionClose,
  skcSessionNew: mocks.sessionNew,
  skcSessionResume: mocks.sessionResume,
  skcSessionSetConfig: mocks.sessionSetConfig,
}))

vi.mock("@/lib/chat-delivery", async (original) => ({
  ...(await original<typeof import("@/lib/chat-delivery")>()),
  notifyStored: mocks.notifyStored,
}))

import type { Settings } from "@/hooks/useSettings"
import { translate } from "@/i18n"
import { codingConversations } from "@/lib/chat-history"
import { readCodingModel } from "@/lib/scheduled-research"
import { EMPTY_TURN_GRACE_MS, RETRY_NOTICE_MS, useCodingChat } from "./useCodingChat"

const settings = {
  uiLocale: "en",
  chatCwd: "/work/repo",
  chatRecentCwds: [],
  chatAutoApprove: false,
} as unknown as Settings

beforeEach(() => {
  localStorage.clear()
  mocks.onSessionUpdate = null
  mocks.sessionNew.mockReset()
  mocks.sessionResume.mockReset()
  mocks.sessionClose.mockReset()
  mocks.sessionSetConfig.mockReset()
  mocks.prompt.mockReset()
  mocks.cancel.mockReset()
  mocks.notifyStored.mockReset()
})

describe("useCodingChat model snapshot", () => {
  it("records ACP-confirmed model on bootstrap, config_option_update, and set_config, and preserves it on failure or disconnect", async () => {
    mocks.sessionNew.mockResolvedValue({
      sessionId: "sess-1",
      configOptions: [{ id: "model", name: "Model", currentValue: "anthropic/claude-sonnet-4", options: [] }],
    })

    const { result, unmount } = renderHook(() => useCodingChat({ settings, updateSettings: vi.fn() }))

    await waitFor(() => {
      expect(readCodingModel()).toBe("anthropic/claude-sonnet-4")
    })

    // config_option_update updates the snapshot.
    act(() => {
      mocks.onSessionUpdate?.({
        sessionId: "sess-1",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [{ id: "model", name: "Model", currentValue: "zai/glm-4.5", options: [] }],
        },
      })
    })
    await waitFor(() => {
      expect(readCodingModel()).toBe("zai/glm-4.5")
    })

    // set_config success updates the snapshot.
    mocks.sessionSetConfig.mockResolvedValueOnce({
      configOptions: [{ id: "model", name: "Model", currentValue: "openai-codex/gpt-5", options: [] }],
    })
    await act(async () => {
      await result.current.setConfigOption("model", "openai-codex/gpt-5")
    })
    await waitFor(() => {
      expect(readCodingModel()).toBe("openai-codex/gpt-5")
    })

    // set_config failure leaves the snapshot intact.
    mocks.sessionSetConfig.mockRejectedValueOnce(new Error("rejected"))
    await act(async () => {
      await result.current.setConfigOption("model", "anthropic/other")
    })
    expect(readCodingModel()).toBe("openai-codex/gpt-5")

    // Empty configOptions / disconnect does not clear the snapshot.
    act(() => {
      mocks.onSessionUpdate?.({
        sessionId: "sess-1",
        update: { sessionUpdate: "config_option_update", configOptions: [] },
      })
    })
    expect(readCodingModel()).toBe("openai-codex/gpt-5")

    unmount()
    expect(readCodingModel()).toBe("openai-codex/gpt-5")
  })
})

describe("useCodingChat send while the session is still busy", () => {
  const busy = () => Promise.reject(new Error("Session sess-1 already has an active prompt"))
  const emit = (update: unknown) => act(() => { mocks.onSessionUpdate?.({ sessionId: "sess-1", update }) })
  const chunk = (text: string) => emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
  const idle = () => emit({ sessionUpdate: "session_info_update", _meta: { skcPhase: "idle", skcRunning: false, running: false } })
  const shape = (messages: { role: string; content: string }[]) => messages.map((m) => [m.role, m.content])

  async function ready() {
    mocks.sessionNew.mockResolvedValue({ sessionId: "sess-1", configOptions: [] })
    const hook = renderHook(() => useCodingChat({ settings, updateSettings: vi.fn() }))
    await waitFor(() => expect(mocks.sessionNew).toHaveBeenCalled())
    await waitFor(() => expect(mocks.onSessionUpdate).not.toBeNull())
    return hook
  }

  it("files the earlier prompt's answer first, then sends the message", async () => {
    const { result } = await ready()
    mocks.prompt.mockImplementationOnce(busy).mockImplementationOnce(async () => {
      mocks.onSessionUpdate?.({ sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "second" } } })
      return { stopReason: "end_turn" }
    })
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("hello") })
    await waitFor(() => expect(mocks.prompt).toHaveBeenCalledTimes(1))
    chunk("earlier")
    idle()
    await act(async () => { await sent })

    expect(mocks.prompt).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(mocks.prompt.mock.calls[1][1])).toContain("hello")
    expect(shape(result.current.messages)).toEqual([["assistant", "earlier"], ["user", "hello"], ["assistant", "second"]])
    expect(result.current.error).toBeNull()
  })

  it("hands the message back unsent when Stop ends the wait", async () => {
    const { result } = await ready()
    mocks.prompt.mockImplementationOnce(busy)
    mocks.cancel.mockResolvedValue(undefined)
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("hello") })
    await waitFor(() => expect(mocks.prompt).toHaveBeenCalledTimes(1))
    chunk("earlier")
    act(() => result.current.stop())
    await act(async () => { await expect(sent).resolves.toBe("unsent") })

    expect(mocks.prompt).toHaveBeenCalledTimes(1)
    expect(shape(result.current.messages)).toEqual([["assistant", "earlier"]])
    expect(result.current.error).toBe(translate("en", "chat.unsent"))
  })
})

describe("useCodingChat when skc retries a failed model call", () => {
  const update = (u: unknown) => mocks.onSessionUpdate?.({ sessionId: "sess-1", update: u })
  const retrying = () =>
    update({ sessionUpdate: "session_info_update", _meta: { skcPhase: "retrying", skcRetryErrorMessage: "websocket closed (1006)", running: true, skcRunning: true } })
  const idle = () => update({ sessionUpdate: "session_info_update", _meta: { skcPhase: "idle", skcRunning: false, running: false } })

  async function ready() {
    mocks.sessionNew.mockResolvedValue({ sessionId: "sess-1", configOptions: [] })
    const hook = renderHook(() => useCodingChat({ settings, updateSettings: vi.fn() }))
    await waitFor(() => expect(mocks.sessionNew).toHaveBeenCalled())
    await waitFor(() => expect(mocks.onSessionUpdate).not.toBeNull())
    return hook
  }

  it("keeps the turn open past the early prompt answer and saves the retry's reply", async () => {
    const { result } = await ready()
    // The failed attempt: retry announced, its empty end of turn, then the prompt answers.
    mocks.prompt.mockImplementationOnce(async () => {
      retrying()
      idle()
      return { stopReason: "end_turn" }
    })
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("hello") })
    await waitFor(() => expect(mocks.prompt).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(result.current.sending).toBe(true)

    act(() => {
      update({ sessionUpdate: "session_info_update", _meta: { skcPhase: "working", running: true, skcRunning: true } })
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "retried answer" } })
      idle()
    })
    await act(async () => { await sent })

    expect(result.current.messages.map((m) => [m.role, m.content])).toEqual([["user", "hello"], ["assistant", "retried answer"]])
    expect(result.current.sending).toBe(false)
    expect(result.current.error).toBeNull()
  })

  it("reports the retried error when the retry also ends with nothing", async () => {
    const { result } = await ready()
    mocks.prompt.mockImplementationOnce(async () => {
      retrying()
      idle()
      return { stopReason: "end_turn" }
    })
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("hello") })
    await waitFor(() => expect(mocks.prompt).toHaveBeenCalledTimes(1))
    act(() => {
      update({ sessionUpdate: "session_info_update", _meta: { skcPhase: "retry_failed", running: true, skcRunning: true } })
      idle()
    })
    await act(async () => { await sent })

    expect(result.current.messages.map((m) => m.role)).toEqual(["user"])
    expect(result.current.error).toBe("websocket closed (1006)")
  })
  it("waits for a retry announced after the empty prompt answer and saves its reply", async () => {
    const { result } = await ready()
    // The failed attempt's prompt answers first; skc says it is retrying only afterwards.
    mocks.prompt.mockImplementationOnce(async () => ({ stopReason: "end_turn" }))
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("hello") })
    await waitFor(() => expect(mocks.prompt).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(result.current.sending).toBe(true)

    act(() => {
      retrying()
      update({ sessionUpdate: "session_info_update", _meta: { skcPhase: "responding", running: true, skcRunning: true } })
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "retried answer" } })
      idle()
    })
    await act(async () => { await sent })

    expect(result.current.messages.map((m) => [m.role, m.content])).toEqual([["user", "hello"], ["assistant", "retried answer"]])
    expect(result.current.error).toBeNull()
  })

  it("keeps waiting past the grace while skc says it is still working, and saves the late reply", async () => {
    const { result } = await ready()
    // The failed attempt ends and answers the prompt; the retry starts without a "retrying" notice.
    mocks.prompt.mockImplementationOnce(async () => {
      idle()
      return { stopReason: "end_turn" }
    })
    vi.useFakeTimers()
    let sent!: Promise<unknown>
    try {
      act(() => { sent = result.current.send("hello") })
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      act(() => { update({ sessionUpdate: "session_info_update", _meta: { skcPhase: "working", running: true, skcRunning: true } }) })
      // A slow model thinks well past the grace before its first word.
      await act(async () => { await vi.advanceTimersByTimeAsync(EMPTY_TURN_GRACE_MS * 3) })
      expect(result.current.sending).toBe(true)
      expect(result.current.error).toBeNull()
      act(() => {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late answer" } })
        idle()
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_NOTICE_MS) })
      await act(async () => { await sent })
    } finally {
      vi.useRealTimers()
    }
    expect(result.current.messages.map((m) => [m.role, m.content])).toEqual([["user", "hello"], ["assistant", "late answer"]])
    expect(result.current.error).toBeNull()
  })

  it("does not let the failed attempt's late idle end the wait for its retry", async () => {
    const { result } = await ready()
    // The prompt's answer outruns the failed attempt's own events (they travel on another channel).
    mocks.prompt.mockResolvedValueOnce({ stopReason: "end_turn" })
    vi.useFakeTimers()
    let sent!: Promise<unknown>
    try {
      act(() => { sent = result.current.send("hello") })
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      act(() => {
        idle()
        update({ sessionUpdate: "session_info_update", _meta: { skcPhase: "retrying", skcRetryErrorMessage: "websocket closed (1006)", running: true, skcRunning: true } })
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(EMPTY_TURN_GRACE_MS * 2) })
      expect(result.current.sending).toBe(true)
      expect(result.current.error).toBeNull()
      act(() => {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "retried answer" } })
        idle()
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_NOTICE_MS) })
      await act(async () => { await sent })
    } finally {
      vi.useRealTimers()
    }
    expect(result.current.messages.map((m) => [m.role, m.content])).toEqual([["user", "hello"], ["assistant", "retried answer"]])
    expect(result.current.error).toBeNull()
  })

  it("keeps collecting when a model call fails mid-answer and is retried", async () => {
    const { result } = await ready()
    let answer!: () => void
    mocks.prompt.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve({ stopReason: "end_turn" }) }))
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("hello") })
    await waitFor(() => expect(mocks.prompt).toHaveBeenCalledTimes(1))
    const text = (t: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } })
    await act(async () => { text("first half"); idle(); answer() })
    // Announced after the turn ended, with the failed attempt's own idle trailing behind it.
    await act(async () => { retrying(); idle() })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, RETRY_NOTICE_MS + 50)) })
    expect(result.current.sending).toBe(true)
    await act(async () => { text(", second half"); idle(); await sent })
    expect(result.current.messages.map((m) => m.content)).toEqual(["hello", "first half, second half"])
    expect(result.current.sending).toBe(false)
  })

  it.each([
    ["while a retry is announced", true],
    ["before anything came back", false],
  ])("ends at once on Stop %s", async (_, announced) => {
    const { result } = await ready()
    let answer!: () => void
    mocks.cancel.mockResolvedValue(undefined)
    mocks.prompt.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve({ stopReason: "cancelled" }) }))
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("hello") })
    await waitFor(() => expect(mocks.prompt).toHaveBeenCalledTimes(1))
    await act(async () => {
      update({ sessionUpdate: "session_info_update", _meta: { skcPhase: "working", skcRunning: true, running: true } })
      if (announced) retrying()
    })
    // The cancel is only a notice: the prompt answers after it.
    await act(async () => { result.current.stop() })
    const started = performance.now()
    await act(async () => { answer(); await sent })
    expect(performance.now() - started).toBeLessThan(EMPTY_TURN_GRACE_MS / 2)
    expect(result.current.sending).toBe(false)
    expect(result.current.error).toBeNull()
  })

  it("keeps collecting when a retry starts mid-answer without being announced", async () => {
    const { result } = await ready()
    let answer!: () => void
    mocks.prompt.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve({ stopReason: "end_turn" }) }))
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("hello") })
    await waitFor(() => expect(mocks.prompt).toHaveBeenCalledTimes(1))
    const text = (t: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } })
    await act(async () => { text("first half"); answer() })
    await act(async () => {
      update({ sessionUpdate: "session_info_update", _meta: { skcPhase: "working", skcRunning: true, running: true } })
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, RETRY_NOTICE_MS + 50)) })
    expect(result.current.sending).toBe(true)
    await act(async () => { text(", second half"); idle(); await sent })
    expect(result.current.messages.map((m) => m.content)).toEqual(["hello", "first half, second half"])
  })

  it("hands back a second message sent while the session was still opening", async () => {
    let open!: () => void
    mocks.sessionNew.mockImplementation(() => new Promise((resolve) => { open = () => resolve({ sessionId: "sess-1", configOptions: [] }) }))
    const { result } = renderHook(() => useCodingChat({ settings, updateSettings: vi.fn() }))
    await waitFor(() => expect(mocks.sessionNew).toHaveBeenCalled())
    mocks.prompt.mockImplementation(() => new Promise(() => {}))
    let second: unknown
    await act(async () => {
      void result.current.send("one")
      const pending = result.current.send("two")
      open()
      second = await pending
    })
    expect(second).toBe("unsent")
    expect(result.current.messages.map((m) => m.content)).toEqual(["one"])
  })

  it("ends when skc gives up on a retry without another idle", async () => {
    const { result } = await ready()
    mocks.prompt.mockImplementationOnce(async () => {
      retrying()
      idle()
      return { stopReason: "end_turn" }
    })
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("hello") })
    await waitFor(() => expect(mocks.prompt).toHaveBeenCalledTimes(1))
    await act(async () => {
      update({ sessionUpdate: "session_info_update", _meta: { skcPhase: "retry_failed" } })
      await sent
    })
    expect(result.current.error).toBe("websocket closed (1006)")
    expect(result.current.sending).toBe(false)
  })

  it("says no reply came back instead of ending silently", async () => {
    const { result } = await ready()
    mocks.prompt.mockImplementationOnce(async () => ({ stopReason: "end_turn" }))
    vi.useFakeTimers()
    let sent!: Promise<unknown>
    try {
      act(() => { sent = result.current.send("hello") })
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(mocks.prompt).toHaveBeenCalledTimes(1)
      expect(result.current.sending).toBe(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(EMPTY_TURN_GRACE_MS) })
      await act(async () => { await sent })
    } finally {
      vi.useRealTimers()
    }

    expect(result.current.messages.map((m) => m.role)).toEqual(["user"])
    expect(result.current.sending).toBe(false)
    expect(result.current.error).toBe(translate("en", "chat.noReply"))
  })
})

describe("useCodingChat schedule line", () => {
  it("asks as soon as the line has streamed in, before the turn ends, and only once", async () => {
    mocks.sessionNew.mockResolvedValue({ sessionId: "sess-1", configOptions: [] })
    const onSchedule = vi.fn()
    const { result } = renderHook(() => useCodingChat({ settings, updateSettings: vi.fn(), scheduling: true, onSchedule }))
    await waitFor(() => expect(mocks.onSessionUpdate).not.toBeNull())
    let finish!: () => void
    mocks.prompt.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ stopReason: "end_turn" }) }))
    const chunk = (text: string) =>
      act(() => { mocks.onSessionUpdate?.({ sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } }) })
    const line = '<sayknow-schedule>{"prompt":"CI","recurrence":{"kind":"once"},"at":"2030-01-01T09:00"}</sayknow-schedule>'

    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("tomorrow check CI") })
    await waitFor(() => expect(mocks.prompt).toHaveBeenCalledTimes(1))
    chunk("Requested.\n")
    chunk(line.slice(0, 25))
    expect(onSchedule).not.toHaveBeenCalled()
    chunk(line.slice(25))
    expect(onSchedule).toHaveBeenCalledTimes(1)
    expect(onSchedule.mock.calls[0][1]).toMatchObject({ prompt: "CI" })
    expect(result.current.sending).toBe(true)

    await act(async () => { finish(); await sent })
    expect(onSchedule).toHaveBeenCalledTimes(1)
    expect(result.current.messages.at(-1)?.content).toBe("Requested.")
  })
})

describe("useCodingChat switching projects while an agent works", () => {
  const emit = (sessionId: string, update: unknown) => act(() => { mocks.onSessionUpdate?.({ sessionId, update }) })
  const chunk = (sessionId: string, text: string) =>
    emit(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
  const permission = (sessionId: string) => ({
    requestId: `perm-${sessionId}`,
    sessionId,
    toolCall: { toolCallId: "t1", title: "bash" },
    options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
  })
  const contents = (id: string) => codingConversations.get(id)?.messages.map((m) => m.content)

  /** Project A ("/work/repo", session "A") is at work and project B ("/work/b", session "B") is on screen. */
  async function workingInA(options: Parameters<typeof useCodingChat>[0] = { settings, updateSettings: vi.fn() }) {
    const finish: Record<string, () => void> = {}
    mocks.sessionNew.mockImplementation(async (cwd: string) => ({
      sessionId: cwd === "/work/b" ? "B" : "A",
      configOptions: [{ id: "model", name: "Model", currentValue: cwd === "/work/b" ? "m/b" : "m/a", options: [] }],
    }))
    mocks.cancel.mockResolvedValue(undefined)
    mocks.sessionClose.mockResolvedValue(undefined)
    mocks.prompt.mockImplementation((sid: string) => new Promise((resolve) => {
      finish[sid] = () => resolve({ stopReason: "end_turn" })
    }))
    const { result } = renderHook(() => useCodingChat(options))
    await waitFor(() => expect(result.current.sessionId).toBe("A"))
    act(() => { void result.current.send("build A") })
    await waitFor(() => expect(result.current.sending).toBe(true))
    chunk("A", "one ")
    const a = result.current.current!.id
    await act(async () => { await result.current.selectWorkspace("/work/b") })
    expect(result.current.cwd).toBe("/work/b")
    return { result, finish, a, b: result.current.current!.id }
  }

  it("keeps it running, shows its live reply on return, and never cancels or resumes it", async () => {
    const { result, finish, a, b } = await workingInA()
    expect(mocks.cancel).not.toHaveBeenCalled()
    expect(result.current.sending).toBe(false)
    expect(result.current.streamingText).toBe("")
    expect(result.current.activity).toEqual({ [a]: "running" })
    expect(result.current.workspaceActivity).toEqual({ "/work/repo": "running" })
    expect(result.current.recentCwds).toContain("/work/repo")

    // Both work at once and their replies stay apart.
    act(() => { void result.current.send("build B") })
    await waitFor(() => expect(result.current.sending).toBe(true))
    chunk("A", "two")
    chunk("B", "bee")
    expect(result.current.streamingText).toBe("bee")

    await act(async () => { await result.current.selectWorkspace("/work/repo") })
    expect(result.current.current?.id).toBe(a)
    expect(result.current.streamingText).toBe("one two")
    expect(result.current.modelOption?.currentValue).toBe("m/a")
    expect(mocks.sessionResume).not.toHaveBeenCalled()

    await act(async () => { finish.B() })
    expect(result.current.sending).toBe(true)
    await waitFor(() => expect(result.current.activity).toEqual({ [a]: "running", [b]: "done" }))
    await act(async () => { finish.A() })
    await waitFor(() => expect(result.current.sending).toBe(false))
    expect(contents(a)).toEqual(["build A", "one two"])
    expect(contents(b)).toEqual(["build B", "bee"])
    expect(mocks.notifyStored.mock.calls.map((call) => call[1])).toEqual([b, a])
    expect(mocks.cancel).not.toHaveBeenCalled()
  })

  it("stops only the conversation on screen", async () => {
    const { result, a } = await workingInA()
    act(() => { void result.current.send("build B") })
    await waitFor(() => expect(result.current.sending).toBe(true))
    act(() => result.current.stop())
    expect(mocks.cancel.mock.calls).toEqual([["B"]])
    expect(result.current.activity[a]).toBe("running")
  })

  it("marks a background approval request and shows its card only in its own conversation", async () => {
    const { result, a } = await workingInA()
    act(() => mocks.onPermissionRequest?.(permission("A")))
    expect(result.current.pendingPermissions).toEqual([])
    expect(result.current.activity[a]).toBe("waiting")
    expect(result.current.awaitingApproval).toBe(true)
    await act(async () => { result.current.switchTo(a) })
    expect(result.current.pendingPermissions.map((p) => p.requestId)).toEqual(["perm-A"])
  })

  it("never shows another conversation's approval while this one has no session yet", async () => {
    const { result } = await workingInA()
    mocks.sessionNew.mockImplementation(() => new Promise(() => {}))
    act(() => result.current.newConversation())
    act(() => mocks.onPermissionRequest?.(permission("A")))
    expect(result.current.sessionId).toBeNull()
    expect(result.current.pendingPermissions).toEqual([])
  })

  it("saves what a background turn had written when the bridge drops", async () => {
    const { result, a } = await workingInA()
    await act(async () => { mocks.onDisconnected?.() })
    // The partial reply is saved rather than lost with the bridge.
    expect(contents(a)).toEqual(["build A", "one"])
    // Half an answer is not a new reply, and its conversation says why.
    expect(mocks.notifyStored).not.toHaveBeenCalled()
    expect(result.current.activity[a]).toBe("failed")
    expect(result.current.busy).toBe(false)
    mocks.sessionResume.mockResolvedValue({ configOptions: [] })
    await act(async () => { result.current.switchTo(a) })
    expect(result.current.error).toBe("The answer was cut off. Send a message to continue.")
  })

  const phase = (skcPhase: string, running: boolean, meta = {}) =>
    emit("A", { sessionUpdate: "session_info_update", _meta: { skcPhase, running, skcRunning: running, ...meta } })

  it.each([
    ["with skc's reason", "websocket closed (1006)", "websocket closed (1006)", []],
    ["without a reason", "", "The answer was cut off. Send a message to continue.", []],
    ["with a compaction that leads nowhere", "too long", "too long", ["compacting", "responding"]],
  ])("reports a background turn whose retry skc gave up after part of the answer, %s", async (_, reason, shown, after) => {
    const { result, finish, a, b } = await workingInA()
    const other = codingConversations.create({ cwd: "/work/repo", sessionId: "C" })
    codingConversations.setCurrent(b)
    await act(async () => {
      phase("retrying", true, { skcRetryErrorMessage: reason })
      finish.A()
    })
    // The idle that follows does not turn the failure into an answer.
    await act(async () => {
      phase("retry_failed", true)
      for (const name of after) phase(name, true)
      phase("idle", false)
    })
    await waitFor(() => expect(result.current.activity[a]).toBe("failed"))
    expect(contents(a)).toEqual(["build A", "one"])
    expect(mocks.notifyStored).not.toHaveBeenCalled()
    // The project shows its most pressing conversation, not its latest.
    mocks.sessionResume.mockResolvedValue({ configOptions: [] })
    await act(async () => { result.current.switchTo(other.id) })
    await waitFor(() => expect(result.current.sessionId).toBe("C"))
    act(() => mocks.onPermissionRequest?.(permission("C")))
    expect(result.current.activity).toEqual({ [a]: "failed", [other.id]: "waiting" })
    expect(result.current.workspaceActivity).toEqual({ "/work/repo": "waiting" })
    await act(async () => { result.current.switchTo(a) })
    expect(result.current.error).toBe(shown)
  })

  it("does not blame a retry that worked when the bridge drops later", async () => {
    const { result, finish, a } = await workingInA()
    await act(async () => {
      phase("retrying", true, { skcRetryErrorMessage: "websocket closed (1006)" })
      finish.A()
    })
    await act(async () => {
      phase("working", true)
      chunk("A", "two")
      mocks.onDisconnected?.()
    })
    expect(contents(a)).toEqual(["build A", "one two"])
    mocks.sessionResume.mockResolvedValue({ configOptions: [] })
    await act(async () => { result.current.switchTo(a) })
    expect(result.current.error).toBe("The answer was cut off. Send a message to continue.")
  })

  it.each([
    ["when the bridge drops", () => mocks.onDisconnected?.()],
    ["when it ends", (report: (phase: string, running: boolean) => void) => report("idle", false)],
  ])("does not blame the first failure for a retry that had said nothing yet %s", async (_, end) => {
    const { result, finish, a, b } = await workingInA()
    const report = (skcPhase: string, running: boolean, meta = {}) =>
      emit("B", { sessionUpdate: "session_info_update", _meta: { skcPhase, running, skcRunning: running, ...meta } })
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("build B") })
    await waitFor(() => expect(finish.B).toBeTruthy())
    await act(async () => {
      report("retrying", true, { skcRetryErrorMessage: "websocket closed (1006)" })
      finish.B()
    })
    await act(async () => { report("working", true) })
    await act(async () => { result.current.switchTo(a) })
    await act(async () => { end(report); await sent })
    expect(result.current.activity[b]).toBe("failed")
    mocks.sessionResume.mockResolvedValue({ configOptions: [] })
    await act(async () => { result.current.switchTo(b) })
    expect(result.current.error).toBe("No reply came back. Please send it again.")
  })

  it("announces a new reply when skc starts over after giving up a retry", async () => {
    const { result, finish, a } = await workingInA()
    await act(async () => {
      phase("retrying", true, { skcRetryErrorMessage: "websocket closed (1006)" })
      finish.A()
    })
    await act(async () => {
      phase("retry_failed", true)
      phase("working", true)
      chunk("A", "two")
      phase("idle", false)
    })
    await waitFor(() => expect(result.current.activity[a]).toBe("done"))
    expect(contents(a)).toEqual(["build A", "one two"])
    expect(mocks.notifyStored).toHaveBeenCalledTimes(1)
  })

  it.each([["before any output", ""], ["partway", "bee"]])(
    "does not announce a new reply for a turn stopped %s and then left",
    async (_, text) => {
      const { result, finish, a, b } = await workingInA()
      let sent!: Promise<unknown>
      act(() => { sent = result.current.send("build B") })
      await waitFor(() => expect(finish.B).toBeTruthy())
      if (text) chunk("B", text)
      act(() => result.current.stop())
      await act(async () => { result.current.switchTo(a) })
      await act(async () => { finish.B(); await sent })
      expect(result.current.activity).toEqual({ [a]: "running" })
      expect(mocks.notifyStored).not.toHaveBeenCalled()
      expect(contents(b)).toEqual(text ? ["build B", text] : ["build B"])
    },
  )

  it("reports a background turn that ended with nothing when the user returns", async () => {
    const { result, a, b } = await workingInA()
    mocks.prompt.mockImplementationOnce(() => Promise.reject(new Error("model exploded")))
    await act(async () => { result.current.switchTo(b) })
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("build B") })
    act(() => result.current.switchTo(a))
    await act(async () => { await sent })
    expect(result.current.error).toBeNull()
    expect(result.current.activity[b]).toBe("failed")
    mocks.sessionResume.mockResolvedValue({ configOptions: [] })
    await act(async () => { result.current.switchTo(b) })
    expect(result.current.error).toBe("model exploded")
  })

  it("saves part of an answer whose prompt fails, as a failure", async () => {
    const { result, a, b } = await workingInA()
    let fail!: () => void
    mocks.prompt.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("model exploded")) }))
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("build B") })
    await waitFor(() => expect(fail).toBeTruthy())
    chunk("B", "half")
    await act(async () => { result.current.switchTo(a) })
    await act(async () => { fail(); await sent })
    expect(contents(b)).toEqual(["build B", "half"])
    expect(result.current.activity[b]).toBe("failed")
    expect(mocks.notifyStored).not.toHaveBeenCalled()
    await act(async () => { result.current.switchTo(b) })
    expect(result.current.error).toBe("model exploded")
  })

  it.each([
    ["whose prompt then fails", () => {}],
    ["whose bridge then drops", () => mocks.onDisconnected?.()],
  ])("shows no error for a stopped turn %s", async (_, drop) => {
    const { result, a, b } = await workingInA()
    let fail!: () => void
    mocks.prompt.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("cancelled")) }))
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("build B") })
    await waitFor(() => expect(fail).toBeTruthy())
    chunk("B", "half")
    act(() => result.current.stop())
    await act(async () => { result.current.switchTo(a) })
    await act(async () => { drop(); fail(); await sent })
    expect(contents(b)).toEqual(["build B", "half"])
    expect(result.current.activity[b]).toBeUndefined()
    expect(mocks.notifyStored).not.toHaveBeenCalled()
    mocks.sessionResume.mockResolvedValue({ configOptions: [] })
    await act(async () => { result.current.switchTo(b) })
    expect(result.current.error).toBeNull()
  })

  it.each([
    ["is quiet about a turn the user ended by answering its question", "cancelled", undefined, null],
    ["still reports it when the bridge drops first", "lost", "failed", "The answer was cut off. Send a message to continue."],
    ["still reports it when its prompt fails", "rejected", "failed", "model exploded"],
  ])("%s", async (_, end, mark, error) => {
    const { result, a, b } = await workingInA()
    let prompt!: { resolve: (v: unknown) => void; reject: (e: Error) => void }
    mocks.prompt.mockImplementationOnce(() => new Promise((resolve, reject) => { prompt = { resolve, reject } }))
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("build B") })
    await waitFor(() => expect(prompt).toBeTruthy())
    emit("B", {
      sessionUpdate: "tool_call",
      toolCallId: "q1",
      title: "ask",
      kind: "other",
      status: "in_progress",
      rawInput: { questions: [{ id: "color", question: "Which color?", options: [{ label: "Red" }] }] },
    })
    expect(result.current.question).not.toBeNull()
    let ended!: Promise<boolean>
    act(() => { ended = result.current.endQuestion() })
    expect(mocks.cancel.mock.calls).toEqual([["B"]])
    await act(async () => { result.current.switchTo(a) })
    await act(async () => {
      if (end === "lost") mocks.onDisconnected?.()
      else if (end === "rejected") prompt.reject(new Error("model exploded"))
      else prompt.resolve({ stopReason: "cancelled" })
      await sent
      await ended
    })
    expect(result.current.activity[b]).toBe(mark)
    expect(codingConversations.get(b)?.messages).toHaveLength(2)
    expect(mocks.notifyStored.mock.calls.filter((call) => call[1] === b)).toEqual([])
    mocks.sessionResume.mockResolvedValue({ configOptions: [] })
    await act(async () => { result.current.switchTo(b) })
    expect(result.current.error).toBe(error)
  })

  it("asks about a background schedule once its conversation is back on screen", async () => {
    const onSchedule = vi.fn()
    const { result, a } = await workingInA({ settings, updateSettings: vi.fn(), scheduling: true, onSchedule })
    chunk("A", '\n<sayknow-schedule>{"prompt":"x"}</sayknow-schedule>')
    expect(onSchedule).not.toHaveBeenCalled()
    await act(async () => { result.current.switchTo(a) })
    expect(onSchedule).toHaveBeenCalledTimes(1)
    expect(onSchedule.mock.calls[0][0]).toBe(a)
  })

  it("marks a background question as waiting until it is answered", async () => {
    const { result, a } = await workingInA()
    const ask = { toolCallId: "q1", title: "ask", kind: "other", rawInput: { questions: [{ id: "color", question: "Which color?", options: [{ label: "Red" }] }] } }
    emit("A", { sessionUpdate: "tool_call", status: "in_progress", ...ask })
    expect(result.current.question).toBeNull()
    expect(result.current.activity[a]).toBe("waiting")
    expect(result.current.workspaceActivity).toEqual({ "/work/repo": "waiting" })
    emit("A", { sessionUpdate: "tool_call_update", status: "completed", toolCallId: "q1" })
    expect(result.current.activity[a]).toBe("running")
  })

  it("marks a message whose session never opened, and leaves the error on screen alone", async () => {
    const { result, b } = await workingInA()
    let refuse!: (e: Error) => void
    mocks.sessionNew.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject }))
    act(() => result.current.newConversation())
    const c = result.current.current!.id
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("ask C") })
    await act(async () => { result.current.switchTo(b) })
    let outcome: unknown
    await act(async () => { refuse(new Error("no session")); outcome = await sent })
    expect(outcome).toBe("unsent")
    expect(result.current.error).toBeNull()
    expect(result.current.activity[c]).toBe("failed")
    await act(async () => { result.current.switchTo(c) })
    expect(result.current.error).toBe("Your message wasn’t sent. It’s back in the input box.")
  })

  it("keeps the error on screen when a message sent elsewhere gets its session", async () => {
    const { result, b } = await workingInA()
    let open!: () => void
    mocks.sessionNew.mockImplementationOnce(() => new Promise((resolve) => { open = () => resolve({ sessionId: "C", configOptions: [] }) }))
    act(() => result.current.newConversation())
    let sent!: Promise<unknown>
    act(() => { sent = result.current.send("ask C") })
    await act(async () => { result.current.switchTo(b) })
    act(() => result.current.setError("shown here"))
    await act(async () => { open() })
    await waitFor(() => expect(mocks.prompt.mock.calls.at(-1)?.[0]).toBe("C"))
    expect(result.current.error).toBe("shown here")
    void sent
  })

  it("forgets the approval a deleted conversation waited for without a turn", async () => {
    const { result, b } = await workingInA()
    act(() => mocks.onPermissionRequest?.(permission("B")))
    expect(result.current.awaitingApproval).toBe(true)
    await act(async () => { await result.current.deleteConversation(b) })
    expect(result.current.awaitingApproval).toBe(false)
  })

  it("deletes a working conversation by cancelling it alone", async () => {
    const { result, a, b } = await workingInA()
    await act(async () => { await result.current.deleteConversation(a) })
    expect(mocks.cancel.mock.calls).toEqual([["A"]])
    expect(result.current.busy).toBe(false)
    expect(result.current.current?.id).toBe(b)
    expect(codingConversations.get(a)).toBeNull()
  })
})
