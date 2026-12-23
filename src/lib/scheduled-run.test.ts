/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { invokeMock, researchMock } = vi.hoisted(() => ({ invokeMock: vi.fn(), researchMock: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }))
vi.mock("./scheduled-research", () => ({ researchScheduled: researchMock }))

import type { Settings } from "@/hooks/useSettings"
import { translate } from "@/i18n"
import { codingConversations, conversations } from "./chat-history"
import { deliverScheduledMessage } from "./chat-delivery"
import type { ClaimResult, Schedule, ScheduleMode } from "./chat-schedule"
import { runScheduled } from "./scheduled-run"

const OWNER = "owner-1"
const HOUR = 3_600_000
const settings = { uiLocale: "en" } as unknown as Settings
const stores = { chat: conversations, coding: codingConversations }

let claim: ClaimResult
let lease: boolean

const granted = (attempt: number, action: "run" | "reportOnly" = "run"): ClaimResult => ({
  status: "granted",
  attempt,
  action,
  leaseUntilMs: Date.now() + HOUR,
})

const args = (cmd: string) => invokeMock.mock.calls.filter(([c]) => c === cmd).map(([, a]) => a)
const order = () => invokeMock.mock.calls.map(([c]) => c as string)
const messages = (mode: ScheduleMode, id: string) => stores[mode].get(id)!.messages
/** Research that ignores its signal and never settles. */
const hang = () => researchMock.mockReturnValue(new Promise(() => {}))
const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

function schedule(over: Partial<Schedule> = {}): Schedule {
  const mode = over.mode ?? "chat"
  return {
    id: "s1",
    mode,
    conversationId: stores[mode].create().id,
    prompt: "check the release notes",
    recurrence: { kind: "everyMinutes", minutes: 60 },
    status: "active",
    nextDueMs: Date.now() - 1_000,
    lastFiredTs: 0,
    consecutiveFailures: 0,
    targetMissing: false,
    ...over,
  }
}

beforeEach(() => {
  localStorage.clear()
  Reflect.set(window, "__TAURI_INTERNALS__", {})
  claim = granted(1)
  lease = true
  invokeMock.mockReset()
  invokeMock.mockImplementation(async (cmd: string) => {
    switch (cmd) {
      case "chat_schedule_claim":
        return claim
      case "chat_schedule_check_lease":
        return lease
      case "chat_schedule_ack":
      case "chat_schedule_release":
        return "accepted"
      default:
        return undefined
    }
  })
  researchMock.mockReset()
  researchMock.mockResolvedValue({ kind: "ok", content: "findings", model: "m" })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__")
})

describe("runScheduled", () => {
  it("runs only the latest occurrence after a long sleep and acks the next phase", async () => {
    const anchor = Date.now() - 5.5 * HOUR
    const s = schedule({ nextDueMs: anchor })
    await runScheduled(s, settings, OWNER, new AbortController().signal)

    const latest = anchor + 5 * HOUR
    expect(args("chat_schedule_claim")).toEqual([{ id: "s1", occurrenceTs: latest, owner: OWNER }])
    expect(researchMock).toHaveBeenCalledTimes(1)
    expect(researchMock.mock.calls[0][0]).toMatchObject({ id: "s1" })
    expect(messages("chat", s.conversationId)).toHaveLength(1)
    expect(messages("chat", s.conversationId)[0]).toMatchObject({
      content: "findings",
      scheduled: { scheduleId: "s1", occurrenceKey: `s1:${latest}`, outcome: "ok" },
    })
    expect(args("chat_schedule_ack")).toEqual([
      expect.objectContaining({
        id: "s1",
        occurrenceTs: latest,
        owner: OWNER,
        attempt: 1,
        outcome: expect.objectContaining({ kind: "ok" }),
        nextDueMs: latest + HOUR,
      }),
    ])
    expect(args("chat_schedule_release")).toHaveLength(0)
  })

  it("marks a missing target before any claim and never researches", async () => {
    await runScheduled(schedule({ conversationId: "gone" }), settings, OWNER, new AbortController().signal)

    expect(args("chat_schedule_mark_missing")).toEqual([{ id: "s1" }])
    const seq = order()
    const claimAt = seq.indexOf("chat_schedule_claim")
    if (claimAt >= 0) expect(seq.indexOf("chat_schedule_mark_missing")).toBeLessThan(claimAt)
    expect(researchMock).not.toHaveBeenCalled()
    expect(args("chat_schedule_ack")).toHaveLength(0)
  })

  it("acks an occurrence already saved before a crash without researching again", async () => {
    const s = schedule()
    await deliverScheduledMessage({
      mode: "chat",
      conversationId: s.conversationId,
      scheduleId: "s1",
      occurrenceTs: s.nextDueMs,
      outcome: "ok",
      content: "saved before crash",
      locale: "en",
    })
    claim = granted(2)
    await runScheduled(s, settings, OWNER, new AbortController().signal)

    expect(researchMock).not.toHaveBeenCalled()
    expect(messages("chat", s.conversationId)).toHaveLength(1)
    expect(args("chat_schedule_ack")).toEqual([
      expect.objectContaining({
        id: "s1",
        occurrenceTs: s.nextDueMs,
        owner: OWNER,
        attempt: 2,
        outcome: expect.objectContaining({ kind: "ok" }),
      }),
    ])
  })
  it("settles a saved but unacknowledged result before claiming the latest after sleep", async () => {
    const s = schedule({ nextDueMs: Date.now() - 3.5 * HOUR })
    const old = s.nextDueMs
    s.inflight = { occurrenceTs: old, owner: "previous", attempt: 1, leaseUntilMs: old + 240_000 }
    await deliverScheduledMessage({
      mode: "chat", conversationId: s.conversationId, scheduleId: s.id,
      occurrenceTs: old, outcome: "ok", content: "saved", locale: "en",
    })
    invokeMock.mockClear()
    await runScheduled(s, settings, OWNER, new AbortController().signal)
    const latest = old + 3 * HOUR
    const sequence = invokeMock.mock.calls
      .filter(([cmd]) => cmd === "chat_schedule_claim" || cmd === "chat_schedule_ack")
      .map(([cmd, input]) => [cmd, input.occurrenceTs, input.owner])
    expect(sequence).toEqual([
      ["chat_schedule_claim", old, OWNER], ["chat_schedule_ack", old, OWNER],
      ["chat_schedule_claim", latest, OWNER], ["chat_schedule_ack", latest, OWNER],
    ])
    expect(researchMock).toHaveBeenCalledTimes(1)
    expect(messages("chat", s.conversationId).map((m) => m.content)).toEqual(["saved", "findings"])
  })

  it("does nothing on a rejected claim", async () => {
    const s = schedule()
    claim = { status: "rejected", reason: "stale" }
    await runScheduled(s, settings, OWNER, new AbortController().signal)

    expect(researchMock).not.toHaveBeenCalled()
    expect(messages("chat", s.conversationId)).toHaveLength(0)
    expect(args("chat_schedule_ack")).toHaveLength(0)
    expect(args("chat_schedule_release")).toHaveLength(0)
  })

  it("does not deliver after the lease is lost", async () => {
    const s = schedule()
    lease = false
    await runScheduled(s, settings, OWNER, new AbortController().signal)

    expect(args("chat_schedule_check_lease")).not.toHaveLength(0)
    expect(messages("chat", s.conversationId)).toHaveLength(0)
    expect(args("chat_schedule_ack")).toHaveLength(0)
  })

  it("releases three retryable failures, then reports once as undelivered when storage fails", async () => {
    const s = schedule()
    researchMock.mockResolvedValue({ kind: "retry" })
    for (const attempt of [1, 2, 3]) {
      claim = granted(attempt)
      await runScheduled(s, settings, OWNER, new AbortController().signal)
    }
    expect(args("chat_schedule_release")).toEqual(
      [1, 2, 3].map((attempt) => ({ id: "s1", occurrenceTs: s.nextDueMs, owner: OWNER, attempt, countAttempt: true })),
    )
    expect(args("chat_schedule_ack")).toHaveLength(0)
    expect(messages("chat", s.conversationId)).toHaveLength(0)

    claim = granted(4, "reportOnly")
    const quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError")
    })
    await runScheduled(s, settings, OWNER, new AbortController().signal)
    quota.mockRestore()

    expect(researchMock).toHaveBeenCalledTimes(3)
    expect(messages("chat", s.conversationId)).toHaveLength(0)
    expect(args("chat_schedule_release")).toHaveLength(3)
    expect(args("chat_schedule_ack")).toEqual([
      expect.objectContaining({
        id: "s1",
        occurrenceTs: s.nextDueMs,
        owner: OWNER,
        attempt: 4,
        outcome: expect.objectContaining({ kind: "undelivered" }),
      }),
    ])
  })

  it("reports a final failure without researching", async () => {
    const s = schedule()
    claim = granted(4, "reportOnly")
    await runScheduled(s, settings, OWNER, new AbortController().signal)

    expect(researchMock).not.toHaveBeenCalled()
    expect(messages("chat", s.conversationId)).toHaveLength(1)
    expect(messages("chat", s.conversationId)[0].scheduled).toMatchObject({ scheduleId: "s1", outcome: "failed" })
    expect(args("chat_schedule_ack")).toEqual([
      expect.objectContaining({ attempt: 4, owner: OWNER, outcome: expect.objectContaining({ kind: "failed" }) }),
    ])
  })

  it.each([
    ["chat", 180_000],
    ["coding", 600_000],
  ] as const)("times out a hung %s research after %ims and releases a counted attempt", async (mode, limit) => {
    vi.useFakeTimers()
    const s = schedule({ mode, ...(mode === "coding" ? { cwd: "/tmp/project" } : {}) })
    hang()
    const run = runScheduled(s, settings, OWNER, new AbortController().signal)
    await flush()
    expect(researchMock).toHaveBeenCalledTimes(1)
    const signal = researchMock.mock.calls[0][3] as AbortSignal

    await vi.advanceTimersByTimeAsync(limit - 1)
    expect(signal.aborted).toBe(false)
    expect(args("chat_schedule_release")).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    await run
    expect(signal.aborted).toBe(true)
    expect(args("chat_schedule_release")).toEqual([
      { id: "s1", occurrenceTs: s.nextDueMs, owner: OWNER, attempt: 1, countAttempt: true },
    ])
    expect(args("chat_schedule_ack")).toHaveLength(0)
    expect(messages(mode, s.conversationId)).toHaveLength(0)
  })

  it("releases an uncounted attempt when preempted", async () => {
    const s = schedule()
    hang()
    const preempt = new AbortController()
    const run = runScheduled(s, settings, OWNER, preempt.signal)
    await flush()
    expect(researchMock).toHaveBeenCalledTimes(1)
    preempt.abort()
    await run

    expect((researchMock.mock.calls[0][3] as AbortSignal).aborted).toBe(true)
    expect(args("chat_schedule_release")).toEqual([
      { id: "s1", occurrenceTs: s.nextDueMs, owner: OWNER, attempt: 1, countAttempt: false },
    ])
    expect(args("chat_schedule_ack")).toHaveLength(0)
    expect(messages("chat", s.conversationId)).toHaveLength(0)
  })

  it("marks a target missing before the claim, then runs normally once it returns", async () => {
    const s = schedule()
    vi.spyOn(conversations, "get").mockReturnValueOnce(null)
    await runScheduled(s, settings, OWNER, new AbortController().signal)

    expect(args("chat_schedule_mark_missing")).toEqual([{ id: "s1" }])
    expect(args("chat_schedule_claim")).toHaveLength(0)
    expect(researchMock).not.toHaveBeenCalled()

    await runScheduled({ ...s, targetMissing: true }, settings, OWNER, new AbortController().signal)

    expect(args("chat_schedule_mark_missing")).toHaveLength(1)
    expect(args("chat_schedule_claim")).toEqual([{ id: "s1", occurrenceTs: s.nextDueMs, owner: OWNER }])
    expect(researchMock).toHaveBeenCalledTimes(1)
    expect(messages("chat", s.conversationId)).toHaveLength(1)
    expect(messages("chat", s.conversationId)[0].scheduled).toMatchObject({
      scheduleId: "s1",
      occurrenceKey: `s1:${s.nextDueMs}`,
      outcome: "ok",
    })
    expect(args("chat_schedule_ack")).toEqual([
      expect.objectContaining({ attempt: 1, outcome: { kind: "ok" }, nextDueMs: s.nextDueMs + HOUR }),
    ])
  })

  it("releases uncounted and marks missing when the target vanishes after the claim, then runs once it returns", async () => {
    const s = schedule()
    const real = conversations.get.bind(conversations)
    vi.spyOn(conversations, "get").mockImplementationOnce(real).mockReturnValueOnce(null)
    await runScheduled(s, settings, OWNER, new AbortController().signal)

    expect(researchMock).not.toHaveBeenCalled()
    expect(order().filter((c) => c.startsWith("chat_schedule_"))).toEqual([
      "chat_schedule_claim",
      "chat_schedule_release",
      "chat_schedule_mark_missing",
    ])
    expect(args("chat_schedule_release")).toEqual([
      { id: "s1", occurrenceTs: s.nextDueMs, owner: OWNER, attempt: 1, countAttempt: false },
    ])

    claim = granted(2)
    await runScheduled({ ...s, targetMissing: true }, settings, OWNER, new AbortController().signal)

    expect(researchMock).toHaveBeenCalledTimes(1)
    expect(messages("chat", s.conversationId)).toHaveLength(1)
    expect(args("chat_schedule_mark_missing")).toHaveLength(1)
    expect(args("chat_schedule_ack")).toEqual([
      expect.objectContaining({ occurrenceTs: s.nextDueMs, attempt: 2, outcome: { kind: "ok" } }),
    ])
  })

  it("re-acks a stored failure whose ack was lost, without a new model request", async () => {
    const previous = Date.now() - 2 * HOUR
    const s = schedule({
      lastFiredTs: previous,
      lastOutcome: { occurrenceTs: previous, kind: "failed", reason: "provider_auth" },
      consecutiveFailures: 1,
    })
    const base = invokeMock.getMockImplementation()!
    invokeMock.mockImplementation(async (cmd: string, a?: unknown) => {
      if (cmd === "chat_schedule_ack") throw new Error("ack lost")
      return base(cmd, a)
    })
    await expect(runScheduled(s, settings, OWNER, new AbortController().signal, false)).rejects.toThrow("ack lost")
    invokeMock.mockImplementation(base)

    expect(messages("chat", s.conversationId)).toHaveLength(1)
    expect(messages("chat", s.conversationId)[0].scheduled).toMatchObject({ outcome: "failed" })

    claim = granted(2)
    await runScheduled(s, settings, OWNER, new AbortController().signal)

    expect(researchMock).not.toHaveBeenCalled()
    expect(messages("chat", s.conversationId)).toHaveLength(1)
    expect(args("chat_schedule_release")).toHaveLength(0)
    expect(args("chat_schedule_ack")).toEqual([
      expect.objectContaining({ attempt: 1, outcome: { kind: "failed", reason: "provider_auth" } }),
      expect.objectContaining({
        id: "s1",
        occurrenceTs: s.nextDueMs,
        owner: OWNER,
        attempt: 2,
        outcome: { kind: "failed", reason: "provider_auth" },
        nextDueMs: s.nextDueMs + HOUR,
      }),
    ])
  })

  it("releases a counted attempt when the first save fails and stores the next attempt's result", async () => {
    const s = schedule()
    const quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError")
    })
    await runScheduled(s, settings, OWNER, new AbortController().signal)
    quota.mockRestore()

    expect(researchMock).toHaveBeenCalledTimes(1)
    expect(messages("chat", s.conversationId)).toHaveLength(0)
    expect(args("chat_schedule_release")).toEqual([
      { id: "s1", occurrenceTs: s.nextDueMs, owner: OWNER, attempt: 1, countAttempt: true },
    ])
    expect(args("chat_schedule_ack")).toHaveLength(0)

    claim = granted(2)
    researchMock.mockResolvedValue({ kind: "ok", content: "findings again", model: "m" })
    await runScheduled(s, settings, OWNER, new AbortController().signal)

    expect(researchMock).toHaveBeenCalledTimes(2)
    expect(messages("chat", s.conversationId)).toHaveLength(1)
    expect(messages("chat", s.conversationId)[0]).toMatchObject({
      content: "findings again",
      model: "m",
      scheduled: { scheduleId: "s1", occurrenceKey: `s1:${s.nextDueMs}`, outcome: "ok" },
    })
    expect(args("chat_schedule_release")).toHaveLength(1)
    expect(args("chat_schedule_ack")).toEqual([
      expect.objectContaining({ occurrenceTs: s.nextDueMs, attempt: 2, outcome: { kind: "ok" } }),
    ])
  })

  it("fails terminally on the first attempt without a credential and never calls the model", async () => {
    const s = schedule()
    await runScheduled(s, settings, OWNER, new AbortController().signal, false)

    expect(researchMock).not.toHaveBeenCalled()
    expect(order().filter((c) => c.startsWith("chat_schedule_"))).toEqual([
      "chat_schedule_claim",
      "chat_schedule_check_lease",
      "chat_schedule_ack",
    ])
    expect(messages("chat", s.conversationId)).toHaveLength(1)
    expect(messages("chat", s.conversationId)[0]).toMatchObject({
      content: translate("en", "setup.notConnected.body"),
      scheduled: { scheduleId: "s1", occurrenceKey: `s1:${s.nextDueMs}`, outcome: "failed" },
    })
    expect(args("chat_schedule_release")).toHaveLength(0)
    expect(args("chat_schedule_ack")).toEqual([
      {
        id: "s1",
        occurrenceTs: s.nextDueMs,
        owner: OWNER,
        attempt: 1,
        outcome: { kind: "failed", reason: "provider_auth" },
        nextDueMs: s.nextDueMs + HOUR,
      },
    ])
  })

  it("stores coding mode scheduled results in coding conversations with the requested model and zero ACP calls", async () => {
    const s = schedule({ mode: "coding" })
    researchMock.mockResolvedValue({ kind: "ok", content: "coding report", model: "anthropic/claude-sonnet-4" })

    await runScheduled(s, settings, OWNER, new AbortController().signal)

    expect(messages("coding", s.conversationId)).toHaveLength(1)
    expect(messages("coding", s.conversationId)[0]).toMatchObject({
      content: "coding report",
      model: "anthropic/claude-sonnet-4",
      scheduled: { scheduleId: "s1", occurrenceKey: `s1:${s.nextDueMs}`, outcome: "ok" },
    })
    const invoked = order()
    expect(invoked.some((cmd) => cmd.startsWith("skc_session_") || cmd === "skc_prompt")).toBe(false)
  })
})
