import { describe, expect, it, vi } from "vitest"

import { beginInteractive, isInteractiveBusy, onInteractiveStart } from "./chat-priority"

describe("chat priority", () => {
  it("stays busy until every overlapping start has ended", () => {
    expect(isInteractiveBusy()).toBe(false)
    const endA = beginInteractive()
    const endB = beginInteractive()
    expect(isInteractiveBusy()).toBe(true)
    endA()
    expect(isInteractiveBusy()).toBe(true)
    endB()
    expect(isInteractiveBusy()).toBe(false)
  })

  it("ignores repeated end calls", () => {
    const endA = beginInteractive()
    const endB = beginInteractive()
    endA()
    endA()
    expect(isInteractiveBusy()).toBe(true)
    endB()
    endB()
    expect(isInteractiveBusy()).toBe(false)
    const endC = beginInteractive()
    expect(isInteractiveBusy()).toBe(true)
    endC()
    expect(isInteractiveBusy()).toBe(false)
  })

  it("notifies listeners synchronously on each start, after busy is set", () => {
    const seen: boolean[] = []
    const off = onInteractiveStart(() => seen.push(isInteractiveBusy()))
    const endA = beginInteractive()
    expect(seen).toEqual([true])
    const endB = beginInteractive()
    expect(seen).toEqual([true, true])
    endA()
    endB()
    off()
    beginInteractive()()
    expect(seen).toEqual([true, true])
  })

  it("keeps the start working when a listener throws", () => {
    const good = vi.fn()
    const offBad = onInteractiveStart(() => {
      throw new Error("runner failed")
    })
    const offGood = onInteractiveStart(good)
    const end = beginInteractive()
    expect(isInteractiveBusy()).toBe(true)
    expect(good).toHaveBeenCalledTimes(1)
    end()
    offBad()
    offGood()
    expect(isInteractiveBusy()).toBe(false)
  })

  it("registers the same function twice independently", () => {
    const listener = vi.fn()
    const offA = onInteractiveStart(listener)
    const offB = onInteractiveStart(listener)
    beginInteractive()()
    expect(listener).toHaveBeenCalledTimes(2)
    offA()
    beginInteractive()()
    expect(listener).toHaveBeenCalledTimes(3)
    offB()
  })
})
