/**
 * Viewer-side HID keyboard, pointer, wheel, and special-key translation (§3.4).
 * Reads `remote-hid.json` as the single source of truth shared with Rust `keymap.rs`.
 */

import hidTable from "@/lib/remote-hid.json"
import type { PeerOs } from "@/lib/remote-share"

export const HID_LANG1 = 0x90
export const HID_LANG2 = 0x91
export const HID_CONTROL_LEFT = 0xe0
export const HID_SHIFT_LEFT = 0xe1
export const HID_ALT_LEFT = 0xe2
export const HID_META_LEFT = 0xe3
export const HID_CONTROL_RIGHT = 0xe4
export const HID_ALT_RIGHT = 0xe6
export const HID_META_RIGHT = 0xe7
export const HID_TAB = 43
export const HID_F4 = 61
export const HID_DELETE = 76

export type RemoteInputEvent =
  | { kind: "mouse_move"; nx: number; ny: number }
  | { kind: "mouse_button"; button: number; down: boolean; nx: number; ny: number }
  | { kind: "mouse_wheel"; dx: number; dy: number }
  | { kind: "key"; hid: number; down: boolean; modifiers: number }

const CODE_TO_HID = new Map<string, number>(
  hidTable.keys.map((entry) => [entry.code, entry.hid]),
)

export function domCodeToHid(code: string): number | null {
  return CODE_TO_HID.get(code) ?? null
}

/** Swap Cmd <-> Ctrl HID usages when viewer and host OSes differ and swap is enabled. */
export function maybeSwapCmdCtrl(
  hid: number,
  viewerOs: PeerOs,
  hostOs: PeerOs,
  swap: boolean,
): number {
  if (!swap || viewerOs === hostOs || hostOs === "other" || viewerOs === "other") {
    return hid
  }
  switch (hid) {
    case HID_CONTROL_LEFT:
      return HID_META_LEFT
    case HID_META_LEFT:
      return HID_CONTROL_LEFT
    case HID_CONTROL_RIGHT:
      return HID_META_RIGHT
    case HID_META_RIGHT:
      return HID_CONTROL_RIGHT
    default:
      return hid
  }
}

export function eventModifierMask(e: {
  shiftKey: boolean
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
}): number {
  return (
    (e.shiftKey ? 1 << 0 : 0) |
    (e.ctrlKey ? 1 << 1 : 0) |
    (e.altKey ? 1 << 2 : 0) |
    (e.metaKey ? 1 << 3 : 0)
  )
}

/**
 * Map a pointer location inside the viewer canvas element onto normalized
 * `(nx, ny)` in `0..=65535`, returning `null` when clicking letterbox bars.
 * Consumed by Rust `remote::coords::{norm_to_macos_point, norm_to_windows_virtual_desk}`
 * and inverted by `normToCanvasPoint`.
 */
export function canvasPointToNorm(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  videoW: number,
  videoH: number,
): { nx: number; ny: number } | null {
  const cw = rect.width
  const ch = rect.height
  if (cw <= 0 || ch <= 0 || videoW <= 0 || videoH <= 0) return null
  const scale = Math.min(cw / videoW, ch / videoH)
  const rw = videoW * scale
  const rh = videoH * scale
  const ox = Math.max(0, (cw - rw) * 0.5)
  const oy = Math.max(0, (ch - rh) * 0.5)
  const cx = clientX - rect.left
  const cy = clientY - rect.top
  if (cx < ox || cx > ox + rw || cy < oy || cy > oy + rh) return null
  const nx = Math.max(0, Math.min(65535, Math.round(((cx - ox) / rw) * 65535)))
  const ny = Math.max(0, Math.min(65535, Math.round(((cy - oy) / rh) * 65535)))
  return { nx, ny }
}

/**
 * Inverse of `canvasPointToNorm`: map normalized Host cursor `(nx, ny)` in
 * `0..=65535` onto stage-relative CSS pixels inside a letterboxed `object-contain`
 * canvas container of size `(width, height)`.
 */
export function normToCanvasPoint(
  nx: number,
  ny: number,
  rect: { width: number; height: number },
  videoW: number,
  videoH: number,
): { x: number; y: number } | null {
  const cw = rect.width
  const ch = rect.height
  if (cw <= 0 || ch <= 0 || videoW <= 0 || videoH <= 0) return null
  const scale = Math.min(cw / videoW, ch / videoH)
  const rw = videoW * scale
  const rh = videoH * scale
  const ox = Math.max(0, (cw - rw) * 0.5)
  const oy = Math.max(0, (ch - rh) * 0.5)
  const clampedX = Math.max(0, Math.min(65535, nx))
  const clampedY = Math.max(0, Math.min(65535, ny))
  return {
    x: ox + (clampedX / 65535) * rw,
    y: oy + (clampedY / 65535) * rh,
  }
}

/** Map browser MouseEvent.button (0=L, 1=Mid, 2=R, 3=X1, 4=X2) to wire button index (0=L, 1=R, 2=Mid, 3=X1, 4=X2). */
export function domButtonToWire(button: number): number | null {
  switch (button) {
    case 0:
      return 0
    case 2:
      return 1
    case 1:
      return 2
    case 3:
      return 3
    case 4:
      return 4
    default:
      return null
  }
}

/** Normalize DOM WheelEvent deltas into signed protocol units (120 = 1 notch). */
export function normalizeWheel(
  deltaX: number,
  deltaY: number,
  deltaMode: number,
  naturalScroll: boolean,
): { dx: number; dy: number } {
  const unitScale = deltaMode === 1 ? 40 : deltaMode === 2 ? 120 : 1.5
  const sign = naturalScroll ? -1 : 1
  // Browser positive deltaY means scrolling down; Win32 WHEEL positive means up.
  const dx = Math.max(-32767, Math.min(32767, Math.round(deltaX * unitScale * sign)))
  const dy = Math.max(-32767, Math.min(32767, Math.round(-deltaY * unitScale * sign)))
  return { dx, dy }
}

/** Coalesce high-frequency pointer moves to at most one send per animation frame. */
export class PointerMoveCoalescer {
  private pending: { nx: number; ny: number } | null = null
  private rafId: number | null = null
  private readonly send: (ev: RemoteInputEvent) => void
  private readonly scheduleRaf: (cb: () => void) => number
  private readonly cancelRaf: (id: number) => void

  constructor(
    send: (ev: RemoteInputEvent) => void,
    scheduleRaf: (cb: () => void) => number = (cb) => requestAnimationFrame(cb),
    cancelRaf: (id: number) => void = (id) => cancelAnimationFrame(id),
  ) {
    this.send = send
    this.scheduleRaf = scheduleRaf
    this.cancelRaf = cancelRaf
  }

  push(nx: number, ny: number) {
    this.pending = { nx, ny }
    if (this.rafId !== null) return
    this.rafId = this.scheduleRaf(() => {
      this.rafId = null
      this.flush()
    })
  }

  flush() {
    if (!this.pending) return
    const { nx, ny } = this.pending
    this.pending = null
    this.send({ kind: "mouse_move", nx, ny })
  }

  cancel() {
    this.pending = null
    if (this.rafId !== null) {
      this.cancelRaf(this.rafId)
      this.rafId = null
    }
  }
}

export type SpecialKeyPreset =
  | "alt_f4"
  | "alt_tab"
  | "win_key"
  | "cmd_tab"
  | "ctrl_alt_del"
  | "han_eng"

/** Expand an OS-reserved special key shortcut into ordered Key down/up events. */
export function specialKeySequence(preset: SpecialKeyPreset): RemoteInputEvent[] {
  const press = (hids: number[]): RemoteInputEvent[] => [
    ...hids.map((hid): RemoteInputEvent => ({ kind: "key", hid, down: true, modifiers: 0 })),
    ...[...hids].reverse().map((hid): RemoteInputEvent => ({ kind: "key", hid, down: false, modifiers: 0 })),
  ]
  switch (preset) {
    case "alt_f4":
      return press([HID_ALT_LEFT, HID_F4])
    case "alt_tab":
      return press([HID_ALT_LEFT, HID_TAB])
    case "win_key":
      return press([HID_META_LEFT])
    case "cmd_tab":
      return press([HID_META_LEFT, HID_TAB])
    case "ctrl_alt_del":
      return press([HID_CONTROL_LEFT, HID_ALT_LEFT, HID_DELETE])
    case "han_eng":
      return press([HID_LANG1])
  }
}

export function detectViewerOs(): PeerOs {
  if (typeof navigator === "undefined") return "other"
  const ua = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`
  if (/Mac|Darwin/i.test(ua)) return "macos"
  if (/Win/i.test(ua)) return "windows"
  return "other"
}
