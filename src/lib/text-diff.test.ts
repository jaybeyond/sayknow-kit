import { describe, expect, it } from "vitest"
import { diffWords } from "./text-diff"

const join = (parts: ReturnType<typeof diffWords>, kinds: string[]) =>
  (parts ?? []).filter((p) => kinds.includes(p.kind)).map((p) => p.text).join("")

describe("diffWords", () => {
  it("rebuilds both texts from its parts", () => {
    const before = "I think we should meet tomorrow, maybe at 3."
    const after = "Let's meet tomorrow at 3pm."
    const parts = diffWords(before, after)
    expect(join(parts, ["same", "del"])).toBe(before)
    expect(join(parts, ["same", "add"])).toBe(after)
  })

  it("marks only the changed word", () => {
    expect(diffWords("내일 회의 가능해?", "내일 회의 가능하세요?")).toEqual([
      { kind: "same", text: "내일 회의 " },
      { kind: "del", text: "가능해" },
      { kind: "add", text: "가능하세요" },
      { kind: "same", text: "?" },
    ])
  })

  it("joins two edits split by a lone space into one change", () => {
    const parts = diffWords("a b c d", "a x y d")
    expect(parts).toEqual([
      { kind: "same", text: "a " },
      { kind: "del", text: "b c" },
      { kind: "add", text: "x y" },
      { kind: "same", text: " d" },
    ])
  })

  it("has no edits for identical text", () => {
    expect(diffWords("same text", "same text")).toEqual([{ kind: "same", text: "same text" }])
  })

  it("gives up on texts too long to compare quickly", () => {
    const long = "word ".repeat(1000)
    expect(diffWords(long, long + "x")).toBeNull()
  })
})

describe("tokenize", () => {
  it("keeps spaced words whole and splits unspaced scripts into words", async () => {
    const { tokenize } = await import("./text-diff")
    expect(tokenize("3시에 회의")).toEqual(["3시에", " ", "회의"])
    expect(tokenize("don't stop")).toEqual(["don't", " ", "stop"])
    expect(tokenize("明日会議").length).toBeGreaterThan(1)
  })
})
