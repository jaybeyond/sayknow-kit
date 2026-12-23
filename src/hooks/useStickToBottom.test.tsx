/** @vitest-environment jsdom */
import { useRef } from "react"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { JumpToLatest } from "@/components/JumpToLatest"
import { useStickToBottom } from "./useStickToBottom"

function Chat({ lines, jumpKey }: { lines: number; jumpKey: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const latest = useStickToBottom(ref, jumpKey)
  return (
    <>
      <div data-testid="scroller" ref={ref} data-lines={lines} />
      <JumpToLatest show={!latest.atBottom} label="latest" onJump={latest.jumpToLatest} />
    </>
  )
}

/** jsdom has no layout: give the scroller 20px per line in a 100px viewport. */
function layout(el: HTMLElement) {
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => Number(el.dataset.lines) * 20 })
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 100 })
}

it("follows new output at the bottom, stays put once scrolled up, and jumps back on demand or on a new key", () => {
  const { rerender } = render(<Chat lines={10} jumpKey="a" />)
  const el = screen.getByTestId("scroller")
  layout(el)
  const button = screen.getByTitle("latest")

  rerender(<Chat lines={12} jumpKey="a" />)
  expect(el.scrollTop).toBe(240)
  expect(button.hasAttribute("inert")).toBe(true)

  el.scrollTop = 0
  fireEvent.scroll(el)
  expect(button.hasAttribute("inert")).toBe(false)
  rerender(<Chat lines={15} jumpKey="a" />)
  expect(el.scrollTop).toBe(0)

  fireEvent.click(button)
  expect(el.scrollTop).toBe(300)
  expect(button.hasAttribute("inert")).toBe(true)

  el.scrollTop = 0
  fireEvent.scroll(el)
  rerender(<Chat lines={16} jumpKey="b" />)
  expect(el.scrollTop).toBe(320)
  expect(button.hasAttribute("inert")).toBe(true)
})

it("glides to the latest without being cut short by a render, and follows output that arrives on the way", () => {
  const { rerender } = render(<Chat lines={20} jumpKey="a" />)
  const el = screen.getAllByTestId("scroller").at(-1)!
  layout(el)
  const scrollTo = vi.fn()
  el.scrollTo = scrollTo as typeof el.scrollTo
  el.scrollTop = 0
  fireEvent.scroll(el)

  fireEvent.click(screen.getAllByTitle("latest").at(-1)!)
  expect(el.scrollTop).toBe(0)
  expect(scrollTo).toHaveBeenLastCalledWith({ top: 400, behavior: "smooth" })
  rerender(<Chat lines={22} jumpKey="a" />)
  expect(el.scrollTop).toBe(0)
  expect(scrollTo).toHaveBeenLastCalledWith({ top: 440, behavior: "smooth" })

  // Arrived: later output is followed directly again.
  el.scrollTop = 340
  fireEvent.scroll(el)
  rerender(<Chat lines={23} jumpKey="a" />)
  expect(el.scrollTop).toBe(460)
})

it.each(["pointerDown", "wheel", "keyDown"] as const)("lets the reader stop a glide partway with %s", (event) => {
  const { rerender } = render(<Chat lines={20} jumpKey="a" />)
  const el = screen.getAllByTestId("scroller").at(-1)!
  layout(el)
  el.scrollTo = vi.fn() as typeof el.scrollTo
  el.scrollTop = 0
  fireEvent.scroll(el)
  const button = screen.getAllByTitle("latest").at(-1)!
  fireEvent.click(button)

  el.scrollTop = 120
  fireEvent.scroll(el)
  fireEvent[event](el)
  expect(button.hasAttribute("inert")).toBe(false)
  rerender(<Chat lines={22} jumpKey="a" />)
  expect(el.scrollTop).toBe(120)
})

it("drops the button once everything fits, even if nothing scrolled", async () => {
  render(<Chat lines={20} jumpKey="a" />)
  const el = screen.getAllByTestId("scroller").at(-1)!
  layout(el)
  el.scrollTop = 0
  fireEvent.scroll(el)
  const button = screen.getAllByTitle("latest").at(-1)!
  expect(button.hasAttribute("inert")).toBe(false)

  // A row inside collapses on its own state: no render of the chat, no scroll.
  el.dataset.lines = "4"
  el.append(document.createElement("p"))
  await waitFor(() => expect(button.hasAttribute("inert")).toBe(true))
})

it("does not start a glide with nowhere to go, so later output is still followed", () => {
  const { rerender } = render(<Chat lines={20} jumpKey="a" />)
  const el = screen.getAllByTestId("scroller").at(-1)!
  layout(el)
  const scrollTo = vi.fn()
  el.scrollTo = scrollTo as typeof el.scrollTo
  el.scrollTop = 0
  fireEvent.scroll(el)
  el.dataset.lines = "4"
  fireEvent.click(screen.getAllByTitle("latest").at(-1)!)
  expect(scrollTo).not.toHaveBeenCalled()
  rerender(<Chat lines={30} jumpKey="a" />)
  expect(el.scrollTop).toBe(600)
})

it("jumps at once when motion is reduced", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }))
  render(<Chat lines={20} jumpKey="a" />)
  const el = screen.getAllByTestId("scroller").at(-1)!
  layout(el)
  const scrollTo = vi.fn()
  el.scrollTo = scrollTo as typeof el.scrollTo
  el.scrollTop = 0
  fireEvent.scroll(el)
  fireEvent.click(screen.getAllByTitle("latest").at(-1)!)
  vi.unstubAllGlobals()
  expect(scrollTo).not.toHaveBeenCalled()
  expect(el.scrollTop).toBe(400)
})
