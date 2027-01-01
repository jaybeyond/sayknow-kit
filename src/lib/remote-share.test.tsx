/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import remoteHostBridgeSrc from "@/components/RemoteHostBridge.tsx?raw"
import remoteSharePanelSrc from "@/components/RemoteSharePanel.tsx?raw"
import remoteViewerWindowSrc from "@/components/RemoteViewerWindow.tsx?raw"
import remoteIndicatorSrc from "@/components/RemoteIndicator.tsx?raw"
import {
  DEFAULT_REMOTE_SHARE_PREFS,
  sanitizeRemoteSharePrefs,
  type Settings,
} from "@/hooks/useSettings"
import { reloadHeld, resetReloadHoldsForTests } from "@/lib/idle-reload"

type Handler = (event: { payload: unknown }) => void

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => undefined),
  handlers: new Map<string, Handler>(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  Channel: class MockChannel {
    onmessage: ((payload: unknown) => void) | null = null
  },
}))
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: Handler) => {
    mocks.handlers.set(name, handler)
    return () => {
      if (mocks.handlers.get(name) === handler) mocks.handlers.delete(name)
    }
  }),
}))
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    close: vi.fn(async () => {}),
    setFullscreen: vi.fn(async () => {}),
  }),
}))
vi.mock("@/lib/runtime", () => ({ isTauri: () => true }))

import {
  connectToHost,
  ensureRemoteBridge,
  formatHostAddress,
  getRemoteSnapshot,
  normalizeRemoteError,
  removeTrustedPeer,
  resetRemoteStoreForTests,
  type RemoteStateSnapshot,
} from "./remote-share"
import { RemoteHostBridge } from "@/components/RemoteHostBridge"
import { RemoteIndicator } from "@/components/RemoteIndicator"
import { RemoteSharePanel } from "@/components/RemoteSharePanel"
import { RemoteViewerWindow } from "@/components/RemoteViewerWindow"
import { UI_STRINGS } from "@/i18n/strings"

const baseSnapshot = (over: Partial<RemoteStateSnapshot> = {}): RemoteStateSnapshot => ({
  self_device_id: "00000000-0000-4000-8000-000000000001",
  host_enabled: false,
  host_port: null,
  host_addresses: [],
  host_pin: null,
  host_capability: { supported: true, reason_code: null },
  active_session: null,
  pending_consent: null,
  trusted_peers: [],
  kill_shortcut_registered: false,
  ...over,
})

const testSettings = {
  uiLocale: "en",
  remoteShare: { ...DEFAULT_REMOTE_SHARE_PREFS },
} as unknown as Settings

beforeEach(() => {
  resetRemoteStoreForTests()
  resetReloadHoldsForTests()
  mocks.handlers.clear()
  mocks.invoke.mockReset()
  mocks.invoke.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  resetRemoteStoreForTests()
  resetReloadHoldsForTests()
})

describe("remote-share store & preferences", () => {
  it("sanitizes remoteShare prefs with Option A safe defaults", () => {
    const clean = sanitizeRemoteSharePrefs(null)
    expect(clean.clipboardSync).toBe(false)
    expect(clean.autoApproveTrusted).toBe(false)
    expect(clean.trustedAutoMode).toBe("control")
    expect(clean.swapCmdCtrl).toBe(true)

    const messy = sanitizeRemoteSharePrefs({
      deviceName: "  My\x00Mac\n ",
      clipboardSync: true,
      autoApproveTrusted: true,
      trustedAutoMode: "invalid" as "view",
      swapCmdCtrl: false,
    })
    expect(messy.deviceName).toBe("MyMac")
    expect(messy.clipboardSync).toBe(true)
    expect(messy.autoApproveTrusted).toBe(true)
    expect(messy.trustedAutoMode).toBe("control")
    expect(messy.swapCmdCtrl).toBe(false)
  })

  it("rehydrates remote_state, holds idle reload while Host/session active, and releases on end", async () => {
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "remote_state") return baseSnapshot({ host_enabled: true, host_pin: "123456" })
      return undefined
    })

    ensureRemoteBridge()
    await waitFor(() => expect(getRemoteSnapshot().snapshot?.host_enabled).toBe(true))
    expect(reloadHeld()).toBe(true)

    act(() => {
      mocks.handlers.get("remote://state")?.({ payload: baseSnapshot({ host_enabled: false }) })
    })
    expect(reloadHeld()).toBe(false)
  })

  it("maps busy rejections to remote_session_busy, formats host addresses without double-port, and removes trusted peers", async () => {
    expect(normalizeRemoteError("Bye{busy}")).toBe("remote_session_busy")
    expect(formatHostAddress({ address: "192.168.1.9:47831", port: 47831 })).toBe("192.168.1.9:47831")
    expect(formatHostAddress({ address: "192.168.1.9", port: 47831 })).toBe("192.168.1.9:47831")
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "remote_connect") throw new Error("remote_session_busy")
      if (cmd === "remote_state") {
        return baseSnapshot({
          trusted_peers: [
            {
              device_id: "00000000-0000-4000-8000-000000000002",
              name: "Office Mac",
              paired_at: 1,
              last_seen: 2,
            },
          ],
        })
      }
      if (cmd === "remote_remove_trusted") return []
      return undefined
    })

    ensureRemoteBridge()
    await waitFor(() => expect(getRemoteSnapshot().snapshot?.trusted_peers).toHaveLength(1))

    const res = await connectToHost({ address: "192.168.1.9:47831", rememberDevice: true })
    expect(res).toBeNull()
    expect(getRemoteSnapshot().lastError).toBe("remote_session_busy")

    await removeTrustedPeer("00000000-0000-4000-8000-000000000002")
    expect(getRemoteSnapshot().snapshot?.trusted_peers).toHaveLength(0)
  })

  it("renders RemoteHostBridge consent dialog with single clipboard toggle and submits decision", async () => {
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "remote_state") {
        return baseSnapshot({
          host_enabled: true,
          pending_consent: {
            session_id: "00000000-0000-4000-8000-000000000099",
            peer_device_id: "00000000-0000-4000-8000-000000000002",
            peer_name: "Partner Laptop",
            is_trusted: false,
            viewer_wants_remember: true,
            default_clipboard_sync: false,
          },
        })
      }
      return undefined
    })

    const update = vi.fn()
    render(<RemoteHostBridge settings={testSettings} update={update} />)

    await waitFor(() => expect(screen.getByText("Remote connection request")).toBeTruthy())
    expect(screen.getByText(/Partner Laptop/)).toBeTruthy()
    expect(screen.getByText("Sync clipboard")).toBeTruthy()
    expect(screen.getByText("Remember this device")).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Allow control" }))
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("remote_respond_consent", {
        sessionId: "00000000-0000-4000-8000-000000000099",
        granted: true,
        mode: "control",
        clipboardSync: false,
        rememberDevice: true,
      }),
    )
  })

  it("renders RemoteViewerWindow with cached subscribe topology, single clipboard toggle, and Host disconnected overlay", async () => {
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "remote_subscribe") {
        return [
          {
            id: "disp-1",
            name: "Built-in Retina",
            bounds_logical: { x: 0, y: 0, w: 1920, h: 1080 },
            bounds_physical: { x: 0, y: 0, w: 3840, h: 2160 },
            scale: 2,
            primary: true,
          },
          {
            id: "disp-2",
            name: "Studio Display",
            bounds_logical: { x: 1920, y: 0, w: 2560, h: 1440 },
            bounds_physical: { x: 3840, y: 0, w: 5120, h: 2880 },
            scale: 2,
            primary: false,
          },
        ]
      }
      if (cmd === "remote_state") {
        return baseSnapshot({
          active_session: {
            session_id: "00000000-0000-4000-8000-0000000000aa",
            role: "viewer",
            peer_name: "Studio Mac",
            peer_os: "macos",
            mode: "control",
            clipboard_sync: false,
            auto_approved: false,
          },
        })
      }
      return undefined
    })

    const update = vi.fn()
    render(<RemoteViewerWindow settings={testSettings} update={update} />)

    await waitFor(() => expect(screen.getByText("Studio Mac")).toBeTruthy())
    // Pre-subscribe cached topology returned by remote_subscribe populates multi-monitor selector immediately.
    await waitFor(() => expect(screen.getByText("Studio Display")).toBeTruthy())
    const clipBtn = screen.getByRole("button", { name: /Sync clipboard/i })
    expect(clipBtn.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(clipBtn)
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("remote_set_clipboard_sync", {
        enabled: true,
        role: "viewer",
      }),
    )
    expect(clipBtn.getAttribute("aria-pressed")).toBe("true")

    // Even a Host remote://state push keeping clipboard_sync=false overrides optimistic true.
    act(() => {
      mocks.handlers.get("remote://state")?.({
        payload: baseSnapshot({
          active_session: {
            session_id: "00000000-0000-4000-8000-0000000000aa",
            role: "viewer",
            peer_name: "Studio Mac",
            peer_os: "macos",
            mode: "control",
            clipboard_sync: false,
            auto_approved: false,
          },
        }),
      })
    })
    await waitFor(() => expect(clipBtn.getAttribute("aria-pressed")).toBe("false"))

    act(() => {
      mocks.handlers.get("remote://ended")?.({ payload: "host_killed" })
      mocks.handlers.get("remote://state")?.({ payload: baseSnapshot({ active_session: null }) })
    })
    await waitFor(() => expect(screen.getByText("Host disconnected.")).toBeTruthy())

    // Reconnecting in the same already-open remote-viewer window with a new
    // session_id must re-invoke remote_subscribe with a fresh Channel and
    // hydrate the new Host's monitors rather than leaving a black screen.
    const subscribeCallsBefore = mocks.invoke.mock.calls.filter(
      ([c]) => c === "remote_subscribe",
    ).length
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "remote_subscribe") {
        return [
          {
            id: "disp-3",
            name: "Reconnected Monitor",
            bounds_logical: { x: 0, y: 0, w: 2560, h: 1440 },
            bounds_physical: { x: 0, y: 0, w: 2560, h: 1440 },
            scale: 1,
            primary: true,
          },
          {
            id: "disp-4",
            name: "Second Reconnected",
            bounds_logical: { x: 2560, y: 0, w: 1920, h: 1080 },
            bounds_physical: { x: 2560, y: 0, w: 1920, h: 1080 },
            scale: 1,
            primary: false,
          },
        ]
      }
      return undefined
    })
    act(() => {
      mocks.handlers.get("remote://state")?.({
        payload: baseSnapshot({
          active_session: {
            session_id: "00000000-0000-4000-8000-0000000000cc",
            role: "viewer",
            peer_name: "Reconnected Mac",
            peer_os: "macos",
            mode: "control",
            clipboard_sync: false,
            auto_approved: true,
          },
        }),
      })
    })
    await waitFor(() =>
      expect(
        mocks.invoke.mock.calls.filter(([c]) => c === "remote_subscribe").length,
      ).toBe(subscribeCallsBefore + 1),
    )
    await waitFor(() => expect(screen.getByText("Second Reconnected")).toBeTruthy())
    expect(screen.queryByText("Host disconnected.")).toBeNull()
  })

  it("syncs RemoteSharePanel clipboard switch with live Host active_session.clipboard_sync", async () => {
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "remote_state") {
        return baseSnapshot({
          host_enabled: true,
          host_pin: "123456",
          active_session: {
            session_id: "00000000-0000-4000-8000-0000000000bb",
            role: "host",
            peer_name: "Viewer Mac",
            peer_os: "macos",
            mode: "control",
            clipboard_sync: true,
            auto_approved: false,
          },
        })
      }
      if (cmd === "remote_discover_hosts") return []
      if (cmd === "remote_permissions_status") {
        return { screen_recording: true, accessibility: true }
      }
      return undefined
    })

    const settingsWithClipOn = {
      ...testSettings,
      remoteShare: { ...DEFAULT_REMOTE_SHARE_PREFS, clipboardSync: true },
    } as unknown as Settings
    render(<RemoteSharePanel settings={settingsWithClipOn} update={vi.fn()} active />)

    const clipSwitch = await screen.findByRole("switch", { name: "Sync clipboard" })
    await waitFor(() => expect(clipSwitch.getAttribute("aria-checked")).toBe("true"))

    // Viewer toggles clipboard sync OFF -> Host panel switch immediately reflects live false.
    act(() => {
      mocks.handlers.get("remote://state")?.({
        payload: baseSnapshot({
          host_enabled: true,
          host_pin: "123456",
          active_session: {
            session_id: "00000000-0000-4000-8000-0000000000bb",
            role: "host",
            peer_name: "Viewer Mac",
            peer_os: "macos",
            mode: "control",
            clipboard_sync: false,
            auto_approved: false,
          },
        }),
      })
    })
    await waitFor(() => expect(clipSwitch.getAttribute("aria-checked")).toBe("false"))

    // Emitting remote://clipboard-too-large surfaces the localized 256 KB notice.
    act(() => {
      mocks.handlers.get("remote://clipboard-too-large")?.({ payload: 262145 })
    })
    await waitFor(() =>
      expect(
        screen.getByText("Clipboard item too large to sync (256 KB limit)"),
      ).toBeTruthy(),
    )

    // Accessible names for text inputs & live status region for auto-approved banner.
    expect(
      screen.getByRole("textbox", { name: UI_STRINGS.en["remote.connect.manual"] }),
    ).toBeTruthy()
    expect(
      screen.getByRole("textbox", { name: UI_STRINGS.en["remote.connect.pinPlaceholder"] }),
    ).toBeTruthy()
    act(() => {
      mocks.handlers.get("remote://auto-approved")?.({ payload: "Trusted Mac" })
    })
    await waitFor(() => {
      const statuses = screen.getAllByRole("status")
      expect(statuses.some((el) => el.textContent?.includes("Trusted Mac"))).toBe(true)
    })
  })

  it("keeps RemoteViewerWindow toolbar compactable for 720px min width across long locales", async () => {
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "remote_state") {
        return baseSnapshot({
          active_session: {
            session_id: "00000000-0000-4000-8000-0000000000ee",
            role: "viewer",
            peer_name: "Very Long French Studio Workstation Name",
            peer_os: "macos",
            mode: "control",
            clipboard_sync: true,
            auto_approved: false,
          },
        })
      }
      if (cmd === "remote_subscribe") {
        return [
          {
            id: "d1",
            name: "UltraWide External Studio Display 5K",
            bounds_logical: { x: 0, y: 0, w: 2560, h: 1440 },
            bounds_physical: { x: 0, y: 0, w: 5120, h: 2880 },
            scale: 2,
            primary: true,
          },
          {
            id: "d2",
            name: "Secondary Portrait Display",
            bounds_logical: { x: -1080, y: 0, w: 1080, h: 1920 },
            bounds_physical: { x: -1080, y: 0, w: 1080, h: 1920 },
            scale: 1,
            primary: false,
          },
        ]
      }
      return undefined
    })

    const frSettings = { ...testSettings, uiLocale: "fr" } as unknown as Settings
    render(<RemoteViewerWindow settings={frSettings} update={vi.fn()} />)
    const select = await screen.findByLabelText(UI_STRINGS.fr["remote.viewer.monitor"])
    expect(select.className).toContain("max-w-[130px]")
    const clipBtn = screen.getByRole("button", { name: UI_STRINGS.fr["remote.clipboardSync"] })
    expect(clipBtn.getAttribute("title")).toBe(UI_STRINGS.fr["remote.clipboardSync"])
    const specialBtn = screen.getByRole("button", { name: UI_STRINGS.fr["remote.viewer.specialKeys"] })
    expect(specialBtn.getAttribute("title")).toBe(UI_STRINGS.fr["remote.viewer.specialKeys"])
    expect(specialBtn.querySelector("span")?.className).toContain("min-[960px]:inline")
    expect(screen.getByRole("button", { name: UI_STRINGS.fr["remote.disconnect"] })).toBeTruthy()

    // Fatal capture reason from Host Bye propagates localized explanation in disconnected overlay.
    act(() => {
      mocks.handlers.get("remote://ended")?.({ payload: "capture_unsupported_adapter" })
      mocks.handlers.get("remote://state")?.({ payload: baseSnapshot({ active_session: null }) })
    })
    await waitFor(() =>
      expect(screen.getByText(UI_STRINGS.fr["remote.error.captureUnsupported"])).toBeTruthy(),
    )
  })

  it("localizes auth errors (never raw snake_case) and exposes aria-pressed on auto-approve mode toggles", async () => {
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "remote_state") return baseSnapshot()
      if (cmd === "remote_discover_hosts") return []
      if (cmd === "remote_permissions_status") {
        return { screen_recording: true, accessibility: true }
      }
      if (cmd === "remote_connect") throw new Error("wrong_pin")
      return undefined
    })

    const settingsAutoOn = {
      ...testSettings,
      remoteShare: {
        ...DEFAULT_REMOTE_SHARE_PREFS,
        autoApproveTrusted: true,
        trustedAutoMode: "control" as const,
      },
    } as unknown as Settings
    render(<RemoteSharePanel settings={settingsAutoOn} update={vi.fn()} active />)

    const controlModeBtn = await screen.findByRole("button", {
      name: UI_STRINGS.en["remote.mode.control"],
    })
    const viewModeBtn = screen.getByRole("button", {
      name: UI_STRINGS.en["remote.mode.view"],
    })
    expect(controlModeBtn.getAttribute("aria-pressed")).toBe("true")
    expect(viewModeBtn.getAttribute("aria-pressed")).toBe("false")

    // Trigger wrong_pin error via manual connect -> localized English string, never raw `wrong_pin`.
    fireEvent.change(screen.getByRole("textbox", { name: UI_STRINGS.en["remote.connect.manual"] }), {
      target: { value: "192.168.1.9:47831" },
    })
    fireEvent.change(
      screen.getByRole("textbox", { name: UI_STRINGS.en["remote.connect.pinPlaceholder"] }),
      { target: { value: "123456" } },
    )
    fireEvent.click(screen.getByRole("button", { name: UI_STRINGS.en["remote.connect.action"] }))
    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toBe(UI_STRINGS.en["remote.error.wrongPin"])
    expect(alert.textContent).not.toContain("wrong_pin")
  })

  it("renders Host 0x15 cursor overlay in View-only mode, rejects >128x128 shapes, and surfaces clipboard-too-large notice in RemoteViewerWindow", async () => {
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "remote_state") {
        return baseSnapshot({
          active_session: {
            session_id: "00000000-0000-4000-8000-0000000000dd",
            role: "viewer",
            peer_name: "ViewOnly Mac",
            peer_os: "macos",
            mode: "view",
            clipboard_sync: true,
            auto_approved: false,
          },
        })
      }
      if (cmd === "remote_subscribe") return []
      return undefined
    })

    render(<RemoteViewerWindow settings={testSettings} update={vi.fn()} />)
    await waitFor(() => expect(mocks.handlers.has("remote://cursor")).toBe(true))

    // Oversized (> 128x128) cursor must be rejected.
    act(() => {
      mocks.handlers.get("remote://cursor")?.({
        payload: {
          x_norm: 32768,
          y_norm: 32768,
          shape_id: 99,
          width: 129,
          height: 32,
          hotspot_x: 0,
          hotspot_y: 0,
        },
      })
    })
    expect(screen.queryByTestId("remote-host-cursor")).toBeNull()

    // Valid Host cursor renders visible overlay in View-only mode.
    act(() => {
      mocks.handlers.get("remote://cursor")?.({
        payload: {
          x_norm: 32768,
          y_norm: 16384,
          shape_id: 7,
          width: 16,
          height: 16,
          hotspot_x: 2,
          hotspot_y: 3,
          rgba: new Array(16 * 16 * 4).fill(255),
        },
      })
    })
    const cursorEl = await screen.findByTestId("remote-host-cursor")
    expect(cursorEl).toBeTruthy()

    // Emitting remote://clipboard-too-large renders the status notice.
    act(() => {
      mocks.handlers.get("remote://clipboard-too-large")?.({ payload: 262145 })
    })
    await waitFor(() =>
      expect(
        screen.getByText("Clipboard item too large to sync (256 KB limit)"),
      ).toBeTruthy(),
    )
  })

  it("clears autoApprovedPeer on session end so a later manual Host session never shows a stale banner", async () => {
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "remote_state") {
        return baseSnapshot({
          host_enabled: true,
          active_session: {
            session_id: "00000000-0000-4000-8000-0000000000e1",
            role: "host",
            peer_name: "Trusted Mac",
            peer_os: "macos",
            mode: "control",
            clipboard_sync: false,
            auto_approved: true,
          },
        })
      }
      if (cmd === "remote_discover_hosts") return []
      if (cmd === "remote_permissions_status") {
        return { screen_recording: true, accessibility: true }
      }
      return undefined
    })

    render(<RemoteSharePanel settings={testSettings} update={vi.fn()} active />)
    await waitFor(() => expect(mocks.handlers.has("remote://auto-approved")).toBe(true))

    act(() => {
      mocks.handlers.get("remote://auto-approved")?.({ payload: "Trusted Mac" })
    })
    const expectedBanner = UI_STRINGS.en["remote.autoApprove.connected"].replace("{name}", "Trusted Mac")
    await waitFor(() => expect(screen.getByText(expectedBanner)).toBeTruthy())

    // Session ends -> banner clears.
    act(() => {
      mocks.handlers.get("remote://ended")?.({ payload: "viewer_disconnect" })
      mocks.handlers.get("remote://state")?.({ payload: baseSnapshot({ host_enabled: true, active_session: null }) })
    })
    expect(getRemoteSnapshot().autoApprovedPeer).toBeNull()
    expect(screen.queryByText(expectedBanner)).toBeNull()

    // New non-auto-approved Host session starts -> stale banner must stay absent.
    act(() => {
      mocks.handlers.get("remote://state")?.({
        payload: baseSnapshot({
          host_enabled: true,
          active_session: {
            session_id: "00000000-0000-4000-8000-0000000000e2",
            role: "host",
            peer_name: "Guest Laptop",
            peer_os: "windows",
            mode: "view",
            clipboard_sync: false,
            auto_approved: false,
          },
        }),
      })
    })
    expect(screen.queryByText(expectedBanner)).toBeNull()
  })

  it("renders RemoteIndicator with independently truncating peer name, non-shrinking mode badge, accessible clipboard icon, and triggers indicator_button disconnect", async () => {
    const longPeerName = "DESKTOP-WORKSTATION-ENGINEERING-MACBOOK-PRO-64CHAR-PEER-NAME-123"
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "remote_state") {
        return baseSnapshot({
          host_enabled: true,
          active_session: {
            session_id: "00000000-0000-4000-8000-0000000000f1",
            role: "host",
            peer_name: longPeerName,
            peer_os: "macos",
            mode: "control",
            clipboard_sync: true,
            auto_approved: false,
          },
        })
      }
      return undefined
    })

    render(<RemoteIndicator settings={testSettings} />)
    const peerEl = await screen.findByText(longPeerName)
    const modeEl = screen.getByTestId("remote-indicator-mode")
    expect(peerEl).not.toBe(modeEl)
    expect(peerEl.className).toContain("truncate")
    expect(modeEl.textContent).toBe(UI_STRINGS.en["remote.mode.control"])
    expect(modeEl.className).toContain("shrink-0")
    expect(
      screen.getByRole("img", { name: UI_STRINGS.en["remote.clipboardSync"] }),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: UI_STRINGS.en["remote.disconnect"] }))
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("remote_disconnect", {
        reason: "indicator_button",
        role: "host",
      }),
    )
  })

  it("keeps disconnected RemoteViewerWindow isolated when a Host session starts and scopes Viewer toolbar actions", async () => {
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "remote_state") {
        return baseSnapshot({
          active_session: {
            session_id: "00000000-0000-4000-8000-0000000000c1",
            role: "viewer",
            peer_name: "Initial Viewer Host",
            peer_os: "macos",
            mode: "control",
            clipboard_sync: false,
            auto_approved: false,
          },
        })
      }
      return undefined
    })

    const update = vi.fn()
    render(<RemoteViewerWindow settings={testSettings} update={update} />)
    await waitFor(() => expect(screen.getByText("Initial Viewer Host")).toBeTruthy())

    // Active Viewer disconnect passes role="viewer".
    fireEvent.click(screen.getByRole("button", { name: UI_STRINGS.en["remote.disconnect"] }))
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("remote_disconnect", {
        reason: "viewer_toolbar",
        role: "viewer",
      }),
    )

    // Viewer session ends -> disconnected overlay shown.
    act(() => {
      mocks.handlers.get("remote://ended")?.({ payload: "host_disconnect" })
      mocks.handlers.get("remote://state")?.({ payload: baseSnapshot({ active_session: null }) })
    })
    await waitFor(() => expect(screen.getByText("Host disconnected.")).toBeTruthy())

    mocks.invoke.mockClear()

    // Now an incoming peer connects to THIS machine as Host -> open disconnected
    // remote-viewer must stay disconnected, hide Host details/controls, and never
    // kill or mutate the active Host session from its toolbar.
    act(() => {
      mocks.handlers.get("remote://state")?.({
        payload: baseSnapshot({
          host_enabled: true,
          active_session: {
            session_id: "00000000-0000-4000-8000-0000000000c2",
            role: "host",
            peer_name: "Incoming Host Peer",
            peer_os: "windows",
            mode: "control",
            clipboard_sync: true,
            auto_approved: true,
          },
        }),
      })
    })

    expect(screen.getByText("Host disconnected.")).toBeTruthy()
    expect(screen.queryByText("Incoming Host Peer")).toBeNull()
    expect(screen.queryByRole("button", { name: UI_STRINGS.en["remote.viewer.hanEng"] })).toBeNull()
    const clipBtn = screen.getByRole("button", { name: UI_STRINGS.en["remote.clipboardSync"] })
    expect(clipBtn.hasAttribute("disabled")).toBe(true)
    fireEvent.click(clipBtn)
    fireEvent.click(screen.getByRole("button", { name: UI_STRINGS.en["remote.disconnect"] }))

    expect(mocks.invoke).not.toHaveBeenCalledWith("remote_set_clipboard_sync", expect.anything())
    expect(mocks.invoke).not.toHaveBeenCalledWith("remote_disconnect", expect.anything())
  })

  it("contains zero dangerouslySetInnerHTML across all remote UI components", () => {
    const sources: [string, string][] = [
      ["RemoteHostBridge.tsx", remoteHostBridgeSrc],
      ["RemoteSharePanel.tsx", remoteSharePanelSrc],
      ["RemoteViewerWindow.tsx", remoteViewerWindowSrc],
      ["RemoteIndicator.tsx", remoteIndicatorSrc],
    ]
    for (const [file, content] of sources) {
      expect(content.length, file).toBeGreaterThan(0)
      expect(content, file).not.toContain("dangerouslySetInnerHTML")
    }
  })
})
