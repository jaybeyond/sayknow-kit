/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { invokeMock, chatMock } = vi.hoisted(() => ({ invokeMock: vi.fn(), chatMock: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }))
vi.mock("@/lib/openrouter", async () => {
  const actual = await vi.importActual<typeof import("@/lib/openrouter")>("@/lib/openrouter")
  return { ...actual, chat: (...args: unknown[]) => chatMock(...args) }
})

import { useChat } from "@/hooks/useChat"
import type { ChatMessage } from "./openrouter"
import { codingConversations, conversations, type ChatMsg } from "./chat-history"
import {
  SCHEDULED_MAX_CHARS,
  cancelSchedulesForConversation,
  deliverScheduledMessage,
  keepScheduled,
  mergeConsecutiveRoles,
  previousTurn,
  withoutTrailingScheduled,
} from "./chat-delivery"

const base = {
  mode: "chat" as const,
  scheduleId: "s1",
  occurrenceTs: 1_000,
  outcome: "ok" as const,
  content: "scheduled result",
  locale: "en" as const,
}

function tauri(on: boolean) {
  if (on) Reflect.set(window, "__TAURI_INTERNALS__", {})
  else Reflect.deleteProperty(window, "__TAURI_INTERNALS__")
}

const notifyCalls = () => invokeMock.mock.calls.filter(([cmd]) => cmd === "chat_notify_message")

beforeEach(() => {
  localStorage.clear()
  invokeMock.mockReset()
  invokeMock.mockResolvedValue(undefined)
  chatMock.mockReset()
  tauri(true)
})

afterEach(() => {
  vi.restoreAllMocks()
  tauri(false)
})

describe("deliverScheduledMessage", () => {
  it("stores one message per occurrence and notifies only after read-back", async () => {
    const conv = conversations.create()
    const first = await deliverScheduledMessage({ ...base, conversationId: conv.id })
    const again = await deliverScheduledMessage({ ...base, conversationId: conv.id })

    expect(first.status).toBe("delivered")
    expect(again.status).toBe("delivered")
    if (first.status !== "delivered" || again.status !== "delivered") return
    expect(first.existing).toBe(false)
    expect(again.existing).toBe(true)
    expect(again.message.id).toBe(first.message.id)

    const stored = conversations.get(conv.id)!.messages
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({
      role: "assistant",
      researched: true,
      scheduled: { scheduleId: "s1", occurrenceKey: "s1:1000", outcome: "ok" },
    })
    // Native side dedupes by message id; both calls carry the same id and no body.
    expect(notifyCalls()).toEqual([
      ["chat_notify_message", { messageId: first.message.id, title: "New reply" }],
      ["chat_notify_message", { messageId: first.message.id, title: "New reply" }],
    ])
  })

  it("resolves delivery while the native notification is still pending", async () => {
    // Never settles: delivery must not wait on it (fire-and-forget).
    invokeMock.mockReturnValue(new Promise(() => {}))
    const conv = conversations.create()
    const first = await deliverScheduledMessage({ ...base, conversationId: conv.id })
    const again = await deliverScheduledMessage({ ...base, conversationId: conv.id })

    expect(first).toMatchObject({ status: "delivered", existing: false })
    expect(again).toMatchObject({ status: "delivered", existing: true })
    expect(conversations.get(conv.id)!.messages).toHaveLength(1)
    expect(notifyCalls()).toHaveLength(2)
  })

  it("reports a missing conversation without storing, notifying or cancelling", async () => {
    const result = await deliverScheduledMessage({ ...base, conversationId: "gone" })
    expect(result).toEqual({ status: "missing" })
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("treats an empty store as missing, never as deleted", async () => {
    conversations.create()
    localStorage.setItem("sayknow:conversations", "[]")
    const result = await deliverScheduledMessage({ ...base, conversationId: "any" })
    expect(result.status).toBe("missing")
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("is undelivered when the write does not land", async () => {
    const conv = conversations.create()
    const quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError")
    })
    const result = await deliverScheduledMessage({ ...base, conversationId: conv.id })
    quota.mockRestore()

    expect(result).toEqual({ status: "undelivered" })
    expect(conversations.get(conv.id)!.messages).toHaveLength(0)
    expect(notifyCalls()).toHaveLength(0)
  })

  it("keeps the message when the notification fails", async () => {
    invokeMock.mockRejectedValue(new Error("denied"))
    const conv = conversations.create()
    const result = await deliverScheduledMessage({ ...base, conversationId: conv.id })
    expect(result.status).toBe("delivered")
    expect(conversations.get(conv.id)!.messages).toHaveLength(1)
  })

  it("needs no IPC outside Tauri", async () => {
    tauri(false)
    const conv = conversations.create()
    const result = await deliverScheduledMessage({ ...base, conversationId: conv.id })
    await cancelSchedulesForConversation("chat", conv.id)
    expect(result.status).toBe("delivered")
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("caps results at 8,000 characters", async () => {
    const conv = conversations.create()
    await deliverScheduledMessage({ ...base, conversationId: conv.id, content: "x".repeat(9_000) })
    const content = conversations.get(conv.id)!.messages[0].content
    expect(content).toHaveLength(SCHEDULED_MAX_CHARS)
    expect(content.endsWith("…")).toBe(true)
  })

  it("stays inside the 200-message window", async () => {
    const conv = conversations.create()
    const full: ChatMsg[] = Array.from({ length: 200 }, (_, i) => ({
      id: `m${i}`,
      role: i % 2 ? "assistant" : "user",
      content: String(i),
      ts: i,
    }))
    conversations.setMessages(conv.id, full)
    const result = await deliverScheduledMessage({ ...base, conversationId: conv.id })
    const stored = conversations.get(conv.id)!.messages
    expect(result.status).toBe("delivered")
    expect(stored).toHaveLength(200)
    expect(stored.at(-1)?.scheduled?.occurrenceKey).toBe("s1:1000")
    expect(stored[0].id).toBe("m1")
  })

  it("delivers to a background conversation without switching", async () => {
    const target = conversations.create()
    const active = conversations.create()
    await deliverScheduledMessage({ ...base, conversationId: target.id })
    expect(conversations.currentId()).toBe(active.id)
    expect(conversations.get(active.id)!.messages).toHaveLength(0)
  })

  it("writes coding results to the coding store only", async () => {
    const conv = codingConversations.create()
    const result = await deliverScheduledMessage({ ...base, mode: "coding", conversationId: conv.id })
    expect(result.status).toBe("delivered")
    expect(codingConversations.get(conv.id)!.messages).toHaveLength(1)
    expect(conversations.list()).toHaveLength(0)
  })
})

describe("cancelSchedulesForConversation", () => {
  it("rejects when the native cancel fails", async () => {
    invokeMock.mockRejectedValue("ledger unavailable")
    await expect(cancelSchedulesForConversation("coding", "c1")).rejects.toBe("ledger unavailable")
    expect(invokeMock).toHaveBeenCalledWith("chat_schedule_cancel_for_conversation", {
      mode: "coding",
      conversationId: "c1",
    })
  })
})

describe("history helpers", () => {
  const msg = (id: string, role: ChatMsg["role"], scheduled = false): ChatMsg => ({
    id,
    role,
    content: id,
    ts: 0,
    ...(scheduled ? { scheduled: { scheduleId: "s", occurrenceKey: `s:${id}`, outcome: "ok" as const } } : {}),
  })

  it("merges consecutive same-role turns but never system", () => {
    const merged = mergeConsecutiveRoles([
      { role: "system", content: "a" },
      { role: "system", content: "b" },
      { role: "user", content: "q" },
      { role: "assistant", content: "scheduled" },
      { role: "assistant", content: "reply" },
      { role: "user", content: "next", images: [{ data: "x" } as never] },
      { role: "user", content: "more" },
    ] satisfies ChatMessage[])
    expect(merged.map((m) => [m.role, m.content])).toEqual([
      ["system", "a"],
      ["system", "b"],
      ["user", "q"],
      ["assistant", "scheduled\n\nreply"],
      ["user", "next\n\nmore"],
    ])
    expect(merged.at(-1)?.images).toHaveLength(1)
  })

  it("skips scheduled results when finding the answered turn", () => {
    const list = [msg("u", "user"), msg("s", "assistant", true), msg("a", "assistant")]
    expect(previousTurn(list, 2)?.id).toBe("u")
    expect(previousTurn([msg("a0", "assistant"), msg("a", "assistant")], 1)?.role).toBe("assistant")
  })

  it("keeps later scheduled results through truncation", () => {
    const list = [msg("u", "user"), msg("a", "assistant"), msg("s", "assistant", true), msg("u2", "user")]
    expect(keepScheduled(list, 1).map((m) => m.id)).toEqual(["u", "s"])
    expect(withoutTrailingScheduled(keepScheduled(list, 1)).map((m) => m.id)).toEqual(["u"])
  })
})

describe("useChat with scheduled results", () => {
  const args = {
    apiKey: "key",
    baseURL: "https://example.invalid",
    provider: "openrouter" as const,
    model: "m",
    uiLocale: "en" as const,
  }

  it("keeps the conversation and shows the error when native cancel fails", async () => {
    const conv = conversations.create()
    invokeMock.mockRejectedValue(new Error("ledger unavailable"))
    const { result } = renderHook(() => useChat(args))
    let deleted: boolean | undefined
    await act(async () => {
      deleted = await result.current.deleteConversation(conv.id)
    })
    expect(deleted).toBe(false)
    expect(conversations.get(conv.id)).not.toBeNull()
    expect(result.current.error).toBe("ledger unavailable")
  })

  it("cancels the conversation's schedules before an explicit delete", async () => {
    invokeMock.mockResolvedValueOnce([])
    const conv = conversations.create()
    const { result } = renderHook(() => useChat(args))
    await act(async () => {
      await result.current.deleteConversation(conv.id)
    })
    expect(invokeMock).toHaveBeenCalledWith("chat_schedule_cancel_for_conversation", {
      mode: "chat",
      conversationId: conv.id,
    })
    expect(conversations.get(conv.id)).toBeNull()
  })

  it("shows a delivery in the same window without switching conversations", async () => {
    const target = conversations.create()
    const active = conversations.create()
    const { result } = renderHook(() => useChat(args))
    await act(async () => {
      await deliverScheduledMessage({ ...base, conversationId: target.id })
    })
    expect(result.current.current?.id).toBe(active.id)
    expect(result.current.list.find((c) => c.id === target.id)?.messages).toHaveLength(1)
  })

  it("regenerate skips scheduled results and preserves them", async () => {
    const conv = conversations.create()
    conversations.appendMessage(conv.id, { role: "user", content: "question" })
    await deliverScheduledMessage({ ...base, conversationId: conv.id })
    const answer = conversations.appendMessage(conv.id, { role: "assistant", content: "old" })
    const scheduledId = conversations.get(conv.id)!.messages[1].id
    chatMock.mockResolvedValue({ content: "new", model: "m" })

    const { result } = renderHook(() => useChat(args))
    await act(async () => {
      await result.current.regenerate(scheduledId)
    })
    expect(chatMock).not.toHaveBeenCalled()

    await act(async () => {
      await result.current.regenerate(answer.id)
    })
    const sent = chatMock.mock.calls[0][0].messages as ChatMessage[]
    expect(sent.map((m) => [m.role, m.content])).toEqual([
      ["system", expect.any(String)],
      ["user", "question"],
    ])
    expect(conversations.get(conv.id)!.messages.map((m) => m.content)).toEqual([
      "question",
      "scheduled result",
      "new",
    ])
  })

  it("edit keeps scheduled results that arrived after the edited turn", async () => {
    const conv = conversations.create()
    const user = conversations.appendMessage(conv.id, { role: "user", content: "first" })
    conversations.appendMessage(conv.id, { role: "assistant", content: "reply" })
    await deliverScheduledMessage({ ...base, conversationId: conv.id })
    chatMock.mockResolvedValue({ content: "answer", model: "m" })

    const { result } = renderHook(() => useChat(args))
    await act(async () => {
      await result.current.editAndResend(user.id, "edited")
    })
    expect(conversations.get(conv.id)!.messages.map((m) => m.content)).toEqual([
      "scheduled result",
      "edited",
      "answer",
    ])
  })

  it("never sends scheduled output to Cursor", async () => {
    const conv = conversations.create()
    conversations.appendMessage(conv.id, { role: "user", content: "first" })
    conversations.appendMessage(conv.id, { role: "assistant", content: "reply" })
    await deliverScheduledMessage({ ...base, conversationId: conv.id, content: "SECRET-SCHEDULED" })
    chatMock.mockResolvedValue({ content: "ok", model: "composer-1" })

    const { result } = renderHook(() => useChat({ ...args, provider: "oauth:cursor" }))
    await act(async () => {
      await result.current.send("next")
    })
    const sent = chatMock.mock.calls[0][0].messages as ChatMessage[]
    expect(sent.some((m) => m.content.includes("SECRET-SCHEDULED"))).toBe(false)
    expect(sent.at(-1)).toMatchObject({ role: "user", content: "next" })
  })

  it("notifies once after an ordinary reply is stored", async () => {
    chatMock.mockResolvedValue({ content: "hello", model: "m" })
    const { result } = renderHook(() => useChat(args))
    await act(async () => {
      await result.current.send("hi")
    })
    const saved = result.current.messages.at(-1)!
    await waitFor(() =>
      expect(notifyCalls()).toEqual([["chat_notify_message", { messageId: saved.id, title: "New reply" }]]),
    )
  })
})
