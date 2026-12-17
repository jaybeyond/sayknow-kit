/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { UpdateStatus } from "@/lib/update"

const mocks = vi.hoisted(() => ({
  status: { state: "idle" } as UpdateStatus,
  check: vi.fn(),
  openExternal: vi.fn(),
}))

vi.mock("@/hooks/useUpdateStatus", () => ({
  useUpdateStatus: () => ({ status: mocks.status, check: mocks.check }),
}))
vi.mock("@/lib/runtime", () => ({ isTauri: () => true, openExternal: mocks.openExternal }))
vi.mock("@/lib/openrouter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/openrouter")>()
  return { ...actual, verifyKey: vi.fn() }
})

import { LoginPanel } from "./LoginPanel"

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe("LoginPanel release check", () => {
  it("offers the newer release to a signed-out user, who never sees the gear", () => {
    mocks.status = {
      state: "outdated",
      current: "0.2.29",
      latest: "0.2.30",
      url: "https://example.test/v0.2.30",
    }
    render(<LoginPanel update={() => {}} uiLocale="en" />)

    const link = screen.getByRole("button", { name: /0\.2\.30/ })
    fireEvent.click(link)
    expect(mocks.openExternal).toHaveBeenCalledWith("https://example.test/v0.2.30")
  })

  it("says nothing about updates while the running build is the latest", () => {
    mocks.status = { state: "current", current: "0.2.30" }
    render(<LoginPanel update={() => {}} uiLocale="en" />)

    expect(screen.queryByRole("button", { name: /Get version/ })).toBeNull()
  })
})

describe("LoginPanel layout and deferred setup", () => {
  it("renders the bundled app icon image and lets the user skip setup for later", () => {
    mocks.status = { state: "idle" }
    const update = vi.fn()
    const { container } = render(<LoginPanel update={update} uiLocale="ko" />)

    const img = container.querySelector("img")
    expect(img).not.toBeNull()
    expect(img?.getAttribute("src")).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: /다음에 설정/ }))
    expect(update).toHaveBeenCalledWith({ setupSkipped: true })
  })

  it("shows Base URL only for Custom and switches cleanly to the OAuth account tab", () => {
    mocks.status = { state: "idle" }
    render(<LoginPanel update={() => {}} uiLocale="en" />)

    expect(screen.queryByLabelText("Base URL")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /Custom/ }))
    expect(screen.getByLabelText("Base URL")).not.toBeNull()

    fireEvent.click(screen.getByRole("tab", { name: /Sign in/ }))
    expect(screen.queryByLabelText(/API Key/)).toBeNull()
    expect(screen.getByText("Claude")).not.toBeNull()
  })
})
