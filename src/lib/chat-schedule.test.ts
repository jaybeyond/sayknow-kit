import { describe, expect, it } from "vitest"

import {
  ackNextDueMs,
  claimableOccurrence,
  latestOccurrence,
  MAX_PROMPT_CHARS,
  nextOccurrence,
  occurrenceKey,
  draftProposal,
  hideScheduleDirective,
  resumeNextDueMs,
  SCHEDULE_ENABLED,
  scheduleInstructions,
  takeScheduleDirective,
  type Recurrence,
  type Schedule,
  type ScheduleTarget,
} from "./chat-schedule"

const NY = "America/New_York"
const SEOUL = "Asia/Seoul"
const MIN = 60_000
const utc = (iso: string) => Date.parse(iso)

const daily = (hour: number, minute: number): Recurrence => ({ kind: "daily", hour, minute })
const every = (minutes: number): Recurrence => ({ kind: "everyMinutes", minutes })

function schedule(over: Partial<Schedule>): Schedule {
  return {
    id: "s1",
    mode: "chat",
    conversationId: "c1",
    prompt: "p",
    recurrence: daily(9, 0),
    status: "active",
    nextDueMs: 1,
    lastFiredTs: 0,
    consecutiveFailures: 0,
    targetMissing: false,
    ...over,
  }
}

describe("nextOccurrence", () => {
  it("keeps both schedule mode gates in sync and closed", () => {
    expect(SCHEDULE_ENABLED.chat).toBe(SCHEDULE_ENABLED.coding)
    expect(SCHEDULE_ENABLED.chat).toBe(false)
  })
  it("keeps the local wall clock across the spring-forward switch", () => {
    // 2026-03-07 09:00 EST → 2026-03-08 09:00 EDT is 23 h later.
    expect(nextOccurrence(daily(9, 0), utc("2026-03-07T14:00:00Z"), 0, NY)).toBe(utc("2026-03-08T13:00:00Z"))
  })

  it("moves a time skipped by the DST gap forward and returns to it the next day", () => {
    const skipped = nextOccurrence(daily(2, 30), utc("2026-03-07T12:00:00Z"), 0, NY)
    expect(skipped).toBe(utc("2026-03-08T07:30:00Z")) // 03:30 EDT
    expect(nextOccurrence(daily(2, 30), skipped!, 0, NY)).toBe(utc("2026-03-09T06:30:00Z")) // 02:30 EDT
  })

  it("runs a repeated fall-back time once, on its first pass", () => {
    const first = nextOccurrence(daily(1, 30), utc("2026-10-31T12:00:00Z"), 0, NY)
    expect(first).toBe(utc("2026-11-01T05:30:00Z")) // 01:30 EDT
    expect(nextOccurrence(daily(1, 30), first!, 0, NY)).toBe(utc("2026-11-02T06:30:00Z")) // 01:30 EST next day
  })

  it("finds the weekday in the schedule's time zone", () => {
    // Saturday 2026-12-19 10:00 KST → Monday 2026-12-21 18:30 KST.
    const weekly: Recurrence = { kind: "weekly", weekday: 1, hour: 18, minute: 30 }
    expect(nextOccurrence(weekly, utc("2026-12-19T01:00:00Z"), 0, SEOUL)).toBe(utc("2026-12-21T09:30:00Z"))
    // Same weekday, slot already past → a week later.
    expect(nextOccurrence(weekly, utc("2026-12-21T10:00:00Z"), 0, SEOUL)).toBe(utc("2026-12-28T09:30:00Z"))
  })

  it("keeps the anchor's phase for N-minute intervals", () => {
    const anchor = utc("2026-12-19T00:03:00Z")
    expect(nextOccurrence(every(7), anchor, anchor)).toBe(anchor + 7 * MIN)
    expect(nextOccurrence(every(7), anchor + 20 * MIN, anchor)).toBe(anchor + 21 * MIN)
    expect(nextOccurrence(every(1), anchor + 90_000, anchor)).toBe(anchor + 2 * MIN)
    expect(nextOccurrence(every(7), anchor - MIN, anchor)).toBe(anchor)
  })

  it("is bounded: invalid input, a past one-off and the JS-safe limit give null", () => {
    expect(nextOccurrence(every(0), 0, 1)).toBeNull()
    expect(nextOccurrence(every(1.5), 0, 1)).toBeNull()
    expect(nextOccurrence(daily(24, 0), 0, 1, SEOUL)).toBeNull()
    expect(nextOccurrence({ kind: "once" }, 10, 5)).toBeNull()
    expect(nextOccurrence({ kind: "once" }, 4, 5)).toBe(5)
    const near = Number.MAX_SAFE_INTEGER - MIN
    expect(nextOccurrence(every(2), near, near)).toBeNull()
  })
})

describe("latestOccurrence", () => {
  it("collapses missed daily occurrences into the latest one", () => {
    const anchor = utc("2026-12-16T00:00:00Z") // 09:00 KST three days ago
    expect(latestOccurrence(daily(9, 0), anchor, utc("2026-12-19T03:00:00Z"), SEOUL)).toBe(
      utc("2026-12-19T00:00:00Z"),
    )
  })

  it("collapses missed N-minute occurrences into the latest grid point (N = 1, 7)", () => {
    const anchor = utc("2026-12-19T00:00:00Z")
    expect(latestOccurrence(every(7), anchor, anchor + 73 * MIN)).toBe(anchor + 70 * MIN)
    expect(latestOccurrence(every(1), anchor, anchor + 10 * MIN + 59_000)).toBe(anchor + 10 * MIN)
  })

  it("is null before the anchor and for an unset anchor", () => {
    expect(latestOccurrence(every(7), 1_000_000, 999_999)).toBeNull()
    expect(latestOccurrence(every(7), 0, 1_000_000)).toBeNull()
    expect(latestOccurrence({ kind: "once" }, 5, 5)).toBe(5)
  })

  it("waits for the real grid when Rust's +24 h estimate lands off it across DST", () => {
    // 2026-03-07 09:00 EST + 24 h = 2026-03-08 10:00 EDT, an hour past the slot.
    const offGrid = utc("2026-03-08T14:00:00Z")
    expect(latestOccurrence(daily(9, 0), offGrid, utc("2026-03-08T15:00:00Z"), NY)).toBeNull()
    expect(latestOccurrence(daily(9, 0), offGrid, utc("2026-03-09T13:00:00Z"), NY)).toBe(utc("2026-03-09T13:00:00Z"))
  })
})

describe("claim / ack / resume helpers", () => {
  const anchor = utc("2026-12-19T00:00:00Z")

  it("claims the latest unfired occurrence of an active schedule only", () => {
    const s = schedule({ recurrence: every(5), nextDueMs: anchor })
    expect(claimableOccurrence(s, anchor + 17 * MIN)).toBe(anchor + 15 * MIN)
    expect(claimableOccurrence({ ...s, lastFiredTs: anchor + 15 * MIN }, anchor + 17 * MIN)).toBeNull()
    expect(claimableOccurrence({ ...s, status: "paused" }, anchor + 17 * MIN)).toBeNull()
    expect(claimableOccurrence(s, anchor - 1)).toBeNull()
  })

  it("acks with the phase-keeping next occurrence, even when it is already past", () => {
    expect(ackNextDueMs(every(5), anchor + 15 * MIN)).toBe(anchor + 20 * MIN)
    expect(ackNextDueMs(daily(9, 0), anchor, SEOUL)).toBe(anchor + 86_400_000)
    expect(ackNextDueMs({ kind: "once" }, anchor)).toBeUndefined()
  })

  it("resumes at the latest due occurrence, or keeps the ledger's value", () => {
    const s = schedule({ status: "paused", recurrence: daily(9, 0), nextDueMs: anchor - 3 * 86_400_000 })
    expect(resumeNextDueMs(s, anchor + 60 * MIN, SEOUL)).toBe(anchor)
    expect(resumeNextDueMs({ ...s, nextDueMs: anchor + MIN }, anchor, SEOUL)).toBeUndefined()
    expect(resumeNextDueMs({ ...s, recurrence: { kind: "once" } }, anchor, SEOUL)).toBeUndefined()
    expect(resumeNextDueMs({ ...s, lastFiredTs: anchor }, anchor + 60 * MIN, SEOUL)).toBeUndefined()
  })

  it("keys an occurrence as scheduleId:occurrenceTs", () => {
    expect(occurrenceKey("s1", 42)).toBe("s1:42")
  })
})

describe("draftProposal", () => {
  const now = utc("2026-12-19T01:00:00Z") // Saturday 10:00 KST
  const chat: ScheduleTarget = { mode: "chat", conversationId: "c1" }
  const draft = (recurrence: unknown, at?: string) => ({ prompt: " 새 이슈 조사 ", recurrence, ...(at ? { at } : {}) })

  it("turns each recurrence into the first due time on this machine's clock", () => {
    expect(draftProposal(draft({ kind: "everyMinutes", minutes: 5 }), chat, now, SEOUL)).toEqual({
      mode: "chat",
      conversationId: "c1",
      prompt: "새 이슈 조사",
      recurrence: every(5),
      firstDueMs: now + 5 * MIN,
    })
    expect(draftProposal(draft(every(5), "2026-12-19T10:30"), chat, now, SEOUL)?.firstDueMs).toBe(now + 30 * MIN)
    expect(draftProposal(draft(daily(9, 0)), chat, now, SEOUL)?.firstDueMs).toBe(utc("2026-12-20T00:00:00Z"))
    expect(
      draftProposal(draft({ kind: "weekly", weekday: 1, hour: 9, minute: 0 }), chat, now, SEOUL)?.firstDueMs,
    ).toBe(utc("2026-12-21T00:00:00Z"))
    expect(draftProposal(draft({ kind: "once" }, "2026-12-20 15:00"), chat, now, SEOUL)?.firstDueMs).toBe(
      utc("2026-12-20T06:00:00Z"),
    )
  })

  it("keeps only the recurrence fields the ledger knows", () => {
    const p = draftProposal(draft({ kind: "daily", hour: 9, minute: 0, extra: 1 }), chat, now, SEOUL)
    expect(p?.recurrence).toEqual(daily(9, 0))
  })

  it("refuses anything the ledger would refuse instead of guessing", () => {
    for (const bad of [
      null,
      "매일 9시",
      { prompt: "x" },
      draft({ kind: "everyMinutes", minutes: 0 }),
      draft({ kind: "everyMinutes", minutes: 1.5 }),
      draft({ kind: "daily", hour: 24, minute: 0 }),
      draft({ kind: "hourly" }),
      draft({ kind: "once" }),
      draft({ kind: "once" }, "2026-12-19T09:00"),
      draft({ kind: "once" }, "2026-02-30T09:00"),
      { prompt: "  ", recurrence: every(5) },
      { prompt: "x".repeat(MAX_PROMPT_CHARS + 1), recurrence: every(5) },
    ]) {
      expect(draftProposal(bad, chat, now, SEOUL), JSON.stringify(bad)).toBeNull()
    }
  })

  it("takes the target from the caller and validates it like the ledger", () => {
    const d = draft(every(30))
    expect(draftProposal(d, { mode: "coding", conversationId: "c1" }, now)).toBeNull()
    expect(draftProposal(d, { mode: "coding", conversationId: "c1", cwd: "rel/dir" }, now)).toBeNull()
    expect(draftProposal(d, { mode: "chat", conversationId: "c1", cwd: "/tmp" }, now)).toBeNull()
    expect(draftProposal(d, { mode: "coding", conversationId: "c1", cwd: "/repo" }, now)).toMatchObject({ cwd: "/repo" })
  })

  it("computes a one-off in local time across DST", () => {
    const p = draftProposal(draft({ kind: "once" }, "2026-03-08T03:30"), chat, utc("2026-03-07T17:00:00Z"), NY)
    expect(p?.firstDueMs).toBe(utc("2026-03-08T07:30:00Z"))
  })
})

describe("agent schedule line", () => {
  const line = '<sayknow-schedule>{"prompt":"CI 확인","recurrence":{"kind":"everyMinutes","minutes":5}}</sayknow-schedule>'

  it("strips the line from the reply and returns its payload", () => {
    expect(takeScheduleDirective(`5분마다 확인할게요.\n\n${line}`)).toEqual({
      text: "5분마다 확인할게요.",
      directive: { prompt: "CI 확인", recurrence: { kind: "everyMinutes", minutes: 5 } },
    })
    expect(takeScheduleDirective("확인할게요.\n```\n" + line + "\n```").text).toBe("확인할게요.")
  })

  it("leaves ordinary replies alone and flags a malformed line", () => {
    expect(takeScheduleDirective("그냥 답변")).toEqual({ text: "그냥 답변", directive: undefined })
    expect(takeScheduleDirective("네 <sayknow-schedule>{oops</sayknow-schedule>")).toEqual({ text: "네", directive: null })
  })

  it("hides the line while it streams in", () => {
    expect(hideScheduleDirective("확인할게요.\n<say")).toBe("확인할게요.\n")
    expect(hideScheduleDirective(`확인할게요.\n<sayknow-schedule>{"prompt":"C`)).toBe("확인할게요.\n")
    expect(hideScheduleDirective("a < b")).toBe("a < b")
    // Written first, the line hides and the reply after it shows as it arrives.
    expect(hideScheduleDirective('<sayknow-schedule>{"prompt":"C"}</sayknow-schedule>\n요청했어요')).toBe("요청했어요")
    expect(hideScheduleDirective('<sayknow-schedule>{"prompt":"C"}</sayknow-schedule>\n')).toBe("")
  })

  it("tells the model the local time it must schedule against", () => {
    const text = scheduleInstructions("chat", utc("2026-12-19T01:00:00Z"), SEOUL)
    expect(text).toContain("Current local time: 2026-12-19T10:00 (Saturday, Asia/Seoul).")
    expect(text).toContain("<sayknow-schedule>")
  })

  it("asks for approval and describes each mode's run", () => {
    const chat = scheduleInstructions("chat", 0, SEOUL)
    const coding = scheduleInstructions("coding", 0, SEOUL)
    for (const text of [chat, coding]) expect(text).toContain("nothing is scheduled until they approve")
    expect(chat).toContain("read-only")
    expect(coding).toContain("with all your tools")
    expect(coding).not.toContain("read-only")
  })
})
