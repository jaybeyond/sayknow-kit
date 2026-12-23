import { describe, expect, it } from "vitest"
import { addRef, findQuoted, refsFromMessage, replyExcerpt, splitQuote, toQuote, withRefs } from "./message-quote"

describe("message quotes", () => {
  it("quotes every line, blank ones included, and splits back to the same parts", () => {
    const sent = withRefs("why?", [{ kind: "reply", id: "a", text: "one\n\ntwo" }])
    expect(sent).toBe("> one\n>\n> two\n\nwhy?")
    expect(splitQuote(sent)).toEqual({ quote: "one\n\ntwo", body: "why?" })
  })

  it("leaves plain text, emoticons and empty replies alone", () => {
    expect(splitQuote(">_< fine")).toBeNull()
    expect(splitQuote("no quote")).toBeNull()
    // A chip alone (or with only an attachment) still goes out.
    expect(withRefs("", [{ kind: "quote", id: "a", text: "x" }])).toBe("> x")
    expect(withRefs("hi", [])).toBe("hi")
  })

  it("sends every chip as one quote, keeps one reply, and gives an edit its quote back as a chip", () => {
    const q = (text: string) => ({ kind: "quote" as const, id: "q", text })
    const r = (text: string) => ({ kind: "reply" as const, id: "r", text })
    const refs = addRef(addRef(addRef(addRef([], q("a")), r("old")), q("a")), r("b\nc"))
    expect(refs.map((x) => x.text)).toEqual(["a", "b\nc"])
    const sent = withRefs("why?", refs)
    expect(sent).toBe("> a\n>\n> b\n> c\n\nwhy?")
    expect(refsFromMessage("m", sent)).toEqual({ refs: [{ kind: "quote", id: "m", text: "a\n\nb\nc" }], draft: "why?" })
    expect(refsFromMessage("m", "plain")).toEqual({ refs: [], draft: "plain" })
    expect(toQuote("  x  ")).toBe("> x")
  })

  it("shortens long replies at the excerpt limit", () => {
    expect(replyExcerpt("x".repeat(300))).toBe(`${"x".repeat(280)}…`)
    expect(replyExcerpt(" short ")).toBe("short")
    expect(replyExcerpt("## Fix\nSet `tls: true` in **[mail.ts](src/mail.ts)**, keep snake_case")).toBe(
      "Fix\nSet tls: true in mail.ts, keep snake_case",
    )
  })

  it("finds the latest earlier message a quote came from, even from rendered text", () => {
    const messages = [
      { id: "1", content: "Use `pnpm test` for **all** suites" },
      { id: "2", content: "other" },
      { id: "3", content: "Use `pnpm test` for **all** suites again" },
      { id: "4", content: "> Use pnpm test for all suites\n\nok" },
    ]
    expect(findQuoted(messages, 3, "Use pnpm test for all suites")).toBe("3")
    expect(findQuoted(messages, 2, "Use pnpm test for all suites…")).toBe("1")
    expect(findQuoted(messages, 3, "nowhere")).toBeNull()
    expect(findQuoted(messages, 3, "**")).toBeNull()
  })
})
