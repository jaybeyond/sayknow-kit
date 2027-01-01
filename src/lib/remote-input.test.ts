import { describe, expect, it } from "vitest"
import { DEFAULT_REMOTE_SHARE_PREFS } from "@/hooks/useSettings"
import hidTable from "./remote-hid.json"
import {
  canvasPointToNorm,
  domButtonToWire,
  domCodeToHid,
  HID_ALT_LEFT,
  HID_CONTROL_LEFT,
  HID_F4,
  HID_LANG1,
  HID_LANG2,
  HID_META_LEFT,
  maybeSwapCmdCtrl,
  normalizeWheel,
  normToCanvasPoint,
  PointerMoveCoalescer,
  specialKeySequence,
  type RemoteInputEvent,
} from "./remote-input"

describe("remote-input & shared remote-hid.json parity", () => {
  it("loads unique DOM codes and HID usages matching Rust keymap expectations", () => {
    expect(hidTable.version).toBe(1)
    expect(hidTable.keys.length).toBeGreaterThanOrEqual(90)
    const codes = new Set(hidTable.keys.map((k) => k.code))
    const hids = new Set(hidTable.keys.map((k) => k.hid))
    expect(codes.size).toBe(hidTable.keys.length)
    expect(hids.size).toBe(hidTable.keys.length)

    expect(domCodeToHid("KeyA")).toBe(4)
    expect(domCodeToHid("Lang1")).toBe(HID_LANG1)
    expect(domCodeToHid("Lang2")).toBe(HID_LANG2)
    expect(domCodeToHid("ArrowRight")).toBe(79)
    expect(domCodeToHid("UnknownKey")).toBeNull()
  })

  it("swaps Cmd and Ctrl only when OSes differ and swap is enabled", () => {
    expect(maybeSwapCmdCtrl(HID_META_LEFT, "macos", "windows", true)).toBe(HID_CONTROL_LEFT)
    expect(maybeSwapCmdCtrl(HID_CONTROL_LEFT, "windows", "macos", true)).toBe(HID_META_LEFT)
    expect(maybeSwapCmdCtrl(HID_META_LEFT, "macos", "macos", true)).toBe(HID_META_LEFT)
    expect(maybeSwapCmdCtrl(HID_META_LEFT, "macos", "windows", false)).toBe(HID_META_LEFT)
  })

  it("maps canvas points to 0..65535 and excludes letterbox bars", () => {
    const rect = { left: 0, top: 0, width: 1000, height: 1000 }
    // 16:9 frame inside 1000x1000 square -> top/bottom bars outside [218.75, 781.25].
    expect(canvasPointToNorm(500, 10, rect, 1920, 1080)).toBeNull()
    expect(canvasPointToNorm(500, 990, rect, 1920, 1080)).toBeNull()
    const center = canvasPointToNorm(500, 500, rect, 1920, 1080)
    expect(center).not.toBeNull()
    expect(Math.abs(center!.nx - 32768)).toBeLessThanOrEqual(1)
    expect(Math.abs(center!.ny - 32768)).toBeLessThanOrEqual(1)

    // Inverse mapping projects normalized host cursor back onto exact stage coords.
    const back = normToCanvasPoint(center!.nx, center!.ny, rect, 1920, 1080)
    expect(back).not.toBeNull()
    expect(Math.abs(back!.x - 500)).toBeLessThan(0.5)
    expect(Math.abs(back!.y - 500)).toBeLessThan(0.5)
    const topLeft = normToCanvasPoint(0, 0, rect, 1920, 1080)
    expect(topLeft).toEqual({ x: 0, y: 218.75 })
  })

  it("normalizes wheel direction (default prefs scroll down -> negative dy, scroll right -> positive dx) and maps mouse buttons", () => {
    // W3C WheelEvent deltaY > 0 is scroll down and deltaX > 0 is scroll right.
    // Wire protocol uses dy > 0 = up, dx > 0 = right (matching Win32 WHEEL/HWHEEL;
    // macOS host negates dx into Quartz wheel2 where positive is left).
    const defaultDown = normalizeWheel(0, 10, 0, DEFAULT_REMOTE_SHARE_PREFS.naturalScroll)
    const invertedDown = normalizeWheel(0, 10, 0, true)
    const defaultRight = normalizeWheel(10, 0, 0, DEFAULT_REMOTE_SHARE_PREFS.naturalScroll)
    const invertedRight = normalizeWheel(10, 0, 0, true)
    expect(DEFAULT_REMOTE_SHARE_PREFS.naturalScroll).toBe(false)
    expect(defaultDown.dy).toBeLessThan(0)
    expect(invertedDown.dy).toBeGreaterThan(0)
    expect(defaultRight.dx).toBeGreaterThan(0)
    expect(invertedRight.dx).toBeLessThan(0)
    expect(domButtonToWire(0)).toBe(0)
    expect(domButtonToWire(2)).toBe(1)
    expect(domButtonToWire(1)).toBe(2)
  })

  it("coalesces rapid pointer moves to one per rAF and flushes before click", () => {
    const sent: RemoteInputEvent[] = []
    const rafs: (() => void)[] = []
    const c = new PointerMoveCoalescer(
      (ev) => sent.push(ev),
      (cb) => {
        rafs.push(cb)
        return rafs.length
      },
      () => {},
    )
    c.push(100, 200)
    c.push(300, 400)
    c.push(500, 600)
    expect(sent).toEqual([])
    expect(rafs).toHaveLength(1)
    c.flush()
    expect(sent).toEqual([{ kind: "mouse_move", nx: 500, ny: 600 }])
    rafs.shift()?.()
    expect(sent).toHaveLength(1)
  })

  it("builds ordered down/up special key sequences including Han/Eng Lang1", () => {
    expect(specialKeySequence("alt_f4")).toEqual([
      { kind: "key", hid: HID_ALT_LEFT, down: true, modifiers: 0 },
      { kind: "key", hid: HID_F4, down: true, modifiers: 0 },
      { kind: "key", hid: HID_F4, down: false, modifiers: 0 },
      { kind: "key", hid: HID_ALT_LEFT, down: false, modifiers: 0 },
    ])
    expect(specialKeySequence("han_eng")).toEqual([
      { kind: "key", hid: HID_LANG1, down: true, modifiers: 0 },
      { kind: "key", hid: HID_LANG1, down: false, modifiers: 0 },
    ])
  })
})
