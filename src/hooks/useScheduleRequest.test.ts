/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"

const invoke = vi.hoisted(() => vi.fn())
vi.mock("@tauri-apps/api/core", () => ({ invoke }))

import { useScheduleRequest } from "./useScheduleRequest"

const draft = (terminal?: string) => ({
  prompt: "check",
  recurrence: { kind: "everyMinutes", minutes: 5 },
  ...(terminal ? { terminal } : {}),
})
const terminals = [
  { handle: "term_01", title: "Korean Greeting", worktreePath: "/Dev/X" },
  { handle: "term_02", title: "SKC: Checkpoint", worktreePath: "/Dev/X" },
]
const created = () => invoke.mock.calls.filter(([cmd]) => cmd === "chat_schedule_create").map(([, a]) => a.input)
const hook = () => renderHook(() => useScheduleRequest({ mode: "chat", conversationId: "c1", canSchedule: true }))

beforeEach(() => {
  invoke.mockReset()
  invoke.mockImplementation(async (cmd: string) =>
    cmd === "orca_terminal_list" ? terminals : cmd === "chat_request_notification_permission" ? true : {},
  )
})

it("opens the approval dialog for the agent's schedule without creating it", async () => {
  const { result } = hook()
  await act(async () => {
    expect(await result.current.propose(draft("2"), "c1")).toBe(true)
  })
  expect(result.current.proposal).toMatchObject({
    conversationId: "c1", prompt: "check", terminal: { handle: "term_02", title: "SKC: Checkpoint" },
  })
  expect(created()).toEqual([])
})

it("opens nothing for an unclear terminal, another conversation, or when scheduling is off", async () => {
  const { result } = hook()
  await act(async () => {
    expect(await result.current.propose(draft("X"), "c1")).toBe(false)
  })
  expect(result.current.noticeKey).toBe("schedule.terminalNotFound")
  await act(async () => {
    expect(await result.current.propose(draft(), "c2")).toBe(false)
  })
  expect(result.current.proposal).toBeNull()
  const off = renderHook(() => useScheduleRequest({ mode: "coding", conversationId: "c1", canSchedule: false }))
  await act(async () => {
    expect(await off.result.current.propose(draft(), "c1")).toBe(false)
  })
  expect(off.result.current.noticeKey).toBe("schedule.unavailable")
  expect(off.result.current.proposal).toBeNull()
  expect(created()).toEqual([])
})

it("puts the manual form's draft on the same dialog", async () => {
  const { result } = hook()
  await act(async () => {
    expect(await result.current.proposeFromForm(draft())).toBe(true)
  })
  expect(result.current.proposal).toMatchObject({ prompt: "check" })
  expect(created()).toEqual([])
})
