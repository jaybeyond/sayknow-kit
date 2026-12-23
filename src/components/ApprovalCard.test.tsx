// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { PermissionApprovalCard, ToolCallList } from "@/components/ChatAgentBlocks"
import { applyToolUpdate } from "@/hooks/useCodingChat"
import type { AcpPermissionRequestEvent } from "@/lib/skc"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const t = (key: string) =>
  ({
    "approval.allow": "Allow",
    "approval.deny": "Deny",
    "approval.hold": "Hold to allow",
    "approval.holdAria": "Allow. Press and hold to confirm",
    "approval.destructive": "Destructive",
    "approval.asksEveryTime": "Asks every time",
    "approval.dontAsk": "Don't ask again for {tool}",
    "approval.waiting": "1 of {count} waiting",
    "chat.permission.title": "Permission required",
    "approval.allowed": "Allowed",
    "approval.denied": "Denied",
  })[key] ?? key

function request(id: string, kind: string): AcpPermissionRequestEvent {
  return {
    requestId: id,
    sessionId: "s",
    toolCall: { toolCallId: `tc-${id}`, toolName: "bash", title: "Run a command", kind },
    options: [
      { optionId: "once", name: "Allow once", kind: "allow_once" },
      { optionId: "always", name: "Always allow", kind: "allow_always" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  }
}

describe("PermissionApprovalCard", () => {
  it("allows always only when the box is ticked, and Escape denies", () => {
    const onRespond = vi.fn()
    render(<PermissionApprovalCard queue={[request("a", "execute"), request("b", "execute")]} cwd="/" t={t} onRespond={onRespond} />)
    expect(screen.getByText("1 of 2 waiting")).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Allow" }))
    expect(onRespond).toHaveBeenLastCalledWith("a", "once")

    fireEvent.click(screen.getByRole("checkbox"))
    fireEvent.click(screen.getByRole("button", { name: "Allow" }))
    expect(onRespond).toHaveBeenLastCalledWith("a", "always")

    fireEvent.keyDown(screen.getByRole("button", { name: "Deny" }), { key: "Escape" })
    expect(onRespond).toHaveBeenLastCalledWith("a", "reject")
  })

  it("folds each decision into a line above the next card, and clears once the queue empties", () => {
    const withInput = (id: string) => ({ ...request(id, "execute"), toolCall: { ...request(id, "execute").toolCall, rawInput: { command: `echo ${id}` } } })
    const onRespond = vi.fn()
    const { rerender } = render(<PermissionApprovalCard queue={[withInput("a"), withInput("b"), withInput("c")]} cwd="/" t={t} onRespond={onRespond} />)
    fireEvent.click(screen.getByRole("button", { name: "Allow" }))
    rerender(<PermissionApprovalCard queue={[withInput("b"), withInput("c")]} cwd="/" t={t} onRespond={onRespond} />)
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    rerender(<PermissionApprovalCard queue={[withInput("c")]} cwd="/" t={t} onRespond={onRespond} />)

    const lines = screen.getAllByRole("listitem").map((li) => li.textContent)
    expect(lines).toEqual([expect.stringMatching(/^Allowed.*echo a/), expect.stringMatching(/^Denied.*echo b/)])

    rerender(<PermissionApprovalCard queue={[]} cwd="/" t={t} onRespond={onRespond} />)
    rerender(<PermissionApprovalCard queue={[withInput("d")]} cwd="/" t={t} onRespond={onRespond} />)
    expect(screen.queryAllByRole("listitem")).toEqual([])
  })

  it("confirms a destructive call only after a full hold", () => {
    vi.useFakeTimers()
    const onRespond = vi.fn()
    render(<PermissionApprovalCard queue={[request("d", "delete")]} cwd="/" t={t} onRespond={onRespond} />)
    expect(screen.queryByRole("checkbox")).toBeNull()
    const hold = screen.getByRole("button", { name: "Allow. Press and hold to confirm" })

    fireEvent.pointerDown(hold, { button: 0 })
    act(() => vi.advanceTimersByTime(500))
    fireEvent.pointerUp(hold)
    act(() => vi.advanceTimersByTime(1000))
    expect(onRespond).not.toHaveBeenCalled()

    fireEvent.pointerDown(hold, { button: 0 })
    act(() => vi.advanceTimersByTime(900))
    expect(onRespond).toHaveBeenCalledWith("d", "once")
  })

  it("does not let a held key's repeats click through the hold", () => {
    vi.useFakeTimers()
    const onRespond = vi.fn()
    render(<PermissionApprovalCard queue={[request("d", "delete")]} cwd="/" t={t} onRespond={onRespond} />)
    const hold = screen.getByRole("button", { name: "Allow. Press and hold to confirm" })
    for (const key of ["Enter", " "]) {
      // fireEvent returns false when the default, a native click, was prevented.
      expect(fireEvent.keyDown(hold, { key })).toBe(false)
      act(() => vi.advanceTimersByTime(500))
      expect(fireEvent.keyDown(hold, { key, repeat: true })).toBe(false)
      fireEvent.keyUp(hold, { key })
    }
    act(() => vi.advanceTimersByTime(1000))
    expect(onRespond).not.toHaveBeenCalled()

    fireEvent.keyDown(hold, { key: "Enter" })
    act(() => vi.advanceTimersByTime(500))
    fireEvent.keyDown(hold, { key: "Enter", repeat: true })
    act(() => vi.advanceTimersByTime(400))
    expect(onRespond).toHaveBeenCalledTimes(1)
  })

  it("lets a screen reader's click confirm, but not a quick mouse click", () => {
    const onRespond = vi.fn()
    render(<PermissionApprovalCard queue={[request("d", "delete")]} cwd="/" t={t} onRespond={onRespond} />)
    const hold = screen.getByRole("button", { name: "Allow. Press and hold to confirm" })
    fireEvent.click(hold, { detail: 1 })
    expect(onRespond).not.toHaveBeenCalled()
    fireEvent.click(hold, { detail: 0 })
    expect(onRespond).toHaveBeenCalledWith("d", "once")
  })
})

describe("agent steps", () => {
  it("times each step from first sight to its first finish", () => {
    let tools = applyToolUpdate([], { sessionUpdate: "tool_call", toolCallId: "x", title: "read a.ts", kind: "read", status: "in_progress" }, 1_000)
    tools = applyToolUpdate(tools, { sessionUpdate: "tool_call_update", toolCallId: "x", status: "completed" }, 3_500)
    tools = applyToolUpdate(tools, { sessionUpdate: "tool_call_update", toolCallId: "x", status: "completed" }, 9_000)
    expect(tools[0]).toMatchObject({ startedAt: 1_000, endedAt: 3_500 })
  })

  it("folds a finished turn to its step count until opened", () => {
    render(
      <ToolCallList
        tools={[
          { id: "1", title: "read a.ts", kind: "read", status: "completed", startedAt: 0, endedAt: 2_500 },
          { id: "2", title: "edit a.ts", kind: "edit", status: "failed", startedAt: 2_500, endedAt: 65_000 },
        ]}
        cwd="/"
        copyLabel="Copy"
        copiedLabel="Copied"
        skippedLabel="Skipped"
        skippedHint="Not run"
        stoppedLabel="Stopped"
        phaseLabel="Thinking"
        stepsLabel={(n) => `${n} steps`}
      />,
    )
    const header = screen.getByRole("button", { name: /2 steps/ })
    expect(header.getAttribute("aria-expanded")).toBe("false")
    expect(screen.getByText("· 1m 05s")).toBeTruthy()
    fireEvent.click(header)
    expect(header.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByText("2.5s")).toBeTruthy()
  })

  it("shows a stopped or cancelled call apart from a command that merely printed the same words", () => {
    const call = (id: string, title: string, output: string) =>
      ({ id, title: `Failed: ${title}`, kind: "execute", status: "failed", output }) as const
    render(
      <ToolCallList
        streaming
        tools={[
          call("1", "sleep 90", "$ sleep 90\nCommand aborted"),
          call("2", "edit a.ts", "Tool execution was aborted: Operation aborted"),
          call("3", "ask", "Ask input was cancelled"),
          call("4", "make", "Operation aborted\nCommand exited with code 2"),
        ]}
        cwd="/w"
        copyLabel="Copy"
        copiedLabel="Copied"
        skippedLabel="Skipped"
        skippedHint="Not run"
        stoppedLabel="Stopped"
        phaseLabel="Thinking"
        stepsLabel={(n) => `${n} steps`}
      />,
    )
    expect(screen.getAllByText("Stopped")).toHaveLength(3)
    expect(screen.getByText("sleep 90").closest(".text-destructive")).toBeNull()
    expect(screen.getByText("Failed: make").closest(".text-destructive")).toBeTruthy()
  })

  it.each([
    ["cancelled", false],
    ["failed", true],
    ["aborted", true],
  ] as const)("marks a %s subagent as failed: %s", (status, red) => {
    const { container } = render(
      <ToolCallList
        streaming
        tools={[{ id: "1", title: "task", kind: "other", status: "completed", subagents: [{ id: "a", agent: "explore", status }] }]}
        cwd="/w"
        copyLabel="Copy"
        copiedLabel="Copied"
        skippedLabel="Skipped"
        skippedHint="Not run"
        stoppedLabel="Stopped"
        phaseLabel="Thinking"
        stepsLabel={(n) => `${n} steps`}
      />,
    )
    expect(container.querySelector(".text-destructive") !== null).toBe(red)
  })

  it("shows a call skc never ran as skipped, and a real failure as failed", () => {
    const finish = (id: string, title: string, text: string) =>
      applyToolUpdate([], {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        title,
        status: "failed",
        content: text.split("|").map((part) => ({ type: "content", content: { type: "text", text: part } })),
      })
    render(
      <ToolCallList
        streaming
        tools={[
          ...finish("1", "Failed: bash: git status", "$ git status|Skipped due to queued user message."),
          ...finish("2", "Failed: read: a.md", "Skipped due to queued user message."),
          ...finish("3", "Failed: bash: false", "$ false|Command exited with code 1"),
        ]}
        cwd="/w"
        copyLabel="Copy"
        copiedLabel="Copied"
        skippedLabel="Skipped"
        skippedHint="Not run"
        stoppedLabel="Stopped"
        phaseLabel="Thinking"
        stepsLabel={(n) => `${n} steps`}
      />,
    )
    const skipped = screen.getByRole("button", { name: /^bash: git status\s*Skipped$/ })
    expect(screen.getByRole("button", { name: /^read: a.md\s*Skipped$/ })).toBeTruthy()
    expect(screen.getByRole("button", { name: /^Failed: bash: false/ })).toBeTruthy()
    fireEvent.click(skipped)
    expect(screen.getByText(/\$ git status\s+Not run/)).toBeTruthy()
  })
})
