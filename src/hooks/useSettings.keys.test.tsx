/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"

const vault = vi.hoisted(() => ({ shared: "", named: new Map<string, string>() }))

vi.mock("@/lib/secrets", () => ({
  DEEPL_ACCOUNT: "deepl_api_key",
  DEEPL_REV_KEY: "deepl:rev",
  SECRETS_REV_KEY: "apiKey:rev",
  secrets: {
    get: async () => vault.shared,
    set: async (k: string) => {
      vault.shared = k
    },
    clear: async () => {
      vault.shared = ""
    },
  },
  namedSecret: {
    get: async (a: string) => vault.named.get(a) ?? "",
    set: async (a: string, k: string) => {
      vault.named.set(a, k)
    },
    clear: async (a: string) => {
      vault.named.delete(a)
    },
  },
}))
vi.mock("@/lib/oauth/registry", () => ({ ensureAccessToken: vi.fn(), OAUTH_PROVIDER_IDS: [] }))

import { popoverOpacity, useSettings } from "./useSettings"

beforeEach(() => {
  localStorage.clear()
  vault.shared = "sk-or-shared"
  vault.named.clear()
})
afterEach(() => cleanup())

async function mount() {
  const hook = renderHook(() => useSettings())
  await waitFor(() => expect(hook.result.current.loaded).toBe(true))
  return hook
}

describe("per-provider API keys", () => {
  it("keeps the OpenRouter key when a z.ai key is entered, and swaps back", async () => {
    const { result } = await mount()
    expect(result.current.settings.apiKey).toBe("sk-or-shared")

    act(() => result.current.update({ provider: "zai", baseURL: "https://api.z.ai/api/paas/v4" }))
    expect(result.current.settings.apiKey).toBe("")
    expect(result.current.isLoggedIn).toBe(false)

    act(() => result.current.update({ apiKey: "zai-key" }))
    await waitFor(() => expect(vault.named.get("zai_api_key")).toBe("zai-key"))
    expect(result.current.settings.apiKey).toBe("zai-key")
    expect(result.current.isLoggedIn).toBe(true)
    expect(vault.shared).toBe("sk-or-shared")

    act(() => result.current.update({ provider: "openrouter", baseURL: "https://openrouter.ai/api/v1" }))
    expect(result.current.settings.apiKey).toBe("sk-or-shared")
  })

  it("stores a key sent together with the provider under that provider", async () => {
    const { result } = await mount()
    act(() =>
      result.current.update({ provider: "nvidia", baseURL: "https://integrate.api.nvidia.com/v1", apiKey: "nvapi-1" }),
    )
    await waitFor(() => expect(vault.named.get("nvidia_api_key")).toBe("nvapi-1"))
    expect(vault.shared).toBe("sk-or-shared")
  })

  it("loads saved provider keys on start", async () => {
    vault.named.set("nvidia_api_key", "nvapi-saved")
    localStorage.setItem("sayknow:prefs", JSON.stringify({ provider: "nvidia", baseURL: "https://integrate.api.nvidia.com/v1" }))
    const { result } = await mount()
    await waitFor(() => expect(result.current.settings.apiKey).toBe("nvapi-saved"))
    expect(result.current.isLoggedIn).toBe(true)
  })

  it("signing out of z.ai forgets only the z.ai key", async () => {
    vault.named.set("zai_api_key", "zai-key")
    localStorage.setItem("sayknow:prefs", JSON.stringify({ provider: "zai", baseURL: "https://api.z.ai/api/paas/v4" }))
    const { result } = await mount()
    await waitFor(() => expect(result.current.settings.apiKey).toBe("zai-key"))
    await act(() => result.current.clearKey())
    expect(vault.named.has("zai_api_key")).toBe(false)
    expect(vault.shared).toBe("sk-or-shared")
    expect(result.current.settings.provider).toBe("openrouter")
    expect(result.current.settings.apiKey).toBe("sk-or-shared")
  })

  it("migrates retired provider ids stored by older builds to OpenRouter", async () => {
    localStorage.setItem(
      "sayknow:prefs",
      JSON.stringify({
        provider: "retired-provider",
        baseURL: "http://localhost:1234/v1",
        model: "retired-model",
        fallbackModel: "retired-fallback",
      }),
    )
    const { result } = await mount()
    expect(result.current.settings.provider).toBe("openrouter")
    expect(result.current.settings.baseURL).toBe("https://openrouter.ai/api/v1")
    expect(result.current.settings.model).toBe("openai/gpt-4o-mini")
    expect(result.current.settings.fallbackModel).toBe("")
  })
})

describe("popover opacity", () => {
  it("defaults prefs saved by older builds", async () => {
    localStorage.setItem("sayknow:prefs", JSON.stringify({ windowMode: "compact" }))
    const { result } = await mount()
    expect(result.current.settings.popoverOpacity).toBe(72)
  })

  it("moves the flat popover's saved 95% default onto the glass default", async () => {
    localStorage.setItem("sayknow:prefs", JSON.stringify({ popoverOpacity: 95 }))
    const { result } = await mount()
    expect(result.current.settings.popoverOpacity).toBe(72)
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem("sayknow:prefs")!).surfaceGeneration).toBe(2),
    )
  })

  it("keeps an opacity chosen on the flat popover other than its default", async () => {
    localStorage.setItem("sayknow:prefs", JSON.stringify({ popoverOpacity: 80 }))
    const { result } = await mount()
    expect(result.current.settings.popoverOpacity).toBe(80)
  })

  it("keeps 95% once it was chosen on the glass", async () => {
    localStorage.setItem("sayknow:prefs", JSON.stringify({ popoverOpacity: 95, surfaceGeneration: 2 }))
    const { result } = await mount()
    expect(result.current.settings.popoverOpacity).toBe(95)
  })

  it.each([
    [undefined, 72],
    ["80", 72],
    [Number.NaN, 72],
    [10, 50],
    [140, 100],
    [72.4, 72],
  ])("renders %s as %s%%", (stored, shown) => {
    expect(popoverOpacity(stored)).toBe(shown)
  })
})

it("lets the tint go down to nothing where the window is blurred", () => {
  expect(popoverOpacity(0, 0)).toBe(0)
  expect(popoverOpacity(-5, 0)).toBe(0)
})

it("restores a dragged popover size and drops an unusable one", async () => {
  localStorage.setItem("sayknow:prefs", JSON.stringify({ popoverWidth: 700, popoverHeight: 900 }))
  expect((await mount()).result.current.settings).toMatchObject({ popoverWidth: 700, popoverHeight: 900 })
  cleanup()
  localStorage.setItem("sayknow:prefs", JSON.stringify({ popoverWidth: 10, popoverHeight: "x" }))
  expect((await mount()).result.current.settings).toMatchObject({ popoverWidth: 480, popoverHeight: 580 })
})

describe("surface style", () => {
  it("keeps a saved native look and drops an unknown one", async () => {
    localStorage.setItem("sayknow:prefs", JSON.stringify({ surfaceStyle: "native" }))
    expect((await mount()).result.current.settings.surfaceStyle).toBe("native")
    cleanup()
    localStorage.setItem("sayknow:prefs", JSON.stringify({ surfaceStyle: "aqua" }))
    expect((await mount()).result.current.settings.surfaceStyle).toBe("glass")
  })
})

describe("point colour", () => {
  it("keeps a saved tone and colour and drops unknown ones", async () => {
    localStorage.setItem("sayknow:prefs", JSON.stringify({ glassTone: "custom", customAccent: "#12ab9f" }))
    const kept = (await mount()).result.current.settings
    expect([kept.glassTone, kept.customAccent]).toEqual(["custom", "#12ab9f"])
    cleanup()
    localStorage.setItem("sayknow:prefs", JSON.stringify({ glassTone: "neon", customAccent: "red" }))
    const reset = (await mount()).result.current.settings
    expect([reset.glassTone, reset.customAccent]).toEqual(["ember", "#c64e0e"])
  })
})

describe("auto-translate delay", () => {
  it("keeps a listed delay and drops any other", async () => {
    localStorage.setItem("sayknow:prefs", JSON.stringify({ autoTranslateDelay: 500 }))
    expect((await mount()).result.current.settings.autoTranslateDelay).toBe(500)
    cleanup()
    localStorage.setItem("sayknow:prefs", JSON.stringify({ autoTranslateDelay: 1234 }))
    expect((await mount()).result.current.settings.autoTranslateDelay).toBe(800)
  })
})

describe("rewrite presets", () => {
  it("keeps the ticked rewrites and the user's own, dropping broken or unknown ones", async () => {
    const mine = { id: "custom-1", label: "Slack", instruction: "Write it as a Slack reply." }
    localStorage.setItem(
      "sayknow:prefs",
      JSON.stringify({
        rewritePresets: ["witty", "custom-1", "gone", "witty"],
        customRewritePresets: [mine, { id: "custom-2", label: 3 }, { id: "polish", label: "x", instruction: "y" }],
      }),
    )
    const s = (await mount()).result.current.settings
    expect(s.customRewritePresets).toEqual([mine])
    expect(s.rewritePresets).toEqual(["witty", "custom-1"])
  })
})
