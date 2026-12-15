/** @vitest-environment jsdom */
import { renderHook } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { useDocumentLang } from "./index"

describe("useDocumentLang", () => {
  it("tags <html> with the resolved UI locale and follows changes", () => {
    const { rerender } = renderHook(({ s }) => useDocumentLang(s), {
      initialProps: { s: "ja" as Parameters<typeof useDocumentLang>[0] },
    })
    expect(document.documentElement.lang).toBe("ja")
    rerender({ s: "ko" })
    expect(document.documentElement.lang).toBe("ko")
  })
})
