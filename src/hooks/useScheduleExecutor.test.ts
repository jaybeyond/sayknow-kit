/** @vitest-environment jsdom */
import { cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { beginInteractive } from "@/lib/chat-priority"
import { cancelSchedule, cancelSchedulesForConversation } from "@/lib/chat-delivery"
import { codingConversations, conversations } from "@/lib/chat-history"
import { DUE_EVENT, SCHEDULE_ENABLED, type Schedule } from "@/lib/chat-schedule"
import { useScheduleExecutor } from "./useScheduleExecutor"
import type { Settings } from "./useSettings"

const { invoke, research, listen } = vi.hoisted(() => ({ invoke: vi.fn(), research: vi.fn(), listen: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke }))
vi.mock("@tauri-apps/api/event", () => ({ listen }))
vi.mock("@/lib/scheduled-research", () => ({ researchScheduled: research }))

const settings = { model: "original", uiLocale: "en" } as Settings
const events = new Map<string, () => void>()
const commands = (name: string) => invoke.mock.calls.filter(([cmd]) => cmd === name).map(([, input]) => input)
let target: Schedule
beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
  Reflect.set(window, "__TAURI_INTERNALS__", {})
  listen.mockImplementation(async (key, fn) => {
    events.set(key, fn)
    return () => events.delete(key)
  })
  target = {
    id: "s1", mode: "chat", conversationId: conversations.create().id, prompt: "check", recurrence: { kind: "once" },
    status: "active", nextDueMs: Date.now() - 1_000, lastFiredTs: 0, consecutiveFailures: 0, targetMissing: false,
  }
  const due = [target, { ...target, mode: "coding", id: "s2" }]
  invoke.mockImplementation(async (cmd) => {
    switch (cmd) {
      case "chat_schedule_reconcile": return { due }
      case "chat_schedule_due": return due
      case "chat_schedule_claim": return { status: "granted", action: "run", attempt: 1, leaseUntilMs: Date.now() + 240_000 }
      case "chat_schedule_check_lease": return true
      case "chat_notify_message": throw new Error("denied")
    }
  })
})

afterEach(() => {
  cleanup()
  events.clear()
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__")
  Reflect.set(SCHEDULE_ENABLED, "chat", false)
  Reflect.set(SCHEDULE_ENABLED, "coding", false)
})

it("does not even subscribe or take over leases in the shipping build", () => {
  renderHook(() => useScheduleExecutor(settings, true, true))
  expect(listen).not.toHaveBeenCalled()
  expect(invoke).not.toHaveBeenCalled()
})

it("reconciles on open, ignores duplicate wakes, yields to interactive turns and uses fresh settings", async () => {
  Reflect.set(SCHEDULE_ENABLED, "chat", true)
  const current = conversations.create()
  research.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue({ kind: "ok", content: "result" })
  const { rerender } = renderHook((s) => useScheduleExecutor(s, true, true), { initialProps: settings })
  await waitFor(() => expect(research).toHaveBeenCalledTimes(1))
  events.get(DUE_EVENT)!()
  events.get("sayknow:open")!()
  await Promise.resolve()
  expect(commands("chat_schedule_claim")).toHaveLength(1)
  const end = beginInteractive()
  try {
    await waitFor(() => expect(commands("chat_schedule_release")).toMatchObject([{ countAttempt: false }]))
    expect(research.mock.calls[0][3].aborted).toBe(true)
    events.get(DUE_EVENT)!()
    await Promise.resolve()
    expect(research).toHaveBeenCalledTimes(1)
    rerender({ ...settings, model: "changed" })
  } finally {
    end()
  }
  events.get(DUE_EVENT)!()
  await waitFor(() => expect(commands("chat_schedule_ack")).toHaveLength(1))
  expect(research.mock.calls[1][1].model).toBe("changed")
  const owner = commands("chat_schedule_claim")[0].owner
  expect(commands("chat_schedule_reconcile")).toMatchObject([{ owner }, { owner }])
  expect(commands("chat_schedule_claim")).toMatchObject([{ id: "s1", owner }, { id: "s1", owner }])
  expect(conversations.currentId()).toBe(current.id)
  expect(conversations.get(target.conversationId)?.messages).toMatchObject([{ content: "result" }])
  expect(commands("chat_notify_message")).toHaveLength(1)
})

it("aborts only pending research whose cancellation the ledger confirmed", async () => {
  Reflect.set(SCHEDULE_ENABLED, "chat", true)
  const other = { ...target, id: "s3", conversationId: conversations.create().id }
  const due = [target, other]
  let fail = true
  const ledger = invoke.getMockImplementation()!
  invoke.mockImplementation(async (cmd, input) => {
    switch (cmd) {
      case "chat_schedule_reconcile": return { due }
      case "chat_schedule_due": return due
      case "chat_schedule_cancel_for_conversation":
        if (fail) throw "ledger unavailable"
        return ["s1"]
      case "chat_schedule_cancel":
        if (fail) throw "ledger unavailable"
        return { ...other, status: "cancelled" }
    }
    return ledger(cmd, input)
  })
  research.mockReturnValue(new Promise(() => {}))
  renderHook(() => useScheduleExecutor(settings, true, true))
  await waitFor(() => expect(research).toHaveBeenCalledTimes(2))
  const signal = (id: string) => research.mock.calls.find(([s]) => s.id === id)![3] as AbortSignal

  await expect(cancelSchedulesForConversation("chat", target.conversationId)).rejects.toBe("ledger unavailable")
  await expect(cancelSchedule("s3")).rejects.toBe("ledger unavailable")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(signal("s1").aborted).toBe(false)
  expect(signal("s3").aborted).toBe(false)
  expect(commands("chat_schedule_release")).toHaveLength(0)

  fail = false
  await cancelSchedulesForConversation("chat", target.conversationId)
  expect(commands("chat_schedule_cancel_for_conversation")).toEqual([
    { mode: "chat", conversationId: target.conversationId },
    { mode: "chat", conversationId: target.conversationId },
  ])
  expect(signal("s1").aborted).toBe(true)
  expect(signal("s3").aborted).toBe(false)
  await waitFor(() => expect(commands("chat_schedule_release")).toMatchObject([{ id: "s1", countAttempt: false }]))

  await expect(cancelSchedule("s3")).resolves.toMatchObject({ id: "s3", status: "cancelled" })
  expect(commands("chat_schedule_cancel")).toEqual([{ id: "s3" }, { id: "s3" }])
  expect(signal("s3").aborted).toBe(true)
  await waitFor(() => expect(commands("chat_schedule_release")).toMatchObject([
    { id: "s1", countAttempt: false },
    { id: "s3", countAttempt: false },
  ]))
  expect(research).toHaveBeenCalledTimes(2)
  expect(commands("chat_schedule_ack")).toHaveLength(0)
  expect(conversations.get(target.conversationId)?.messages).toEqual([])
  expect(conversations.get(other.conversationId)?.messages).toEqual([])
})

it("lets a bot run finish through the user's own turn while a chat run yields", async () => {
  Reflect.set(SCHEDULE_ENABLED, "chat", true)
  Reflect.set(SCHEDULE_ENABLED, "coding", true)
  const bot = { ...target, id: "s2", mode: "coding" as const, conversationId: codingConversations.create().id }
  const due = [target, bot]
  const ledger = invoke.getMockImplementation()!
  invoke.mockImplementation(async (cmd, input) => {
    if (cmd === "chat_schedule_reconcile") return { due }
    if (cmd === "chat_schedule_due") return due
    return ledger(cmd, input)
  })
  research.mockReturnValue(new Promise(() => {}))
  renderHook(() => useScheduleExecutor(settings, true, true))
  await waitFor(() => expect(research).toHaveBeenCalledTimes(2))
  const signal = (id: string) => research.mock.calls.find(([s]) => s.id === id)![3] as AbortSignal

  beginInteractive()()
  expect(signal("s1").aborted).toBe(true)
  expect(signal("s2").aborted).toBe(false)
})
