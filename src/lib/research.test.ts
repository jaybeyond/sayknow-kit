import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ httpFetch: vi.fn() }))
vi.mock("./http", () => ({ httpFetch: mocks.httpFetch }))

import { githubUrls, LOOKUP_TIMEOUT_MS, README_MAX_CHARS, researchGithub } from "./research"

function reply(status: number, body = "", headers: Record<string, string> = {}) {
  return new Response(status === 204 ? null : body, { status, headers })
}

beforeEach(() => {
  mocks.httpFetch.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("githubUrls", () => {
  it("accepts only full github.com repo URLs and canonicalises them", () => {
    expect(
      githubUrls(
        "look at https://github.com/tauri-apps/tauri/tree/dev and http://GitHub.com/a-b/c.d.git. thanks",
      ),
    ).toEqual(["https://github.com/tauri-apps/tauri", "https://github.com/a-b/c.d"])
  })

  it("ignores bare owner/repo, other hosts, look-alike hosts and owner-only links", () => {
    expect(
      githubUrls(
        [
          "tauri-apps/tauri",
          "github.com/tauri-apps/tauri",
          "https://gitlab.com/a/b",
          "https://evilgithub.com/a/b",
          "https://x.github.com/a/b",
          "https://github.com.evil.com/a/b",
          "https://github.com/onlyowner",
          "https://github.com/-bad/repo",
          "https://github.com/a/..",
        ].join(" "),
      ),
    ).toEqual([])
  })

  it("dedupes case-insensitively, keeping first appearance", () => {
    expect(
      githubUrls("https://github.com/A/B https://github.com/a/b/issues https://github.com/c/d"),
    ).toEqual(["https://github.com/A/B", "https://github.com/c/d"])
  })
})

describe("researchGithub", () => {
  it("makes one unauthenticated, non-redirecting GET per ref, two refs max", async () => {
    mocks.httpFetch.mockImplementation(async () => reply(200, "# hi"))
    const results = await researchGithub(
      "https://github.com/a/one https://github.com/b/two https://github.com/c/three",
      new AbortController().signal,
    )
    expect(results).toEqual([
      { url: "https://github.com/a/one", readme: "# hi" },
      { url: "https://github.com/b/two", readme: "# hi" },
    ])
    expect(mocks.httpFetch).toHaveBeenCalledTimes(2)
    const [url, init] = mocks.httpFetch.mock.calls[0]
    expect(url).toBe("https://api.github.com/repos/a/one/readme")
    expect(init).toMatchObject({
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      maxRedirections: 0,
    })
    expect(init.headers.Accept).toBe("application/vnd.github.raw+json")
    expect(init.headers["User-Agent"]).toMatch(/SayKnow/)
    expect(Object.keys(init.headers).map((k) => k.toLowerCase())).not.toContain("authorization")
  })

  it("returns nothing and fetches nothing without a URL", async () => {
    expect(await researchGithub("tauri-apps/tauri", new AbortController().signal)).toEqual([])
    expect(mocks.httpFetch).not.toHaveBeenCalled()
  })

  it("caps the README at the character limit", async () => {
    mocks.httpFetch.mockResolvedValue(reply(200, "x".repeat(README_MAX_CHARS + 50)))
    const [result] = await researchGithub("https://github.com/a/b", new AbortController().signal)
    expect("readme" in result && result.readme.length).toBe(README_MAX_CHARS)
  })

  it.each([
    [reply(404), "missing", false],
    [reply(200, "  \n"), "missing", false],
    [reply(429), "limit", true],
    [reply(403, "", { "x-ratelimit-remaining": "0" }), "limit", true],
    [reply(403), "unavailable", false],
    [reply(301, "", { location: "https://api.github.com/repositories/1" }), "unavailable", false],
    [reply(503), "unavailable", true],
  ] as const)("classifies %#", async (response, reason, retryable) => {
    mocks.httpFetch.mockResolvedValue(response)
    expect(await researchGithub("https://github.com/a/b", new AbortController().signal)).toEqual([
      { url: "https://github.com/a/b", reason, retryable },
    ])
  })

  it("reports a transport error as a retryable network failure", async () => {
    mocks.httpFetch.mockRejectedValue(new TypeError("offline"))
    expect(await researchGithub("https://github.com/a/b", new AbortController().signal)).toEqual([
      { url: "https://github.com/a/b", reason: "network", retryable: true },
    ])
  })

  it("times out at the hard limit even if the transport ignores abort, body included", async () => {
    vi.useFakeTimers()
    let seen: AbortSignal | undefined
    mocks.httpFetch.mockImplementation(async (_url: string, init: RequestInit) => {
      seen = init.signal ?? undefined
      return { status: 200, headers: new Headers(), text: () => new Promise<string>(() => {}) }
    })
    const pending = researchGithub("https://github.com/a/b", new AbortController().signal)
    await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS - 1)
    expect(seen?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toEqual([{ url: "https://github.com/a/b", reason: "timeout", retryable: true }])
    expect(seen?.aborted).toBe(true)
  })

  it("rejects when the caller aborts, and aborts the request", async () => {
    let seen: AbortSignal | undefined
    mocks.httpFetch.mockImplementation((_url: string, init: RequestInit) => {
      seen = init.signal ?? undefined
      return new Promise(() => {})
    })
    const caller = new AbortController()
    const pending = researchGithub("https://github.com/a/b", caller.signal)
    await Promise.resolve()
    caller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(seen?.aborted).toBe(true)
  })

  it("does not fetch when already aborted", async () => {
    const caller = new AbortController()
    caller.abort()
    await expect(researchGithub("https://github.com/a/b", caller.signal)).rejects.toBeDefined()
    expect(mocks.httpFetch).not.toHaveBeenCalled()
  })
})
