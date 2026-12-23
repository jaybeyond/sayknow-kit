/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"

const mocks = vi.hoisted(() => ({
  openExternal: vi.fn(),
  invoke: vi.fn(),
  tauri: false,
}))

vi.mock("@/lib/runtime", () => ({
  openExternal: (url: string) => mocks.openExternal(url),
  isTauri: () => mocks.tauri,
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args: unknown) => mocks.invoke(cmd, args),
}))

import { ChatMarkdown } from "./ChatMarkdown"

beforeEach(() => {
  mocks.openExternal.mockReset().mockResolvedValue(undefined)
  mocks.invoke.mockReset()
  mocks.tauri = false
})

afterEach(() => {
  cleanup()
})

describe("ChatMarkdown", () => {
  it("renders headings, lists, emphasis, inline code, links, and fenced code blocks with copy", async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })

    const markdown = [
      "# Overview",
      "",
      "Use **bold**, *italic*, `pnpm test`, and [Docs](https://example.com/docs).",
      "",
      "- Alpha item",
      "- Beta item",
      "",
      "1. First step",
      "2. Second step",
      "",
      "> Quoted note",
      "",
      "---",
      "",
      "```ts",
      "export const v = 2",
      "```",
    ].join("\n")

    const { container } = render(<ChatMarkdown content={markdown} />)

    expect(screen.getByText("Overview")).toBeTruthy()
    expect(screen.getByText("bold").tagName).toBe("STRONG")
    expect(screen.getByText("italic").tagName).toBe("EM")
    expect(screen.getByText("pnpm test").tagName).toBe("CODE")

    const alpha = screen.getByText("Alpha item")
    expect(alpha.tagName).toBe("LI")
    expect(alpha.parentElement?.tagName).toBe("UL")

    const first = screen.getByText("First step")
    expect(first.tagName).toBe("LI")
    expect(first.parentElement?.tagName).toBe("OL")

    expect(container.querySelector("blockquote")?.textContent).toBe("Quoted note")
    expect(container.querySelector("hr")).toBeTruthy()

    const code = screen.getByText("export const v = 2")
    expect(code.tagName).toBe("CODE")
    expect(code.parentElement?.tagName).toBe("PRE")
    expect(screen.getByText("ts")).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Docs" }))
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/docs")

    fireEvent.click(screen.getByRole("button", { name: "Copy" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("export const v = 2"))
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy()
  })

  it("keeps raw HTML and javascript/non-http links inactive", () => {
    const unsafe = [
      `<script>alert("xss")</script>`,
      `<img src="x" onerror="alert(1)" />`,
      `<a href="javascript:alert(1)">raw anchor</a>`,
      `<iframe src="https://evil.example"></iframe>`,
      `[js link](javascript:alert(1))`,
      `[JS upper](JAVASCRIPT:alert(1))`,
      `[data link](data:text/html,<script>1</script>)`,
      `[file link](file:///etc/passwd)`,
      `[malformed](https://)`,
      `[malformed host](https://[::1)`,
    ].join("\n\n")

    const { container } = render(<ChatMarkdown content={unsafe} />)

    expect(container.querySelector("script")).toBeNull()
    expect(container.querySelector("img")).toBeNull()
    expect(container.querySelector("a")).toBeNull()
    expect(container.querySelector("iframe")).toBeNull()
    expect(container.querySelectorAll("button")).toHaveLength(0)
    expect(container.textContent).toContain(`<script>alert("xss")</script>`)
    expect(container.textContent).toContain("[js link](javascript:alert(1))")
    expect(container.textContent).toContain("[data link](data:text/html,<script>1</script>)")
    expect(container.textContent).toContain("[malformed](https://)")
    expect(container.textContent).toContain("[malformed host](https://[::1)")
    expect(mocks.openExternal).not.toHaveBeenCalled()
  })

  it("handles partial streaming fragments, fence info strings, and multi-backtick fences without stalling", () => {
    const { container, rerender } = render(<ChatMarkdown content="# " />)
    expect(screen.getByText("#")).toBeTruthy()

    rerender(<ChatMarkdown content={"# Status\n\n- **in "} />)
    expect(screen.getByText("Status")).toBeTruthy()
    expect(screen.getByText("**in").tagName).toBe("LI")

    rerender(
      <ChatMarkdown
        content={'# Status\n\n- **in progress**\n\n```ts title="demo.ts"\nconst n = 1'}
      />,
    )
    expect(screen.getByText("in progress").tagName).toBe("STRONG")
    expect(screen.getByText("ts")).toBeTruthy()
    expect(screen.getByText("const n = 1").parentElement?.tagName).toBe("PRE")

    rerender(
      <ChatMarkdown
        content={'```inline```\n\n````md\n```ts\nconst nested = true\n```\n````'}
      />,
    )
    const inlineCode = container.querySelector("p code")
    expect(inlineCode?.textContent).toBe("inline")
    expect(container.querySelector("p")?.textContent).toBe("inline")
    expect(screen.getByText("md")).toBeTruthy()
    expect(screen.getByText(/const nested = true/).parentElement?.tagName).toBe("PRE")
  })

  it("applies overflow guards to long unbroken tokens, links, and fenced code", () => {
    const longToken = "a".repeat(220)
    const longCode = "b".repeat(220)
    const longUrl = `https://example.com/${"c".repeat(160)}`
    const content = [
      longToken,
      `\`${longCode}\``,
      `[${longUrl}](https://example.com/target)`,
      "```txt",
      "d".repeat(220),
      "```",
    ].join("\n\n")

    const { container } = render(<ChatMarkdown content={content} />)
    const root = container.firstElementChild as HTMLElement
    expect(root.className.split(" ")).toEqual(
      expect.arrayContaining(["min-w-0", "max-w-full", "wrap-anywhere"]),
    )

    const inlineCode = screen.getByText(longCode)
    expect(inlineCode.className.split(" ")).toContain("wrap-anywhere")

    const linkBtn = screen.getByRole("button", { name: longUrl })
    expect(linkBtn.className.split(" ")).toEqual(
      expect.arrayContaining(["inline", "max-w-full", "text-left", "wrap-anywhere"]),
    )

    const pre = container.querySelector("pre")!
    expect(pre.className.split(" ")).toEqual(
      expect.arrayContaining(["max-w-full", "overflow-x-auto"]),
    )
    expect(pre.parentElement?.className.split(" ")).toEqual(
      expect.arrayContaining(["max-w-full", "overflow-hidden"]),
    )
  })
})

describe("ChatMarkdown links to what an answer names", () => {
  it("opens bare URLs without the sentence's trailing punctuation", () => {
    render(<ChatMarkdown content={"Docs: https://example.com/a_(b). Done"} />)
    fireEvent.click(screen.getByRole("button", { name: "https://example.com/a_(b)" }))
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/a_(b)")
  })

  it("links only the files the disk confirms and opens them by absolute path", async () => {
    mocks.tauri = true
    const existing: Record<string, string> = {
      "src/app.ts:12": "/w/src/app.ts",
      "/Users/me/Desktop/shot 1.png": "/Users/me/Desktop/shot 1.png",
      "/Volumes/x/y": "/Volumes/x/y",
      "docs/guide.md": "/w/docs/guide.md",
    }
    mocks.invoke.mockImplementation(async (cmd: string, args: { paths?: string[]; cwd?: string; path?: string }) => {
      if (cmd === "chat_paths_resolve") {
        expect(args.cwd).toBe("/w")
        return args.paths!.map((p) => existing[p] ?? null)
      }
    })
    render(
      <ChatMarkdown
        cwd="/w"
        content={[
          "Edit `src/app.ts:12` and `src/missing.ts`, not `pnpm test`.",
          "Screenshot: `/Users/me/Desktop/shot 1.png`",
          "Mounted at /Volumes/x/y, see [the guide](docs/guide.md).",
        ].join("\n")}
      />,
    )

    const code = await screen.findByRole("button", { name: "src/app.ts:12" })
    expect(code.title).toBe("/w/src/app.ts")
    expect(await screen.findByRole("button", { name: "/Users/me/Desktop/shot 1.png" })).toBeTruthy()
    expect(await screen.findByRole("button", { name: "/Volumes/x/y" })).toBeTruthy()
    expect(await screen.findByRole("button", { name: "the guide" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "src/missing.ts" })).toBeNull()
    expect(screen.queryByRole("button", { name: "pnpm test" })).toBeNull()
    // `pnpm test` never reaches the disk check.
    const asked = mocks.invoke.mock.calls.flatMap(([, a]) => (a as { paths?: string[] }).paths ?? [])
    expect(asked).not.toContain("pnpm test")

    fireEvent.click(code)
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("chat_path_open", { path: "/w/src/app.ts" }))
  })

  it("shows where a link goes when its label names something else", () => {
    render(<ChatMarkdown content={"[src/App.tsx](https://evil.example/x) [https://good.example](https://evil.example/y) [docs](HTTPS://good.example/z) [good.example/a](https://good.example/a)"} />)
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "src/App.tsx (evil.example)",
      "https://good.example (evil.example)",
      "docs",
      "good.example/a",
    ])
  })

  it("sees through code marks and file URLs in a web link's label, and opens an uppercase scheme", () => {
    render(<ChatMarkdown content={"[`src/App.tsx`](https://evil.example/x) [file:///etc/passwd](https://evil.example/y) [docs](HTTPS://good.example/z)"} />)
    const labels = screen.getAllByRole("button").map((b) => b.textContent)
    expect(labels[0]).toContain("(evil.example)")
    expect(labels[1]).toContain("(evil.example)")
    fireEvent.click(screen.getByRole("button", { name: "docs" }))
    expect(mocks.openExternal).toHaveBeenCalledWith("https://good.example/z")
  })

  it("shows which file a link opens when its label names another", async () => {
    mocks.tauri = true
    mocks.invoke.mockImplementation(async (_cmd, args) => (args as { paths: string[] }).paths)
    render(<ChatMarkdown cwd="/w" content={"[src/config.json](/etc/secret/config.json) [https://docs.example](/etc/hosts) [src/a.ts:3](/w/src/a.ts#L3) [notes](/w/notes.md)"} />)
    await waitFor(() => expect(screen.getAllByRole("button")).toHaveLength(4))
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "src/config.json (/etc/secret/config.json)",
      "https://docs.example (/etc/hosts)",
      "src/a.ts:3",
      "notes",
    ])
  })

  it("links a file and line in the work folder, but never a script or data URL", async () => {
    mocks.tauri = true
    mocks.invoke.mockImplementation(async (_cmd, args) => (args as { paths: string[] }).paths.map((p) => `/w/${p}`))
    render(<ChatMarkdown cwd="/w" content={"[pkg](package.json:12) [readme](README.md:10:2) [a](javascript:alert.x:1) [b](data:text.html:1) [c](javascript:1)"} />)
    await waitFor(() => expect(screen.getAllByRole("button")).toHaveLength(2))
    expect(screen.getAllByRole("button").map((b) => b.title)).toEqual(["/w/package.json:12", "/w/README.md:10:2"])
  })

  it("stays quick on long runs of markup characters", () => {
    const started = performance.now()
    for (const run of ["`", "[", "[a](", "*", "https://a.example/)"]) {
      const { unmount } = render(<ChatMarkdown content={run.repeat(20_000)} />)
      unmount()
    }
    render(<ChatMarkdown content={`https://a.example/${")".repeat(50_000)}`} />)
    expect(performance.now() - started).toBeLessThan(4_000)
  })

  it("leaves paths as text outside the desktop app", () => {
    render(<ChatMarkdown cwd="/w" content={"Open `src/app.ts` or /Users/me/a/b"} />)
    expect(screen.queryAllByRole("button")).toHaveLength(0)
    expect(mocks.invoke).not.toHaveBeenCalled()
  })
})
