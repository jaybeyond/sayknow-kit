/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"

const calls = vi.hoisted(() => ({ order: [] as string[] }))

vi.mock("@/lib/oauth/registry", () => ({
  OAUTH_PROVIDERS: { "google-gemini-cli": { name: "Gemini" }, xai: { name: "Grok" } },
  ensureAccessToken: vi.fn(async () => ({ status: "signed-out" })),
  signIn: vi.fn(async () => {
    calls.order.push("signIn")
    return { email: "a@b.c" }
  }),
  signOut: vi.fn(),
}))
vi.mock("@/lib/oauth/google-gemini-cli", () => ({
  setGeminiProjectOverride: vi.fn((id: string) => calls.order.push(`project:${id}`)),
}))
vi.mock("@/lib/oauth/models", () => ({ OAUTH_MODELS: { "google-gemini-cli": ["m"], xai: ["m"] } }))

import { OAuthProviderCard } from "./OAuthProviderCard"
import { ensureAccessToken } from "@/lib/oauth/registry"

afterEach(() => {
  cleanup()
  localStorage.clear()
  calls.order = []
})

const card = (provider: "google-gemini-cli" | "xai", active = false) =>
  render(
    <OAuthProviderCard
      provider={provider}
      active={active}
      uiLocale="en"
      onSelect={() => {}}
      onAuthChanged={() => {}}
    />,
  )

describe("Gemini Cloud project id", () => {
  it("hands the typed project to the login before it starts, and keeps it", async () => {
    card("google-gemini-cli")
    const field = await screen.findByRole("textbox", { name: /Google Cloud project id/ })
    fireEvent.change(field, { target: { value: " my-proj-123 " } })
    fireEvent.click(screen.getByRole("button", { name: /Sign in/ }))
    await waitFor(() => expect(calls.order).toEqual(["project: my-proj-123 ", "signIn"]))
    expect(localStorage.getItem("sayknow:gemini:project")).toBe("my-proj-123")
  })

  it("only Gemini asks for a project", async () => {
    card("xai")
    await screen.findByRole("button", { name: /Sign in/ })
    expect(screen.queryByRole("textbox")).toBeNull()
  })
})

describe("selected provider", () => {
  it("stays marked as selected while signed out", async () => {
    card("xai", true)
    await screen.findByRole("button", { name: /Sign in/ })
    const row = screen.getByRole("button", { name: "Grok" })
    expect(row.getAttribute("aria-pressed")).toBe("true")
    expect(row.querySelector("svg")).not.toBeNull()
  })

  it("is not marked when another provider is selected", async () => {
    card("xai")
    await screen.findByRole("button", { name: /Sign in/ })
    const row = screen.getByRole("button", { name: "Grok" })
    expect(row.getAttribute("aria-pressed")).toBe("false")
    expect(row.querySelector("svg")).toBeNull()
  })

  it("a signed-in account is not in use until it is picked", async () => {
    vi.mocked(ensureAccessToken).mockResolvedValueOnce({
      status: "ready",
      credentials: { email: "a@b.c" },
    } as never)
    const onSelect = vi.fn()
    render(
      <OAuthProviderCard provider="xai" active={false} uiLocale="en" onSelect={onSelect} onAuthChanged={() => {}} />,
    )
    await screen.findByRole("button", { name: /Sign out/ })
    const row = screen.getByRole("button", { name: "Grok" })
    expect(row.getAttribute("aria-pressed")).toBe("false")
    expect((row as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(row)
    expect(onSelect).toHaveBeenCalledOnce()
  })
})
