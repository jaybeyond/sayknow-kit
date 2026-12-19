/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ httpFetch: vi.fn() }))
vi.mock("./http", () => ({ httpFetch: mocks.httpFetch }))
vi.mock("./runtime", () => ({ isTauri: () => false }))

import {
  SKC_UPDATE_CHECK_INTERVAL_MS,
  fetchLatestSkcVersion,
  parseSkcLoginTranscript,
  resolveSkcUpdateStatus,
} from "./skc"

function npmResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body }
}

beforeEach(() => {
  localStorage.clear()
  mocks.httpFetch.mockReset()
})

describe("resolveSkcUpdateStatus", () => {
  it("reports current when installed version matches or exceeds npm latest", () => {
    expect(resolveSkcUpdateStatus("0.9.6", "0.9.6")).toEqual({
      state: "current",
      latest: "0.9.6",
    })
    expect(resolveSkcUpdateStatus("0.10.0", "0.9.6")).toEqual({
      state: "current",
      latest: "0.9.6",
    })
  })

  it("reports outdated when npm latest is newer or installed version is unreadable", () => {
    expect(resolveSkcUpdateStatus("0.9.5", "0.9.6")).toEqual({
      state: "outdated",
      latest: "0.9.6",
    })
    expect(resolveSkcUpdateStatus(null, "0.9.6")).toEqual({
      state: "outdated",
      latest: "0.9.6",
    })
  })
})

describe("fetchLatestSkcVersion", () => {
  it("caches the npm response for an hour and bypasses cache when forced", async () => {
    mocks.httpFetch
      .mockResolvedValueOnce(npmResponse({ version: "0.9.6" }))
      .mockResolvedValueOnce(npmResponse({ version: "0.9.7" }))
      .mockResolvedValueOnce(npmResponse({ version: "0.9.8" }))

    expect(await fetchLatestSkcVersion({ now: 1_000 })).toBe("0.9.6")
    expect(await fetchLatestSkcVersion({ now: 1_000 + SKC_UPDATE_CHECK_INTERVAL_MS - 1 })).toBe("0.9.6")
    expect(mocks.httpFetch).toHaveBeenCalledTimes(1)

    expect(await fetchLatestSkcVersion({ now: 1_000 + SKC_UPDATE_CHECK_INTERVAL_MS })).toBe("0.9.7")
    expect(mocks.httpFetch).toHaveBeenCalledTimes(2)

    expect(await fetchLatestSkcVersion({ now: 1_000 + SKC_UPDATE_CHECK_INTERVAL_MS + 100, force: true })).toBe("0.9.8")
    expect(mocks.httpFetch).toHaveBeenCalledTimes(3)
  })

  it("deduplicates concurrent requests and does not cache failures", async () => {
    let resolveFetch!: (res: ReturnType<typeof npmResponse>) => void
    mocks.httpFetch.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveFetch = res
        }),
    )

    const a = fetchLatestSkcVersion({ now: 5_000, force: true })
    const b = fetchLatestSkcVersion({ now: 5_000 })
    resolveFetch(npmResponse({ version: "0.9.6" }))
    expect(await Promise.all([a, b])).toEqual(["0.9.6", "0.9.6"])
    expect(mocks.httpFetch).toHaveBeenCalledTimes(1)

    localStorage.clear()
    mocks.httpFetch
      .mockResolvedValueOnce(npmResponse({}, false, 503))
      .mockResolvedValueOnce(npmResponse({ version: "0.9.6" }))

    await expect(fetchLatestSkcVersion({ now: 9_000 })).rejects.toThrow("npm_status_503")
    expect(await fetchLatestSkcVersion({ now: 9_100 })).toBe("0.9.6")
  })
})

describe("parseSkcLoginTranscript", () => {
  it("surfaces the OAuth URL and the unanswered prompt", () => {
    const out = parseSkcLoginTranscript(
      "Logging in to anthropic...\nOpen this URL in your browser:\nhttps://claude.ai/oauth/authorize?code=true&state=x\nWaiting for browser authentication...\nPaste the authorization code (or full redirect URL):: ",
    )
    expect(out).toEqual({
      url: "https://claude.ai/oauth/authorize?code=true&state=x",
      prompt: "Paste the authorization code (or full redirect URL)",
      notes: ["Waiting for browser authentication..."],
    })
  })

  it("has no prompt while the last line is terminated", () => {
    expect(parseSkcLoginTranscript("Logging in to deepseek...\n").prompt).toBeNull()
    expect(parseSkcLoginTranscript("")).toEqual({ url: null, prompt: null, notes: [] })
  })
})
