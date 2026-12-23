// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import { StorageMeter, type MeterPart } from "@/components/StorageMeter"

afterEach(() => cleanup())
const part = (id: string, bytes: number): MeterPart => ({ id, name: id, bytes, size: `${bytes} GB`, body: <p>{`inside ${id}`}</p> })

describe("StorageMeter", () => {
  it("opens one part at a time, dims the others in the bar, and moves between rows with arrows", () => {
    const { container } = render(<StorageMeter label="Total" value="13.7 GB" parts={[part("a", 9), part("b", 4)]} listLabel="Parts" />)
    expect(screen.getByText("13.7 GB", { selector: ".sr-only" })).toBeTruthy()
    const [a, b] = screen.getAllByRole("button")
    const segments = () => [...container.querySelectorAll<HTMLElement>('[style*="flex-grow"]')]
    expect(segments().map((s) => s.style.flexGrow)).toEqual(["9", "4"])
    expect(document.getElementById(a.getAttribute("aria-controls")!)!.hasAttribute("inert")).toBe(true)

    fireEvent.click(a)
    expect(a.getAttribute("aria-expanded")).toBe("true")
    expect(document.getElementById(a.getAttribute("aria-controls")!)!.hasAttribute("inert")).toBe(false)
    expect(segments().map((s) => s.className.includes("opacity-30"))).toEqual([false, true])

    fireEvent.click(b)
    expect(a.getAttribute("aria-expanded")).toBe("false")
    expect(segments().map((s) => s.className.includes("opacity-30"))).toEqual([true, false])

    a.focus()
    fireEvent.keyDown(a, { key: "ArrowDown" })
    expect(document.activeElement).toBe(b)
    fireEvent.keyDown(b, { key: "ArrowDown" })
    expect(document.activeElement).toBe(a)
  })

  it("lets go of a part that a re-scan removed instead of dimming the rest", () => {
    const view = render(<StorageMeter label="Total" value="9 GB" parts={[part("a", 9), part("b", 4)]} listLabel="Parts" />)
    fireEvent.click(screen.getAllByRole("button")[1])
    view.rerender(<StorageMeter label="Total" value="9 GB" parts={[part("a", 9)]} listLabel="Parts" />)
    expect(view.container.querySelector('[style*="flex-grow"]')!.className).not.toContain("opacity-30")
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false")
  })
})
