/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { UI_STRINGS } from "@/i18n/strings"
import { codingConversations } from "@/lib/chat-history"
import {
  resumeNextDueMs,
  type CreateInput,
  type Schedule,
  type ScheduleList,
} from "@/lib/chat-schedule"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}))

import { ChatSchedules } from "./ChatSchedules"

const en = (key: string) => UI_STRINGS.en[key] ?? key
const ko = (key: string) => UI_STRINGS.ko[key] ?? key

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

function makeProposal(overrides: Partial<CreateInput> = {}): CreateInput {
  return {
    mode: "chat",
    conversationId: "conv-chat-1",
    prompt: "Summarize new releases for sayknow-kit",
    recurrence: { kind: "daily", hour: 9, minute: 30 },
    firstDueMs: Date.now() + 10 * 60_000,
    ...overrides,
  }
}

function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: "sched-1",
    mode: "chat",
    conversationId: "conv-chat-1",
    prompt: "Daily release summary",
    recurrence: { kind: "daily", hour: 9, minute: 30 },
    status: "active",
    nextDueMs: Date.now() + 60 * 60_000,
    lastFiredTs: 0,
    consecutiveFailures: 0,
    targetMissing: false,
    ...overrides,
  }
}

beforeEach(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver
  }
  localStorage.clear()
  mocks.invoke.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.clearAllMocks()
})

describe("ChatSchedules", () => {
  it("renders confirmation details without creating until confirmed and dismisses cleanly via close or Escape", () => {
    const conv = codingConversations.create({ cwd: "/Users/dev/project" })
    codingConversations.rename(conv.id, "PR Triage")
    const onDismiss = vi.fn()
    const proposal = makeProposal({
      mode: "coding",
      conversationId: conv.id,
      cwd: "/Users/dev/project",
      prompt: "Check open pull requests",
      recurrence: { kind: "everyMinutes", minutes: 1 },
    })

    const { rerender } = render(
      <ChatSchedules uiLocale="en" proposal={null} onDismiss={onDismiss} canSchedule={true} target={null} onPropose={async () => false} />,
    )
    expect(screen.getByRole("button", { name: en("schedule.title") })).toBeTruthy()
    expect(mocks.invoke).not.toHaveBeenCalled()

    rerender(
      <ChatSchedules uiLocale="en" proposal={proposal} onDismiss={onDismiss} canSchedule={true} target={null} onPropose={async () => false} />,
    )
    expect(mocks.invoke).not.toHaveBeenCalled()

    const dialog = screen.getByRole("dialog")
    expect(dialog.style.animation).toBe("none")
    expect(within(dialog).getByText(en("schedule.coding"))).toBeTruthy()
    expect(within(dialog).getByText("Check open pull requests")).toBeTruthy()
    expect(within(dialog).getByText("PR Triage")).toBeTruthy()
    expect(within(dialog).getByText("/Users/dev/project")).toBeTruthy()
    expect(within(dialog).getByText(en("schedule.next"))).toBeTruthy()
    expect(within(dialog).getByText(/Every 1 min/)).toBeTruthy()
    expect(within(dialog).getByText(/≤1440\/24h/)).toBeTruthy()
    // A bot proposal says plainly that runs use every tool unattended.
    expect(within(dialog).getByText(en("schedule.scopeAgent"))).toBeTruthy()
    expect(within(dialog).queryByText(en("schedule.scope"))).toBeNull()
    expect(within(dialog).getByText(en("schedule.retention"))).toBeTruthy()
    expect(within(dialog).getByText(en("schedule.short"))).toBeTruthy()

    const closeBtn = within(dialog).getByRole("button", { name: en("schedule.close") })
    expect(document.activeElement).toBe(closeBtn)

    fireEvent.click(closeBtn)
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(mocks.invoke).not.toHaveBeenCalled()

    fireEvent.keyDown(dialog, { key: "Escape" })
    expect(onDismiss).toHaveBeenCalledTimes(2)
    expect(mocks.invoke).not.toHaveBeenCalled()
  })

  it("creates only on explicit confirm, requests notification permission afterwards, and omits short warning for daily chat proposals", async () => {
    const onDismiss = vi.fn()
    const proposal = makeProposal()
    const created = makeSchedule({
      id: "sched-new",
      prompt: proposal.prompt,
      nextDueMs: proposal.firstDueMs,
    })

    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "chat_schedule_create") return created
      if (cmd === "chat_request_notification_permission") return true
      throw new Error(`unexpected invoke: ${cmd}`)
    })

    render(
      <ChatSchedules uiLocale="en" proposal={proposal} onDismiss={onDismiss} canSchedule={true} target={null} onPropose={async () => false} />,
    )

    const dialog = screen.getByRole("dialog")
    expect(within(dialog).getByText(en("schedule.chat"))).toBeTruthy()
    expect(within(dialog).getByText("conv-chat-1")).toBeTruthy()
    expect(within(dialog).getByText(`${en("schedule.daily")} · 09:30`)).toBeTruthy()
    expect(within(dialog).queryByText(en("schedule.short"))).toBeNull()
    expect(mocks.invoke).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole("button", { name: en("schedule.confirm") }))

    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1))
    expect(mocks.invoke.mock.calls).toEqual([
      ["chat_schedule_create", { input: proposal }],
      ["chat_request_notification_permission"],
    ])
  })

  it("asks for the agent's request in the conversation and folds each decision to a line there", async () => {
    const onDismiss = vi.fn()
    const first = makeProposal()
    const second = makeProposal({ prompt: "second one" })
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "chat_schedule_create") return makeSchedule({ id: "sched-inline", prompt: first.prompt })
      if (cmd === "chat_request_notification_permission") return true
      throw new Error(`unexpected invoke: ${cmd}`)
    })
    const slot = document.createElement("div")
    document.body.appendChild(slot)
    const view = (proposal: CreateInput | null, inline: boolean, traceKey = 3) => (
      <ChatSchedules uiLocale="en" proposal={proposal} onDismiss={onDismiss} canSchedule={true} target={{ mode: "chat", conversationId: first.conversationId }} onPropose={async () => false}
        proposalSlot={slot} proposalInline={inline} traceKey={traceKey} />
    )
    try {
      const { rerender } = render(view(first, true))
      expect(screen.queryByRole("dialog")).toBeNull()
      fireEvent.click(within(slot).getByRole("button", { name: en("schedule.confirm") }))
      await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1))
      rerender(view(null, true))
      expect(within(slot).getByRole("listitem").textContent).toContain(en("schedule.approved"))

      rerender(view(second, true))
      fireEvent.keyDown(within(slot).getByRole("button", { name: en("schedule.close") }), { key: "Escape" })
      expect(onDismiss).toHaveBeenCalledTimes(2)
      rerender(view(null, true))
      expect(within(slot).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
        expect.stringContaining(first.prompt),
        expect.stringContaining("second one"),
      ])

      // The conversation moved on: the lines go; the form's request uses the dialog.
      rerender(view(makeProposal({ prompt: "from the form" }), false, 4))
      expect(within(slot).queryAllByRole("listitem")).toEqual([])
      expect(within(screen.getByRole("dialog")).getByText("from the form")).toBeTruthy()
    } finally {
      slot.remove()
    }
  })

  it("shows the request's steps in the conversation while it is still being checked", () => {
    const slot = document.createElement("div")
    document.body.appendChild(slot)
    const view = (proposal: CreateInput | null, preparing: boolean) => (
      <ChatSchedules uiLocale="en" proposal={proposal} onDismiss={() => {}} canSchedule={true}
        target={{ mode: "chat", conversationId: "conv-chat-1" }} onPropose={async () => false}
        proposalSlot={slot} proposalInline preparing={preparing} />
    )
    try {
      const { rerender } = render(view(null, true))
      expect(within(slot).getByRole("status").textContent).toContain(en("schedule.steps.target"))
      expect(within(slot).queryByRole("button", { name: en("schedule.confirm") })).toBeNull()

      rerender(view(makeProposal(), false))
      expect(within(slot).getByRole("status").textContent).toContain(en("schedule.steps.approve"))
      expect(within(slot).getByRole("button", { name: en("schedule.confirm") })).toBeTruthy()
    } finally {
      slot.remove()
    }
  })

  it("puts the steps above the reply and holds the card until the reply is whole", () => {
    const slot = document.createElement("div")
    const stepsSlot = document.createElement("div")
    document.body.append(stepsSlot, slot)
    const view = (replying: boolean) => (
      <ChatSchedules uiLocale="en" proposal={makeProposal()} onDismiss={() => {}} canSchedule={true}
        target={{ mode: "chat", conversationId: "conv-chat-1" }} onPropose={async () => false}
        proposalSlot={slot} proposalInline stepsSlot={stepsSlot} replying={replying} />
    )
    try {
      const { rerender } = render(view(true))
      expect(within(stepsSlot).getByRole("status").textContent).toContain(en("schedule.steps.approve"))
      expect(within(slot).queryByRole("button", { name: en("schedule.confirm") })).toBeNull()

      rerender(view(false))
      expect(within(stepsSlot).getByRole("status")).toBeTruthy()
      expect(within(slot).getByRole("button", { name: en("schedule.confirm") })).toBeTruthy()
    } finally {
      slot.remove()
      stepsSlot.remove()
    }
  })

  it("surfaces notification denial while still keeping the created schedule", async () => {
    const onDismiss = vi.fn()
    const proposal = makeProposal()
    const created = makeSchedule({ id: "sched-denied", prompt: proposal.prompt })

    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "chat_schedule_create") return created
      if (cmd === "chat_request_notification_permission") return false
      if (cmd === "chat_schedule_list") return { schedules: [created] } satisfies ScheduleList
      throw new Error(`unexpected invoke: ${cmd}`)
    })

    const { rerender } = render(
      <ChatSchedules uiLocale="en" proposal={proposal} onDismiss={onDismiss} canSchedule={true} target={null} onPropose={async () => false} />,
    )

    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: en("schedule.confirm") }),
    )

    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1))
    rerender(
      <ChatSchedules uiLocale="en" proposal={null} onDismiss={onDismiss} canSchedule={true} target={null} onPropose={async () => false} />,
    )

    expect(screen.getByRole("status").textContent).toBe(en("schedule.noticeDenied"))

    fireEvent.click(screen.getByRole("button", { name: en("schedule.title") }))
    const popup = await screen.findByRole("dialog", { name: en("schedule.title") })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("chat_schedule_list"))
    expect(await within(popup).findByText(en("schedule.noticeDenied"))).toBeTruthy()
    expect(within(popup).getByText(proposal.prompt)).toBeTruthy()

    // Also treats a rejected notification permission check as non-fatal denial.
    fireEvent.click(within(popup).getByRole("button", { name: en("schedule.close") }))
    const secondProposal = makeProposal({ prompt: "Check on permission error" })
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "chat_schedule_create") {
        return makeSchedule({ id: "sched-perm-err", prompt: secondProposal.prompt })
      }
      if (cmd === "chat_request_notification_permission") {
        throw new Error("notification permission unavailable")
      }
      throw new Error(`unexpected invoke: ${cmd}`)
    })

    rerender(
      <ChatSchedules
        uiLocale="en"
        proposal={secondProposal}
        onDismiss={onDismiss}
        canSchedule={true} target={null} onPropose={async () => false}
      />,
    )
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: en("schedule.confirm") }),
    )
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(2))
    rerender(
      <ChatSchedules uiLocale="en" proposal={null} onDismiss={onDismiss} canSchedule={true} target={null} onPropose={async () => false} />,
    )
    expect(screen.getByRole("status").textContent).toBe(en("schedule.noticeDenied"))
  })

  it("guards against double clicks while creating and repeated clicks for the same proposal, and allows retry after error", async () => {
    const onDismiss = vi.fn()
    const firstProposal = makeProposal({ prompt: "Retryable task" })
    const secondProposal = makeProposal({ prompt: "Double-click task" })

    mocks.invoke.mockRejectedValueOnce(new Error("disk busy"))

    const { rerender } = render(
      <ChatSchedules
        uiLocale="en"
        proposal={firstProposal}
        onDismiss={onDismiss}
        canSchedule={true} target={null} onPropose={async () => false}
      />,
    )

    const firstDialog = screen.getByRole("dialog")
    fireEvent.click(within(firstDialog).getByRole("button", { name: en("schedule.confirm") }))

    expect(await within(firstDialog).findByRole("alert")).toBeTruthy()
    expect(mocks.invoke).toHaveBeenCalledTimes(1)
    expect(onDismiss).not.toHaveBeenCalled()

    const pending = deferred<Schedule>()
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "chat_schedule_create") return pending.promise
      if (cmd === "chat_request_notification_permission") return true
      throw new Error(`unexpected invoke: ${cmd}`)
    })

    rerender(
      <ChatSchedules
        uiLocale="en"
        proposal={secondProposal}
        onDismiss={onDismiss}
        canSchedule={true} target={null} onPropose={async () => false}
      />,
    )

    const dialog = screen.getByRole("dialog")
    const confirmBtn = within(dialog).getByRole<HTMLButtonElement>("button", {
      name: en("schedule.confirm"),
    })
    fireEvent.click(confirmBtn)
    fireEvent.click(confirmBtn)

    expect(mocks.invoke).toHaveBeenCalledTimes(2)
    expect(mocks.invoke).toHaveBeenLastCalledWith("chat_schedule_create", {
      input: secondProposal,
    })
    expect(confirmBtn.disabled).toBe(true)

    // Escape cannot dismiss while creation is in flight.
    fireEvent.keyDown(dialog, { key: "Escape" })
    expect(onDismiss).not.toHaveBeenCalled()

    await act(async () => {
      pending.resolve(makeSchedule({ id: "sched-2", prompt: secondProposal.prompt }))
      await Promise.resolve()
    })

    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1))
    expect(mocks.invoke).toHaveBeenCalledTimes(3)
    expect(mocks.invoke).toHaveBeenLastCalledWith("chat_request_notification_permission")

    // Clicking Confirm again while the same proposal reference is still mounted does nothing.
    fireEvent.click(confirmBtn)
    expect(mocks.invoke).toHaveBeenCalledTimes(3)
  })

  it("disables create and resume when canSchedule is false while allowing list view and cancel", async () => {
    const onDismiss = vi.fn()
    const paused = makeSchedule({
      id: "sched-paused",
      status: "paused",
      prompt: "Paused task",
      consecutiveFailures: 3,
    })
    const cancelled: Schedule = { ...paused, status: "cancelled" }

    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "chat_schedule_list") return { schedules: [paused] } satisfies ScheduleList
      if (cmd === "chat_schedule_cancel") return cancelled
      throw new Error(`unexpected invoke: ${cmd}`)
    })

    const { rerender } = render(
      <ChatSchedules
        uiLocale="en"
        proposal={makeProposal()}
        onDismiss={onDismiss}
        canSchedule={false} target={null} onPropose={async () => false}
      />,
    )

    const confirmDialog = screen.getByRole("dialog")
    expect(within(confirmDialog).getByText(en("schedule.unavailable"))).toBeTruthy()
    const confirmBtn = within(confirmDialog).getByRole<HTMLButtonElement>("button", {
      name: en("schedule.confirm"),
    })
    expect(confirmBtn.disabled).toBe(true)
    fireEvent.click(confirmBtn)
    expect(mocks.invoke).not.toHaveBeenCalled()

    rerender(
      <ChatSchedules uiLocale="en" proposal={null} onDismiss={onDismiss} canSchedule={false} target={null} onPropose={async () => false} />,
    )

    fireEvent.click(screen.getByRole("button", { name: en("schedule.title") }))
    const popup = await screen.findByRole("dialog", { name: en("schedule.title") })
    expect(await within(popup).findByText("Paused task")).toBeTruthy()
    expect(within(popup).getByText(en("schedule.unavailable"))).toBeTruthy()

    const resumeBtn = within(popup).getByRole<HTMLButtonElement>("button", {
      name: en("schedule.resume"),
    })
    expect(resumeBtn.disabled).toBe(true)
    fireEvent.click(resumeBtn)
    expect(mocks.invoke).toHaveBeenCalledTimes(1)
    expect(mocks.invoke).toHaveBeenCalledWith("chat_schedule_list")

    const cancelBtn = within(popup).getByRole<HTMLButtonElement>("button", {
      name: en("schedule.cancel"),
    })
    expect(cancelBtn.disabled).toBe(false)
    fireEvent.click(cancelBtn)

    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("chat_schedule_cancel", { id: "sched-paused" }),
    )
    // A cancelled schedule leaves the upcoming list; the full list still has it.
    await waitFor(() => expect(within(popup).queryByText("Paused task")).toBeNull())
    expect(within(popup).getByRole("button", { name: new RegExp(en("schedule.viewAll")) })).toBeTruthy()
  })

  it("refuses structurally invalid and past proposals without invoking create or permission", () => {
    const onDismiss = vi.fn()
    const invalidCoding = makeProposal({
      mode: "coding",
      cwd: "relative/path",
    })

    const { rerender } = render(
      <ChatSchedules
        uiLocale="en"
        proposal={invalidCoding}
        onDismiss={onDismiss}
        canSchedule={true} target={null} onPropose={async () => false}
      />,
    )

    const dialog = screen.getByRole("dialog")
    const confirmBtn = within(dialog).getByRole<HTMLButtonElement>("button", {
      name: en("schedule.confirm"),
    })
    expect(confirmBtn.disabled).toBe(true)
    expect(within(dialog).getByRole("alert")).toBeTruthy()
    fireEvent.click(confirmBtn)
    expect(mocks.invoke).not.toHaveBeenCalled()

    const pastProposal = makeProposal({
      firstDueMs: Date.now() - 10 * 60_000,
    })
    rerender(
      <ChatSchedules
        uiLocale="en"
        proposal={pastProposal}
        onDismiss={onDismiss}
        canSchedule={true} target={null} onPropose={async () => false}
      />,
    )

    fireEvent.click(within(dialog).getByRole("button", { name: en("schedule.confirm") }))
    expect(within(dialog).getByRole("alert")).toBeTruthy()
    expect(mocks.invoke).not.toHaveBeenCalled()
    expect(onDismiss).not.toHaveBeenCalled()
  })

  it("cancels active schedules with double-click guard and resumes paused recurring and one-off schedules", async () => {
    const now = Date.now()
    const active = makeSchedule({
      id: "sched-active",
      prompt: "Active check",
      status: "active",
    })
    const pausedRecurring = makeSchedule({
      id: "sched-rec",
      prompt: "Paused recurring check",
      status: "paused",
      recurrence: { kind: "everyMinutes", minutes: 30 },
      nextDueMs: now - 45 * 60_000,
      lastFiredTs: 0,
      consecutiveFailures: 3,
    })
    const pausedOnce = makeSchedule({
      id: "sched-once",
      prompt: "Paused one-off check",
      status: "paused",
      recurrence: { kind: "once" },
      nextDueMs: now + 30 * 60_000,
      lastFiredTs: 0,
      consecutiveFailures: 3,
    })
    const expectedNext = resumeNextDueMs(pausedRecurring, now)
    expect(expectedNext).toBeTypeOf("number")

    const cancelDeferred = deferred<Schedule>()
    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "chat_schedule_list") {
        return { schedules: [active, pausedRecurring, pausedOnce] } satisfies ScheduleList
      }
      if (cmd === "chat_schedule_cancel") return cancelDeferred.promise
      if (cmd === "chat_schedule_resume") {
        const id = args?.id as string
        const target = id === pausedRecurring.id ? pausedRecurring : pausedOnce
        return {
          ...target,
          status: "active",
          consecutiveFailures: 0,
          nextDueMs: (args?.nextDueMs as number | undefined) ?? target.nextDueMs,
        } satisfies Schedule
      }
      throw new Error(`unexpected invoke: ${cmd}`)
    })

    render(
      <ChatSchedules uiLocale="en" proposal={null} onDismiss={vi.fn()} canSchedule={true} target={null} onPropose={async () => false} />,
    )

    fireEvent.click(screen.getByRole("button", { name: en("schedule.title") }))
    const popup = await screen.findByRole("dialog", { name: en("schedule.title") })
    const found = await within(popup).findAllByRole("listitem")
    expect(found).toHaveLength(3)
    const row = (prompt: string) => within(popup).getByText(prompt).closest("li")!
    const items = [row("Active check"), row("Paused recurring check"), row("Paused one-off check")]

    // Double click cancel on active item triggers only one invoke.
    const cancelActiveBtn = within(items[0]).getByRole("button", { name: en("schedule.cancel") })
    fireEvent.click(cancelActiveBtn)
    fireEvent.click(cancelActiveBtn)

    const cancelCalls = mocks.invoke.mock.calls.filter((c) => c[0] === "chat_schedule_cancel")
    expect(cancelCalls).toEqual([["chat_schedule_cancel", { id: "sched-active" }]])

    await act(async () => {
      cancelDeferred.resolve({ ...active, status: "cancelled" })
      await Promise.resolve()
    })
    await waitFor(() => expect(within(popup).queryByText("Active check")).toBeNull())

    // Resume paused recurring schedule passes computed nextDueMs.
    fireEvent.click(within(items[1]).getByRole("button", { name: en("schedule.resume") }))
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("chat_schedule_resume", {
        id: "sched-rec",
        nextDueMs: expectedNext,
      }),
    )
    expect(await within(items[1]).findByText(en("schedule.active"))).toBeTruthy()
    expect(within(items[1]).queryByRole("button", { name: en("schedule.resume") })).toBeNull()

    // Resume paused one-off schedule omits nextDueMs so the ledger keeps its value.
    fireEvent.click(within(items[2]).getByRole("button", { name: en("schedule.resume") }))
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("chat_schedule_resume", { id: "sched-once" }),
    )
    expect(await within(items[2]).findByText(en("schedule.active"))).toBeTruthy()
  })

  it("shows missing target, undelivered, failed, paused, done, cancelled states and a once-only recovery notice", async () => {
    const schedules: Schedule[] = [
      makeSchedule({
        id: "s-missing",
        prompt: "Missing target item",
        status: "active",
        targetMissing: true,
      }),
      makeSchedule({
        id: "s-undelivered",
        prompt: "Undelivered item",
        status: "active",
        lastOutcome: { occurrenceTs: 1_700_000_000_000, kind: "undelivered", reason: "exhausted" },
      }),
      makeSchedule({
        id: "s-failed",
        prompt: "Paused failed item",
        status: "paused",
        consecutiveFailures: 3,
        lastOutcome: { occurrenceTs: 1_700_000_000_000, kind: "failed", reason: "timeout" },
      }),
      makeSchedule({
        id: "s-done",
        prompt: "Done item",
        status: "done",
        recurrence: { kind: "once" },
      }),
      makeSchedule({
        id: "s-cancelled",
        prompt: "Cancelled item",
        status: "cancelled",
      }),
    ]

    mocks.invoke
      .mockResolvedValueOnce({
        schedules,
        recoveredAtMs: 1_700_000_000_000,
      } satisfies ScheduleList)
      .mockResolvedValueOnce({ schedules: [] } satisfies ScheduleList)

    render(
      <ChatSchedules uiLocale="en" proposal={null} onDismiss={vi.fn()} canSchedule={true} target={null} onPropose={async () => false} />,
    )

    fireEvent.click(screen.getByRole("button", { name: en("schedule.title") }))
    const popup = await screen.findByRole("dialog", { name: en("schedule.title") })
    expect(popup.className).toContain("animate-none!")
    expect(popup.className).toContain("motion-reduce:animate-none!")

    expect(await within(popup).findByText(en("schedule.recovered"))).toBeTruthy()

    // The popover keeps to what is still coming; finished ones wait in the full list.
    const items = within(popup).getAllByRole("listitem")
    expect(items).toHaveLength(3)
    const row = (scope: HTMLElement, prompt: string) => within(scope).getByText(prompt).closest("li")!
    expect(within(row(popup, "Missing target item")).getByText(en("schedule.active"))).toBeTruthy()
    expect(within(row(popup, "Missing target item")).getByText(en("schedule.missing"))).toBeTruthy()
    expect(within(row(popup, "Undelivered item")).getByText(en("schedule.undelivered"))).toBeTruthy()
    const failed = row(popup, "Paused failed item")
    expect(within(failed).getByText(en("schedule.paused"))).toBeTruthy()
    expect(within(failed).getByText(en("schedule.failed"))).toBeTruthy()
    expect(within(failed).getByText("timeout")).toBeTruthy()

    fireEvent.click(within(popup).getByRole("button", { name: new RegExp(en("schedule.viewAll")) }))
    const all = await screen.findByRole("dialog", { name: en("schedule.all") })
    fireEvent.click(within(all).getByRole("radio", { name: new RegExp(en("schedule.past")) }))
    for (const [prompt, status] of [["Done item", "schedule.done"], ["Cancelled item", "schedule.cancelled"]]) {
      const item = row(all, prompt)
      expect(within(item).getByText(en(status))).toBeTruthy()
      // History offers only removal.
      expect(within(item).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([en("schedule.delete")])
    }
    fireEvent.click(within(all).getByRole("button", { name: en("schedule.close") }))

    // Close and reopen: recovery notice is gone and empty state renders.
    fireEvent.click(within(popup).getByRole("button", { name: en("schedule.close") }))
    fireEvent.click(screen.getByRole("button", { name: en("schedule.title") }))

    const reopened = await screen.findByRole("dialog", { name: en("schedule.title") })
    expect(await within(reopened).findByText(en("schedule.empty"))).toBeTruthy()
    expect(within(reopened).queryByText(en("schedule.recovered"))).toBeNull()
  })

  it("deletes after one confirm for upcoming runs, at once for history, says when a run holds it, and clears the past", async () => {
    const upcoming = makeSchedule({ id: "up", prompt: "Nightly build check" })
    const other = makeSchedule({ id: "up-2", prompt: "Weekly dependency audit", nextDueMs: Date.now() + 2 * 3_600_000 })
    const done = makeSchedule({ id: "old", prompt: "Old report", status: "done", lastFiredTs: 2 })
    const gone = makeSchedule({ id: "old-2", prompt: "Stopped digest", status: "cancelled", lastFiredTs: 1 })
    let refuse = false
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "chat_schedule_list") return { schedules: [upcoming, other, done, gone] } satisfies ScheduleList
      if (cmd === "chat_schedule_delete") {
        if (refuse) throw new Error("schedule is running")
        return true
      }
      if (cmd === "chat_schedule_clear_finished") return ["old-2"]
      throw new Error(`unexpected invoke: ${cmd}`)
    })
    render(<ChatSchedules uiLocale="en" proposal={null} onDismiss={vi.fn()} canSchedule={true} target={null} onPropose={async () => false} />)
    fireEvent.click(screen.getByRole("button", { name: en("schedule.title") }))
    const popup = await screen.findByRole("dialog", { name: en("schedule.title") })
    await within(popup).findByText("Nightly build check")
    fireEvent.click(within(popup).getByRole("button", { name: new RegExp(en("schedule.viewAll")) }))
    const all = await screen.findByRole("dialog", { name: en("schedule.all") })
    await within(all).findByText("Nightly build check")
    const row = (prompt: string) => within(all).getByText(prompt).closest("li")!

    // Search narrows the list.
    fireEvent.change(within(all).getByPlaceholderText(en("schedule.search")), { target: { value: "audit" } })
    expect(within(all).queryByText("Nightly build check")).toBeNull()
    fireEvent.change(within(all).getByPlaceholderText(en("schedule.search")), { target: { value: "" } })

    // An upcoming run asks once before it goes.
    fireEvent.click(within(row("Nightly build check")).getByRole("button", { name: en("schedule.delete") }))
    expect(mocks.invoke).not.toHaveBeenCalledWith("chat_schedule_delete", expect.anything())
    refuse = true
    fireEvent.click(within(row("Nightly build check")).getByRole("button", { name: en("schedule.deleteConfirm") }))
    expect(await within(all).findByText(en("schedule.deleteFailed"))).toBeTruthy()
    expect(within(all).getByText("Nightly build check")).toBeTruthy()
    refuse = false
    fireEvent.click(within(row("Nightly build check")).getByRole("button", { name: en("schedule.delete") }))
    fireEvent.click(within(row("Nightly build check")).getByRole("button", { name: en("schedule.deleteConfirm") }))
    await waitFor(() => expect(within(all).queryByText("Nightly build check")).toBeNull())
    expect(mocks.invoke).toHaveBeenCalledWith("chat_schedule_delete", { id: "up" })

    // History goes on the first press; the rest of the past clears after a confirm.
    fireEvent.click(within(all).getByRole("radio", { name: new RegExp(en("schedule.past")) }))
    fireEvent.click(within(row("Old report")).getByRole("button", { name: en("schedule.delete") }))
    await waitFor(() => expect(within(all).queryByText("Old report")).toBeNull())
    fireEvent.click(within(all).getByRole("button", { name: en("schedule.clearPast") }))
    expect(mocks.invoke).not.toHaveBeenCalledWith("chat_schedule_clear_finished")
    const ask = await screen.findByRole("dialog", { name: en("schedule.clearConfirm").replace("{count}", "1") })
    fireEvent.click(within(ask).getByRole("button", { name: en("common.delete") }))
    expect(await within(all).findByText(en("schedule.pastEmpty"))).toBeTruthy()
    expect(mocks.invoke).toHaveBeenCalledWith("chat_schedule_clear_finished")
  })

  it("loads the list only on open without timers or refetch loops and renders Korean locale copy", async () => {
    vi.useFakeTimers()
    mocks.invoke.mockResolvedValue({ schedules: [] } satisfies ScheduleList)

    const weeklyProposal = makeProposal({
      recurrence: { kind: "weekly", weekday: 1, hour: 9, minute: 0 },
      prompt: "주간 릴리스 확인",
    })

    const { rerender } = render(
      <ChatSchedules uiLocale="en" proposal={null} onDismiss={vi.fn()} canSchedule={true} target={null} onPropose={async () => false} />,
    )
    expect(mocks.invoke).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: en("schedule.title") }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.invoke).toHaveBeenCalledTimes(1)
    expect(mocks.invoke).toHaveBeenCalledWith("chat_schedule_list")

    act(() => {
      vi.advanceTimersByTime(120_000)
    })
    rerender(
      <ChatSchedules uiLocale="en" proposal={null} onDismiss={vi.fn()} canSchedule={false} target={null} onPropose={async () => false} />,
    )
    await act(async () => {
      await Promise.resolve()
    })

    // No timer ticks and no prop-driven refetch loop.
    expect(mocks.invoke).toHaveBeenCalledTimes(1)

    // Close the list popover before rendering the Korean confirmation dialog.
    const popup = screen.getByRole("dialog", { name: en("schedule.title") })
    fireEvent.click(within(popup).getByRole("button", { name: en("schedule.close") }))

    rerender(
      <ChatSchedules
        uiLocale="ko"
        proposal={weeklyProposal}
        onDismiss={vi.fn()}
        canSchedule={false} target={null} onPropose={async () => false}
      />,
    )

    expect(mocks.invoke).toHaveBeenCalledTimes(1)

    const dialog = screen.getByRole("dialog", { name: ko("schedule.title") })
    expect(within(dialog).getByText(ko("schedule.scope"))).toBeTruthy()
    expect(within(dialog).getByText(ko("schedule.retention"))).toBeTruthy()
    expect(within(dialog).getByText(ko("schedule.unavailable"))).toBeTruthy()
    expect(within(dialog).getByText(new RegExp(ko("schedule.weekly")))).toBeTruthy()
    expect(within(dialog).getByRole("button", { name: ko("schedule.confirm") })).toBeTruthy()
  })
})

describe("ChatSchedules manual form", () => {
  it("hands the typed schedule to the confirm card and closes once it is accepted", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) =>
      cmd === "chat_schedule_list" ? ({ schedules: [] } satisfies ScheduleList) : undefined,
    )
    const onPropose = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    render(
      <ChatSchedules
        uiLocale="en"
        proposal={null}
        onDismiss={vi.fn()}
        canSchedule={true}
        target={{ mode: "chat", conversationId: "c1" }}
        onPropose={onPropose}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: en("schedule.title") }))
    fireEvent.click(await screen.findByRole("button", { name: en("schedule.add") }))

    const next = screen.getByRole<HTMLButtonElement>("button", { name: en("schedule.form.review") })
    expect(next.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(en("schedule.form.prompt")), { target: { value: "Check CI" } })
    fireEvent.change(screen.getByLabelText(en("schedule.form.minutes")), { target: { value: "5" } })
    fireEvent.click(next)
    expect(onPropose).toHaveBeenLastCalledWith({ prompt: "Check CI", recurrence: { kind: "everyMinutes", minutes: 5 } })
    expect((await screen.findByRole("alert")).textContent).toBe(en("schedule.ambiguous"))

    fireEvent.change(screen.getByLabelText(en("schedule.form.when")), { target: { value: "daily" } })
    fireEvent.change(screen.getByLabelText(en("schedule.next")), { target: { value: "07:45" } })
    fireEvent.click(next)
    expect(onPropose).toHaveBeenLastCalledWith({ prompt: "Check CI", recurrence: { kind: "daily", hour: 7, minute: 45 } })
    await waitFor(() => expect(screen.queryByLabelText(en("schedule.form.prompt"))).toBeNull())
  })

  it("keeps the add button off without a conversation", async () => {
    mocks.invoke.mockImplementation(async () => ({ schedules: [] }) satisfies ScheduleList)
    render(<ChatSchedules uiLocale="en" proposal={null} onDismiss={vi.fn()} canSchedule={true} target={null} onPropose={vi.fn(async () => false)} />)
    fireEvent.click(screen.getByRole("button", { name: en("schedule.title") }))
    const add = await screen.findByRole<HTMLButtonElement>("button", { name: en("schedule.add") })
    expect(add.disabled).toBe(true)
    expect(add.title).toBe(en("schedule.needConversation"))
  })

  it("adds the picked Orca terminal to the draft", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) =>
      cmd === "orca_terminal_list"
        ? [{ handle: "term_ab", title: "SKC: X", worktreePath: "/x" }]
        : ({ schedules: [] } satisfies ScheduleList),
    )
    const onPropose = vi.fn(async () => true)
    render(
      <ChatSchedules
        uiLocale="en"
        proposal={null}
        onDismiss={vi.fn()}
        canSchedule={true}
        target={{ mode: "chat", conversationId: "c1" }}
        onPropose={onPropose}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: en("schedule.title") }))
    fireEvent.click(await screen.findByRole("button", { name: en("schedule.add") }))
    fireEvent.change(screen.getByLabelText(en("schedule.form.prompt")), { target: { value: "What is it doing?" } })
    fireEvent.change(await screen.findByLabelText(en("schedule.terminal")), { target: { value: "term_ab" } })
    fireEvent.click(screen.getByRole("button", { name: en("schedule.form.review") }))
    await waitFor(() =>
      expect(onPropose).toHaveBeenCalledWith({
        prompt: "What is it doing?",
        recurrence: { kind: "everyMinutes", minutes: 60 },
        terminal: { handle: "term_ab", title: "SKC: X" },
      }),
    )
  })
})
