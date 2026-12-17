/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * localStorage that starts refusing writes past a byte budget, the way the
 * real one does at ~5 MB. Lets the eviction order be asserted without
 * generating megabytes of base64.
 */
function limitedStorage(limit: number) {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (v.length > limit) throw new DOMException("quota", "QuotaExceededError")
      map.set(k, v)
    },
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size
    },
  }
}

const big = "x".repeat(400)

describe("chat history with images", () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubGlobal("localStorage", limitedStorage(1_600))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("keeps images when they fit", async () => {
    const { conversations } = await import("./chat-history")
    const conv = conversations.create()
    conversations.appendMessage(conv.id, {
      role: "user",
      content: "look",
      images: [{ id: "a", mimeType: "image/png", data: "AAAA", width: 1, height: 1 }],
    })
    expect(conversations.get(conv.id)?.messages[0].images?.[0].data).toBe("AAAA")
  })

  it("sheds the oldest image payload first and keeps every message's text", async () => {
    const { conversations } = await import("./chat-history")
    const conv = conversations.create()
    conversations.appendMessage(conv.id, {
      role: "user",
      content: "first",
      images: [{ id: "a", mimeType: "image/png", data: big, width: 1, height: 1 }],
    })
    conversations.appendMessage(conv.id, {
      role: "user",
      content: "second",
      images: [{ id: "b", mimeType: "image/png", data: big, width: 1, height: 1 }],
    })
    // Third one pushes the record past the budget.
    conversations.appendMessage(conv.id, {
      role: "user",
      content: "third",
      images: [{ id: "c", mimeType: "image/png", data: big, width: 1, height: 1 }],
    })

    const stored = conversations.get(conv.id)
    expect(stored?.messages.map((m) => m.content)).toEqual(["first", "second", "third"])
    // The slot survives so the bubble can explain itself; only the bytes go.
    expect(stored?.messages[0].images?.[0]).toMatchObject({ id: "a", data: "" })
    expect(stored?.messages[2].images?.[0].data).toBe(big)
  })

  it("resolves untitled and image-only conversations in the active UI locale", async () => {
    const { conversations, conversationTitle } = await import("./chat-history")
    const { translate } = await import("@/i18n")
    const tEn = (k: string) => translate("en", k)
    const tJa = (k: string) => translate("ja", k)

    const conv = conversations.create()
    expect(conv.title).toBe("")
    expect(conversationTitle(conv, tEn)).toBe("New chat")
    expect(conversationTitle(conv, tJa)).toBe("新しい会話")

    conversations.appendMessage(conv.id, {
      role: "user",
      content: "",
      images: [{ id: "a", mimeType: "image/png", data: "AAAA", width: 1, height: 1 }],
    })
    const stored = conversations.get(conv.id)!
    expect(stored.title).toBe("")
    expect(conversationTitle(stored, tEn)).toBe("Attached image")
    expect(conversationTitle(stored, tJa)).toBe("添付画像")

    // Legacy Korean auto-titles from older builds also translate when no text was typed.
    expect(conversationTitle({ title: "새 대화", messages: [] }, tEn)).toBe("New chat")
    expect(conversationTitle({ title: "이미지", messages: stored.messages }, tEn)).toBe("Attached image")
  })

  it("isolates standard conversations from coding agent conversations", async () => {
    const { conversations, codingConversations } = await import("./chat-history")
    const std = conversations.create()
    conversations.appendMessage(std.id, { role: "user", content: "hello standard" })

    const cod = codingConversations.create({ cwd: "/tmp/repo", sessionId: "acp-1" })
    codingConversations.appendMessage(cod.id, { role: "user", content: "fix bug" })

    expect(conversations.list().map((c) => c.id)).toEqual([std.id])
    expect(codingConversations.list().map((c) => c.id)).toEqual([cod.id])
    expect(codingConversations.get(cod.id)?.cwd).toBe("/tmp/repo")
    expect(conversations.get(cod.id)).toBeNull()
  })

  it("uses attached filename for file-only titles and sheds file text under quota pressure", async () => {
    const { conversations, conversationTitle } = await import("./chat-history")
    const { translate } = await import("@/i18n")
    const tEn = (k: string) => translate("en", k)

    const conv = conversations.create()
    conversations.appendMessage(conv.id, {
      role: "user",
      content: "",
      files: [
        {
          id: "f1",
          name: "report.md",
          mimeType: "text/markdown",
          size: 400,
          text: big,
        },
      ],
    })
    expect(conversationTitle(conversations.get(conv.id)!, tEn)).toBe("report.md")

    conversations.appendMessage(conv.id, {
      role: "user",
      content: "second",
      files: [{ id: "f2", name: "a.txt", mimeType: "text/plain", size: 400, text: big }],
    })
    conversations.appendMessage(conv.id, {
      role: "user",
      content: "third",
      files: [{ id: "f3", name: "b.txt", mimeType: "text/plain", size: 400, text: big }],
    })

    const stored = conversations.get(conv.id)
    expect(stored?.messages[0].files?.[0]).toMatchObject({
      id: "f1",
      name: "report.md",
      evicted: true,
    })
    expect(stored?.messages[0].files?.[0].text).toBeUndefined()
    expect(stored?.messages[2].files?.[0].text).toBe(big)
  })
})

describe("timeAgo", () => {
  it("formats relative timestamps and dates in the requested UI locale", async () => {
    const { timeAgo } = await import("./history")
    const now = Date.now()
    expect(timeAgo(now - 10_000, "en")).toBe("just now")
    expect(timeAgo(now - 10_000, "ko")).toBe("방금")
    expect(timeAgo(now - 10_000, "ja")).toBe("たった今")
    expect(timeAgo(now - 5 * 60_000, "en")).toContain("5")
    expect(timeAgo(now - 5 * 60_000, "en")).not.toContain("분 전")
    expect(timeAgo(now - 5 * 60_000, "ko")).toBe("5분 전")
    expect(timeAgo(now - 2 * 3_600_000, "ja")).toMatch(/2\s*時間前/)
    expect(timeAgo(now - 2 * 86_400_000, "en")).toMatch(/2 days ago/)
    const tenDaysAgo = now - 10 * 86_400_000
    expect(timeAgo(tenDaysAgo, "en")).toBe(new Date(tenDaysAgo).toLocaleDateString("en"))
  })
})
