// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { CodingChatPanel } from "@/components/CodingChatPanel"
import type { Settings } from "@/hooks/useSettings"
import type { ConversationActivity } from "@/hooks/useCodingChat"

const chat = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock("@/hooks/useCodingChat", async (original) => ({
  ...(await original<object>()),
  useCodingChat: () => chat.current,
}))

const base = { chatMode: "coding", uiLocale: "en", chatAutoApprove: false } as Settings

const conv = (id: string, content = "hi") => ({
  id,
  title: id,
  createdAt: 0,
  updatedAt: 0,
  cwd: "/w",
  messages: [{ id: `${id}-1`, role: "assistant", content, ts: 0 }],
})

function show(activity: Record<string, ConversationActivity>, content?: string, settings = base) {
  const list = [conv("a", content), conv("b"), conv("c"), conv("d")]
  chat.current = {
    engineState: "ready", list, current: list[0], messages: list[0].messages, cwd: "/w", recentCwds: ["/w"],
    activity, workspaceActivity: {}, availableCommands: [], streamingText: "", streamingThinking: "",
    streamingTools: [], plan: [], pendingPermissions: [], error: null, sending: false,
  }
  return render(<CodingChatPanel settings={settings} update={() => {}} />)
}

afterEach(cleanup)

describe("conversations button", () => {
  it("counts only other conversations that are running", () => {
    show({ a: "running", b: "running", c: "running", d: "done" })
    const button = screen.getByRole("button", { name: "Conversations (Working 2, New reply)" })
    expect(button.textContent).toBe("2")
  })

  it("shows no count when only the conversation on screen is running", () => {
    show({ a: "running" })
    expect(screen.getByRole("button", { name: "Conversations" }).textContent).toBe("")
  })
})

describe("conversations button marks", () => {
  it("names the state that needs the user most, in the user's language", () => {
    const button = () => screen.getByRole("button", { name: /대화 목록/ }).getAttribute("aria-label")
    const ko = { ...base, uiLocale: "ko" } as Settings
    show({ b: "done", c: "failed", d: "waiting" }, undefined, ko)
    expect(button()).toBe("대화 목록 (응답 필요)")
    cleanup()
    show({ b: "done", c: "failed" }, undefined, ko)
    expect(button()).toBe("대화 목록 (오류)")
  })

  it("ignores activity left over from a deleted conversation", () => {
    show({ gone: "running", old: "waiting" })
    expect(screen.getByRole("button", { name: "Conversations" }).textContent).toBe("")
  })
})

it("hands the keyboard to the composer when jumping to the latest", () => {
  show({})
  // jsdom has no layout, so the button starts out inert; a real one is reachable only while shown.
  const button = screen.getByTitle("Jump to latest")
  button.focus()
  expect(document.activeElement).toBe(button)
  fireEvent.click(button)
  expect(document.activeElement?.tagName).toBe("TEXTAREA")
})

describe("replies", () => {
  it("gives a short reply of many lines a sheet too", () => {
    const { container } = show({}, "1\n2\n3\n4\n5\n6\n7")
    expect(container.querySelector(".chat-scroller .glass-sheet")).not.toBeNull()
  })

  it("moves a streaming reply onto a sheet without rebuilding it", () => {
    const view = show({}, "Done.")
    const stream = (streamingText: string) => {
      chat.current = { ...chat.current, sending: true, streamingText }
      view.rerender(<CodingChatPanel settings={{ ...base }} update={() => {}} />)
      return screen.getByText(/^Streaming/)
    }
    const text = stream("Streaming now.")
    expect(text.closest(".glass-sheet")).toBeNull()
    expect(stream("Streaming now. ".repeat(30))).toBe(text)
    expect(text.closest(".glass-sheet")).not.toBeNull()
  })

  it("puts only a long reply on a sheet", () => {
    const short = show({}, "Done.")
    expect(short.container.querySelector(".chat-scroller .glass-sheet")).toBeNull()
    cleanup()
    const long = show({}, "Long answer. ".repeat(40))
    expect(long.container.querySelector(".chat-scroller .glass-sheet")?.textContent).toContain("Long answer.")
  })
})
